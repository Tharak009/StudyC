import rateLimit, { type Store, type ClientRateLimitInfo } from "express-rate-limit";
import mongoose from "mongoose";
import { countChatEvent } from "./diagnostics.js";

const writeWindowMs = 60_000;
const writeLimit = 60;
const collectionName = "experimental_chat_rate_limits";
type Counter = { _id: string; totalHits: number; resetTime: Date };

/** Shared MongoDB windows. There is deliberately no process-local fallback. */
export class MongoRateLimitStore implements Store {
  readonly localKeys = false;
  // Express uses this only to distinguish separate limiter instances during validation;
  // the actual shared key is namespaced once in increment/resetKey below.
  readonly prefix: string;
  private initialized?: Promise<void>;
  private initializedDb?: NonNullable<typeof mongoose.connection.db>;

  constructor(private readonly bucket: string, private readonly windowMs: number) {
    this.prefix = `${bucket}:`;
  }

  private async collection() {
    const db = mongoose.connection.db;
    if (!db || mongoose.connection.readyState !== 1) throw new Error("Shared experimental rate-limit database is unavailable");
    if (this.initializedDb !== db) {
      this.initializedDb = db;
      this.initialized = db.collection(collectionName).createIndex({ resetTime: 1 }, {
        name: "rate_limit_expiry", expireAfterSeconds: 0
      }).then(() => undefined).catch((error: unknown) => { this.initialized = undefined; this.initializedDb = undefined; throw error; });
    }
    await this.initialized;
    return db.collection<Counter>(collectionName);
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const now = new Date();
    const expires = new Date(now.getTime() + this.windowMs);
    const rows = await this.collection();
    const row = await rows.findOneAndUpdate({ _id: `${this.bucket}:${key}` }, [
      { $set: {
        totalHits: { $cond: [{ $gt: ["$resetTime", now] }, { $add: [{ $ifNull: ["$totalHits", 0] }, 1] }, 1] },
        resetTime: { $cond: [{ $gt: ["$resetTime", now] }, "$resetTime", expires] }
      } }
    ], { upsert: true, returnDocument: "after", includeResultMetadata: false });
    if (!row) throw new Error("Shared experimental rate-limit counter update returned no document");
    return { totalHits: row.totalHits, resetTime: row.resetTime };
  }

  async decrement(key: string) {
    await (await this.collection()).updateOne({ _id: `${this.bucket}:${key}` }, [
      { $set: { totalHits: { $max: [0, { $subtract: ["$totalHits", 1] }] } } }
    ]);
  }

  async resetKey(key: string) {
    await (await this.collection()).deleteOne({ _id: `${this.bucket}:${key}` });
  }

  async resetAll() {
    await (await this.collection()).deleteMany({ _id: { $regex: `^${this.bucket}:` } });
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const row = await (await this.collection()).findOne({ _id: `${this.bucket}:${key}` });
    return row ? { totalHits: row.totalHits, resetTime: row.resetTime } : undefined;
  }
}

const writeStore = new MongoRateLimitStore("chat-write", writeWindowMs);
const readStore = new MongoRateLimitStore("chat-read", writeWindowMs);
const uploadStore = new MongoRateLimitStore("chat-upload", 15 * 60_000);
const downloadStore = new MongoRateLimitStore("chat-download", writeWindowMs);
const keyGenerator = (req: import("express").Request) => req.user!.id;

const standard = { standardHeaders: "draft-7" as const, legacyHeaders: false, keyGenerator };
export const experimentalWriteLimit = rateLimit({
  windowMs: writeWindowMs, limit: writeLimit, store: writeStore, ...standard,
  handler: (_req, res) => {
    countChatEvent("rateLimited");
    res.status(429).json({ success: false, message: "Too many messaging requests", code: "RATE_LIMITED" });
  }
});

export async function consumeExperimentalSocketWrite(userId: string) {
  const allowed = (await writeStore.increment(userId)).totalHits <= writeLimit;
  if (!allowed) countChatEvent("rateLimited");
  return allowed;
}

export const experimentalReadLimit = rateLimit({
  windowMs: writeWindowMs, limit: 150, store: readStore, ...standard,
  handler: (_req, res) => {
    countChatEvent("rateLimited");
    res.status(429).json({ success: false, message: "Too many conversation requests", code: "RATE_LIMITED" });
  }
});

export const experimentalUploadLimit = rateLimit({
  windowMs: 15 * 60_000, limit: 16, store: uploadStore, ...standard,
  handler: (_req, res) => {
    countChatEvent("rateLimited");
    res.status(429).json({ success: false, code: "RATE_LIMITED", message: "Too many upload attempts." });
  }
});

export const experimentalDownloadLimit = rateLimit({
  windowMs: writeWindowMs, limit: 45, store: downloadStore, ...standard,
  handler: (_req, res) => {
    countChatEvent("rateLimited");
    res.status(429).json({ success: false, code: "RATE_LIMITED", message: "Too many file requests." });
  }
});

export async function resetExperimentalRateLimits(userId: string) {
  await Promise.all([writeStore, readStore, uploadStore, downloadStore].map((store) => store.resetKey(userId)));
}
