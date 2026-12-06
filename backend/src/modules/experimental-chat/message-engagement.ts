import { Types } from "mongoose";
import { ApiError } from "../../utils/api-error.js";
import type { DirectService } from "./direct-service.js";
import { commitMutation } from "./message-mutations.js";
import { findMessage, messageUnavailable } from "./message-content.js";
import { ConversationRead } from "./models/conversation-read.model.js";
import { DirectMessage } from "./models/direct-message.model.js";
import { MessageReaction, supportedReactions } from "./models/message-reaction.model.js";

export async function reactionSummaries(conversationId: string, ids: Types.ObjectId[], viewerId: string) {
  if (!ids.length) return new Map<string, { emoji: string; count: number; mine: boolean }[]>();
  const rows = await MessageReaction.aggregate<{ _id: { message: Types.ObjectId; emoji: string }; count: number; mine: number }>([
    { $match: { conversationId: new Types.ObjectId(conversationId), messageId: { $in: ids } } },
    { $group: {
      _id: { message: "$messageId", emoji: "$emoji" },
      count: { $sum: 1 },
      mine: { $max: { $cond: [{ $eq: ["$userId", new Types.ObjectId(viewerId)] }, 1, 0] } }
    } },
    { $sort: { "_id.emoji": 1 } }
  ]).readConcern("majority").exec();
  const summaries = new Map<string, { emoji: string; count: number; mine: boolean }[]>();
  for (const row of rows) {
    const id = String(row._id.message);
    const entries = summaries.get(id) ?? [];
    entries.push({ emoji: row._id.emoji, count: row.count, mine: Boolean(row.mine) });
    summaries.set(id, entries);
  }
  return summaries;
}

export async function readPositions(conversationId: string, viewerId: string, peerId?: string) {
  const rows = await ConversationRead.find({ conversationId, userId: { $in: peerId ? [viewerId, peerId] : [viewerId] } })
    .select("userId lastReadSequence").readConcern("majority").lean().exec();
  const position = (id: string) => rows.find((row) => String(row.userId) === id)?.lastReadSequence ?? 0;
  return { own: position(viewerId), ...(peerId && { peer: position(peerId) }) };
}

export function createMessageEngagement(direct: DirectService) {
  return {
    react(userId: string, conversationId: string, messageId: string, emoji: typeof supportedReactions[number], active: boolean) {
      return commitMutation(conversationId, () => direct.authorizeWrite(userId, conversationId), async (session) => {
        const message = await findMessage(conversationId, messageId, session);
        if (message.deletedAt) throw messageUnavailable();
        const key = { conversationId, messageId, userId, emoji };
        const existing = await MessageReaction.exists(key).session(session);
        const value = { active };
        if (Boolean(existing) === active) return { value };
        if (active) await MessageReaction.create([key], { session });
        else await MessageReaction.deleteOne(key, { session });
        await DirectMessage.updateOne({ _id: messageId, conversationId }, { $inc: { revision: 1 } }, { session });
        return { value, change: { kind: active ? "REACTION_ADDED" : "REACTION_REMOVED", id: messageId, revision: message.revision + 1 } };
      });
    },

    markRead(userId: string, conversationId: string, messageId: string) {
      return commitMutation(conversationId, () => direct.authorize(userId, conversationId), async (session, access) => {
        const message = await findMessage(conversationId, messageId, session);
        if (message.deletedAt || message.threadRootId || message.sequence > access.conversation.lastSequence) {
          throw new ApiError(422, "Invalid read position.", [], "CHAT_INVALID_READ_POSITION");
        }
        const key = { conversationId, userId };
        const previous = await ConversationRead.findOne(key).session(session).lean().exec();
        const previousSequence = previous?.lastReadSequence ?? 0;
        const value = { lastReadSequence: Math.max(previousSequence, message.sequence), notifyPeer: access.type === "DIRECT" };
        if (previousSequence >= message.sequence) return { value };
        await ConversationRead.updateOne(key, { $set: { lastReadSequence: value.lastReadSequence } }, { session, upsert: true });
        return { value, change: { kind: "READ_STATE_UPDATED", id: userId } };
      });
    }
  };
}
