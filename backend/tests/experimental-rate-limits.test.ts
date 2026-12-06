import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoRateLimitStore } from "../src/modules/experimental-chat/rate-limits.js";

let mongo: MongoMemoryReplSet;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongo.getUri("experimental_rate_limit_fixture"), { autoIndex: false });
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe("shared experimental rate-limit counters", () => {
  it("atomically combines concurrent increments for one account across store instances", async () => {
    const first = new MongoRateLimitStore("concurrent-test", 60_000);
    const second = new MongoRateLimitStore("concurrent-test", 60_000);
    const totals = await Promise.all(Array.from({ length: 100 }, (_, index) =>
      (index % 2 ? first : second).increment("account-a")));
    expect(totals.map(({ totalHits }) => totalHits).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
    expect(await first.get("account-b")).toBeUndefined();
    expect((await second.increment("account-b")).totalHits).toBe(1);
  });

  it("starts a new fixed window after expiry and can reset only one account", async () => {
    const store = new MongoRateLimitStore("expiry-test", 35);
    expect((await store.increment("account-a")).totalHits).toBe(1);
    expect((await store.increment("account-a")).totalHits).toBe(2);
    expect((await store.increment("account-b")).totalHits).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await store.increment("account-a")).totalHits).toBe(1);
    await store.resetKey("account-a");
    expect(await store.get("account-a")).toBeUndefined();
    expect((await store.get("account-b"))?.totalHits).toBe(1);
  });

  it("fails closed when the shared database is unavailable", async () => {
    const store = new MongoRateLimitStore("outage-test", 60_000);
    await mongoose.disconnect();
    await expect(store.increment("account-a")).rejects.toThrow("Shared experimental rate-limit database is unavailable");
    await mongoose.connect(mongo.getUri("experimental_rate_limit_fixture"), { autoIndex: false });
  });
});
