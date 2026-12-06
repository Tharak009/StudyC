import { Types } from "mongoose";
import { USER_STATUS } from "../../constants/user-status.js";
import { ROLES } from "../../constants/roles.js";
import { Block } from "../../models/block.model.js";
import { User } from "../../models/user.model.js";
import { ApiError } from "../../utils/api-error.js";
import { createExperimentalAccess, experimentalAccessDenied } from "./access.js";
import { directMessageInput, invalidDirectInput, messageCursor, parseMessageCursor, type DirectMessageInput, type DirectPage } from "./direct-contracts.js";
import { directStorageUnavailable, directWritesSupported, prepareDirectWrites } from "./direct-storage.js";
import { canUseExperimentalChat, configuredExperimentalAccountIds, isAccountId } from "./gate.js";
import { enforceGroupAcademicPolicy } from "./group-policy.js";
import { DirectConversation, type DirectConversationRecord } from "./models/direct-conversation.model.js";
import { DirectMessage, type DirectMessageRecord } from "./models/direct-message.model.js";
import { allocateChange, appendChange, chatTransaction, mutationCursor, readChangePage } from "./change-feed.js";
import { countChatEvent } from "./diagnostics.js";
import { findMessage, messageDto, messagePreview, messageUnavailable, replyPreview, sendFingerprint, validateReply } from "./message-content.js";
import { claimAttachments } from "./attachment-service.js";
import { reactionSummaries, readPositions } from "./message-engagement.js";

function duplicateKey(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

export async function directOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    countChatEvent("storageError");
    throw directStorageUnavailable();
  }
}


function replay(message: DirectMessageRecord, input: DirectMessageInput, viewerId: string) {
  if ((message.sendFingerprint ?? sendFingerprint(message)) !== sendFingerprint(input)) {
    throw new ApiError(409, "That message retry key already belongs to different content", [], "IDEMPOTENCY_CONFLICT");
  }
  return { message: messageDto(message, viewerId), created: false as const };
}

function listCursor(viewerId: string, conversation: DirectConversationRecord) {
  return `${viewerId}.${conversation.lastActivityAt.getTime()}.${conversation._id}`;
}

function listBoundary(cursor: string | undefined, viewerId: string) {
  if (!cursor) return {};
  const match = /^([a-f0-9]{24})\.(\d{1,15})\.([a-f0-9]{24})$/.exec(cursor);
  if (!match || match[1] !== viewerId || !match[3]) throw invalidDirectInput();
  const at = new Date(Number(match[2]));
  return { $or: [{ lastActivityAt: { $lt: at } }, { lastActivityAt: at, _id: { $lt: new Types.ObjectId(match[3]) } }] };
}

type PeerProfile = { _id: Types.ObjectId; fullName: string; profilePicture?: string };

function profile(peer: PeerProfile) {
  const avatar = peer.profilePicture;
  return {
    id: String(peer._id),
    name: peer.fullName,
    avatar: avatar && (/^https?:\/\//i.test(avatar) || /^\/(?!\/)/.test(avatar)) ? avatar : undefined
  };
}

async function blockedPeers(userId: string, peerIds: string[]) {
  const blocks = await Block.find({ $or: [
    { blocker: userId, blocked: { $in: peerIds } },
    { blocked: userId, blocker: { $in: peerIds } }
  ] }).select("blocker blocked").readConcern("majority").lean().exec();
  return new Set(blocks.map((row) => String(row.blocker) === userId ? String(row.blocked) : String(row.blocker)));
}

function summary(conversation: DirectConversationRecord, peer: PeerProfile) {
  return {
    id: String(conversation._id),
    peer: profile(peer),
    lastActivityAt: conversation.lastActivityAt.toISOString(),
    lastSequence: conversation.lastSequence,
    preview: conversation.lastMessagePreview
  };
}

export function createDirectService(isEligible = canUseExperimentalChat) {
  const { requireDirectPair, requireGroupAccess } = createExperimentalAccess(undefined, isEligible);
  const cohort = isEligible === canUseExperimentalChat ? configuredExperimentalAccountIds() : undefined;

  async function authorize(userId: string, conversationId: string) {
    if (!isEligible(userId) || !isAccountId(userId) || !isAccountId(conversationId)) throw experimentalAccessDenied();
    const conversation = await DirectConversation.findById(conversationId).readConcern("majority").lean().exec();
    if (conversation?.type === "GROUP" && conversation.communityId && conversation.groupId) {
      const communityId = String(conversation.communityId);
      const groupId = String(conversation.groupId);
      const groupAccess = await requireGroupAccess(userId, communityId, groupId);
      return { type: "GROUP" as const, conversation, communityId, groupId, groupAccess };
    }
    if (conversation?.type !== "DIRECT") throw experimentalAccessDenied();
    const participants = conversation.participantIds.map(String);
    const peerId = participants.find((id) => id !== userId);
    if (participants.length !== 2 || !participants.includes(userId) || !peerId) throw experimentalAccessDenied();
    await requireDirectPair(userId, peerId);
    return { type: "DIRECT" as const, conversation, peerId };
  }

  async function authorizeWrite(userId: string, conversationId: string) {
    const access = await authorize(userId, conversationId);
    if (access.type === "GROUP" && !access.groupAccess.permissions.canPost) {
      throw new ApiError(403, "Your group membership is read-only.", [], "GROUP_READ_ONLY");
    }
    return access;
  }

  async function toMessages(rows: DirectMessageRecord[], userId: string, type: DirectConversationRecord["type"]) {
    if (!rows.length) return [];
    const conversationId = String(rows[0]!.conversationId);
    const ids = [...new Set(rows.map((row) => String(row.senderId)))];
    const [users, previews, reactions] = await Promise.all([
      type === "GROUP" ? User.find({ _id: { $in: ids } }).select("fullName profilePicture").lean().exec() : [],
      replyPreview(rows, conversationId),
      reactionSummaries(conversationId, rows.filter((row) => !row.deletedAt).map((row) => row._id), userId)
    ]);
    const profiles = new Map(users.map((user) => [String(user._id), profile(user)]));
    return rows.map((row) => {
      const id = String(row.senderId);
      const sender = type === "GROUP" ? profiles.get(id) ?? { id, name: "Former member", avatar: undefined } : undefined;
      return { ...messageDto(row, userId, sender), replyPreview: previews.get(String(row.replyToMessageId)),
        reactions: reactions.get(String(row._id)) ?? [] };
    });
  }

  function groupSummary(conversation: DirectConversationRecord, groupAccess: Awaited<ReturnType<typeof requireGroupAccess>>, writesAvailable: boolean) {
    return { id: String(conversation._id), type: "GROUP" as const, communityId: String(conversation.communityId),
      groupId: String(conversation.groupId), lastSequence: conversation.lastSequence,
      lastActivityAt: conversation.lastActivityAt.toISOString(), ...groupAccess, writesAvailable };
  }

  async function withPeer(conversation: DirectConversationRecord, peerId: string) {
    const peer = await User.findOne({ _id: peerId, status: USER_STATUS.ACTIVE })
      .select("fullName profilePicture").lean().exec();
    if (!peer) throw experimentalAccessDenied();
    return summary(conversation, peer);
  }

  return {
    async discoverStudents(userId: string, name: string) {
      if (!isEligible(userId) || !await User.exists({ _id: userId, status: USER_STATUS.ACTIVE }).readConcern("majority")) {
        throw experimentalAccessDenied();
      }
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const candidates = await User.find({
        _id: { $ne: userId, ...(cohort && { $in: cohort }) }, status: USER_STATUS.ACTIVE, role: ROLES.STUDENT,
        fullName: { $regex: escaped, $options: "i" }
      }).select("fullName profilePicture department academicYear")
        .sort({ fullName: 1, _id: 1 }).limit(100).maxTimeMS(1000).readConcern("majority").lean().exec();
      const eligible = candidates.filter((peer) => isEligible(String(peer._id)));
      const blocked = await blockedPeers(userId, eligible.map((peer) => String(peer._id)));
      if (!isEligible(userId) || !await User.exists({ _id: userId, status: USER_STATUS.ACTIVE }).readConcern("majority")) {
        throw experimentalAccessDenied();
      }
      return eligible.filter((peer) => isEligible(String(peer._id)) && !blocked.has(String(peer._id))).slice(0, 20)
        .map((peer) => ({ ...profile(peer), department: peer.department, academicYear: peer.academicYear }));
    },
    authorize,
    authorizeWrite,

    async hintAudience(conversationId: string) {
      const conversation = await DirectConversation.findById(conversationId)
        .select("type participantIds").readConcern("majority").lean().exec();
      if (conversation?.type === "GROUP") return { type: "GROUP" as const };
      if (conversation?.type === "DIRECT") return { type: "DIRECT" as const, ids: conversation.participantIds.map(String) };
    },

    async openGroup(userId: string, communityId: string, groupId: string) {
      const groupAccess = await requireGroupAccess(userId, communityId, groupId);
      const find = () => DirectConversation.findOne({ type: "GROUP", groupId }).readConcern("majority").lean().exec();
      const existing = await find();
      if (existing) {
        if (String(existing.communityId) !== communityId) throw experimentalAccessDenied();
        return groupSummary(existing, groupAccess, await directWritesSupported());
      }
      await prepareDirectWrites();
      try {
        return await chatTransaction(async (session) => {
          await requireGroupAccess(userId, communityId, groupId);
          const created = await new DirectConversation({
            type: "GROUP", communityId, groupId, lastActivityAt: new Date()
          }).save({ session });
          return groupSummary(created, await requireGroupAccess(userId, communityId, groupId), true);
        });
      } catch (error) {
        if (!duplicateKey(error)) throw error;
        const winner = await find();
        if (!winner || String(winner.communityId) !== communityId) throw experimentalAccessDenied();
        return groupSummary(winner, await requireGroupAccess(userId, communityId, groupId), true);
      }
    },

    async createOrGet(userId: string, peerId: string) {
      if (userId === peerId) throw invalidDirectInput();
      await requireDirectPair(userId, peerId);
      const participantIds = [userId, peerId].sort();
      const pairKey = participantIds.join(":");
      const find = () => DirectConversation.findOne({ type: "DIRECT", pairKey }).readConcern("majority").lean().exec();
      const previous = await find();
      if (previous) return withPeer(previous, peerId);

      await prepareDirectWrites();
      try {
        const conversation = await chatTransaction(async (session) => {
          await requireDirectPair(userId, peerId);
          const created = await new DirectConversation({
            type: "DIRECT", participantIds, pairKey, lastActivityAt: new Date()
          }).save({ session });
          await requireDirectPair(userId, peerId);
          return created;
        });
        return withPeer(conversation, peerId);
      } catch (error) {
        if (!duplicateKey(error)) throw error;
        await requireDirectPair(userId, peerId);
        const existing = await find();
        if (!existing) throw error;
        return withPeer(existing, peerId);
      }
    },

    async list(userId: string, { cursor, limit = 25 }: DirectPage) {
      if (!isEligible(userId)) throw experimentalAccessDenied();
      const boundary = listBoundary(cursor, userId);
      const [account, rows, writesAvailable] = await Promise.all([
        User.exists({ _id: userId, status: USER_STATUS.ACTIVE }),
        DirectConversation.find({ type: "DIRECT", participantIds: userId, ...boundary })
          .readConcern("majority").sort({ lastActivityAt: -1, _id: -1 }).limit(limit + 1).lean().exec(),
        directWritesSupported()
      ]);
      if (!account) throw experimentalAccessDenied();
      const page = rows.slice(0, limit);
      const peerIds = page.flatMap((row) => row.participantIds.map(String).filter((id) => id !== userId && isEligible(id)));
      const [peers, blocked] = await Promise.all([
        User.find({ _id: { $in: peerIds }, status: USER_STATUS.ACTIVE }).select("fullName profilePicture").lean().exec(),
        blockedPeers(userId, peerIds)
      ]);
      const profiles = new Map(peers.map((peer) => [String(peer._id), peer]));
      const items = page.flatMap((row) => {
        const peerId = row.participantIds.map(String).find((id) => id !== userId);
        const peer = peerId && !blocked.has(peerId) && profiles.get(peerId);
        return peer ? [summary(row, peer)] : [];
      });
      const last = page.at(-1);
      return { items, nextCursor: last && rows.length > limit ? listCursor(userId, last) : null, writesAvailable };
    },

    async get(userId: string, conversationId: string) {
      const access = await authorize(userId, conversationId);
      return access.type === "DIRECT" ? withPeer(access.conversation, access.peerId)
        : groupSummary(access.conversation, access.groupAccess, await directWritesSupported());
    },

    async history(userId: string, conversationId: string, { cursor, limit = 25 }: DirectPage) {
      const before = cursor ? parseMessageCursor(cursor, conversationId, "before") : undefined;
      const access = await authorize(userId, conversationId);
      const { conversation } = access;
      const rows = await DirectMessage.find({
        conversationId,
        threadRootId: null,
        sequence: { $lte: conversation.lastSequence, ...(before !== undefined && { $lt: before }) }
      }).readConcern("majority").sort({ sequence: -1 }).limit(limit + 1).lean().exec();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: await toMessages(page.reverse(), userId, conversation.type),
        nextCursor: rows.length > limit && last ? messageCursor(conversationId, last.sequence, "before") : null,
        syncCursor: messageCursor(conversationId, conversation.lastSequence, "after"),
        mutationCursor: mutationCursor(conversationId, conversation.lastChangeSeq ?? 0),
        readState: await readPositions(conversationId, userId, access.type === "DIRECT" ? access.peerId : undefined)
      };
    },

    async thread(userId: string, conversationId: string, rootId: string, { cursor, limit = 25 }: DirectPage) {
      const { conversation } = await authorize(userId, conversationId);
      const root = await findMessage(conversationId, rootId);
      if (root.threadRootId) throw messageUnavailable();
      const before = cursor ? parseMessageCursor(cursor, rootId, "before") : undefined;
      const rows = await DirectMessage.find({
        conversationId, threadRootId: rootId,
        sequence: { $lte: conversation.lastSequence, ...(before !== undefined && { $lt: before }) }
      }).readConcern("majority").sort({ sequence: -1 }).limit(limit + 1).lean().exec();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const [rootDto, ...items] = await toMessages([root, ...page.reverse()], userId, conversation.type);
      return { root: rootDto, items, lastSequence: conversation.lastSequence,
        nextCursor: rows.length > limit && last ? messageCursor(rootId, last.sequence, "before") : null };
    },

    async readMessage(userId: string, conversationId: string, id: string) {
      const { type } = await authorize(userId, conversationId);
      const [message] = await toMessages([await findMessage(conversationId, id)], userId, type);
      return message;
    },

    async changes(userId: string, conversationId: string, { cursor, limit = 50 }: DirectPage) {
      const access = await authorize(userId, conversationId);
      const { conversation } = access;
      if (cursor?.startsWith("mut.")) {
        const page = await readChangePage(conversationId, cursor, conversation.lastChangeSeq ?? 0, limit);
        const events = page.events.filter((event) => event.kind !== "READ_STATE_UPDATED" || event.entityId === userId || access.type === "DIRECT");
        const ids = [...new Set(events.filter((event) => event.kind !== "READ_STATE_UPDATED").map((event) => event.entityId))];
        const rows = ids.length
          ? await DirectMessage.find({ conversationId, _id: { $in: ids } }).readConcern("majority").lean().exec()
          : [];
        return { ...page, events, items: await toMessages(rows.sort((a, b) => a.sequence - b.sequence), userId, conversation.type),
          readState: await readPositions(conversationId, userId, access.type === "DIRECT" ? access.peerId : undefined) };
      }
      const after = cursor ? parseMessageCursor(cursor, conversationId, "after") : 0;
      if (after > conversation.lastSequence) throw invalidDirectInput();
      const rows = await DirectMessage.find({
        conversationId, sequence: { $gt: after, $lte: conversation.lastSequence }
      }).readConcern("majority").sort({ sequence: 1 }).limit(limit + 1).lean().exec();
      const page = rows.slice(0, limit);
      return {
        items: await toMessages(page.filter((row) => !row.threadRootId), userId, conversation.type),
        syncCursor: messageCursor(conversationId, page.at(-1)?.sequence ?? after, "after"),
        hasMore: rows.length > limit
      };
    },

    async send(userId: string, conversationId: string, input: DirectMessageInput, checkSession?: () => Promise<boolean>) {
      const parsed = directMessageInput.safeParse(input);
      if (!parsed.success) throw invalidDirectInput();
      input = parsed.data;
      await authorizeWrite(userId, conversationId);
      const idempotency = { conversationId, senderId: userId, clientMessageId: input.clientMessageId };
      const existing = await DirectMessage.findOne(idempotency).select("+sendFingerprint").readConcern("majority").lean().exec();
      if (existing) return replay(existing, input, userId);
      await prepareDirectWrites();

      try {
        return await chatTransaction(async (session) => {
          const access = await authorizeWrite(userId, conversationId);
          const previous = await DirectMessage.findOne(idempotency).select("+sendFingerprint").session(session).lean().exec();
          if (previous) return replay(previous, input, userId);
          const root = await validateReply(conversationId, input, session);
          if (access.type === "GROUP") await enforceGroupAcademicPolicy(access.communityId, input.text);
          const at = new Date();
          const conversation = await DirectConversation.findOneAndUpdate(
            { _id: conversationId, type: access.type, lastSequence: { $lt: Number.MAX_SAFE_INTEGER },
              ...(access.type === "DIRECT" ? { participantIds: userId } : { communityId: access.communityId, groupId: access.groupId }) },
            { $inc: { lastSequence: 1 }, $max: { lastActivityAt: at },
              $set: { lastMessagePreview: messagePreview(input.text, Boolean(input.attachmentIds?.length)) } },
            { new: true, session }
          ).lean().exec();
          if (!conversation) throw directStorageUnavailable();
          const messageId = new Types.ObjectId();
          const attachments = input.attachmentIds?.length
            ? await claimAttachments(input.attachmentIds, conversationId, userId, messageId, session) : undefined;
          const [message] = await DirectMessage.create([{
            _id: messageId, ...idempotency, text: input.text, sequence: conversation.lastSequence, createdAt: at, attachments,
            sendFingerprint: sendFingerprint(input), replyToMessageId: input.replyToMessageId, threadRootId: input.threadRootId
          }], { session });
          if (!message) throw directStorageUnavailable();
          let changeSeq = await allocateChange(conversationId, session);
          await appendChange(conversationId, changeSeq, "MESSAGE_CREATED", message.id, session, 1);
          if (root) {
            await DirectMessage.updateOne({ _id: root._id, conversationId }, { $inc: { threadReplyCount: 1, revision: 1 } }, { session });
            changeSeq = await allocateChange(conversationId, session);
            await appendChange(conversationId, changeSeq, "THREAD_UPDATED", String(root._id), session, root.revision + 1);
          }
          // These checks intentionally read current state outside the transaction snapshot.
          const current = await authorizeWrite(userId, conversationId);
          if (current.type === "GROUP") await enforceGroupAcademicPolicy(current.communityId, input.text);
          if (checkSession && !(await checkSession())) throw experimentalAccessDenied();
          return { message: messageDto(message, userId), created: true as const, changeSeq };
        });
      } catch (error) {
        if (!duplicateKey(error)) throw error;
        await authorizeWrite(userId, conversationId);
        const winner = await DirectMessage.findOne(idempotency).select("+sendFingerprint").readConcern("majority").lean().exec();
        if (!winner) throw error;
        return replay(winner, input, userId);
      }
    }
  };
}

export type DirectService = ReturnType<typeof createDirectService>;
