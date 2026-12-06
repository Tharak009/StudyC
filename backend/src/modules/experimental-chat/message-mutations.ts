import type { ClientSession } from "mongoose";
import { ApiError } from "../../utils/api-error.js";
import { allocateChange, appendChange, chatTransaction } from "./change-feed.js";
import type { DirectService } from "./direct-service.js";
import { directStorageUnavailable, prepareDirectWrites } from "./direct-storage.js";
import { enforceGroupAcademicPolicy } from "./group-policy.js";
import { findMessage, messageDto, messagePreview, messageUnavailable, sendFingerprint } from "./message-content.js";
import { retireMessageAttachments } from "./attachment-service.js";
import { DirectConversation } from "./models/direct-conversation.model.js";
import { DirectMessage, type DirectMessageRecord } from "./models/direct-message.model.js";
import type { ChangeKind } from "./models/conversation-change.model.js";

type Access = Awaited<ReturnType<DirectService["authorize"]>>;
type Change = { kind: ChangeKind; id: string; revision?: number };
const permissionDenied = () => new ApiError(403, "You cannot change this message.", [], "CHAT_MESSAGE_PERMISSION_DENIED");

class NoChange<T> {
  constructor(readonly value: T) {}
}

export async function commitMutation<T>(conversationId: string, authorize: () => Promise<Access>,
  apply: (session: ClientSession, access: Access) => Promise<{
    value: T;
    change?: Change;
    confirm?: (access: Access) => void | Promise<void>;
  }>) {
  await authorize();
  await prepareDirectWrites();
  try {
    return await chatTransaction(async (session) => {
      const access = await authorize();
      // Serialize mutations with sends on the same conversation. Aborting a no-op
      // rolls back this allocation, so repeated operations leave no cursor gaps.
      const changeSeq = await allocateChange(conversationId, session);
      const result = await apply(session, access);
      if (!result.change) throw new NoChange(result.value);
      await appendChange(conversationId, changeSeq, result.change.kind, result.change.id, session, result.change.revision);
      const current = await authorize();
      await result.confirm?.(current);
      return { value: result.value, changeSeq };
    });
  } catch (error) {
    if (error instanceof NoChange) return { value: error.value as T, changeSeq: undefined };
    throw error;
  }
}

async function updatePreview(conversationId: string, message: DirectMessageRecord, text: string, session: ClientSession) {
  await DirectConversation.updateOne({ _id: conversationId, lastSequence: message.sequence },
    { $set: { lastMessagePreview: text.slice(0, 160) } }, { session });
}

export function createMessageMutations(direct: DirectService) {
  return {
    async edit(userId: string, conversationId: string, messageId: string, input: { text: string; expectedRevision: number }) {
      const result = await commitMutation(conversationId, () => direct.authorizeWrite(userId, conversationId),
        async (session, access) => {
          const old = await findMessage(conversationId, messageId, session);
          if (String(old.senderId) !== userId) throw permissionDenied();
          if (old.deletedAt) throw messageUnavailable();
          if (!input.text && !old.attachments?.length) throw new ApiError(422, "Enter text or attach a file.", [], "INVALID_DIRECT_INPUT");
          if (old.revision !== input.expectedRevision) {
            throw new ApiError(409, "This message changed. Refresh it and try again.", [], "CHAT_REVISION_CONFLICT");
          }
          if (old.text === input.text) return { value: old };
          if (access.type === "GROUP") await enforceGroupAcademicPolicy(access.communityId, input.text);
          const row = await DirectMessage.findOneAndUpdate({ _id: messageId, conversationId, revision: old.revision, deletedAt: null },
            { $set: { text: input.text, editedAt: new Date(), sendFingerprint: old.sendFingerprint ?? sendFingerprint(old) }, $inc: { revision: 1 } },
            { new: true, session }).lean().exec();
          if (!row) throw directStorageUnavailable();
          await updatePreview(conversationId, old, messagePreview(input.text, Boolean(old.attachments?.length)), session);
          return {
            value: row, change: { kind: "MESSAGE_EDITED", id: messageId, revision: row.revision },
            confirm: async (current) => {
              if (current.type === "GROUP") await enforceGroupAcademicPolicy(current.communityId, input.text);
            }
          };
        });
      return { data: messageDto(result.value, userId), changeSeq: result.changeSeq };
    },

    async remove(userId: string, conversationId: string, messageId: string) {
      const result = await commitMutation(conversationId, () => direct.authorize(userId, conversationId),
        async (session, access) => {
          const old = await findMessage(conversationId, messageId, session);
          const confirm = (current: Access) => {
            const moderator = current.type === "GROUP" && current.groupAccess.permissions.canModerate;
            if (String(old.senderId) !== userId && !moderator) throw permissionDenied();
          };
          confirm(access);
          if (old.deletedAt) return { value: old };
          const row = await DirectMessage.findOneAndUpdate({ _id: messageId, conversationId, deletedAt: null },
            {
              $set: { text: "", deletedAt: new Date(), deletedBy: userId, sendFingerprint: old.sendFingerprint ?? sendFingerprint(old) },
              $inc: { revision: 1 }
            }, { new: true, session }).lean().exec();
          if (!row) throw directStorageUnavailable();
          if (old.attachments?.length) await retireMessageAttachments(conversationId, messageId, session);
          await updatePreview(conversationId, old, "This message was deleted.", session);
          return { value: row, change: { kind: "MESSAGE_DELETED", id: messageId, revision: row.revision }, confirm };
        });
      return { data: messageDto(result.value, userId), changeSeq: result.changeSeq };
    }
  };
}
