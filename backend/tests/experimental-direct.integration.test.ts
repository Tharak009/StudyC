import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet, MongoMemoryServer } from "mongodb-memory-server";
import { Server } from "socket.io";
import { io as connectSocket, type Socket } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { Block } from "../src/models/block.model.js";
import { User } from "../src/models/user.model.js";
import { DirectConversation } from "../src/modules/experimental-chat/models/direct-conversation.model.js";
import { DirectMessage } from "../src/modules/experimental-chat/models/direct-message.model.js";
import { ConversationChange } from "../src/modules/experimental-chat/models/conversation-change.model.js";
import { ConversationRead } from "../src/modules/experimental-chat/models/conversation-read.model.js";
import { MessageReaction } from "../src/modules/experimental-chat/models/message-reaction.model.js";
import { ChatAttachment } from "../src/modules/experimental-chat/models/attachment.model.js";
import { sweepExperimentalAttachments } from "../src/modules/experimental-chat/attachment-service.js";
import { GridFSStorageProvider } from "../src/uploads/gridfs.provider.js";
import type { DirectMessageInput } from "../src/modules/experimental-chat/direct-contracts.js";
import { publishDirectChange } from "../src/modules/experimental-chat/direct-socket.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { registerExperimentalChatNamespace } from "../src/modules/experimental-chat/socket.js";
import { createAccessToken } from "../src/utils/tokens.js";
import { resetExperimentalRateLimits } from "../src/modules/experimental-chat/rate-limits.js";
import type { AttachmentScanner } from "../src/modules/experimental-chat/attachment-scanner.js";
import { ClamdScanner } from "../src/modules/experimental-chat/clamd-scanner.js";
import { directWritesSupported, prepareDirectWrites } from "../src/modules/experimental-chat/direct-storage.js";
import { benchmarkEnabled, measureChat, reportPlan } from "./helpers/experimental-chat-benchmark.js";
import { createDirectService } from "../src/modules/experimental-chat/direct-service.js";
import { deferred } from "./helpers/deferred.js";

const id = () => new Types.ObjectId().toString();
const [first, second, outsider, ineligible] = [id(), id(), id(), id()] as [string, string, string, string];
const fileAuthor = id();
const filePeer = id();
const fileOther = id();
const scanAuthor = id();
const rateAuthor = id();
const cleanupAuthor = id();
const benchmarkUploader = id();
const benchmarkReader = id();
const users = [first, second, outsider, fileAuthor, filePeer, fileOther, scanAuthor, rateAuthor, cleanupAuthor];
if (benchmarkEnabled) users.push(benchmarkUploader, benchmarkReader);
const eligible = new Set(users);
const base = "/api/experimental-chat/v1/conversations";
const api = express();
const server = createServer(api);
const io = new Server(server);
let enabled = true;
const gate = (userId: string) => enabled && eligible.has(userId);
const namespace = registerExperimentalChatNamespace(io, { isEligible: gate, checkIntervalMs: 150 });
api.use(express.json({ limit: "1mb" }));
api.use("/api/experimental-chat/v1", createExperimentalChatRouter(gate, (id, seq) => publishDirectChange(namespace, id, seq)));
const mockScan = vi.fn<AttachmentScanner["scan"]>();
api.use("/scan/api/experimental-chat/v1", createExperimentalChatRouter(gate, undefined, { scan: mockScan }));
api.use(errorMiddleware);
const sockets: Socket[] = [];
let url: string;
let mongo: MongoMemoryReplSet | undefined;

function auth(userId: string) {
  return "Bearer " + createAccessToken(userId, "STUDENT");
}

function draft(text = "An experimental test message") {
  return { clientMessageId: randomUUID(), text };
}

async function pair(userId = first, peerUserId = second) {
  const result = await request(url).post(base + "/direct").set("Authorization", auth(userId)).send({ peerUserId }).expect(200);
  return result.body.data.id as string;
}

async function connect(userId: string, endpoint = url) {
  const socket = connectSocket(endpoint + "/experimental-chat", {
    auth: { token: createAccessToken(userId, "STUDENT") }, transports: ["websocket"],
    autoConnect: false, reconnection: false, forceNew: true
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
    socket.connect();
  });
  return socket;
}

function send(conversationId: string, payload: DirectMessageInput, userId = first) {
  return request(url).post(`${base}/${conversationId}/messages`).set("Authorization", auth(userId)).send(payload);
}

const notes = Buffer.from("Java Collections lecture notes\n");
function putFile(conversationId: string, key: string, userId = fileAuthor, file = notes, name = "Notes.txt", contentType = "text/plain") {
  return request(url).put(`${base}/${conversationId}/attachments/${key}`)
    .set("Authorization", auth(userId)).attach("file", file, { filename: name, contentType });
}
function getFile(conversationId: string, attachmentId: string, userId = filePeer) {
  return request(url).get(`${base}/${conversationId}/attachments/${attachmentId}/download`).set("Authorization", auth(userId));
}

async function seedUsers() {
  await User.insertMany([...users, ineligible].map((userId, i) => ({
    _id: userId, fullName: `Test user ${i}`, email: `test-dm-${i}@college.edu`,
    rollNumber: `TEST-DM-${i}`, department: "Computer Science", academicYear: 2, password: "FixturePassword1"
  })));
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  if (process.env.EXPERIMENTAL_CHAT_PROFILE === "true") {
    await mongoose.connect(mongo.getUri(), { monitorCommands: true });
  } else {
    await connectDatabase(mongo.getUri());
  }
  await seedUsers();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

beforeEach(async () => {
  enabled = true;
  eligible.add(second);
  await Promise.all(users.map(resetExperimentalRateLimits));
  await Promise.all([
    DirectConversation.deleteMany({}), DirectMessage.deleteMany({}), ConversationChange.deleteMany({}), Block.deleteMany({}),
    ConversationRead.deleteMany({}), MessageReaction.deleteMany({}), ChatAttachment.deleteMany({}),
    User.updateMany({}, { status: "ACTIVE" })
  ]);
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.disconnect();
  vi.restoreAllMocks();
  mockScan.mockReset();
});

afterAll(async () => {
  if (server.listening) await io.close();
  await disconnectDatabase();
  await mongo?.stop();
});

describe("experimental direct messaging", () => {
  it("returns only matching active students eligible for DMs and rechecks stale results on conversation creation", async () => {
    const path = "/api/experimental-chat/v1/students";
    const search = (q: string, userId = first) => request(url).get(path).set("Authorization", auth(userId)).query({ q });
    await request(url).get(path).query({ q: "Test user" }).expect(401);
    await search("Test user", ineligible).expect(403);
    await search("x").expect(422);
    await search("a".repeat(81)).expect(422);
    await search("test user", first).query({ limit: 200 }).expect(422);
    expect((await search(".*").expect(200)).body.data.items).toEqual([]);
    expect((await search("TEST-DM").expect(200)).body.data.items).toEqual([]);
    await User.updateOne({ _id: filePeer }, { $set: { status: "SUSPENDED" } });
    await Block.create({ blocker: first, blocked: fileAuthor });
    await Block.create({ blocker: outsider, blocked: first });
    const result = await search("test USER").expect(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.headers.ratelimit).toMatch(/limit=150/);
    const matches = result.body.data.items;
    expect(matches).toContainEqual({ id: second, name: "Test user 1", department: "Computer Science", academicYear: 2 });
    for (const forbidden of [first, ineligible, filePeer, fileAuthor, outsider]) {
      expect(matches).not.toContainEqual(expect.objectContaining({ id: forbidden }));
    }
    for (const item of matches) expect(Object.keys(item).every((field) =>
      ["id", "name", "avatar", "department", "academicYear"].includes(field))).toBe(true);
    await Block.create({ blocker: second, blocked: first });
    await request(url).post(base + "/direct").set("Authorization", auth(first)).send({ peerUserId: second }).expect(403);
    expect(await DirectConversation.countDocuments()).toBe(0);
    await Block.deleteOne({ blocker: second, blocked: first });
    const [one, two] = await Promise.all([pair(), pair()]);
    expect(one).toBe(two);
    await request(url).get(`${base}/${one}/messages`).set("Authorization", auth(fileOther)).expect(403);
    await User.updateOne({ _id: first }, { $set: { status: "SUSPENDED" } });
    await search("test user").expect(403);
  });
  if (process.env.EXPERIMENTAL_CHAT_PROFILE === "true") it("profiles matching send workloads and MongoDB command costs", async () => {
    const shared = await pair();
    const separate = await pair(second, outsider);
    const direct = createDirectService(gate);
    const client = mongoose.connection.getClient();
    const outstanding = new Map<number, string>();
    const totals = new Map<string, { count: number; milliseconds: number; fails: number }>();
    let transactions = 0;
    const started = (event: { requestId: number; commandName: string; command: Record<string, unknown> }) => {
      if (event.command.startTransaction) transactions++;
      const collection = event.command[event.commandName];
      const label = event.commandName === "find" && typeof collection === "string" ? `find:${collection}` : event.commandName;
      outstanding.set(event.requestId, label);
    };
    const finished = (event: { requestId: number; duration: number }, failed = false) => {
      const label = outstanding.get(event.requestId);
      outstanding.delete(event.requestId);
      if (!label) return;
      const tally = totals.get(label) ?? { count: 0, milliseconds: 0, fails: 0 };
      tally.count++;
      tally.milliseconds += event.duration;
      tally.fails += Number(failed);
      totals.set(label, tally);
    };
    const failed = (event: { requestId: number; duration: number }) => finished(event, true);
    async function sample(label: string, sendSample: (i: number) => Promise<unknown>, concurrent = 1) {
      totals.clear();
      transactions = 0;
      await measureChat(label, 2, 24, sendSample, concurrent);
      expect(transactions).toBeGreaterThanOrEqual(24);
      expect(totals.get("commitTransaction")?.count).toBeGreaterThanOrEqual(24);
      console.info("CHAT_SEND_PROFILE", JSON.stringify({ label, transactionStarts: transactions,
        commands: Object.fromEntries([...totals].map(([name, value]) => [name, { ...value, milliseconds: Number(value.milliseconds.toFixed(2)) }])) }));
    }
    const writer = (i: number) => i % 2 ? second : first;
    client.on("commandStarted", started).on("commandSucceeded", finished).on("commandFailed", failed);
    try {
      await sample("service-serial", (i) => direct.send(writer(i), shared, draft()));
      await sample("service-shared-four", (i) => direct.send(writer(i), shared, draft()), 4);
      await sample("service-split-four", (i) => direct.send(writer(i), i % 2 ? separate : shared, draft()), 4);
      await sample("rest-serial", async (i) => { await send(shared, draft(), writer(i)).expect(200); });
      const clients = await Promise.all([connect(first), connect(second)]);
      await sample("socket-serial-ack", async (i) => {
        const result = await clients[i % 2]!.timeout(6_000).emitWithAck("message:send", { conversationId: shared, ...draft() });
        expect(result.ok).toBe(true);
      });
    } finally {
      client.off("commandStarted", started).off("commandSucceeded", finished).off("commandFailed", failed);
    }
  }, 75_000);

  if (benchmarkEnabled) it("measures a local direct messaging, recovery, and file transfer workload", async () => {
    const db = mongoose.connection.db!;
    const version = await db.admin().command({ buildInfo: 1 });
    console.info("CHAT_BENCHMARK_DATABASE", JSON.stringify({ mongo: version.version, members: 1, engine: "wiredTiger" }));
    await measureChat("topology-uncached-hello", 0, 100, () => db.admin().command({ hello: 1 }));
    await measureChat("topology-cached-check", 0, 100, async () => { expect(await directWritesSupported()).toBe(true); });
    const conversationId = await pair();
    const independent = await pair(benchmarkUploader, benchmarkReader);
    const writers = [first, second];
    await DirectMessage.insertMany(Array.from({ length: 500 }, (_, i) => ({
      conversationId, senderId: writers[i % 2], ...draft("Historical fixture"), sequence: i + 1
    })));
    await DirectConversation.updateOne({ _id: conversationId }, { lastSequence: 500 });
    const payloads = Array.from({ length: 32 }, () => draft());
    await measureChat("dm-shared-conversation-send", 2, payloads.length, async (i) => {
      await send(conversationId, payloads[i]!, writers[i % 2]).expect(200);
    }, 4);
    await measureChat("dm-independent-conversation-send", 4, 24, async (i) => {
      await send(i % 2 ? conversationId : independent, draft(), [benchmarkUploader, first, benchmarkReader, second][i % 4]).expect(200);
    }, 4);
    await measureChat("dm-idempotent-retry", 2, 24, async (i) => {
      await send(conversationId, payloads[i]!, writers[i % 2]).expect(200);
    }, 4);
    const page = await request(url).get(`${base}/${conversationId}/messages`).set("Authorization", auth(second)).expect(200);
    await measureChat("dm-older-history", 2, 32, async (i) => {
      await request(url).get(`${base}/${conversationId}/messages`).query({ cursor: page.body.data.nextCursor })
        .set("Authorization", auth(writers[i % 2]!)).expect(200);
    }, 4);
    await measureChat("dm-reconnect-recovery", 2, 24, async (i) => {
      const result = await request(url).get(`${base}/${conversationId}/changes`).query({ cursor: `mut.${conversationId}.0` })
        .set("Authorization", auth(writers[i % 2]!)).expect(200);
      expect(result.body.data.items).toHaveLength(44);
    }, 4);
    const stagedIds: string[] = [];
    await measureChat("gridfs-stage-small-files", 1, 8, async (i) => {
      stagedIds[i] = (await putFile(independent, randomUUID(), benchmarkUploader).expect(200)).body.data.id;
    }, 4);
    for (let offset = 0; offset < stagedIds.length; offset += 4) {
      await send(independent, { ...draft(), attachmentIds: stagedIds.slice(offset, offset + 4) }, benchmarkUploader).expect(200);
    }
    await measureChat("gridfs-authorized-download", 2, 24, async (i) => {
      await getFile(independent, stagedIds[i % stagedIds.length]!, i % 2 ? benchmarkUploader : benchmarkReader).expect(200);
    }, 4);
    const rootId = page.body.data.items[0].id as string;
    const victimId = page.body.data.items[1].id as string;
    const cursor = page.body.data.mutationCursor as string;
    await send(conversationId, { ...draft("A fixture thread reply"), replyToMessageId: rootId, threadRootId: rootId }, second).expect(200);
    await request(url).put(`${base}/${conversationId}/messages/${rootId}/reaction`)
      .set("Authorization", auth(first)).send({ emoji: "👍", active: true }).expect(200);
    await request(url).put(`${base}/${conversationId}/read`).set("Authorization", auth(first)).send({ messageId: rootId }).expect(200);
    const author = page.body.data.items[1].senderId as string;
    await request(url).patch(`${base}/${conversationId}/messages/${victimId}`).set("Authorization", auth(author))
      .send({ text: "Updated fixture", expectedRevision: 1 }).expect(200);
    await request(url).delete(`${base}/${conversationId}/messages/${victimId}`).set("Authorization", auth(author)).expect(200);
    await measureChat("dm-recover-mixed-mutations", 2, 20, async (i) => {
      const result = await request(url).get(`${base}/${conversationId}/changes`).query({ cursor })
        .set("Authorization", auth(writers[i % 2]!)).expect(200);
      expect(result.body.data.items).toContainEqual(expect.objectContaining({ id: victimId, text: "", deletedAt: expect.any(String) }));
      expect(result.body.data.items).toContainEqual(expect.objectContaining({ id: rootId, threadReplyCount: 1 }));
    }, 4);
    await measureChat("dm-recover-attachment-references", 2, 20, async (i) => {
      const result = await request(url).get(`${base}/${independent}/changes`).query({ cursor: `mut.${independent}.0` })
        .set("Authorization", auth(i % 2 ? benchmarkUploader : benchmarkReader)).expect(200);
      expect(result.body.data.items.flatMap((item: { attachments?: unknown[] }) => item.attachments ?? [])).toHaveLength(8);
    }, 4);
    await putFile(independent, randomUUID(), benchmarkUploader).expect(200);
    await ChatAttachment.updateOne({ conversationId: independent, status: "READY" }, { expiresAt: new Date(0) });
    const idValue = new Types.ObjectId(conversationId);
    const galleryId = new Types.ObjectId(independent);
    const upper = (await DirectConversation.findById(conversationId).lean().exec())!.lastSequence;
    reportPlan("inbox", await DirectConversation.find({ type: "DIRECT", participantIds: first }).sort({ lastActivityAt: -1, _id: -1 }).limit(26).explain("executionStats"));
    reportPlan("history", await DirectMessage.find({ conversationId: idValue, threadRootId: null, sequence: { $lte: upper, $lt: upper - 25 } }).sort({ sequence: -1 }).limit(26).explain("executionStats"));
    reportPlan("thread", await DirectMessage.find({ conversationId: idValue, threadRootId: rootId, sequence: { $lte: upper } }).sort({ sequence: -1 }).limit(26).explain("executionStats"));
    reportPlan("changes", await ConversationChange.find({ conversationId: idValue, changeSeq: { $gt: 0, $lte: 44 } }).sort({ changeSeq: 1 }).limit(26).explain("executionStats"));
    reportPlan("reaction-summary", await MessageReaction.find({ conversationId: idValue, messageId: { $in: page.body.data.items.slice(0, 10).map((item: { id: string }) => item.id) } }).explain("executionStats"));
    reportPlan("read-state", await ConversationRead.find({ conversationId: idValue, userId: { $in: writers } }).explain("executionStats"));
    reportPlan("attachment-ownership", await ChatAttachment.find({ conversationId: galleryId, uploaderId: benchmarkUploader }).limit(8).explain("executionStats"));
    reportPlan("attachment-cleanup", await ChatAttachment.find({ expiresAt: { $lte: new Date() }, status: { $in: ["UPLOADING", "READY", "PURGE"] } }).sort({ expiresAt: 1 }).limit(1).explain("executionStats"));
  }, 60_000);
  it("returns bounded generic errors for malformed and oversized HTTP bodies", async () => {
    const invalid = await request(url).post(base + "/direct").type("json").send('{"broken":').expect(400);
    expect(invalid.body).toMatchObject({ code: "INVALID_REQUEST_BODY" });
    expect(invalid.body).not.toHaveProperty("stack");
    const large = await request(url).post(base + "/direct").send({ text: "a".repeat(1_100_000) }).expect(413);
    expect(large.body).toMatchObject({ code: "REQUEST_BODY_TOO_LARGE" });
    expect(large.body).not.toHaveProperty("stack");
  });

  it("requires a clean scan for staging reuse, claims, and downloads when configured", async () => {
    const prior = env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN;
    env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = false;
    try {
      const conversationId = await pair(scanAuthor, second);
      const legacy = (await putFile(conversationId, randomUUID(), scanAuthor).expect(200)).body.data;
      const unclaimed = (await putFile(conversationId, randomUUID(), scanAuthor).expect(200)).body.data;
      await send(conversationId, { ...draft(""), attachmentIds: [legacy.id] }, scanAuthor).expect(200);
      await getFile(conversationId, legacy.id, second).expect(200);
      env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = true;
      await getFile(conversationId, legacy.id, second).expect(404);
      await send(conversationId, { ...draft(""), attachmentIds: [unclaimed.id] }, scanAuthor).expect(404);
      const absent = randomUUID();
      const unavailable = await putFile(conversationId, absent, scanAuthor).expect(503);
      expect(unavailable.body.code).toBe("ATTACHMENT_SCAN_UNAVAILABLE");
      expect(unavailable.body).not.toHaveProperty("stack");
      expect(await ChatAttachment.exists({ clientUploadId: absent })).toBeNull();

      const staging = (key: string) => request(url).put(`/scan${base}/${conversationId}/attachments/${key}`)
        .set("Authorization", auth(scanAuthor)).attach("file", notes, { filename: "Notes.txt", contentType: "text/plain" });
      mockScan.mockImplementationOnce(async (source) => {
        let count = 0;
        for await (const chunk of source) count += chunk.length;
        expect(count).toBe(notes.length);
        return "clean";
      });
      const clean = randomUUID();
      const accepted = (await staging(clean).expect(200)).body.data;
      expect((await staging(clean).expect(200)).body.data.id).toBe(accepted.id);
      expect(mockScan).toHaveBeenCalledTimes(1);
      expect(await ChatAttachment.findById(accepted.id).lean()).toMatchObject({ status: "READY", scanStatus: "CLEAN" });
      await send(conversationId, { ...draft(""), attachmentIds: [accepted.id] }, scanAuthor).expect(200);
      await getFile(conversationId, accepted.id, second).expect(200);

      for (const [verdict, status, http, code] of [
        ["infected", "INFECTED", 422, "ATTACHMENT_SCAN_REJECTED"],
        ["clean", "SCAN_FAILED", 503, "ATTACHMENT_SCAN_UNAVAILABLE"]
      ] as const) {
        mockScan.mockResolvedValueOnce(verdict); // A clean verdict without consuming bytes is incomplete.
        const key = randomUUID();
        expect((await staging(key).expect(http)).body.code).toBe(code);
        const row = await ChatAttachment.findOne({ clientUploadId: key }).lean();
        expect(row).toMatchObject({ status: "PURGE", scanStatus: status });
        env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = false;
        await getFile(conversationId, String(row!._id), second).expect(404);
        await send(conversationId, { ...draft(""), attachmentIds: [String(row!._id)] }, scanAuthor).expect(404);
        env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = true;
      }
    } finally {
      env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = prior;
    }
  });

  it("keeps pending scans private and cancels their active stream", async () => {
    const conversationId = await pair(scanAuthor, second);
    const key = randomUUID();
    const started = deferred<AbortSignal>();
    mockScan.mockImplementationOnce(async (_source, signal) => {
      started.resolve(signal);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return "clean";
    });
    const staging = () => request(url).put(`/scan${base}/${conversationId}/attachments/${key}`)
      .set("Authorization", auth(scanAuthor)).attach("file", notes, { filename: "Notes.txt", contentType: "text/plain" });
    const upload = staging().then((response) => response);
    const signal = await started.promise;
    const row = await ChatAttachment.findOne({ clientUploadId: key }).lean().orFail();
    expect(row).toMatchObject({ status: "UPLOADING", scanStatus: "PENDING_SCAN" });
    await staging().expect(409);
    await send(conversationId, { ...draft(""), attachmentIds: [String(row._id)] }, scanAuthor).expect(404);
    await getFile(conversationId, String(row._id), second).expect(404);
    await request(url).delete(`/scan${base}/${conversationId}/attachments/${key}`)
      .set("Authorization", auth(scanAuthor)).expect(204);
    expect((await upload).status).toBe(503);
    expect(signal.aborted).toBe(true);
    await ChatAttachment.updateOne({ _id: row._id }, { expiresAt: new Date(0) });
    await sweepExperimentalAttachments();
    expect(await ChatAttachment.findById(row._id).lean()).toMatchObject({ status: "PURGED" });
  });

  it("streams the private GridFS file through the clamd adapter before allowing a claim", async () => {
    const conversationId = await pair(scanAuthor, second);
    let recorded = Buffer.alloc(0);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(notes.length);
    const expected = Buffer.concat([Buffer.from("zINSTREAM\0"), header, notes, Buffer.alloc(4)]);
    const daemon = createTcpServer((socket) => {
      socket.on("data", (chunk) => {
        recorded = Buffer.concat([recorded, chunk]);
        if (recorded.length >= expected.length) socket.end("stream: OK\0");
      });
    });
    daemon.listen(0, "127.0.0.1");
    await once(daemon, "listening");
    const isolated = express();
    isolated.use("/api/experimental-chat/v1", createExperimentalChatRouter(gate, undefined,
      new ClamdScanner((daemon.address() as AddressInfo).port)));
    const prior = env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN;
    env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = true;
    const stage = (key: string) => request(isolated).put(`${base}/${conversationId}/attachments/${key}`)
      .set("Authorization", auth(scanAuthor)).attach("file", notes, { filename: "Notes.txt", contentType: "text/plain" });
    try {
      const clean = (await stage(randomUUID()).expect(200)).body.data;
      expect(recorded).toEqual(expected);
      expect(await ChatAttachment.findById(clean.id).lean()).toMatchObject({ status: "READY", scanStatus: "CLEAN" });
      await send(conversationId, { ...draft(""), attachmentIds: [clean.id] }, scanAuthor).expect(200);
      await getFile(conversationId, clean.id, second).expect(200);
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
      const rejectedKey = randomUUID();
      expect((await stage(rejectedKey).expect(503)).body.code).toBe("ATTACHMENT_SCAN_UNAVAILABLE");
      expect(await ChatAttachment.findOne({ clientUploadId: rejectedKey }).lean()).toMatchObject({
        status: "PURGE", scanStatus: "SCAN_FAILED"
      });
    } finally {
      env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = prior;
      if (daemon.listening) await new Promise<void>((resolve) => daemon.close(() => resolve()));
    }
  });

  it("reauthorizes after scanning and reconciles an expired pending scan left by a restart", async () => {
    const conversationId = await pair(scanAuthor, second);
    const key = randomUUID();
    const scanned = deferred<void>();
    const finish = deferred<void>();
    mockScan.mockImplementationOnce(async (source) => {
      for await (const chunk of source) expect(Buffer.isBuffer(chunk)).toBe(true);
      scanned.resolve();
      await finish.promise;
      return "clean";
    });
    const upload = request(url).put(`/scan${base}/${conversationId}/attachments/${key}`)
      .set("Authorization", auth(scanAuthor)).attach("file", notes, { filename: "Notes.txt", contentType: "text/plain" })
      .then((response) => response);
    await scanned.promise;
    await User.updateOne({ _id: scanAuthor }, { status: "SUSPENDED" });
    finish.resolve();
    expect((await upload).status).toBe(403);
    const row = await ChatAttachment.findOne({ clientUploadId: key }).lean().orFail();
    expect(row.status).toBe("PURGE");
    await User.updateOne({ _id: scanAuthor }, { status: "ACTIVE" });
    // Reconstruct the durable state a stopped process can leave after staging bytes.
    await ChatAttachment.updateOne({ _id: row._id }, { status: "UPLOADING", scanStatus: "PENDING_SCAN", expiresAt: new Date(0) });
    await send(conversationId, { ...draft(""), attachmentIds: [String(row._id)] }, scanAuthor).expect(404);
    await sweepExperimentalAttachments();
    expect(await ChatAttachment.findById(row._id).lean()).toMatchObject({ status: "PURGED" });
  });

  it("restricts scanner health to eligible admins and returns safe configuration state", async () => {
    const health = "/api/experimental-chat/v1/scanner/health";
    await request(url).get(health).expect(401);
    await request(url).get(health).set("Authorization", auth(first)).expect(403);
    await User.updateOne({ _id: first }, { role: "ADMIN" });
    try {
      const response = await request(url).get(health).set("Authorization", auth(first)).expect(200);
      expect(response.body.data).toEqual({ required: env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN,
        configured: false, reachable: false, responsive: false, signatureDatabase: "unknown",
        lastScanError: null, lastScanDurationMs: null });
      enabled = false;
      await request(url).get(health).set("Authorization", auth(first)).expect(403);
    } finally {
      await User.updateOne({ _id: first }, { role: "STUDENT" });
    }
  });

  it("shares the messaging write budget across HTTP and Socket.IO and caps simultaneous sessions", async () => {
    const conversationId = await pair(rateAuthor, second);
    const socket = await connect(rateAuthor);
    for (let i = 0; i < 3; i++) await connect(rateAuthor);
    await expect(connect(rateAuthor)).rejects.toMatchObject({ data: { code: "RATE_LIMITED" } });
    for (let i = 0; i < 59; i++) await send(conversationId, draft(""), rateAuthor).expect(422);
    const rate = await socket.timeout(4000).emitWithAck("message:send", { ...draft("Limited"), conversationId });
    expect(rate).toEqual({ ok: false, code: "RATE_LIMITED" });
    await send(conversationId, draft("Limited"), rateAuthor).expect(429);
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
  });

  it("rolls back a DM when a block commits after staging, and a socket send when eligibility is revoked", async () => {
    const conversationId = await pair();
    const insert = ConversationChange.create;
    vi.spyOn(ConversationChange, "create").mockImplementationOnce(async (...args) => {
      const saved = await Reflect.apply(insert, ConversationChange, args);
      await Block.create({ blocker: second, blocked: first });
      return saved;
    });
    await send(conversationId, draft("blocked before commit")).expect(403);
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(0);
    await Block.deleteMany({});
    const socketHttp = createServer();
    const socketServer = new Server(socketHttp);
    registerExperimentalChatNamespace(socketServer, { isEligible: gate });
    try {
      // Use the normal session-check cadence so this isolates the pre-commit eligibility check.
      await new Promise<void>((resolve, reject) => {
        socketHttp.once("error", reject);
        socketHttp.listen(0, "127.0.0.1", resolve);
      });
      const socket = await connect(first, "http://127.0.0.1:" + (socketHttp.address() as AddressInfo).port);
      vi.spyOn(ConversationChange, "create").mockImplementationOnce(async (...args) => {
        const saved = await Reflect.apply(insert, ConversationChange, args);
        enabled = false;
        return saved;
      });
      const result = await socket.timeout(4000).emitWithAck("message:send", { ...draft("revoked before commit"), conversationId });
      expect(result).toEqual({ ok: false, code: "ACCESS_DENIED" });
    } finally {
      await socketServer.close();
    }
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
    expect(await DirectConversation.findById(conversationId).lean()).toMatchObject({ lastSequence: 0, lastChangeSeq: 0 });
  });
  it("stages private bytes once and atomically claims them across REST, retry and recovery", async () => {
    const conversationId = await pair(fileAuthor, filePeer);
    const other = await pair(fileAuthor, fileOther);
    const key = randomUUID();
    await putFile(conversationId, key, fileOther).expect(403);
    await request(url).put(`${base}/${conversationId}/attachments/${key}`).attach("file", notes, "Notes.txt").expect(401);
    const uploaded = (await putFile(conversationId, key).expect(200)).body.data;
    expect(uploaded).toEqual({ id: expect.any(String), category: "document", fileName: "Notes.txt", mime: "text/plain", size: notes.length });
    expect((await putFile(conversationId, key).expect(200)).body.data.id).toBe(uploaded.id);
    await putFile(conversationId, key, fileAuthor, Buffer.from("changed")).expect(409);
    const staged = await ChatAttachment.findById(uploaded.id).lean().exec();
    expect(staged).toMatchObject({ status: "READY" });
    const stored = mongoose.connection.db!.collection("experimental_chat_files.files");
    expect(await stored.countDocuments({ _id: staged!.storageId })).toBe(1);
    expect(await mongoose.connection.db!.collection("uploads.files").countDocuments({ filename: staged!.storageId.toHexString() })).toBe(0);
    await getFile(conversationId, uploaded.id, fileAuthor).expect(404);
    await getFile(conversationId, uploaded.id).expect(404);
    const payload = { ...draft(""), attachmentIds: [uploaded.id] };
    await send(other, payload, fileAuthor).expect(404);
    await send(conversationId, payload, filePeer).expect(404);
    await send(conversationId, { ...payload, attachmentIds: [uploaded.id, uploaded.id] }, fileAuthor).expect(422);
    vi.spyOn(ConversationChange, "create").mockRejectedValueOnce(new Error("fixture failure"));
    await send(conversationId, payload, fileAuthor).expect(503);
    expect(await ChatAttachment.findById(uploaded.id).lean()).toMatchObject({ status: "READY" });
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
    const attempts = await Promise.all([
      send(conversationId, payload, fileAuthor).expect(200), send(conversationId, payload, fileAuthor).expect(200)
    ]);
    const saved = attempts[0]!.body.data;
    expect(attempts[1]!.body.data.id).toBe(saved.id);
    expect(saved.attachments).toEqual([uploaded]);
    expect(await ChatAttachment.findById(uploaded.id).lean()).toMatchObject({ status: "ATTACHED", messageId: new Types.ObjectId(saved.id) });
    await send(conversationId, { ...draft("claimed"), attachmentIds: [uploaded.id] }, fileAuthor).expect(404);
    await getFile(conversationId, uploaded.id, fileOther).expect(403);
    await getFile(other, uploaded.id, fileAuthor).expect(404);
    const download = await getFile(conversationId, uploaded.id).expect(200);
    expect(download.text).toBe(notes.toString());
    expect(download.headers["content-disposition"]).toMatch(/^attachment; filename="Notes.txt"/);
    expect(download.headers["cache-control"]).toBe("private, no-store");
    expect(download.headers["x-content-type-options"]).toBe("nosniff");
    expect(download.headers["cross-origin-resource-policy"]).toBe("same-origin");
    const changes = (await request(url).get(`${base}/${conversationId}/changes`)
      .query({ cursor: `mut.${conversationId}.0` }).set("Authorization", auth(filePeer)).expect(200)).body.data;
    expect(changes.items[0].attachments).toEqual([uploaded]);
    await Block.create({ blocker: filePeer, blocked: fileAuthor });
    await getFile(conversationId, uploaded.id).expect(403);
    await Block.deleteMany({});
    const openPrivate = GridFSStorageProvider.prototype.openPrivate;
    vi.spyOn(GridFSStorageProvider.prototype, "openPrivate").mockImplementationOnce(async function (this: GridFSStorageProvider, ...args) {
      const stream = await openPrivate.apply(this, args);
      await Block.create({ blocker: filePeer, blocked: fileAuthor });
      return stream;
    });
    await getFile(conversationId, uploaded.id).expect(403);
    await Block.deleteMany({});
    await ChatAttachment.updateOne({ _id: uploaded.id }, { status: "PURGE", expiresAt: new Date(0) });
    await sweepExperimentalAttachments();
    expect(await stored.countDocuments({ _id: staged!.storageId })).toBe(1);
    await ChatAttachment.updateOne({ _id: uploaded.id }, { $set: { status: "ATTACHED" }, $unset: { expiresAt: 1 } });
    const deletion = await request(url).delete(`${base}/${conversationId}/messages/${saved.id}`).set("Authorization", auth(fileAuthor)).expect(200);
    expect(deletion.body.data.attachments).toEqual([]);
    await getFile(conversationId, uploaded.id).expect(404);
    expect((await send(conversationId, payload, fileAuthor).expect(200)).body.data.attachments).toEqual([]);
    await sweepExperimentalAttachments();
    expect(await stored.countDocuments({ _id: staged!.storageId })).toBe(0);
    expect(await ChatAttachment.findById(uploaded.id).lean()).toMatchObject({ status: "PURGED" });
  });

  it("rejects spoofed and oversized files, handles provider failure, and purges expired or cancelled uploads", async () => {
    const conversationId = await pair(fileAuthor, filePeer);
    await putFile(conversationId, randomUUID(), fileAuthor, notes, "Spoof.png", "image/png").expect(415);
    await putFile(conversationId, randomUUID(), fileAuthor, notes, "Notes.pdf", "text/plain").expect(415);
    await putFile(conversationId, randomUUID(), fileAuthor, Buffer.alloc(8 * 1024 * 1024 + 1)).expect(413);
    const broken = randomUUID();
    vi.spyOn(GridFSStorageProvider.prototype, "savePrivate").mockRejectedValueOnce(new Error("fixture failure"));
    await putFile(conversationId, broken).expect(503);
    const repeat = await putFile(conversationId, broken).expect(409);
    expect(repeat.body.code).toBe("ATTACHMENT_UPLOAD_RESTART");
    const remove = randomUUID();
    const staged = (await putFile(conversationId, remove).expect(200)).body.data;
    const toExpire = (await putFile(conversationId, randomUUID()).expect(200)).body.data;
    await request(url).delete(`${base}/${conversationId}/attachments/${remove}`).set("Authorization", auth(fileAuthor)).expect(204);
    const ids = [staged.id, toExpire.id];
    await ChatAttachment.updateMany({ _id: { $in: ids } }, { expiresAt: new Date(0) });
    await send(conversationId, { ...draft(""), attachmentIds: [toExpire.id] }, fileAuthor).expect(404);
    const storage = { deletePrivate: vi.fn().mockRejectedValueOnce(new Error("temporary failure")).mockResolvedValue(undefined) };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await sweepExperimentalAttachments(storage, 1);
    expect(await ChatAttachment.countDocuments({ _id: { $in: ids }, status: "PURGE", expiresAt: { $gt: new Date() } })).toBe(1);
    await ChatAttachment.updateMany({ _id: { $in: ids } }, { expiresAt: new Date(0) });
    await sweepExperimentalAttachments();
    expect(await ChatAttachment.countDocuments({ _id: { $in: ids }, status: "PURGED" })).toBe(2);
  });

  it("sends verified image and voice references and enforces a shared account staging quota", async () => {
    const conversationId = await pair(filePeer, fileAuthor);
    const other = await pair(filePeer, fileOther);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQ0bD5DwACRAF4aig0hQAAAABJRU5ErkJggg==", "base64");
    const voice = Buffer.from("524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000", "hex");
    const photo = (await putFile(conversationId, randomUUID(), filePeer, png, "Photo.png", "image/png").expect(200)).body.data;
    const audio = (await putFile(conversationId, randomUUID(), filePeer, voice, "Voice note.wav", "audio/wav").expect(200)).body.data;
    expect(photo).toMatchObject({ category: "image", mime: "image/png" });
    expect(audio).toMatchObject({ category: "voice", mime: "audio/wav", durationMs: 1 });
    for (let i = 0; i < 6; i++) await putFile(other, randomUUID(), filePeer).expect(200);
    expect((await putFile(conversationId, randomUUID(), filePeer).expect(429)).body.code).toBe("ATTACHMENT_QUOTA");
    const payload = { ...draft("Image and explanation"), attachmentIds: [photo.id, audio.id] };
    const claims = await Promise.all([
      send(conversationId, payload, filePeer),
      send(conversationId, { ...payload, clientMessageId: randomUUID() }, filePeer)
    ]);
    expect(claims.map((response) => response.status).sort()).toEqual([200, 404]);
    const saved = claims.find((response) => response.status === 200)!;
    expect(saved.body.data.attachments).toEqual([photo, audio]);
    expect((await getFile(conversationId, photo.id, fileAuthor).expect(200)).body).toEqual(png);
    const voiceResponse = await getFile(conversationId, audio.id, fileAuthor).buffer(true).parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done(null, Buffer.concat(chunks)));
    }).expect(200);
    expect(voiceResponse.body).toEqual(voice);
    const changed = await request(url).patch(`${base}/${conversationId}/messages/${saved.body.data.id}`)
      .set("Authorization", auth(filePeer)).send({ text: "", expectedRevision: saved.body.data.revision }).expect(200);
    expect(changed.body.data).toMatchObject({ text: "", attachments: [photo, audio] });
    await putFile(conversationId, randomUUID(), filePeer).expect(200);
    for (let i = 0; i < 6; i++) await request(url).delete(`${base}/${conversationId}/attachments/${randomUUID()}`)
      .set("Authorization", auth(filePeer)).expect(204);
    expect((await putFile(conversationId, randomUUID(), filePeer).expect(429)).body.code).toBe("RATE_LIMITED");
  });

  it("scopes ephemeral typing, limits repeats, and clears it on disconnect", async () => {
    const conversationId = await pair();
    const unrelated = await pair(first, outsider);
    const sender = await connect(first);
    const participant = await connect(second);
    const another = await connect(outsider);
    const subscribe = (client: Socket, id: string) => client.timeout(4000).emitWithAck("conversation:subscribe", { conversationId: id });
    expect(await subscribe(sender, conversationId)).toEqual({ ok: true });
    expect(await subscribe(participant, conversationId)).toEqual({ ok: true });
    expect(await subscribe(another, unrelated)).toEqual({ ok: true });
    const stray = vi.fn();
    another.on("typing:changed", stray);
    const payload = { conversationId };
    expect(await another.timeout(4000).emitWithAck("typing:start", payload)).toEqual({ ok: false, code: "ACCESS_DENIED" });
    const started = vi.fn();
    participant.on("typing:changed", started);
    expect(await sender.timeout(4000).emitWithAck("typing:start", payload)).toEqual({ ok: true });
    expect(await sender.timeout(4000).emitWithAck("typing:start", payload)).toEqual({ ok: false, code: "RATE_LIMITED" });
    await vi.waitFor(() => expect(started).toHaveBeenCalledWith({ ...payload, userId: first, active: true, expiresAt: expect.any(Number) }));
    const expiry = started.mock.calls[0]?.[0].expiresAt as number;
    expect(expiry).toBeGreaterThan(Date.now());
    expect(expiry - Date.now()).toBeLessThanOrEqual(4_000);
    sender.disconnect();
    await vi.waitFor(() => expect(started).toHaveBeenCalledWith({ ...payload, userId: first, active: false, expiresAt: expect.any(Number) }));
    expect(stray).not.toHaveBeenCalled();
    expect(await ConversationChange.countDocuments()).toBe(0);
  });

  it("recovers replies and flat threads with stable positions after the root is deleted", async () => {
    const conversationId = await pair();
    const other = await pair(first, outsider);
    const created = draft("Parent text");
    const root = (await send(conversationId, created).expect(200)).body.data;
    const messages = `${base}/${conversationId}/messages`;
    const get = (suffix = "") => request(url).get(messages + suffix).set("Authorization", auth(second));
    const snapshot = (await get().expect(200)).body.data;
    const quote = { ...draft("Timeline reply"), replyToMessageId: root.id };
    await send(other, quote).expect(404);
    await send(conversationId, { ...quote, replyToMessageId: "wrong" }).expect(422);
    const reply = (await send(conversationId, quote).expect(200)).body.data;
    const threadReply = { ...draft("Thread reply"), threadRootId: root.id };
    const child = (await send(conversationId, threadReply).expect(200)).body.data;
    const nested = { ...draft("Reply to thread reply"), threadRootId: root.id, replyToMessageId: child.id };
    const grandchild = (await send(conversationId, nested).expect(200)).body.data;
    await send(conversationId, { ...draft(), threadRootId: child.id }).expect(404);
    await send(conversationId, { ...draft(), threadRootId: root.id, replyToMessageId: reply.id }).expect(404);
    expect((await get().expect(200)).body.data.items.map((row: { id: string }) => row.id)).toEqual([root.id, reply.id]);
    const page = (await get(`/${root.id}/thread`).query({ limit: 1 }).expect(200)).body.data;
    expect(page.root.threadReplyCount).toBe(2);
    expect(page.items[0].id).toBe(grandchild.id);
    expect((await get(`/${root.id}/thread`).query({ cursor: page.nextCursor }).expect(200)).body.data.items[0].id).toBe(child.id);

    await request(url).delete(`${messages}/${root.id}`).set("Authorization", auth(second)).expect(403);
    const tombstone = await request(url).delete(`${messages}/${root.id}`).set("Authorization", auth(first)).expect(200);
    expect(tombstone.body.data).toMatchObject({ id: root.id, text: "", sequence: root.sequence, deletedAt: expect.any(String) });
    await request(url).delete(`${messages}/${root.id}`).set("Authorization", auth(first)).expect(200);
    expect((await send(conversationId, created).expect(200)).body.data.text).toBe("");
    expect((await get(`/${reply.id}`).expect(200)).body.data.replyPreview).toMatchObject({ text: "", deleted: true });
    expect((await get(`/${root.id}/thread`).expect(200)).body.data).toMatchObject({ root: { text: "" }, items: [
      { id: child.id }, { id: grandchild.id }
    ] });
    const recovery = (await request(url).get(`${base}/${conversationId}/changes`).query({ cursor: snapshot.mutationCursor })
      .set("Authorization", auth(second)).expect(200)).body.data;
    expect(recovery.events.map((event: { kind: string }) => event.kind)).toEqual([
      "MESSAGE_CREATED", "MESSAGE_CREATED", "THREAD_UPDATED", "MESSAGE_CREATED", "THREAD_UPDATED", "MESSAGE_DELETED"
    ]);
    expect(recovery.items.find((item: {id: string}) => item.id === root.id)).toMatchObject({ text: "" });
    expect(JSON.stringify(recovery)).not.toContain("Parent text");
  });

  it("checks edit revisions, rolls back a failed change, and preserves retry identity", async () => {
    const conversationId = await pair();
    const payload = draft("Original body");
    const message = (await send(conversationId, payload).expect(200)).body.data;
    const path = `${base}/${conversationId}/messages/${message.id}`;
    const edit = (text: string, expectedRevision: number, user = first) => request(url).patch(path)
      .set("Authorization", auth(user)).send({ text, expectedRevision });
    await edit("Unauthorized", 1, second).expect(403);
    vi.spyOn(ConversationChange, "create").mockRejectedValueOnce(new Error("fixture failure"));
    await edit("Rolled back", 1).expect(503);
    expect(await DirectMessage.findById(message.id).lean()).toMatchObject({ text: payload.text, revision: 1 });
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(1);
    const results = await Promise.all([edit("First edit", 1), edit("Second edit", 1)]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(results.find((response) => response.status === 409)?.body.code).toBe("CHAT_REVISION_CONFLICT");
    const winner = results.find((response) => response.status === 200)?.body.data;
    expect(winner).toMatchObject({ id: message.id, sequence: 1, revision: 2, editedAt: expect.any(String) });
    expect((await send(conversationId, payload).expect(200)).body.data.text).toBe(winner.text);
    await send(conversationId, { ...payload, text: winner.text }).expect(409);
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(2);
  });

  it("persists unique reactions and monotonic, participant-only read states", async () => {
    const conversationId = await pair();
    const other = await pair(first, outsider);
    const older = (await send(conversationId, draft("First")).expect(200)).body.data;
    const target = (await send(conversationId, draft("Second")).expect(200)).body.data;
    const unrelated = (await send(other, draft("Unrelated")).expect(200)).body.data;
    const path = `${base}/${conversationId}`;
    const reaction = (active: boolean, user = second, emoji = "👍") => request(url).put(`${path}/messages/${target.id}/reaction`)
      .set("Authorization", auth(user)).send({ active, emoji });
    await reaction(true, outsider).expect(403);
    await reaction(true, second, "not-emoji").expect(422);
    await Promise.all([reaction(true).expect(200), reaction(true).expect(200)]);
    expect(await MessageReaction.countDocuments({ conversationId })).toBe(1);
    const history = (user: string) => request(url).get(`${path}/messages`).set("Authorization", auth(user)).expect(200);
    expect((await history(first)).body.data.items[1].reactions).toEqual([{ emoji: "👍", count: 1, mine: false }]);
    expect((await history(second)).body.data.items[1].reactions[0].mine).toBe(true);
    const read = (messageId: string, user = second) => request(url).put(`${path}/read`)
      .set("Authorization", auth(user)).send({ messageId });
    await read(target.id, outsider).expect(403);
    await read(unrelated.id).expect(404);
    await Promise.all([read(target.id).expect(200), read(target.id).expect(200)]);
    expect((await read(older.id).expect(200)).body.data.lastReadSequence).toBe(2);
    expect((await history(first)).body.data.readState).toEqual({ own: 0, peer: 2 });
    await Promise.all([reaction(false).expect(200), reaction(false).expect(200)]);
    const deletion = request(url).delete(`${path}/messages/${target.id}`).set("Authorization", auth(first));
    const [, concurrentReaction] = await Promise.all([deletion.expect(200), reaction(true)]);
    expect([200, 404]).toContain(concurrentReaction.status);
    await reaction(true).expect(404);
    await read(target.id).expect(422);
    expect((await history(second)).body.data.items[1]).toMatchObject({ text: "", reactions: [] });
    const changes = await ConversationChange.find({ conversationId }).sort({ changeSeq: 1 }).lean();
    expect(changes.filter((item) => item.kind === "READ_STATE_UPDATED")).toHaveLength(1);
    expect(changes.filter((item) => item.kind === "REACTION_REMOVED")).toHaveLength(1);
    expect(changes.map((item) => item.changeSeq)).toEqual(changes.map((_item, index) => index + 1));
  });
  it("bootstraps legacy history and commits a bounded, gap-aware change feed atomically", async () => {
    const conversationId = await pair();
    await DirectMessage.create({ conversationId, senderId: first, ...draft("Legacy"), sequence: 1 });
    await DirectConversation.updateOne({ _id: conversationId }, { $set: { lastSequence: 1 }, $unset: { lastChangeSeq: 1 } });
    const history = await request(url).get(`${base}/${conversationId}/messages`).set("Authorization", auth(first)).expect(200);
    expect(history.body.data.items[0].text).toBe("Legacy");
    expect(history.body.data.mutationCursor).toBe(`mut.${conversationId}.0`);
    vi.spyOn(ConversationChange, "create").mockRejectedValueOnce(new Error("fixture failure"));
    await send(conversationId, draft("Rolled back")).expect(503);
    expect(await DirectMessage.countDocuments()).toBe(1);
    await send(conversationId, draft("New one")).expect(200);
    await send(conversationId, draft("New two")).expect(200);
    const changes = (cursor: string) => request(url).get(`${base}/${conversationId}/changes`)
      .query({ cursor, limit: 1 }).set("Authorization", auth(second));
    const page = await changes(history.body.data.mutationCursor).expect(200);
    expect(page.body.data.events).toEqual([expect.objectContaining({ sequence: 1, kind: "MESSAGE_CREATED" })]);
    expect(page.body.data.items[0].sequence).toBe(2);
    expect(page.body.data.hasMore).toBe(true);
    expect((await changes(page.body.data.syncCursor).expect(200)).body.data.items[0].sequence).toBe(3);
    await ConversationChange.deleteOne({ conversationId, changeSeq: 2 });
    expect((await changes(history.body.data.mutationCursor).expect(409)).body.code).toBe("CHAT_RESYNC_REQUIRED");
    await ConversationChange.deleteOne({ conversationId, changeSeq: 1 });
    expect((await changes(history.body.data.mutationCursor).expect(409)).body.code).toBe("CHAT_RESYNC_REQUIRED");
  });

  it("recovers a committed send after a dropped response, failed hint, and replacement HTTP and Socket.IO servers", async () => {
    const conversationId = await pair();
    const payload = draft("Committed during a lost response");
    const originalHistory = await request(url).get(`${base}/${conversationId}/messages`).set("Authorization", auth(second)).expect(200);
    const hint = vi.fn().mockRejectedValue(new Error("fixture notification loss"));
    const isolated = express();
    const firstServer = createServer(isolated);
    const firstSocketServer = new Server(firstServer);
    registerExperimentalChatNamespace(firstSocketServer, { isEligible: gate });
    isolated.use(express.json(), (_req, res, next) => {
      res.json = () => { res.destroy(); return res; };
      next();
    });
    isolated.use("/api/experimental-chat/v1", createExperimentalChatRouter(gate, hint));
    isolated.use(errorMiddleware);
    try {
      await expect(request(firstServer).post(`${base}/${conversationId}/messages`)
        .set("Authorization", auth(first)).send(payload)).rejects.toMatchObject({ code: "ECONNRESET" });
      expect(hint).toHaveBeenCalledTimes(1);
    } finally {
      await firstSocketServer.close();
    }
    await disconnectDatabase();
    if (process.env.EXPERIMENTAL_CHAT_RESTART_MONGOD === "true") {
      const previous = mongo!.servers[0]!.instanceInfo!.instance.mongodProcess!;
      // On Windows the stop promise can settle before the previous child's streams close.
      // Wait for that event before MongoMemoryServer attaches the next startup listeners.
      const closed = once(previous, "close");
      expect(await mongo!.stop({ doCleanup: false, force: false })).toBe(true);
      await closed;
      await mongo!.start();
    }
    await connectDatabase(mongo!.getUri());
    const committed = await DirectMessage.findOne({ conversationId }).lean().exec();
    const reconnected = await connect(second);
    expect(await reconnected.timeout(3000).emitWithAck("conversation:subscribe", { conversationId })).toEqual({ ok: true });
    const changes = await request(url).get(`${base}/${conversationId}/changes`)
      .query({ cursor: originalHistory.body.data.mutationCursor }).set("Authorization", auth(second)).expect(200);
    expect(changes.body.data.items).toEqual([expect.objectContaining({ id: String(committed?._id), sequence: 1, text: payload.text })]);
    expect((await send(conversationId, payload).expect(200)).body.data.id).toBe(String(committed?._id));
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(1);
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(1);
  }, 25_000);

  it("leases abandoned files to one worker, then retries after a failed worker lease expires", async () => {
    const conversationId = await pair(cleanupAuthor, filePeer);
    const staged = await putFile(conversationId, randomUUID(), cleanupAuthor).expect(200);
    const attachmentId = staged.body.data.id as string;
    await ChatAttachment.updateOne({ _id: attachmentId }, { expiresAt: new Date(0) });
    let fail!: (error: Error) => void;
    const deletePrivate = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    const firstSweep = sweepExperimentalAttachments({ deletePrivate }, 1);
    try {
      await vi.waitFor(() => expect(deletePrivate).toHaveBeenCalledTimes(1));
      await sweepExperimentalAttachments({ deletePrivate }, 1);
      expect(deletePrivate).toHaveBeenCalledTimes(1);
    } finally {
      fail?.(new Error("fixture worker interruption"));
      await firstSweep;
    }
    const row = await ChatAttachment.findById(attachmentId).lean().exec();
    expect(row).toMatchObject({ status: "PURGE" });
    await ChatAttachment.updateOne({ _id: attachmentId }, { expiresAt: new Date(0) });
    await sweepExperimentalAttachments(undefined, 1);
    expect(await ChatAttachment.findById(attachmentId).lean().exec()).toMatchObject({ status: "PURGED" });
    expect(await new GridFSStorageProvider().openPrivate(row!.storageId, row!.size)).toBeNull();
  });

  it("retries cleanup after GridFS file metadata is removed but chunk deletion is interrupted", async () => {
    const conversationId = await pair(cleanupAuthor, filePeer);
    const staged = await putFile(conversationId, randomUUID(), cleanupAuthor).expect(200);
    const attachmentId = staged.body.data.id as string;
    const row = await ChatAttachment.findById(attachmentId).lean().exec();
    expect(row?.status).toBe("READY");
    const db = mongoose.connection.db!;
    const files = db.collection("experimental_chat_files.files");
    const chunks = db.collection("experimental_chat_files.chunks");
    await ChatAttachment.updateOne({ _id: attachmentId }, { $set: { expiresAt: new Date(0) } });
    const partialDelete = vi.fn(async () => {
      await files.deleteOne({ _id: row!.storageId });
      throw new Error("simulated worker interruption after GridFS file-record removal");
    });
    await sweepExperimentalAttachments({ deletePrivate: partialDelete }, 1);
    expect(partialDelete).toHaveBeenCalledTimes(1);
    expect(await files.countDocuments({ _id: row!.storageId })).toBe(0);
    expect(await chunks.countDocuments({ files_id: row!.storageId })).toBeGreaterThan(0);
    expect(await ChatAttachment.findById(attachmentId).lean().exec()).toMatchObject({ status: "PURGE" });

    await ChatAttachment.updateOne({ _id: attachmentId }, { $set: { expiresAt: new Date(0) } });
    await sweepExperimentalAttachments(undefined, 1);
    expect(await chunks.countDocuments({ files_id: row!.storageId })).toBe(0);
    expect(await ChatAttachment.findById(attachmentId).lean().exec()).toMatchObject({ status: "PURGED" });
  });

  it("cleans up an interrupted HTTP upload with an orphan GridFS chunk and accepts a fresh attempt", async () => {
    const conversationId = await pair(cleanupAuthor, filePeer);
    const uploadId = randomUUID();
    const chunks = mongoose.connection.db!.collection("experimental_chat_files.chunks");
    let partialId: Types.ObjectId | undefined;
    vi.spyOn(GridFSStorageProvider.prototype, "savePrivate").mockImplementationOnce(async (storageId, bytes, signal) => {
      await chunks.insertOne({ files_id: storageId, n: 0, data: bytes.subarray(0, 4) });
      partialId = storageId;
      signal.throwIfAborted();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const controller = new AbortController();
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(notes)], { type: "text/plain" }), "Notes.txt");
    const sending = fetch(`${url}${base}/${conversationId}/attachments/${uploadId}`, {
      method: "PUT", body: form, headers: { Authorization: auth(cleanupAuthor) }, signal: controller.signal
    });
    const aborted = expect(sending).rejects.toMatchObject({ name: "AbortError" });
    try { await vi.waitFor(() => expect(partialId).toBeDefined(), { timeout: 4_000 }); }
    finally { controller.abort(); }
    await aborted;
    const key = { conversationId, clientUploadId: uploadId };
    await vi.waitFor(async () => expect(await ChatAttachment.findOne(key).lean().exec()).toMatchObject({ status: "PURGE" }), { timeout: 4_000 });
    expect(await chunks.countDocuments({ files_id: partialId })).toBe(1);
    await ChatAttachment.updateOne(key, { expiresAt: new Date(0) });
    await sweepExperimentalAttachments(undefined, 1);
    expect(await chunks.countDocuments({ files_id: partialId })).toBe(0);
    await putFile(conversationId, uploadId, cleanupAuthor).expect(409);
    await putFile(conversationId, randomUUID(), cleanupAuthor).expect(200);
  });

  it("rechecks download authorization after opening GridFS and destroys the stream when access changed", async () => {
    const conversationId = await pair(cleanupAuthor, filePeer);
    const staged = await putFile(conversationId, randomUUID(), cleanupAuthor).expect(200);
    const attachmentId = staged.body.data.id as string;
    await send(conversationId, { ...draft(), attachmentIds: [attachmentId] }, cleanupAuthor).expect(200);
    const open = GridFSStorageProvider.prototype.openPrivate;
    let stream: Awaited<ReturnType<typeof open>>;
    vi.spyOn(GridFSStorageProvider.prototype, "openPrivate").mockImplementationOnce(async function (this: GridFSStorageProvider, ...args) {
      stream = await open.apply(this, args);
      await Block.create({ blocker: cleanupAuthor, blocked: filePeer });
      return stream;
    });
    await getFile(conversationId, attachmentId).expect(403);
    expect(stream!).toHaveProperty("destroyed", true);
    expect(await ChatAttachment.findById(attachmentId).lean().exec()).toMatchObject({ status: "ATTACHED" });
  });

  it("does not publish a revocation for a temporary conversation lookup failure", async () => {
    const conversationId = await pair();
    const client = await connect(second);
    const revoked = vi.fn();
    client.on("conversation:accessRevoked", revoked);
    expect(await client.timeout(3000).emitWithAck("conversation:subscribe", { conversationId })).toEqual({ ok: true });
    const lookup = vi.spyOn(DirectConversation, "findById").mockImplementation(() => { throw new Error("fixture database interruption"); });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
    expect(revoked).not.toHaveBeenCalled();
    expect(client.connected).toBe(true);
    lookup.mockRestore();
    const hint = new Promise((resolve) => client.once("conversation:changed", resolve));
    await send(conversationId, draft()).expect(200);
    expect(await hint).toEqual({ conversationId, sequence: 1 });
  });
  it("creates one canonical pair under concurrency and projects only safe peer fields", async () => {
    const ids = await Promise.all([pair(), pair(second, first), pair(), pair(second, first)]);
    expect(new Set(ids).size).toBe(1);
    const conversation = await DirectConversation.findOne().lean().exec();
    expect(conversation?.participantIds.map(String)).toEqual([first, second].sort());
    expect(conversation?.pairKey).toBe([first, second].sort().join(":"));
    expect(await DirectConversation.countDocuments()).toBe(1);
    const inbox = await request(url).get(base).set("Authorization", auth(first)).expect(200);
    expect(inbox.body.data).toMatchObject({ writesAvailable: true, nextCursor: null });
    expect(inbox.body.data.items[0].peer).toEqual({ id: second, name: "Test user 1" });
    await request(url).post(base + "/direct").set("Authorization", auth(first)).send({ peerUserId: first }).expect(422);
    await request(url).post(base + "/direct").set("Authorization", auth(first)).send({ peerUserId: ineligible }).expect(403);
    await expect(new DirectConversation({
      type: "DIRECT", participantIds: [first, first], pairKey: `${first}:${first}`, lastActivityAt: new Date()
    }).validate()).rejects.toThrow();
  });

  it("persists unique sequences and stable sender-scoped retry results", async () => {
    const conversationId = await pair();
    const payload = draft();
    const concurrent = await Promise.all([
      send(conversationId, payload).expect(200),
      send(conversationId, payload).expect(200),
      send(conversationId, draft("Another message")).expect(200),
      send(conversationId, payload, second).expect(200)
    ]);
    expect(concurrent[0]?.body.data.id).toBe(concurrent[1]?.body.data.id);
    expect(concurrent[0]?.body.data.id).not.toBe(concurrent[3]?.body.data.id);
    const messages = await DirectMessage.find({ conversationId }).sort({ sequence: 1 }).lean().exec();
    expect(messages.map(({ sequence }) => sequence)).toEqual([1, 2, 3]);
    const conversation = await DirectConversation.findById(conversationId).lean().exec();
    expect(conversation?.lastSequence).toBe(3);
    expect(conversation?.lastActivityAt.getTime()).toBeGreaterThanOrEqual(messages[0]!.createdAt.getTime());
    expect(conversation?.lastMessagePreview).toBe(messages[2]?.text);
    const conflict = await send(conversationId, { ...payload, text: "Different" }).expect(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await DirectMessage.countDocuments()).toBe(3);
  });

  it("rolls back the sequence and preview when message insertion fails", async () => {
    const conversationId = await pair();
    const payload = draft();
    vi.spyOn(DirectMessage, "create").mockRejectedValueOnce(new Error("fixture failure"));
    const failure = await send(conversationId, payload).expect(503);
    expect(failure.body.code).toBe("DIRECT_STORAGE_UNAVAILABLE");
    expect(await DirectMessage.countDocuments()).toBe(0);
    expect(await DirectConversation.findById(conversationId).lean().exec())
      .toMatchObject({ lastSequence: 0, lastMessagePreview: "" });
    const saved = await send(conversationId, payload).expect(200);
    expect(saved.body.data.sequence).toBe(1);
  });

  it("pages history and committed changes and rejects cursors from other conversations", async () => {
    const conversationId = await pair();
    const other = await pair(first, outsider);
    for (let i = 0; i < 3; i++) await send(conversationId, draft(`Message ${i}`)).expect(200);
    const history = await request(url).get(`${base}/${conversationId}/messages`).query({ limit: 2 }).set("Authorization", auth(first)).expect(200);
    expect(history.body.data.items.map((row: { sequence: number }) => row.sequence)).toEqual([2, 3]);
    const older = await request(url).get(`${base}/${conversationId}/messages`).query({ cursor: history.body.data.nextCursor }).set("Authorization", auth(first)).expect(200);
    expect(older.body.data.items.map((row: { sequence: number }) => row.sequence)).toEqual([1]);
    await request(url).get(`${base}/${other}/messages`).query({ cursor: history.body.data.nextCursor }).set("Authorization", auth(first)).expect(422);
    await request(url).get(`${base}/${other}/changes`).query({ cursor: history.body.data.syncCursor }).set("Authorization", auth(first)).expect(422);
    await send(conversationId, draft("Missed during disconnect"), second).expect(200);
    const changes = await request(url).get(`${base}/${conversationId}/changes`).query({ cursor: history.body.data.syncCursor }).set("Authorization", auth(first)).expect(200);
    expect(changes.body.data.items).toEqual([expect.objectContaining({ sequence: 4, text: "Missed during disconnect" })]);
    expect(changes.body.data.items[0].clientMessageId).toBeUndefined();
    const inbox = await request(url).get(base).query({ limit: 1 }).set("Authorization", auth(first)).expect(200);
    await request(url).get(base).query({ cursor: inbox.body.data.nextCursor }).set("Authorization", auth(second)).expect(422);
    const more = await request(url).get(base).query({ cursor: inbox.body.data.nextCursor }).set("Authorization", auth(first)).expect(200);
    expect(more.body.data.items[0].id).toBe(other);
  });

  it("enforces the gate, expiry, participation, input validation and bidirectional blocks", async () => {
    const conversationId = await pair();
    const path = `${base}/${conversationId}`;
    const expired = jwt.sign({ sub: first, type: "access" }, env.JWT_ACCESS_SECRET, { expiresIn: -5 });
    await request(url).get(path).expect(401);
    await request(url).get(path).set("Authorization", "Bearer " + expired).expect(401);
    await request(url).get(path + "/messages").set("Authorization", auth(outsider)).expect(403);
    await send(conversationId, draft(), outsider).expect(403);
    await request(url).get(base + "/invalid").set("Authorization", auth(first)).expect(422);
    for (const invalid of [draft("  "), draft("x".repeat(2001)), { ...draft(), senderId: second, sequence: 99 }]) {
      await send(conversationId, invalid).expect(422);
    }
    enabled = false;
    await request(url).get(path).set("Authorization", auth(first)).expect(403);
    enabled = true;
    await Block.create({ blocker: second, blocked: first });
    await request(url).get(path).set("Authorization", auth(first)).expect(403);
    await send(conversationId, draft(), second).expect(403);
    const list = await request(url).get(base).set("Authorization", auth(first)).expect(200);
    expect(list.body.data.items).toEqual([]);
    await Block.deleteMany({});
    await User.updateOne({ _id: second }, { status: "SUSPENDED" });
    await request(url).get(path).set("Authorization", auth(first)).expect(403);
    expect(await DirectMessage.countDocuments()).toBe(0);
  });

  it("notifies both authorized subscribers only after persistence and recovers after reconnect", async () => {
    const conversationId = await pair();
    const a = await connect(first);
    const b = await connect(second);
    const stranger = await connect(outsider);
    const target = { conversationId };
    const subscribe = (socket: Socket) => socket.timeout(3000).emitWithAck("conversation:subscribe", target);
    expect(await subscribe(stranger)).toEqual({ ok: false, code: "ACCESS_DENIED" });
    const strangerHint = vi.fn();
    stranger.on("inbox:changed", strangerHint);
    stranger.on("conversation:changed", strangerHint);
    expect(await subscribe(a)).toEqual({ ok: true });
    expect(await subscribe(b)).toEqual({ ok: true });
    const hints = [a, b].map((socket) => new Promise((resolve) => socket.once("conversation:changed", resolve)));
    const payload = draft();
    const ack = await a.timeout(5000).emitWithAck("message:send", { ...target, ...payload });
    expect(ack).toMatchObject({ ok: true, message: { sequence: 1, senderId: first } });
    expect(await DirectMessage.exists({ _id: ack.message.id })).toBeTruthy();
    expect(await Promise.all(hints)).toEqual([{ conversationId, sequence: 1 }, { conversationId, sequence: 1 }]);
    const retry = await a.timeout(5000).emitWithAck("message:send", { ...target, ...payload });
    expect(retry.message.id).toBe(ack.message.id);
    const socketId = b.id!;
    b.disconnect();
    await vi.waitFor(() => expect(namespace.adapter.rooms.get(`exp-chat:direct:${conversationId}`)?.has(socketId)).toBe(false));
    await send(conversationId, draft("While offline")).expect(200);
    const reconnected = await connect(second);
    expect(await subscribe(reconnected)).toEqual({ ok: true });
    const changes = await request(url).get(`${base}/${conversationId}/changes`).query({ cursor: `after.${conversationId}.1` }).set("Authorization", auth(second)).expect(200);
    expect(changes.body.data.items[0]).toMatchObject({ text: "While offline", sequence: 2 });
    expect(await reconnected.timeout(3000).emitWithAck("conversation:unsubscribe", target)).toEqual({ ok: true });
    const inboxHint = new Promise<unknown[]>((resolve) => reconnected.once("inbox:changed", (...args: unknown[]) => resolve(args)));
    await send(conversationId, draft("Notify the inbox")).expect(200);
    expect(await inboxHint).toEqual([]);
    expect(strangerHint).not.toHaveBeenCalled();
    const revoked = new Promise((resolve) => a.once("conversation:accessRevoked", resolve));
    await Block.create({ blocker: first, blocked: second });
    expect(await revoked).toEqual(target);
    expect(await subscribe(a)).toEqual({ ok: false, code: "ACCESS_DENIED" });
    expect(await reconnected.timeout(3000).emitWithAck("message:send", { ...target, ...draft() }))
      .toEqual({ ok: false, code: "ACCESS_DENIED" });
  });

  it("keeps writes disabled on a standalone server without changing its topology", async () => {
    const standalone = await MongoMemoryServer.create();
    try {
      await disconnectDatabase();
      await connectDatabase(standalone.getUri());
      const admin = vi.spyOn(mongoose.connection.db!, "admin").mockImplementationOnce(() => { throw new Error("fixture probe interruption"); });
      await expect(prepareDirectWrites()).rejects.toMatchObject({ code: "DIRECT_STORAGE_UNAVAILABLE" });
      await vi.waitFor(async () => {
        await expect(prepareDirectWrites()).rejects.toMatchObject({ code: "DIRECT_TRANSACTIONS_REQUIRED" });
      }, { timeout: 3_000, interval: 100 });
      expect(admin).toHaveBeenCalledTimes(2);
      admin.mockRestore();
      await seedUsers();
      const inbox = await request(url).get(base).set("Authorization", auth(first)).expect(200);
      expect(inbox.body.data.writesAvailable).toBe(false);
      const result = await request(url).post(base + "/direct").set("Authorization", auth(first)).send({ peerUserId: second }).expect(503);
      expect(result.body.code).toBe("DIRECT_TRANSACTIONS_REQUIRED");
      expect(await DirectConversation.countDocuments()).toBe(0);
      const participantIds = [first, second].sort();
      const existing = await DirectConversation.create({
        type: "DIRECT", participantIds, pairKey: participantIds.join(":"), lastActivityAt: new Date()
      });
      await send(existing.id, draft()).expect(503);
      expect((await DirectConversation.findById(existing.id))?.lastSequence).toBe(0);
      expect(await DirectMessage.countDocuments()).toBe(0);
    } finally {
      await disconnectDatabase();
      await standalone.stop();
      await connectDatabase(mongo!.getUri());
    }
  });
});
