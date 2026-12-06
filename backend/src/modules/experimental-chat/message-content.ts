import { createHash } from "node:crypto";
import type { ClientSession } from "mongoose";
import { ApiError } from "../../utils/api-error.js";
import { DirectMessage, type DirectMessageRecord } from "./models/direct-message.model.js";
import { attachmentDto } from "./models/attachment.model.js";

export function messageDto(message: DirectMessageRecord, viewerId: string, sender?: { id: string; name: string; avatar?: string }) {
  const senderId = String(message.senderId);
  return {
    id: String(message._id),
    conversationId: String(message.conversationId),
    senderId,
    ...(senderId === viewerId && { clientMessageId: message.clientMessageId }),
    ...(sender && { sender }),
    text: message.deletedAt ? "" : message.text,
    attachments: message.deletedAt ? [] : (message.attachments ?? []).map(attachmentDto),
    ...(message.replyToMessageId && { replyToMessageId: String(message.replyToMessageId) }),
    ...(message.threadRootId && { threadRootId: String(message.threadRootId) }),
    threadReplyCount: message.threadReplyCount ?? 0,
    ...(message.editedAt && { editedAt: message.editedAt.toISOString() }),
    ...(message.deletedAt && { deletedAt: message.deletedAt.toISOString() }),
    sequence: message.sequence,
    revision: message.revision,
    createdAt: message.createdAt.toISOString()
  };
}

export function sendFingerprint(input: { text: string; replyToMessageId?: unknown; threadRootId?: unknown; attachmentIds?: string[] }) {
  const payload = [
    input.text, String(input.replyToMessageId ?? ""), String(input.threadRootId ?? "")
  ];
  if (input.attachmentIds?.length) payload.push(...input.attachmentIds);
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function messagePreview(text: string, hasAttachments: boolean) {
  return text.slice(0, 160) || (hasAttachments ? "Attachment" : "");
}

export const messageUnavailable = () => new ApiError(404, "Message is unavailable.", [], "CHAT_MESSAGE_UNAVAILABLE");

export async function findMessage(conversationId: string, id: string, session?: ClientSession) {
  const query = DirectMessage.findOne({ _id: id, conversationId }).select("+sendFingerprint");
  if (session) query.session(session);
  else query.readConcern("majority");
  const message = await query.lean().exec();
  if (!message) throw messageUnavailable();
  return message;
}

export async function validateReply(conversationId: string,
  input: { replyToMessageId?: string; threadRootId?: string }, session: ClientSession) {
  const { replyToMessageId, threadRootId } = input;
  const root = threadRootId ? await findMessage(conversationId, threadRootId, session) : undefined;
  if (root?.threadRootId) throw messageUnavailable();
  if (replyToMessageId) {
    const parent = await findMessage(conversationId, replyToMessageId, session);
    if (parent.threadRootId && String(parent.threadRootId) !== threadRootId) throw messageUnavailable();
    if (threadRootId && replyToMessageId !== threadRootId && String(parent.threadRootId) !== threadRootId) throw messageUnavailable();
  }
  // Deleted parents keep their identity. Previews are read from the current tombstone.
  return root;
}

export async function replyPreview(rows: DirectMessageRecord[], conversationId: string) {
  const ids = [...new Set(rows.flatMap((row) => row.replyToMessageId && !row.deletedAt ? [String(row.replyToMessageId)] : []))];
  const parents = ids.length ? await DirectMessage.find({ conversationId, _id: { $in: ids } })
    .select("text deletedAt revision").readConcern("majority").lean().exec() : [];
  return new Map(parents.map((parent) => [String(parent._id), {
    id: String(parent._id), text: parent.deletedAt ? "" : parent.text.slice(0, 140),
    deleted: Boolean(parent.deletedAt), revision: parent.revision
  }]));
}
