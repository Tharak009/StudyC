import mongoose from "mongoose";
import { ApiError } from "../../utils/api-error.js";
import { DirectConversation } from "./models/direct-conversation.model.js";
import { DirectMessage } from "./models/direct-message.model.js";
import { ConversationChange } from "./models/conversation-change.model.js";
import { MessageReaction } from "./models/message-reaction.model.js";
import { ConversationRead } from "./models/conversation-read.model.js";
import { ChatAttachment } from "./models/attachment.model.js";
import { countChatEvent } from "./diagnostics.js";

type Database = NonNullable<typeof mongoose.connection.db>;
let topology: { db: Database; expiresAt: number; supported: Promise<boolean | undefined> } | undefined;

export function directStorageUnavailable() {
  return new ApiError(503, "Direct messaging storage is unavailable", [], "DIRECT_STORAGE_UNAVAILABLE");
}

export function transactionsRequired() {
  return new ApiError(503, "Direct messaging writes require a transaction-capable MongoDB deployment", [], "DIRECT_TRANSACTIONS_REQUIRED");
}

export async function directWritesSupported() {
  return (await transactionSupport()) === true;
}

async function transactionSupport() {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) return undefined;
  if (topology?.db === db && topology.expiresAt > performance.now()) return topology.supported;
  const supported = checkTopology(db);
  const probe = { db, expiresAt: Infinity, supported };
  topology = probe;
  void supported.then((result) => {
    probe.expiresAt = performance.now() + (result ? 5_000 : 1_000);
  });
  return supported;
}

async function checkTopology(db: Database) {
  try {
    const hello = await db.admin().command({ hello: 1 }, { timeoutMS: 2_000 });
    if (typeof hello.logicalSessionTimeoutMinutes !== "number") return false;
    return hello.msg === "isdbgrid" ? hello.maxWireVersion >= 8 : Boolean(hello.setName) && hello.maxWireVersion >= 7;
  } catch {
    countChatEvent("storageError");
    return undefined;
  }
}

let initialized: { db: NonNullable<typeof mongoose.connection.db>; ready: Promise<void> } | undefined;

export async function prepareDirectWrites() {
  const db = mongoose.connection.db;
  const supported = await transactionSupport();
  if (!db || supported === undefined || mongoose.connection.db !== db || mongoose.connection.readyState !== 1) {
    throw directStorageUnavailable();
  }
  if (!supported) throw transactionsRequired();
  if (initialized?.db !== db) {
    const ready = Promise.all([
      DirectConversation.createIndexes(), DirectMessage.createIndexes(), ConversationChange.createIndexes(),
      MessageReaction.createIndexes(), ConversationRead.createIndexes(), ChatAttachment.createIndexes()
    ]).then(() => {});
    initialized = { db, ready };
    void ready.catch(() => {
      if (initialized?.ready === ready) initialized = undefined;
    });
  }
  await initialized.ready;
}
