import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { EJSON } from "bson";
import { GridFSBucket, MongoClient, ObjectId, type Db } from "mongodb";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { createAccessToken } from "../src/utils/tokens.js";

const databaseName = "studyconnect_experimental_chat_backup_fixture";
const backupRootPrefix = "studyconnect-backup-rehearsal-";

function pdfFixture() {
  const prefix = "%PDF-1.7\n";
  const catalog = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
  const pages = "2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n";
  return Buffer.from(prefix + catalog + pages + ["xref\n0 3\n0000000000 65535 f \n",
    String(prefix.length).padStart(10, "0") + " 00000 n \n",
    String(prefix.length + catalog.length).padStart(10, "0") + " 00000 n \n",
    "trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n",
    String(prefix.length + catalog.length + pages.length) + "\n%%EOF\n"].join(""));
}

function wavFixture() {
  const samples = 16_000;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24); bytes.writeUInt32LE(32_000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(samples * 2, 40);
  return bytes;
}

function findTool(variable: string, executable: string) {
  const configured = process.env[variable];
  if (configured && existsSync(configured)) return configured;
  const result = spawnSync(process.platform === "win32" ? "where.exe" : "which", [executable], { encoding: "utf8" });
  const candidate = result.status === 0 ? result.stdout.split(/\r?\n/).find((line) => line.trim())?.trim() : undefined;
  return candidate && existsSync(candidate) ? candidate : undefined;
}

const dumpTool = findTool("MONGODUMP_BIN", process.platform === "win32" ? "mongodump.exe" : "mongodump");
const restoreTool = findTool("MONGORESTORE_BIN", process.platform === "win32" ? "mongorestore.exe" : "mongorestore");
const toolsReady = Boolean(dumpTool && restoreTool);

async function runToolAsync(binary: string, args: string[], timeoutMs = 120_000) {
  const child = spawn(binary, args, { windowsHide: true });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let spawnErrorCategory: string | undefined;
  const appendBounded = (current: string, value: Buffer) => (current + value.toString("utf8")).slice(-8 * 1024 * 1024);
  child.stdout?.on("data", (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); });
  child.stderr?.on("data", (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); });
  const completion = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (error) => { spawnErrorCategory = error.code ?? "spawn-error"; resolve({ exitCode: null, signal: null }); });
    child.once("close", (exitCode, signal) => { resolve({ exitCode, signal }); });
  });
  const deadline = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
  const result = await completion;
  clearTimeout(deadline);
  if (timedOut || result.exitCode !== 0) {
    const detail = [timedOut ? `timed out after ${timeoutMs} ms` : "", spawnErrorCategory, stderr.trim(), stdout.trim()]
      .filter(Boolean).join("\n").slice(-4_000);
    throw new Error(`MongoDB backup tool failed (${basename(binary)}): ${detail}`);
  }
  return stdout + stderr;
}

function sampleWindowsProcess(pid: number) {
  if (process.platform !== "win32") return undefined;
  const command = `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [Console]::WriteLine(('{0}|{1}' -f $p.CPU,$p.WorkingSet64)) }`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", windowsHide: true, timeout: 1_500, maxBuffer: 1_024 });
  const [cpuSeconds, workingSetBytes] = result.stdout.trim().split("|");
  if (result.status !== 0 || !cpuSeconds || !workingSetBytes) return undefined;
  return { cpuSeconds, workingSetBytes: Number(workingSetBytes) };
}

async function runRestoreWithDiagnostics(binary: string, args: string[], destinationDb: Db, mongodPid?: number) {
  const child = spawn(binary, args, { windowsHide: true });
  let stdout = "";
  let stderr = "";
  let closed = false;
  let timedOut = false;
  let spawnErrorCategory: string | undefined;
  const startedAt = performance.now();
  let lastProcessSampleAt = 0;
  const processSamples: { elapsedMs: number; mongorestore?: ReturnType<typeof sampleWindowsProcess>; mongod?: ReturnType<typeof sampleWindowsProcess> }[] = [];
  const appendBounded = (current: string, value: Buffer) => (current + value.toString("utf8")).slice(-12_000);
  child.stdout?.on("data", (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); });
  child.stderr?.on("data", (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); });
  const completion = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (error) => { spawnErrorCategory = error.code ?? "spawn-error"; closed = true; resolve({ exitCode: null, signal: null }); });
    child.once("close", (exitCode, signal) => { closed = true; resolve({ exitCode, signal }); });
  });
  const snapshots: Record<string, unknown>[] = [];
  const poll = (async () => {
    while (!closed) {
      try {
        const activeBuilds = await destinationDb.client.db("admin").aggregate([
          { $currentOp: { allUsers: true, idleConnections: false } },
          { $match: { $or: [{ op: "command", "command.createIndexes": { $exists: true } }, { msg: /index build/i }] } },
          { $project: { op: 1, ns: 1, msg: 1, secs_running: 1, waitingForLock: 1,
            progress: 1, createIndexes: "$command.createIndexes" } }
        ]).toArray();
        snapshots.push({ elapsedMs: Math.round(performance.now() - startedAt), activeBuilds });
        if (Date.now() - lastProcessSampleAt >= 3_000) {
          lastProcessSampleAt = Date.now();
          if (child.pid) processSamples.push({ elapsedMs: Math.round(performance.now() - startedAt),
            mongorestore: sampleWindowsProcess(child.pid), ...(mongodPid ? { mongod: sampleWindowsProcess(mongodPid) } : {}) });
        }
      } catch (error) {
        snapshots.push({ elapsedMs: Math.round(performance.now() - startedAt),
          diagnostic: error instanceof Error ? `${error.name}: ${error.message.slice(0, 240)}` : "unknown" });
      }
      if (!closed) await delay(750);
    }
  })();
  const deadline = setTimeout(() => { timedOut = true; child.kill(); }, 30_000);
  const hardStop = setTimeout(() => { child.kill(); }, 36_000);
  const result = await completion;
  clearTimeout(deadline);
  clearTimeout(hardStop);
  await poll;
  return { ...result, timedOut, spawnErrorCategory, stdout, stderr, snapshots: snapshots.slice(-12),
    processSamples, durationMs: Math.round(performance.now() - startedAt) };
}

function runSynchronousRestoreDiagnostic(binary: string, args: string[]) {
  const startedAt = performance.now();
  const result = spawnSync(binary, args, { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
  return {
    exitCode: result.status,
    signal: result.signal,
    timedOut: result.error?.code === "ETIMEDOUT" || /timed out/i.test(result.error?.message ?? ""),
    spawnErrorCategory: result.error?.code,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    snapshots: [{ diagnostic: "currentOp and live process sampling are unavailable while spawnSync blocks the Node event loop" }],
    processSamples: [],
    durationMs: Math.round(performance.now() - startedAt)
  };
}

function safeIndexSpec(index: Record<string, unknown>) {
  return { name: index.name, key: index.key, unique: index.unique, sparse: index.sparse,
    partialFilterExpression: index.partialFilterExpression };
}

function summarizeRestoreOutput(output: string) {
  return output.split(/\r?\n/).map((line) => {
    const indexCommand = /run create Index command for indexes: (.+)/i.exec(line);
    if (indexCommand) return `createIndexes: ${indexCommand[1]}`;
    const restored = /finished restoring .* \((\d+) documents?, (\d+) failures?\)/i.exec(line);
    if (restored) return `collection batch restored=${restored[1]} failures=${restored[2]}`;
    const total = /(\d+) document\(s\) restored successfully\. (\d+) document\(s\) failed to restore\./i.exec(line);
    if (total) return `total restored=${total[1]} failures=${total[2]}`;
    if (/timed out|ETIMEDOUT|failed to restore|error/i.test(line)) return "tool error/timeout diagnostic present";
    return undefined;
  }).filter((line): line is string => Boolean(line)).slice(-40);
}

function assertLoopbackUri(uri: string) {
  const hosts = uri.replace(/^mongodb(?:\+srv)?:\/\//, "").split("/")[0]!.split(",");
  if (!hosts.length || hosts.some((host) => !/^127\.0\.0\.1:\d+$/.test(host))) {
    throw new Error("Backup rehearsal only accepts loopback MongoDB endpoints");
  }
}

function comparableIndex(index: Record<string, unknown>) {
  const stable = { ...index };
  delete stable.v;
  delete stable.ns;
  delete stable.background;
  return stable;
}

async function seedFixture(db: Db) {
  const alice = new ObjectId("672000000000000000000001");
  const bob = new ObjectId("672000000000000000000002");
  const outsider = new ObjectId("672000000000000000000003");
  const communityId = new ObjectId("672000000000000000000010");
  const groupId = new ObjectId("672000000000000000000011");
  const directId = new ObjectId("672000000000000000000020");
  const groupConversationId = new ObjectId("672000000000000000000021");
  const firstMessageId = new ObjectId("672000000000000000000030");
  const replyId = new ObjectId("672000000000000000000031");
  const tombstoneId = new ObjectId("672000000000000000000032");
  const groupMessageId = new ObjectId("672000000000000000000033");
  const fileIds = ["672000000000000000000040", "672000000000000000000043", "672000000000000000000044", "672000000000000000000045"]
    .map((id) => new ObjectId(id));
  const metadataIds = ["672000000000000000000050", "672000000000000000000051", "672000000000000000000052", "672000000000000000000053"]
    .map((id) => new ObjectId(id));
  const pendingMetadataId = new ObjectId("672000000000000000000041");
  const now = new Date("2026-11-18T00:00:00.000Z");
  const payloads = [
    { bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQ0bD5DwACRAF4aig0hQAAAABJRU5ErkJggg==", "base64"),
      fileName: "Backup fixture.png", mime: "image/png", category: "image" },
    { bytes: pdfFixture(), fileName: "Backup fixture.pdf", mime: "application/pdf", category: "document" },
    { bytes: Buffer.from("Synthetic backup fixture text.\n", "utf8"), fileName: "Backup fixture.txt", mime: "text/plain", category: "document" },
    { bytes: wavFixture(), fileName: "Backup fixture.wav", mime: "audio/wav", category: "voice" }
  ];
  const storedFiles = payloads.map((item, index) => ({ ...item, storageId: fileIds[index]!, metadataId: metadataIds[index]!,
    digest: createHash("sha256").update(item.bytes).digest("hex") }));
  const [first, second] = [String(alice), String(bob)].sort();
  const pairKey = `${first}:${second}`;

  const conversations = db.collection("experimental_chat_conversations");
  const messages = db.collection("experimental_chat_messages");
  const changes = db.collection("experimental_chat_changes");
  const reactions = db.collection("experimental_chat_reactions");
  const readStates = db.collection("experimental_chat_read_states");
  const attachments = db.collection("experimental_chat_attachments");

  await Promise.all([
    conversations.createIndex({ pairKey: 1 }, { unique: true, partialFilterExpression: { type: "DIRECT" } }),
    conversations.createIndex({ type: 1, participantIds: 1, lastActivityAt: -1, _id: -1 }),
    conversations.createIndex({ groupId: 1 }, { unique: true, partialFilterExpression: { type: "GROUP" } }),
    messages.createIndex({ conversationId: 1, senderId: 1, clientMessageId: 1 }, { unique: true }),
    messages.createIndex({ conversationId: 1, sequence: 1 }, { unique: true }),
    messages.createIndex({ conversationId: 1, threadRootId: 1, sequence: 1 }),
    changes.createIndex({ conversationId: 1, changeSeq: 1 }, { unique: true }),
    reactions.createIndex({ messageId: 1, userId: 1, emoji: 1 }, { unique: true }),
    readStates.createIndex({ conversationId: 1, userId: 1 }, { unique: true }),
    attachments.createIndex({ conversationId: 1, uploaderId: 1, clientUploadId: 1 }, { unique: true }),
    attachments.createIndex({ storageId: 1 }, { unique: true }),
    attachments.createIndex({ uploaderId: 1, slot: 1 }, { unique: true, partialFilterExpression: { slot: { $exists: true } } }),
    attachments.createIndex({ expiresAt: 1 }),
    attachments.createIndex({ conversationId: 1, messageId: 1 }),
    attachments.createIndex({ removeRecordAt: 1 }, { expireAfterSeconds: 0 })
  ]);

  await db.collection("users").insertMany([
    { _id: alice, fullName: "Backup Fixture Alice", rollNumber: "BACKUP-A", department: "Computer Science", academicYear: 2,
      email: "backup-alice@fixture.invalid", password: "synthetic-only-password", role: "STUDENT", status: "ACTIVE", createdAt: now, updatedAt: now },
    { _id: bob, fullName: "Backup Fixture Bob", rollNumber: "BACKUP-B", department: "Computer Science", academicYear: 2,
      email: "backup-bob@fixture.invalid", password: "synthetic-only-password", role: "STUDENT", status: "ACTIVE", createdAt: now, updatedAt: now },
    { _id: outsider, fullName: "Backup Fixture Outsider", rollNumber: "BACKUP-C", department: "Physics", academicYear: 1,
      email: "backup-outsider@fixture.invalid", password: "synthetic-only-password", role: "STUDENT", status: "ACTIVE", createdAt: now, updatedAt: now }
  ]);
  await db.collection("communities").insertOne({ _id: communityId, name: "Backup Fixture Community", slug: "backup-fixture",
    description: "Synthetic restore fixture", category: "SUBJECT", type: "STUDY_GROUP", visibility: "PRIVATE", status: "ACTIVE",
    owner: alice, moderators: [], memberCount: 2, groupCount: 1, academicModeration: { enabled: false, permittedTopics: [] }, createdAt: now, updatedAt: now });
  await db.collection("communitygroups").insertOne({ _id: groupId, communityId, name: "Backup Fixture Discussion",
    createdBy: alice, streamChannelId: "backup-fixture-only", status: "ACTIVE", isDeleted: false, isAnnouncement: false, createdAt: now, updatedAt: now });
  await db.collection("communitymembers").insertMany([
    { communityId, userId: alice, role: "OWNER", status: "ACTIVE", createdAt: now, updatedAt: now },
    { communityId, userId: bob, role: "MEMBER", status: "ACTIVE", createdAt: now, updatedAt: now },
    { communityId, userId: outsider, role: "MEMBER", status: "LEFT", leftAt: now, createdAt: now, updatedAt: now }
  ]);
  const blocks = db.collection("blocks");
  await Promise.all([
    blocks.createIndex({ blocker: 1 }),
    blocks.createIndex({ blocked: 1 }),
    blocks.createIndex({ blocker: 1, blocked: 1 }, { unique: true }),
    blocks.createIndex({ blocked: 1, blocker: 1 })
  ]);

  await conversations.insertMany([
    { _id: directId, type: "DIRECT", participantIds: [new ObjectId(first), new ObjectId(second)], pairKey,
      lastActivityAt: now, lastSequence: 3, lastChangeSeq: 5, lastMessagePreview: "This message was deleted.", createdAt: now, updatedAt: now },
    { _id: groupConversationId, type: "GROUP", participantIds: [], communityId, groupId,
      lastActivityAt: now, lastSequence: 1, lastChangeSeq: 1, lastMessagePreview: "Fixture with private attachment", createdAt: now, updatedAt: now }
  ]);

  await messages.insertMany([
    { _id: firstMessageId, conversationId: directId, senderId: alice, clientMessageId: "10000000-0000-4000-8000-000000000001",
      text: "Synthetic timeline root", sequence: 1, revision: 1, threadReplyCount: 1, createdAt: now, updatedAt: now },
    { _id: replyId, conversationId: directId, senderId: bob, clientMessageId: "10000000-0000-4000-8000-000000000002",
      text: "Synthetic edited reply", sequence: 2, revision: 2, replyToMessageId: firstMessageId, threadRootId: firstMessageId,
      editedAt: now, createdAt: now, updatedAt: now },
    { _id: tombstoneId, conversationId: directId, senderId: alice, clientMessageId: "10000000-0000-4000-8000-000000000003",
      text: "", sequence: 3, revision: 2, deletedAt: now, deletedBy: alice, createdAt: now, updatedAt: now },
    { _id: groupMessageId, conversationId: groupConversationId, senderId: alice, clientMessageId: "10000000-0000-4000-8000-000000000004",
      text: "Fixture with private attachments", sequence: 1, revision: 1, attachments: storedFiles.map((file) => ({ _id: file.metadataId,
        category: file.category, fileName: file.fileName, mime: file.mime, size: file.bytes.length })), createdAt: now, updatedAt: now }
  ]);
  await changes.insertMany([
    { conversationId: directId, changeSeq: 1, kind: "MESSAGE_CREATED", entityId: firstMessageId, revision: 1, createdAt: now },
    { conversationId: directId, changeSeq: 2, kind: "MESSAGE_CREATED", entityId: replyId, revision: 1, createdAt: now },
    { conversationId: directId, changeSeq: 3, kind: "MESSAGE_EDITED", entityId: replyId, revision: 2, createdAt: now },
    { conversationId: directId, changeSeq: 4, kind: "MESSAGE_CREATED", entityId: tombstoneId, revision: 1, createdAt: now },
    { conversationId: directId, changeSeq: 5, kind: "MESSAGE_DELETED", entityId: tombstoneId, revision: 2, createdAt: now },
    { conversationId: groupConversationId, changeSeq: 1, kind: "MESSAGE_CREATED", entityId: groupMessageId, revision: 1, createdAt: now }
  ]);
  await reactions.insertOne({ conversationId: directId, messageId: firstMessageId, userId: bob, emoji: "👍", createdAt: now });
  await readStates.insertMany([
    { conversationId: directId, userId: alice, lastReadSequence: 3, createdAt: now, updatedAt: now },
    { conversationId: directId, userId: bob, lastReadSequence: 2, createdAt: now, updatedAt: now }
  ]);

  const pendingUploadId = "20000000-0000-4000-8000-000000000002";
  await attachments.insertMany([
    ...storedFiles.map((file, index) => ({ _id: file.metadataId, category: file.category, fileName: file.fileName, mime: file.mime,
      size: file.bytes.length, storageId: file.storageId, conversationId: groupConversationId, uploaderId: alice,
      clientUploadId: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, digest: file.digest,
      status: "ATTACHED", scanStatus: "SKIPPED", messageId: groupMessageId, createdAt: now, updatedAt: now })),
    { _id: pendingMetadataId, category: "document", fileName: "Pending fixture.txt", mime: "text/plain", size: 10,
      storageId: new ObjectId("672000000000000000000042"), conversationId: directId, uploaderId: alice,
      clientUploadId: pendingUploadId, digest: createHash("sha256").update("pending!!!").digest("hex"),
      status: "UPLOADING", scanStatus: "SKIPPED", expiresAt: new Date(now.getTime() + 60_000), createdAt: now, updatedAt: now }
  ]);
  const bucket = new GridFSBucket(db, { bucketName: "experimental_chat_files" });
  for (const file of storedFiles) {
    const upload = bucket.openUploadStreamWithId(file.storageId, file.storageId.toHexString(), { contentType: file.mime });
    await new Promise<void>((resolve, reject) => { upload.once("finish", resolve); upload.once("error", reject); upload.end(file.bytes); });
  }

  return { storedFiles, ids: { alice: String(alice), bob: String(bob), outsider: String(outsider), communityId: String(communityId),
    groupId: String(groupId), directId: String(directId), groupConversationId: String(groupConversationId),
    rootMessageId: String(firstMessageId), replyId: String(replyId), tombstoneId: String(tombstoneId), groupMessageId: String(groupMessageId) } };
}

async function verifyRestoredApplication(uri: string, fixture: Awaited<ReturnType<typeof seedFixture>>) {
  const { ids, storedFiles } = fixture;
  await mongoose.connect(uri);
  try {
    const eligible = new Set([ids.alice, ids.bob, ids.outsider]);
    const api = express();
    api.use(express.json());
    api.use("/api/experimental-chat/v1", createExperimentalChatRouter((userId) => eligible.has(userId), async () => {}, undefined));
    api.use(errorMiddleware);
    const auth = (userId: string) => ({ Authorization: `Bearer ${createAccessToken(userId, "STUDENT")}` });
    const base = "/api/experimental-chat/v1";

    const dm = await request(api).get(`${base}/conversations/${ids.directId}/messages`).set(auth(ids.alice)).expect(200);
    expect(dm.body.data.items).toHaveLength(2); // Deleted content remains a tombstone and is omitted from normal history.
    const groupAccess = await request(api).get(`${base}/communities/${ids.communityId}/groups/${ids.groupId}/access`)
      .set(auth(ids.bob)).expect(200);
    expect(groupAccess.body.data.permissions).toMatchObject({ canRead: true, canPost: true });
    await request(api).get(`${base}/conversations/${ids.groupConversationId}/messages`).set(auth(ids.bob)).expect(200);
    await request(api).get(`${base}/conversations/${ids.directId}/messages`).set(auth(ids.outsider)).expect(403);
    await request(api).get(`${base}/conversations/${ids.groupConversationId}/messages`).set(auth(ids.outsider)).expect(403);

    const attachmentId = String(storedFiles[0]!.metadataId);
    const downloaded = await request(api).get(`${base}/conversations/${ids.groupConversationId}/attachments/${attachmentId}/download`)
      .set(auth(ids.bob)).expect(200);
    expect(createHash("sha256").update(downloaded.body).digest("hex")).toBe(storedFiles[0]!.digest);
    await request(api).get(`${base}/conversations/${ids.groupConversationId}/attachments/${attachmentId}/download`)
      .set(auth(ids.outsider)).expect(403);

    const rootRetry = await request(api).post(`${base}/conversations/${ids.directId}/messages`).set(auth(ids.alice)
      ).send({ clientMessageId: "10000000-0000-4000-8000-000000000001", text: "Synthetic timeline root" }).expect(200);
    expect(rootRetry.body.data.id).toBe(ids.rootMessageId);
    const newDraft = { clientMessageId: "30000000-0000-4000-8000-000000000001", text: "Post-restore synthetic message" };
    const saved = await request(api).post(`${base}/conversations/${ids.directId}/messages`).set(auth(ids.alice)).send(newDraft).expect(200);
    expect(saved.body.data.sequence).toBe(4);
    const retried = await request(api).post(`${base}/conversations/${ids.directId}/messages`).set(auth(ids.alice)).send(newDraft).expect(200);
    expect(retried.body.data.id).toBe(saved.body.data.id);
    const afterRetry = await request(api).get(`${base}/conversations/${ids.directId}/messages`).set(auth(ids.alice)).expect(200);
    expect(afterRetry.body.data.items).toHaveLength(3);
    const recovered = await request(api).get(`${base}/conversations/${ids.directId}/changes`).set(auth(ids.alice)).expect(200);
    expect(recovered.body.data.items.at(-1)).toMatchObject({ sequence: 4, text: newDraft.text });
    const unauthorizedGroupSend = await request(api).post(`${base}/conversations/${ids.groupConversationId}/messages`).set(auth(ids.outsider)).send({
      clientMessageId: "30000000-0000-4000-8000-000000000003", text: "Unauthorized" }).expect(403);
    expect(unauthorizedGroupSend.body.code).toBeTruthy();
  } finally {
    await mongoose.disconnect();
  }
}

async function removeOwnedDirectory(directory: string) {
  const target = await realpath(directory);
  const temporaryRoot = await realpath(tmpdir());
  if (dirname(target) !== temporaryRoot || !basename(target).startsWith(backupRootPrefix)) {
    throw new Error("Refusing to remove a backup rehearsal directory outside its owned temp root");
  }
  await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}

describe("experimental chat logical backup and restore rehearsal", () => {
  it.skipIf(!toolsReady)("backs up a quiesced fixture and restores it into a distinct empty replica set", async () => {
    const dumpBinary = dumpTool!;
    const restoreBinary = restoreTool!;
    const startedAt = performance.now();
    const root = await mkdtemp(join(tmpdir(), backupRootPrefix));
    const backupDirectory = join(root, "dump");
    const nativeDiagnostics = process.env.MONGORESTORE_NATIVE_DIAGNOSTICS === "true";
    let source: MongoMemoryReplSet | undefined;
    let destination: MongoMemoryReplSet | undefined;
    let sourceClient: MongoClient | undefined;
    let destinationClient: MongoClient | undefined;
    try {
      await Promise.all([mkdir(join(root, "source-data")), mkdir(join(root, "destination-data"))]);
      const binary = process.env.MONGOD_TEST_BIN
        ? { systemBinary: process.env.MONGOD_TEST_BIN, version: process.env.MONGOD_TEST_VERSION ?? "8.0.4" }
        : undefined;
      source = await MongoMemoryReplSet.create({ binary, replSet: { count: 1, storageEngine: "wiredTiger" },
        instanceOpts: [{ dbPath: join(root, "source-data") }] });
      destination = await MongoMemoryReplSet.create({ binary, replSet: { count: 1, storageEngine: "wiredTiger" },
        instanceOpts: [{ dbPath: join(root, "destination-data") }] });
      const sourceUri = source.getUri(databaseName);
      const destinationUri = destination.getUri(databaseName);
      const sourceToolUri = source.getUri();
      const destinationToolUri = destination.getUri();
      assertLoopbackUri(sourceToolUri);
      assertLoopbackUri(destinationToolUri);
      if (sourceUri === destinationUri || source.getUri() === destination.getUri()) throw new Error("Source and destination identities are not distinct");

      sourceClient = new MongoClient(sourceUri);
      destinationClient = new MongoClient(destinationUri);
      await Promise.all([sourceClient.connect(), destinationClient.connect()]);
      const sourceDb = sourceClient.db(databaseName);
      const destinationDb = destinationClient.db(databaseName);
      const destinationIndexLogs: string[] = [];
      const destinationInstance = destination.servers[0]?.instanceInfo?.instance;
      destinationInstance?.on("instanceSTDOUT", (line: string) => {
        if (/index|build/i.test(line)) {
          try { destinationIndexLogs.push(JSON.parse(line).msg ?? "index-related MongoDB log record"); }
          catch { destinationIndexLogs.push("index-related MongoDB log record"); }
        }
      });
      destinationInstance?.on("instanceSTDERR", (line: string) => {
        if (/index|build/i.test(line)) destinationIndexLogs.push("index-related MongoDB stderr record");
      });
      const sourceHello = await sourceDb.admin().command({ hello: 1 });
      const destinationHello = await destinationDb.admin().command({ hello: 1 });
      if (sourceHello.setName === destinationHello.setName && sourceHello.me === destinationHello.me) {
        throw new Error("Source and destination report the same replica-set identity");
      }
      expect(await destinationDb.listCollections().toArray()).toHaveLength(0);

      const fixture = await seedFixture(sourceDb);
      const sourceCollections = (await sourceDb.listCollections().toArray()).map((item) => item.name).sort();
      const attachmentCount = await sourceDb.collection("experimental_chat_attachments").countDocuments();
      const messageCount = await sourceDb.collection("experimental_chat_messages").countDocuments();
      const conversationCount = await sourceDb.collection("experimental_chat_conversations").countDocuments();
      const gridFiles = await sourceDb.collection("experimental_chat_files.files").countDocuments();
      const gridChunks = await sourceDb.collection("experimental_chat_files.chunks").countDocuments();
      expect(sourceCollections).toEqual(expect.arrayContaining([
        "experimental_chat_conversations", "experimental_chat_messages", "experimental_chat_changes",
        "experimental_chat_reactions", "experimental_chat_read_states", "experimental_chat_attachments",
        "experimental_chat_files.files", "experimental_chat_files.chunks", "users", "communities", "communitygroups", "communitymembers", "blocks"
      ]));
      expect({ conversationCount, messageCount, attachmentCount, gridFiles, gridChunks }).toEqual({
        conversationCount: 2, messageCount: 4, attachmentCount: 5, gridFiles: 4, gridChunks: 4
      });

      const sourceCollectionsBeforeDump = await Promise.all(sourceCollections.map(async (name) => [
        name, await sourceDb.collection(name).find().sort({ _id: 1 }).toArray(),
        await sourceDb.collection(name).listIndexes().toArray()
      ] as const));
      await sourceClient.close();
      sourceClient = undefined; // The fixture is quiescent before the logical dump starts.
      const backupStarted = performance.now();
      await runToolAsync(dumpBinary, ["--uri", sourceToolUri, "--db", databaseName, "--out", backupDirectory]);
      const backupDurationMs = performance.now() - backupStarted;
      const artifactFiles = await (await import("node:fs/promises")).readdir(join(backupDirectory, databaseName));
      expect(artifactFiles).toEqual(expect.arrayContaining(sourceCollections.flatMap((name) => [`${name}.bson`, `${name}.metadata.json`])));
      const artifactBytes = (await Promise.all(artifactFiles.map(async (name) => (await stat(join(backupDirectory, databaseName, name))).size)))
        .reduce((sum, size) => sum + size, 0);

      expect(await destinationDb.listCollections().toArray()).toHaveLength(0);
      const restoreStarted = performance.now();
      const restoreArgs = ["--uri", destinationToolUri, "--numParallelCollections=1",
        "--numInsertionWorkersPerCollection=1", ...(nativeDiagnostics ? ["--verbose"] : ["--noIndexRestore"]),
        `--nsInclude=${databaseName}.*`, backupDirectory];
      let restoreOutput: string;
      let restoreDurationMs: number;
      if (nativeDiagnostics) {
        const chunksMetadata = EJSON.parse(await readFile(join(backupDirectory, databaseName,
          "experimental_chat_files.chunks.metadata.json"), "utf8")) as { indexes?: Record<string, unknown>[] };
        const expectedChunkIndexes = (chunksMetadata.indexes ?? []).map(safeIndexSpec);
        const destinationMongodPid = destination.servers[0]?.instanceInfo?.instance.mongodProcess?.pid;
        const synchronousDiagnostic = process.env.MONGORESTORE_NATIVE_SYNC_DIAGNOSTICS === "true";
        const diagnostic = synchronousDiagnostic
          ? runSynchronousRestoreDiagnostic(restoreBinary, restoreArgs)
          : await runRestoreWithDiagnostics(restoreBinary, restoreArgs, destinationDb, destinationMongodPid);
        restoreDurationMs = diagnostic.durationMs;
        let destinationChunkIndexes: Record<string, unknown>[] = [];
        try {
          destinationChunkIndexes = await destinationDb.collection("experimental_chat_files.chunks").listIndexes().toArray();
        } catch {
          // A partial native restore may not have created the collection or index.
        }
        const report = {
          strategy: "native-index-restore",
          processRunner: synchronousDiagnostic ? "spawnSync (bounded)" : "spawn with diagnostics",
          mongoServerVersion: process.env.MONGOD_TEST_VERSION ?? "8.0.4",
          toolsVersion: spawnSync(restoreBinary, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 2_000 }).stdout.trim(),
          sourceAndDestinationDistinct: sourceHello.setName !== destinationHello.setName || sourceHello.me !== destinationHello.me,
          connectionsLoopbackOnly: true,
          exitCode: diagnostic.exitCode,
          signal: diagnostic.signal,
          timedOut: diagnostic.timedOut,
          spawnErrorCategory: diagnostic.spawnErrorCategory,
          durationMs: diagnostic.durationMs,
          restoreProgress: summarizeRestoreOutput(`${diagnostic.stdout}\n${diagnostic.stderr}`),
          processSamples: diagnostic.processSamples,
          chunkIndexSpecsInBackup: expectedChunkIndexes,
          destinationChunkIndexSpecs: destinationChunkIndexes.map((index) => safeIndexSpec(index as unknown as Record<string, unknown>)),
          currentOpSnapshots: diagnostic.snapshots,
          destinationIndexLogMessages: destinationIndexLogs.slice(-30)
        };
        console.info("MONGORESTORE_NATIVE_DIAGNOSTICS", JSON.stringify(report));
        if (diagnostic.timedOut) {
          if (!synchronousDiagnostic) throw new Error("Asynchronous native mongorestore exceeded its 30-second diagnostic limit");
          return; // The synchronous runner is intentionally retained only to reproduce and characterize the test-harness stall.
        }
        if (diagnostic.exitCode !== 0) {
          throw new Error(`Native mongorestore exited ${diagnostic.exitCode ?? "without a code"}: ${diagnostic.stderr.slice(-2_000)}`);
        }
        restoreOutput = diagnostic.stdout + diagnostic.stderr;
      } else {
        restoreOutput = await runToolAsync(restoreBinary, restoreArgs);
        restoreDurationMs = performance.now() - restoreStarted;
      }
      expect(restoreOutput).toContain("document(s) restored successfully");
      expect(restoreOutput).not.toMatch(/0 document\(s\) restored successfully/);
      const restoredCollections = (await destinationDb.listCollections().toArray()).map((item) => item.name).sort();
      expect(restoredCollections).toEqual(sourceCollections);

      // Restore index definitions from mongodump metadata explicitly only in the
      // fallback strategy. Native diagnostics preserve and verify indexes created
      // by mongorestore itself.
      for (const collectionName of sourceCollections) {
        const metadataPath = join(backupDirectory, databaseName, `${collectionName}.metadata.json`);
        const metadata = EJSON.parse(await readFile(metadataPath, "utf8")) as { indexes?: Record<string, unknown>[] };
        const indexes = metadata.indexes ?? [];
        expect(indexes.length).toBeGreaterThan(0);
        const expectedIndexes = (sourceCollectionsBeforeDump.find(([name]) => name === collectionName)?.[2] ?? [])
          .map((item) => comparableIndex(item as unknown as Record<string, unknown>)).sort((a, b) => String(a.name).localeCompare(String(b.name)));
        expect(indexes.map(comparableIndex).sort((a, b) => String(a.name).localeCompare(String(b.name))))
          .toEqual(expectedIndexes);
        for (const index of indexes) {
          const options = { ...index };
          const key = options.key;
          delete options.key;
          delete options.v;
          delete options.ns;
          delete options.background;
          if (!key || options.name === "_id_") continue;
          await destinationDb.collection(collectionName).createIndex(key as Record<string, 1 | -1>, options);
        }
      }

      const destinationCollectionsAfterRestore = await Promise.all(restoredCollections.map(async (name) => [
        name, await destinationDb.collection(name).find().sort({ _id: 1 }).toArray(),
        await destinationDb.collection(name).listIndexes().toArray()
      ] as const));
      for (const [name, restoredDocuments, restoredIndexes] of destinationCollectionsAfterRestore) {
        const sourceState = sourceCollectionsBeforeDump.find(([sourceName]) => sourceName === name)!;
        expect(restoredDocuments.map((document) => EJSON.stringify(document, { relaxed: false })))
          .toEqual(sourceState[1].map((document) => EJSON.stringify(document, { relaxed: false })));
        expect(restoredIndexes.map((index) => comparableIndex(index as unknown as Record<string, unknown>))
          .sort((a, b) => String(a.name).localeCompare(String(b.name))))
          .toEqual(sourceState[2].map((index) => comparableIndex(index as unknown as Record<string, unknown>))
            .sort((a, b) => String(a.name).localeCompare(String(b.name))));
      }
      for (const file of fixture.storedFiles) {
        const restoredStream = new GridFSBucket(destinationDb, { bucketName: "experimental_chat_files" }).openDownloadStream(file.storageId);
        const restoredChunks: Buffer[] = [];
        for await (const chunk of restoredStream) restoredChunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(restoredChunks);
        expect(bytes.length).toBe(file.bytes.length);
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.digest);
      }

      const applicationRecoveryStarted = performance.now();
      await verifyRestoredApplication(destinationUri, fixture);
      const applicationRecoveryDurationMs = performance.now() - applicationRecoveryStarted;

      // Safe output is aggregate-only; the fixture contains no real user or message data.
      const indexCount = sourceCollectionsBeforeDump.reduce((total, [, , indexes]) => total + indexes.length, 0);
      console.info(JSON.stringify({ fixture: "synthetic", conversations: conversationCount, messages: messageCount,
        attachments: attachmentCount, gridFsFiles: gridFiles, gridFsChunks: gridChunks, backupBytes: artifactBytes,
        indexesVerified: indexCount,
        backupDurationMs: Math.round(backupDurationMs), restoreDurationMs: Math.round(restoreDurationMs),
        applicationRecoveryDurationMs: Math.round(applicationRecoveryDurationMs),
        totalDurationMs: Math.round(performance.now() - startedAt), restoredCollectionCount: restoredCollections.length }));
    } finally {
      await sourceClient?.close().catch(() => {});
      await destinationClient?.close().catch(() => {});
      await destination?.stop();
      await source?.stop();
      await removeOwnedDirectory(root);
    }
  }, 180_000);
});

if (!toolsReady) {
  console.warn("Backup rehearsal not run: set MONGODUMP_BIN and MONGORESTORE_BIN to approved local MongoDB Database Tools executables.");
}
