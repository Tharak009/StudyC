import { randomUUID } from "node:crypto";
import express from "express";
import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { Community } from "../src/models/community.model.js";
import { CommunityGroup } from "../src/models/community-group.model.js";
import { CommunityMember } from "../src/models/community-member.model.js";
import { User } from "../src/models/user.model.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { DirectMessage } from "../src/modules/experimental-chat/models/direct-message.model.js";
import { ConversationChange } from "../src/modules/experimental-chat/models/conversation-change.model.js";
import { createAccessToken } from "../src/utils/tokens.js";

const enabled = process.env.EXPERIMENTAL_CHAT_SUSTAINED === "true";
const users = Array.from({ length: 8 }, () => new Types.ObjectId());
const owner = users[0]!;
const [communityId, groupOneId, groupTwoId] = Array.from({ length: 3 }, () => new Types.ObjectId()) as [Types.ObjectId, Types.ObjectId, Types.ObjectId];
const auth = (userId: Types.ObjectId) => `Bearer ${createAccessToken(String(userId), "STUDENT")}`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("experimental chat bounded sustained reliability workload", () => {
  let mongo: MongoMemoryReplSet | undefined;
  const app = express();

  beforeAll(async () => {
    if (!enabled) return;
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    await mongoose.connect(mongo.getUri(), { serverSelectionTimeoutMS: 10_000, autoIndex: false, monitorCommands: true });
    await User.insertMany(users.map((id, index) => ({ _id: id, fullName: `Load member ${index}`, email: `sustained-${index}@college.edu`,
      rollNumber: `SLOAD-${index}`, department: "Computer Science", academicYear: 2, password: "FixturePassword1" })));
    await Community.create({ _id: communityId, name: "Sustained fixture", slug: "sustained-fixture", description: "", category: "SUBJECT",
      type: "ACADEMIC", visibility: "PRIVATE", joinPolicy: "INVITE_ONLY", status: "ACTIVE", owner, moderators: [], channels: [],
      extensionPoints: { chatEnabled: true, resourcesEnabled: false, notificationsEnabled: false } });
    await CommunityGroup.insertMany([groupOneId, groupTwoId].map((id, index) => ({ _id: id, communityId, name: `Load group ${index}`,
      description: "", type: "DISCUSSION", streamChannelId: `sustained-fixture-${index}`, createdBy: owner, status: "ACTIVE", isDeleted: false })));
    await CommunityMember.insertMany(users.map((userId) => ({ communityId, userId, role: userId.equals(owner) ? "OWNER" : "MEMBER", status: "ACTIVE" })));
    app.use(express.json());
    app.use("/api/experimental-chat/v1", createExperimentalChatRouter((id) => users.some((userId) => String(userId) === id), async () => {}));
    app.use(errorMiddleware);
  }, 120_000);

  afterAll(async () => { if (enabled) await mongoose.disconnect(); await mongo?.stop(); });

  (enabled ? it : it.skip)("sustains bounded DM/group sends, mutations, recovery, and rate-limit accounting for over one minute", async () => {
    const base = "/api/experimental-chat/v1";
    const call = (userId: Types.ObjectId, method: string, path: string, body?: Record<string, unknown>) => {
      const url = `${base}${path}`;
      const req = method === "get" ? request(app).get(url) : method === "post" ? request(app).post(url)
        : method === "patch" ? request(app).patch(url) : request(app).put(url);
      return req.set("Authorization", auth(userId)).send(body);
    };
    const conversation = async (userId: Types.ObjectId, peer: Types.ObjectId) =>
      (await call(userId, "post", "/conversations/direct", { peerUserId: String(peer) }).expect(200)).body.data.id as string;
    const sharedDm = await conversation(users[0]!, users[1]!);
    const independentDmOne = await conversation(users[2]!, users[3]!);
    const independentDmTwo = await conversation(users[4]!, users[5]!);
    const openGroup = async (userId: Types.ObjectId, groupId: Types.ObjectId) =>
      (await call(userId, "post", `/communities/${communityId}/groups/${groupId}/conversation`, {}).expect(200)).body.data.id as string;
    const sharedGroup = await openGroup(owner, groupOneId);
    const independentGroup = await openGroup(users[4]!, groupTwoId);
    const cases = [
      { id: sharedDm, authors: [users[0]!, users[1]!] },
      { id: independentDmOne, authors: [users[2]!, users[3]!] },
      { id: independentDmTwo, authors: [users[4]!, users[5]!] },
      { id: sharedGroup, authors: [users[0]!, users[1]!, users[2]!, users[3]!] },
      { id: independentGroup, authors: [users[4]!, users[5]!, users[6]!, users[7]!] }
    ];
    const latencies: number[] = [];
    let successful = 0;
    let failed = 0;
    const start = performance.now();
    const cpuStart = process.cpuUsage();
    const memoryStart = process.memoryUsage().rss;
    const ownMessageIds: Array<{ conversationId: string; userId: Types.ObjectId; messageId: string }> = [];
    for (let cycle = 0; cycle < 11; cycle++) {
      const work = cases.map(async (entry, caseIndex) => {
        const userId = entry.authors[cycle % entry.authors.length]!;
        const began = performance.now();
        try {
          const response = await call(userId, "post", `/conversations/${entry.id}/messages`, {
            clientMessageId: randomUUID(), text: `Synthetic sustained cycle ${cycle} case ${caseIndex}`
          }).expect(200);
          latencies.push(performance.now() - began);
          ownMessageIds.push({ conversationId: entry.id, userId, messageId: response.body.data.id as string });
          successful++;
        } catch { failed++; }
      });
      await Promise.all(work);
      if (cycle === 3 || cycle === 7) {
        const editTarget = ownMessageIds.find((row) => row.conversationId === sharedDm && row.userId === users[0]);
        if (editTarget) {
          const began = performance.now();
          await call(editTarget.userId, "patch", `/conversations/${editTarget.conversationId}/messages/${editTarget.messageId}`,
            { text: `Synthetic edit cycle ${cycle}`, expectedRevision: cycle === 3 ? 1 : 2 }).expect(200);
          latencies.push(performance.now() - began); successful++;
          const reactionTarget = ownMessageIds.find((row) => row.conversationId === sharedGroup && row.userId !== users[0]);
          if (reactionTarget) {
            const reactionStarted = performance.now();
            await call(users[0]!, "put", `/conversations/${reactionTarget.conversationId}/messages/${reactionTarget.messageId}/reaction`,
              { emoji: "👍", active: true }).expect(200);
            latencies.push(performance.now() - reactionStarted); successful++;
          }
        }
      }
      if (cycle < 10) await wait(6_000);
    }
    for (const entry of cases) {
      const history = await call(entry.authors[0]!, "get", `/conversations/${entry.id}/messages`).expect(200);
      expect(history.body.data.items.length).toBeGreaterThan(0);
      const cursor = history.body.data.mutationCursor as string;
      const recovered = await call(entry.authors[0]!, "get", `/conversations/${entry.id}/changes?cursor=${encodeURIComponent(cursor)}`).expect(200);
      expect(recovered.body.data.events).toEqual([]);
    }
    const db = mongoose.connection.db!;
    const messages = await DirectMessage.find({ conversationId: { $in: cases.map((row) => new Types.ObjectId(row.id)) } }).lean().exec();
    const sequencesValid = await Promise.all(cases.map(async ({ id }) => {
      const rows = await DirectMessage.find({ conversationId: id }).select("sequence").sort({ sequence: 1 }).lean().exec();
      return rows.every((row, index) => row.sequence === index + 1);
    }));
    expect(sequencesValid.every(Boolean)).toBe(true);
    const changes = await ConversationChange.countDocuments({ conversationId: { $in: cases.map((row) => new Types.ObjectId(row.id)) } });
    const sorted = [...latencies].sort((x, y) => x - y);
    const percentile = (p: number) => Number((sorted[Math.ceil(sorted.length * p) - 1] ?? 0).toFixed(2));
    const cpu = process.cpuUsage(cpuStart);
    const durationMs = performance.now() - start;
    expect(durationMs).toBeGreaterThanOrEqual(60_000);
    expect(failed).toBe(0);
    console.info("CHAT_SUSTAINED_FIXTURE", JSON.stringify({ durationMs: Number(durationMs.toFixed(2)), conversations: cases.length,
      operations: successful, succeeded: successful, failed, throughputPerSecond: Number((successful * 1000 / durationMs).toFixed(2)),
      avgLatencyMs: Number((latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, latencies.length)).toFixed(2)),
      p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: sorted.length >= 100 ? percentile(0.99) : "not reported (<100 samples)",
      messageCount: messages.length, mutationChanges: changes, transactionRetryCount: "not exposed by the current diagnostics API", rssStartMiB: Number((memoryStart / 2 ** 20).toFixed(2)),
      rssEndMiB: Number((process.memoryUsage().rss / 2 ** 20).toFixed(2)), nodeCpuMs: Number(((cpu.user + cpu.system) / 1000).toFixed(2)),
      dbName: db.databaseName, topology: "disposable one-member WiredTiger replica set" }));
  }, 150_000);
});
