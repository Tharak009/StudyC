import mongoose, { type ClientSession } from "mongoose";
import { ApiError } from "../../utils/api-error.js";
import { ConversationChange, type ChangeKind } from "./models/conversation-change.model.js";
import { DirectConversation } from "./models/direct-conversation.model.js";
import { directStorageUnavailable } from "./direct-storage.js";
import { countChatEvent } from "./diagnostics.js";

const transactionOptions = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" }
} as const;

export function chatTransaction<T>(work: (session: ClientSession) => Promise<T>) {
  let attempts = 0;
  return mongoose.connection.transaction((session) => {
    if (attempts++ > 0) countChatEvent("transactionRetry");
    return work(session);
  }, transactionOptions);
}

export async function allocateChange(conversationId: string, session: ClientSession) {
  const row = await DirectConversation.findOneAndUpdate({
    _id: conversationId,
    $or: [{ lastChangeSeq: { $exists: false } }, { lastChangeSeq: { $lt: Number.MAX_SAFE_INTEGER } }]
  }, { $inc: { lastChangeSeq: 1 } }, { session, new: true }).select("lastChangeSeq").lean().exec();
  if (!row?.lastChangeSeq) throw directStorageUnavailable();
  return row.lastChangeSeq;
}

export async function appendChange(conversationId: string, changeSeq: number, kind: ChangeKind, entityId: string,
  session: ClientSession, revision?: number) {
  await ConversationChange.create([{ conversationId, changeSeq, kind, entityId, revision }], { session });
}

export function mutationCursor(conversationId: string, seq: number) {
  return `mut.${conversationId}.${seq}`;
}

export function readMutationCursor(cursor: string, conversationId: string, latest: number) {
  const match = /^mut\.([a-f0-9]{24})\.(\d{1,16})$/.exec(cursor);
  const seq = Number(match?.[2]);
  if (!match || match[1] !== conversationId || !Number.isSafeInteger(seq) || seq > latest) {
    throw resyncRequired();
  }
  return seq;
}

function resyncRequired() {
  return new ApiError(409, "Reload conversation history to resume synchronization.", [], "CHAT_RESYNC_REQUIRED");
}

export async function readChangePage(conversationId: string, cursor: string, latest: number, limit: number) {
  const after = readMutationCursor(cursor, conversationId, latest);
  if (after === latest) return { events: [], syncCursor: mutationCursor(conversationId, after), hasMore: false };
  const rows = await ConversationChange.find({ conversationId, changeSeq: { $gt: after, $lte: latest } })
    .readConcern("majority").sort({ changeSeq: 1 }).limit(limit + 1).lean().exec();
  if (rows.some((row, i) => row.changeSeq !== after + i + 1) || (rows.length <= limit && after + rows.length !== latest)) {
    throw resyncRequired();
  }
  const page = rows.slice(0, limit);
  return {
    events: page.map((row) => ({ sequence: row.changeSeq, kind: row.kind, entityId: String(row.entityId), revision: row.revision })),
    syncCursor: mutationCursor(conversationId, page.at(-1)?.changeSeq ?? after),
    hasMore: rows.length > limit
  };
}
