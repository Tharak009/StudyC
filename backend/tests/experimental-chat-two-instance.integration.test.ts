import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import mongoose, { Types } from "mongoose";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { io as ioClient, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccessToken } from "../src/utils/tokens.js";

const ids = {
  alice: "673000000000000000000001", bob: "673000000000000000000002",
  outsider: "673000000000000000000003", rateLocal: "673000000000000000000004", rateSocket: "673000000000000000000006",
  rateSplit: "673000000000000000000005", community: "673000000000000000000010",
  group: "673000000000000000000011"
};
const databaseName = "studyconnect_two_instance_fixture";
const base = "/api/experimental-chat/v1";
const auth = (id: string) => `Bearer ${createAccessToken(id, "STUDENT")}`;
const token = (id: string) => createAccessToken(id, "STUDENT");
const workerPath = join(process.cwd(), "tests/helpers/experimental-chat-instance-worker.ts");
const workers: ChildProcess[] = [];
const sockets: Socket[] = [];
let mongo: MongoMemoryReplSet | undefined;
let client: MongoClient | undefined;
let db: import("mongodb").Db;
let urls: string[] = [];
let workerEnv: NodeJS.ProcessEnv;
let workerPorts: number[] = [];

async function freePort() {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a loopback port");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function startWorker(port: number) {
  const child = fork(workerPath, [], { cwd: process.cwd(), execArgv: ["--import", "tsx"], env: { ...workerEnv, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe", "ipc"] });
  workers.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2_000); });
  return new Promise<ChildProcess>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Backend worker startup timeout: ${stderr}`)), 20_000);
    child.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Backend worker exited ${code}: ${stderr}`)); });
    child.on("message", (message: unknown) => {
      if (message && typeof message === "object" && (message as { type?: string }).type === "ready") {
        clearTimeout(timeout);
        resolve(child);
      } else if (message && typeof message === "object" && (message as { type?: string }).type === "error") {
        clearTimeout(timeout);
        reject(new Error(`Backend worker startup failed: ${(message as { message?: string }).message ?? "unknown"}`));
      }
    });
  });
}

async function stopWorker(child: ChildProcess) {
  if (child.exitCode !== null || child.killed) return;
  child.send({ type: "stop" });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => {
    timeout = setTimeout(resolve, 5_000);
  })]);
  if (timeout) clearTimeout(timeout);
  if (child.exitCode === null) child.kill("SIGTERM");
}

async function sweepWorker(child: ChildProcess) {
  const requestId = randomUUID();
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Cleanup worker test command timed out")), 10_000);
    const listener = (message: unknown) => {
      if (!message || typeof message !== "object" || (message as { requestId?: string }).requestId !== requestId) return;
      clearTimeout(timeout);
      child.off("message", listener);
      if ((message as { type?: string }).type === "sweep-complete") resolve();
      else reject(new Error("Disposable attachment cleanup returned an error"));
    };
    child.on("message", listener);
    child.send({ type: "sweep", requestId });
  });
}

async function relayCommand(child: ChildProcess, type: "relay-stop" | "relay-start") {
  const requestId = randomUUID();
  const expected = type === "relay-stop" ? "relay-stopped" : "relay-started";
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Change relay test command timed out")), 5_000);
    const listener = (message: unknown) => {
      if (!message || typeof message !== "object" || (message as { requestId?: string }).requestId !== requestId) return;
      clearTimeout(timeout);
      child.off("message", listener);
      if ((message as { type?: string }).type === expected) resolve();
      else reject(new Error("Change relay test command failed"));
    };
    child.on("message", listener);
    child.send({ type, requestId });
  });
}

async function api(instance: number, path: string, userId: string, init: RequestInit = {}) {
  return fetch(`${urls[instance]}${base}${path}`, {
    ...init,
    headers: { Authorization: auth(userId), ...(init.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}), ...init.headers }
  });
}

async function json(response: Response) {
  return response.json() as Promise<{ data?: Record<string, unknown>; code?: string }>;
}

async function connectSocket(instance: number, userId: string) {
  const socket = ioClient(`${urls[instance]}/experimental-chat`, {
    auth: { token: token(userId) }, transports: ["websocket"], forceNew: true, reconnection: false, autoConnect: false
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Socket connect timeout")), 8_000);
    socket.once("connect", () => { clearTimeout(timer); resolve(); });
    socket.once("connect_error", (error) => { clearTimeout(timer); reject(error); });
    socket.connect();
  });
  return socket;
}

const socketAck = (socket: Socket, event: string, payload: unknown) => socket.timeout(5_000).emitWithAck(event, payload);

async function noSocketEvent(socket: Socket, event: string, durationMs: number) {
  let received = false;
  const listener = () => { received = true; };
  socket.once(event, listener);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  socket.off(event, listener);
  return received;
}

async function waitForSocketEvent(socket: Socket, event: string, durationMs = 4_000) {
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, listener); reject(new Error(`Timed out waiting for ${event}`)); }, durationMs);
    const listener = (value: unknown) => { clearTimeout(timer); resolve(value); };
    socket.once(event, listener);
  });
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = mongo.getUri(databaseName);
  await mongoose.connect(uri, { autoIndex: false });
  client = new MongoClient(uri);
  await client.connect();
  db = client.db(databaseName);
  const userIds = [ids.alice, ids.bob, ids.outsider, ids.rateLocal, ids.rateSplit, ids.rateSocket].map((id) => new Types.ObjectId(id));
  await db.collection("users").insertMany(userIds.map((id, index) => ({ _id: id, fullName: `Fixture ${index}`,
    email: `two-instance-${index}@college.edu`, rollNumber: `TWO-INSTANCE-${index}`, department: "Computer Science",
    academicYear: 2, password: "synthetic-test-only", status: "ACTIVE", role: "STUDENT", createdAt: new Date(), updatedAt: new Date() })));
  await db.collection("communities").insertOne({ _id: new Types.ObjectId(ids.community), name: "Isolated test community",
    slug: "two-instance-fixture", owner: new Types.ObjectId(ids.alice), status: "ACTIVE", isDeleted: false });
  await db.collection("communitygroups").insertOne({ _id: new Types.ObjectId(ids.group), communityId: new Types.ObjectId(ids.community),
    name: "Discussion", createdBy: new Types.ObjectId(ids.alice), streamChannelId: "synthetic-only", status: "ACTIVE",
    type: "DISCUSSION", isAnnouncement: false, isDeleted: false });
  await db.collection("communitymembers").insertMany([
    { communityId: new Types.ObjectId(ids.community), userId: new Types.ObjectId(ids.alice), role: "OWNER", status: "ACTIVE" },
    { communityId: new Types.ObjectId(ids.community), userId: new Types.ObjectId(ids.bob), role: "MEMBER", status: "ACTIVE" }
  ]);
  workerEnv = { ...process.env, NODE_ENV: "test", DOTENV_CONFIG_PATH: join(process.cwd(), ".test-tmp/no-dotenv"),
    MONGODB_URI: uri, JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET ?? "two-instance-test-secret-01234567890123456789",
    EXPERIMENTAL_CHAT_ENABLED: "true", EXPERIMENTAL_CHAT_ACCOUNT_IDS: [ids.alice, ids.bob, ids.outsider, ids.rateLocal, ids.rateSplit, ids.rateSocket].join(","),
    EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN: "false", EXPERIMENTAL_CHAT_CLAMD_PORT: "", STORAGE_MODE: "LOCAL", B2_ENABLED: "false" };
  urls = [];
  workerPorts = [await freePort(), await freePort()];
  await startWorker(workerPorts[0]!);
  await startWorker(workerPorts[1]!);
  urls = workerPorts.map((port) => `http://127.0.0.1:${port}`);
}, 60_000);

afterAll(async () => {
  sockets.forEach((socket) => socket.disconnect());
  await Promise.all(workers.map(stopWorker));
  await client?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe("experimental chat across independent backend instances", () => {
  it("shares committed state, change hints, and rate budgets while retaining ephemeral process-local typing", async () => {
    const metrics = { successfulSendAttempts: 0, firstSendMs: 0, crossInstanceDmHintMs: 0, concurrentEightSendBatchMs: 0,
      commitToOtherInstanceReadMs: 0, revocationMs: 0, instanceRestartMs: 0 };
    const created = await api(0, "/conversations/direct", ids.alice, { method: "POST", body: JSON.stringify({ peerUserId: ids.bob }) });
    expect(created.status).toBe(200);
    const conversationId = String((await json(created)).data?.id);
    expect(conversationId).toMatch(/^[a-f0-9]{24}$/);
    const groupOpen = await api(0, `/communities/${ids.community}/groups/${ids.group}/conversation`, ids.alice,
      { method: "POST", body: "{}" });
    expect(groupOpen.status).toBe(200);
    const groupConversationId = String((await json(groupOpen)).data?.id);

    const bobDmSocket = await connectSocket(1, ids.bob);
    expect(await socketAck(bobDmSocket, "conversation:subscribe", { conversationId })).toMatchObject({ ok: true });
    const aliceDmSocket = await connectSocket(0, ids.alice);
    expect(await socketAck(aliceDmSocket, "conversation:subscribe", { conversationId })).toMatchObject({ ok: true });
    const dmHintStarted = performance.now();
    let dmHintCount = 0;
    const countDmHint = () => { dmHintCount++; };
    bobDmSocket.on("conversation:changed", countDmHint);
    const dmHintReceived = waitForSocketEvent(bobDmSocket, "conversation:changed", 3_000);
    const firstId = randomUUID();
    const firstSendStarted = performance.now();
    const firstSend = await api(0, `/conversations/${conversationId}/messages`, ids.alice,
      { method: "POST", body: JSON.stringify({ clientMessageId: firstId, text: "cross-instance DM" }) });
    metrics.successfulSendAttempts++;
    metrics.firstSendMs = performance.now() - firstSendStarted;
    expect(firstSend.status).toBe(200);
    const dmHint = await dmHintReceived as { conversationId: string; sequence: number };
    expect(dmHint).toEqual({ conversationId, sequence: 1 });
    metrics.crossInstanceDmHintMs = performance.now() - dmHintStarted;
    await new Promise((resolve) => setTimeout(resolve, 100));
    bobDmSocket.off("conversation:changed", countDmHint);
    expect(dmHintCount).toBe(1);
    const recoveryStarted = performance.now();
    const bobHistory = await api(1, `/conversations/${conversationId}/messages`, ids.bob);
    metrics.commitToOtherInstanceReadMs = performance.now() - recoveryStarted;
    expect((await json(bobHistory)).data?.items).toMatchObject([expect.objectContaining({ text: "cross-instance DM", sequence: 1 })]);
    const typingReceived = waitForSocketEvent(bobDmSocket, "typing:changed", 400).then(() => true, () => false);
    expect(await socketAck(aliceDmSocket, "typing:start", { conversationId })).toMatchObject({ ok: true });
    expect(await typingReceived).toBe(false);

    const aliceHintReceived = waitForSocketEvent(aliceDmSocket, "conversation:changed", 3_000);
    const reverse = await api(1, `/conversations/${conversationId}/messages`, ids.bob,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "reverse direction" }) });
    expect(reverse.status).toBe(200);
    expect((await json(await api(0, `/conversations/${conversationId}/messages`, ids.alice))).data?.items)
      .toMatchObject([expect.objectContaining({ sequence: 1 }), expect.objectContaining({ sequence: 2 })]);
    expect(await aliceHintReceived).toMatchObject({ conversationId, sequence: 2 });

    // Interrupt only B's relay. The durable mutation feed remains authoritative during the gap.
    const beforeRelayInterruption = await json(await api(1, `/conversations/${conversationId}/messages`, ids.bob));
    const relayCursor = String(beforeRelayInterruption.data?.mutationCursor);
    await relayCommand(workers[1]!, "relay-stop");
    let missedHintCount = 0;
    const countMissedHint = () => { missedHintCount++; };
    bobDmSocket.on("conversation:changed", countMissedHint);
    const duringRelayInterruption = await api(0, `/conversations/${conversationId}/messages`, ids.alice,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "durable recovery during relay outage" }) });
    expect(duringRelayInterruption.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(missedHintCount).toBe(0);
    const recoveredDuringOutage = await json(await api(1,
      `/conversations/${conversationId}/changes?cursor=${encodeURIComponent(relayCursor)}`, ids.bob));
    expect(recoveredDuringOutage.data?.events).toMatchObject([expect.objectContaining({ kind: "MESSAGE_CREATED" })]);
    expect(recoveredDuringOutage.data?.items).toMatchObject([expect.objectContaining({ text: "durable recovery during relay outage" })]);
    await relayCommand(workers[1]!, "relay-start");
    const afterRelayRestartHint = waitForSocketEvent(bobDmSocket, "conversation:changed", 5_000);
    const afterRelayRestartSend = await api(0, `/conversations/${conversationId}/messages`, ids.alice,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "relay resubscribed" }) });
    expect(afterRelayRestartSend.status).toBe(200);
    expect(await afterRelayRestartHint).toMatchObject({ conversationId, sequence: expect.any(Number) });
    bobDmSocket.off("conversation:changed", countMissedHint);

    const competingId = randomUUID();
    const competingBody = JSON.stringify({ clientMessageId: competingId, text: "same key retry across instances" });
    const duplicate = await Promise.all([
      api(0, `/conversations/${conversationId}/messages`, ids.alice, { method: "POST", body: competingBody }),
      api(1, `/conversations/${conversationId}/messages`, ids.alice, { method: "POST", body: competingBody })
    ]);
    expect(duplicate.map((response) => response.status)).toEqual([200, 200]);
    expect((await json(duplicate[0]!)).data?.id).toBe((await json(duplicate[1]!)).data?.id);
    const afterDuplicate = await json(await api(1, `/conversations/${conversationId}/messages`, ids.bob));
    expect((afterDuplicate.data?.items as Array<{ text: string }>).filter((item) => item.text === "same key retry across instances")).toHaveLength(1);
    const concurrentBodies = Array.from({ length: 8 }, () => ({ clientMessageId: randomUUID(), text: "bounded concurrent cross-instance send" }));
    const concurrentStarted = performance.now();
    const concurrentSends = await Promise.all(concurrentBodies.map((body, index) =>
      api(index % 2, `/conversations/${conversationId}/messages`, index % 2 ? ids.bob : ids.alice,
        { method: "POST", body: JSON.stringify(body) })));
    metrics.successfulSendAttempts += concurrentSends.filter((response) => response.status === 200).length;
    metrics.concurrentEightSendBatchMs = performance.now() - concurrentStarted;
    expect(concurrentSends.every((response) => response.status === 200)).toBe(true);
    const concurrentHistory = await json(await api(1, `/conversations/${conversationId}/messages`, ids.bob));
    const concurrentItems = (concurrentHistory.data?.items as Array<{ sequence: number; text: string }>).filter((item) => item.text === "bounded concurrent cross-instance send");
    expect(concurrentItems).toHaveLength(8);
    expect(new Set(concurrentItems.map((item) => item.sequence)).size).toBe(8);

    const firstMessageId = String((await json(firstSend)).data?.id);
    const reply = await api(1, `/conversations/${conversationId}/messages`, ids.bob,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "cross-process reply",
        replyToMessageId: firstMessageId, threadRootId: firstMessageId }) });
    expect(reply.status).toBe(200);
    const thread = await api(0, `/conversations/${conversationId}/messages/${firstMessageId}/thread`, ids.alice);
    expect((await json(thread)).data?.items).toMatchObject([expect.objectContaining({ text: "cross-process reply" })]);
    const edited = await api(0, `/conversations/${conversationId}/messages/${firstMessageId}`, ids.alice,
      { method: "PATCH", body: JSON.stringify({ text: "edited across instances", expectedRevision: 2 }) });
    expect(edited.status).toBe(200);
    const editedHistory = await json(await api(1, `/conversations/${conversationId}/messages`, ids.bob));
    expect((editedHistory.data?.items as Array<{ id: string; text: string; revision: number }>).find((item) => item.id === firstMessageId))
      .toMatchObject({ id: firstMessageId, text: "edited across instances", revision: 3 });
    expect((await api(1, `/conversations/${conversationId}/messages/${firstMessageId}/reaction`, ids.bob,
      { method: "PUT", body: JSON.stringify({ emoji: "👍", active: true }) })).status).toBe(200);
    expect((await api(0, `/conversations/${conversationId}/messages/${firstMessageId}`, ids.alice, { method: "DELETE" })).status).toBe(200);
    const tombstoneHistory = await json(await api(1, `/conversations/${conversationId}/messages`, ids.bob));
    expect((tombstoneHistory.data?.items as Array<{ id: string; text: string; deletedAt?: string }>).find((item) => item.id === firstMessageId))
      .toMatchObject({ text: "", deletedAt: expect.any(String) });
    const recoveredMutations = await json(await api(1, `/conversations/${conversationId}/changes?cursor=${encodeURIComponent(`mut.${conversationId}.0`)}`, ids.bob));
    expect((recoveredMutations.data?.events as Array<{ kind: string }>).map((event) => event.kind))
      .toEqual(expect.arrayContaining(["MESSAGE_EDITED", "MESSAGE_DELETED", "REACTION_ADDED", "THREAD_UPDATED"]));

    const groupSocket = await connectSocket(1, ids.bob);
    expect(await socketAck(groupSocket, "conversation:subscribe", { conversationId: groupConversationId })).toMatchObject({ ok: true });
    const outsiderSocket = await connectSocket(1, ids.outsider);
    expect(await socketAck(outsiderSocket, "conversation:subscribe", { conversationId: groupConversationId }))
      .toMatchObject({ ok: false, code: "ACCESS_DENIED" });
    let outsiderHint = false;
    outsiderSocket.on("conversation:changed", () => { outsiderHint = true; });
    const groupHint = waitForSocketEvent(groupSocket, "conversation:changed", 3_000);
    const groupSend = await api(0, `/conversations/${groupConversationId}/messages`, ids.alice,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "cross-instance group" }) });
    expect(groupSend.status).toBe(200);
    expect(await groupHint).toMatchObject({ conversationId: groupConversationId, sequence: 1 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(outsiderHint).toBe(false);
    expect((await json(await api(1, `/conversations/${groupConversationId}/messages`, ids.bob))).data?.items)
      .toMatchObject([expect.objectContaining({ text: "cross-instance group", sequence: 1 })]);

    await db.collection("communitymembers").updateOne({ communityId: new Types.ObjectId(ids.community), userId: new Types.ObjectId(ids.bob) },
      { $set: { status: "MUTED" } });
    expect((await api(1, `/conversations/${groupConversationId}/messages`, ids.bob)).status).toBe(200);
    expect((await api(1, `/conversations/${groupConversationId}/messages`, ids.bob,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "muted attempt" }) })).status).toBe(403);
    await db.collection("communitymembers").updateOne({ communityId: new Types.ObjectId(ids.community), userId: new Types.ObjectId(ids.bob) },
      { $set: { status: "ACTIVE" } });

    const revokeStarted = performance.now();
    const revoked = waitForSocketEvent(groupSocket, "conversation:accessRevoked", 5_000);
    await db.collection("communitymembers").updateOne({ communityId: new Types.ObjectId(ids.community), userId: new Types.ObjectId(ids.bob) },
      { $set: { status: "LEFT" } });
    await revoked;
    metrics.revocationMs = performance.now() - revokeStarted;
    expect((await api(1, `/conversations/${groupConversationId}/messages`, ids.bob)).status).toBe(403);
    expect((await api(1, `/conversations/${groupConversationId}/messages`, ids.bob,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "revoked attempt" }) })).status).toBe(403);

    const notesForm = new FormData();
    notesForm.append("file", new Blob(["synthetic two-instance notes\n"], { type: "text/plain" }), "notes.txt");
    const upload = await api(0, `/conversations/${conversationId}/attachments/${randomUUID()}`, ids.alice,
      { method: "PUT", body: notesForm });
    expect(upload.status).toBe(200);
    const attachmentId = String((await json(upload)).data?.id);
    const attachmentMessage = await api(0, `/conversations/${conversationId}/messages`, ids.alice,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "attached", attachmentIds: [attachmentId] }) });
    expect(attachmentMessage.status).toBe(200);
    const allowedDownload = await api(1, `/conversations/${conversationId}/attachments/${attachmentId}/download`, ids.bob);
    expect(allowedDownload.status).toBe(200);
    expect(await allowedDownload.text()).toBe("synthetic two-instance notes\n");
    expect((await api(1, `/conversations/${conversationId}/attachments/${attachmentId}/download`, ids.outsider)).status).toBe(403);

    const stagedForm = new FormData();
    stagedForm.append("file", new Blob(["expired staged bytes\n"], { type: "text/plain" }), "staged.txt");
    const stagedResponse = await api(0, `/conversations/${conversationId}/attachments/${randomUUID()}`, ids.alice,
      { method: "PUT", body: stagedForm });
    expect(stagedResponse.status).toBe(200);
    const stagedAttachmentId = String((await json(stagedResponse)).data?.id);
    const stagedRow = await db.collection("experimental_chat_attachments").findOne({ _id: new Types.ObjectId(stagedAttachmentId) });
    expect(stagedRow?.status).toBe("READY");
    await db.collection("experimental_chat_attachments").updateOne({ _id: stagedRow!._id }, { $set: { expiresAt: new Date(0) } });
    await Promise.all([sweepWorker(workers[0]!), sweepWorker(workers[1]!)]);
    expect((await db.collection("experimental_chat_attachments").findOne({ _id: stagedRow!._id }))?.status).toBe("PURGED");
    expect(await db.collection("experimental_chat_files.files").countDocuments({ _id: stagedRow!.storageId })).toBe(0);
    expect(await db.collection("experimental_chat_files.chunks").countDocuments({ files_id: stagedRow!.storageId })).toBe(0);
    const attachedRow = await db.collection("experimental_chat_attachments").findOne({ _id: new Types.ObjectId(attachmentId) });
    expect(attachedRow?.status).toBe("ATTACHED");
    expect(await db.collection("experimental_chat_files.files").countDocuments({ _id: attachedRow!.storageId })).toBe(1);

    await db.collection("blocks").insertOne({ blocker: new Types.ObjectId(ids.bob), blocked: new Types.ObjectId(ids.alice) });
    expect((await api(1, `/conversations/${conversationId}/messages`, ids.bob)).status).toBe(403);
    expect((await api(0, `/conversations/${conversationId}/messages`, ids.alice)).status).toBe(403);
    await db.collection("blocks").deleteMany({});

    await db.collection("users").updateOne({ _id: new Types.ObjectId(ids.outsider) }, { $set: { status: "SUSPENDED" } });
    expect((await api(1, `/conversations/${conversationId}/messages`, ids.outsider)).status).toBe(403);
    await db.collection("users").updateOne({ _id: new Types.ObjectId(ids.outsider) }, { $set: { status: "ACTIVE" } });

    const sendStatus = async (instance: number, userId: string) => {
      const response = await api(instance, "/conversations/not-an-id/messages", userId,
        { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "invalid id for limit probe" }) });
      return response.status;
    };
    const localWindow = await Promise.all(Array.from({ length: 61 }, () => sendStatus(0, ids.rateLocal)));
    expect(localWindow.filter((status) => status === 429)).toHaveLength(1);
    const rateConversationResponse = await api(0, "/conversations/direct", ids.alice,
      { method: "POST", body: JSON.stringify({ peerUserId: ids.rateSplit }) });
    expect(rateConversationResponse.status).toBe(200);
    const rateConversationId = String((await json(rateConversationResponse)).data?.id);
    const splitWindows = await Promise.all([
      ...Array.from({ length: 31 }, () => sendStatus(0, ids.rateSplit)),
      ...Array.from({ length: 31 }, () => sendStatus(1, ids.rateSplit))
    ]);
    expect(splitWindows).toHaveLength(62);
    expect(splitWindows.filter((status) => status === 429)).toHaveLength(2);
    expect(splitWindows.filter((status) => status !== 429)).toHaveLength(60);
    expect(await db.collection("experimental_chat_messages").countDocuments({ conversationId: new Types.ObjectId(rateConversationId) })).toBe(0);
    expect((await db.collection("experimental_chat_conversations").findOne({ _id: new Types.ObjectId(rateConversationId) }))?.lastSequence).toBe(0);

    const mixedRateConversation = await api(0, "/conversations/direct", ids.alice,
      { method: "POST", body: JSON.stringify({ peerUserId: ids.rateSocket }) });
    expect(mixedRateConversation.status).toBe(200);
    const mixedConversationId = String((await json(mixedRateConversation)).data?.id);
    const restBeforeSocket = await Promise.all(Array.from({ length: 31 }, () => sendStatus(0, ids.rateSocket)));
    expect(restBeforeSocket.some((status) => status === 429)).toBe(false);
    const rateSocketA = await connectSocket(1, ids.rateSocket);
    const rateSocketB = await connectSocket(1, ids.rateSocket);
    expect(await socketAck(rateSocketA, "conversation:subscribe", { conversationId: mixedConversationId })).toMatchObject({ ok: true });
    expect(await socketAck(rateSocketB, "conversation:subscribe", { conversationId: mixedConversationId })).toMatchObject({ ok: true });
    const socketWriteAcks = [] as Array<{ ok: boolean; code?: string }>;
    for (let index = 0; index < 30; index++) {
      socketWriteAcks.push(await socketAck(index % 2 ? rateSocketA : rateSocketB, "message:send", {
        conversationId: mixedConversationId, clientMessageId: randomUUID(), text: `mixed HTTP/socket ${index}`
      }) as { ok: boolean; code?: string });
    }
    expect(socketWriteAcks.filter((result) => !result.ok && result.code === "RATE_LIMITED")).toHaveLength(1);
    expect(socketWriteAcks.filter((result) => result.ok)).toHaveLength(29);
    expect((await db.collection("experimental_chat_conversations").findOne({ _id: new Types.ObjectId(mixedConversationId) }))?.lastSequence).toBe(29);

    const uploadLimitStatuses = await Promise.all([
      ...Array.from({ length: 9 }, () => api(0, `/conversations/${rateConversationId}/attachments/${randomUUID()}`, ids.rateSplit, { method: "PUT" })),
      ...Array.from({ length: 9 }, () => api(1, `/conversations/${rateConversationId}/attachments/${randomUUID()}`, ids.rateSplit, { method: "PUT" }))
    ]);
    expect(uploadLimitStatuses.filter((response) => response.status === 429)).toHaveLength(2);
    expect(uploadLimitStatuses.filter((response) => response.status !== 429).every((response) => response.status === 415)).toBe(true);

    const rawConversation = await db.collection("experimental_chat_conversations").findOne({ _id: new Types.ObjectId(conversationId) });
    const changes = await db.collection("experimental_chat_changes").find({ conversationId: new Types.ObjectId(conversationId) }).sort({ changeSeq: 1 }).toArray();
    expect(rawConversation?.lastSequence).toBeGreaterThanOrEqual(5);
    expect(rawConversation?.lastChangeSeq).toBe(changes.length);
    expect(changes.map((change) => change.changeSeq)).toEqual(changes.map((_, index) => index + 1));

    expect(await noSocketEvent(groupSocket, "conversation:changed", 100)).toBe(false);
    const beforeRestartHistory = await json(await api(1, `/conversations/${conversationId}/messages`, ids.bob));
    const beforeRestartCursor = String(beforeRestartHistory.data?.mutationCursor);

    const restartStarted = performance.now();
    const disconnect = waitForSocketEvent(aliceDmSocket, "disconnect", 5_000);
    await stopWorker(workers[0]!);
    await disconnect;
    const replacement = await startWorker(workerPorts[0]!);
    workers[0] = replacement;
    const reconnect = waitForSocketEvent(aliceDmSocket, "connect", 8_000);
    aliceDmSocket.connect();
    await reconnect;
    metrics.instanceRestartMs = performance.now() - restartStarted;
    expect(await socketAck(aliceDmSocket, "conversation:subscribe", { conversationId })).toMatchObject({ ok: true });
    const afterRestart = await api(0, `/conversations/${conversationId}/messages`, ids.alice,
      { method: "POST", body: JSON.stringify({ clientMessageId: randomUUID(), text: "after instance restart" }) });
    expect(afterRestart.status).toBe(200);
    const restartChanges = await json(await api(1,
      `/conversations/${conversationId}/changes?cursor=${encodeURIComponent(beforeRestartCursor)}`, ids.bob));
    expect(restartChanges.data?.events).toMatchObject([expect.objectContaining({ kind: "MESSAGE_CREATED" })]);
    console.info("TWO_INSTANCE_METRICS", JSON.stringify({ ...metrics,
      localRateLimitStatuses: { sameInstance: localWindow.filter((status) => status === 429).length,
        splitAcrossInstances: splitWindows.filter((status) => status === 429).length,
        splitUploadAcrossInstances: uploadLimitStatuses.filter((response) => response.status === 429).length },
      notificationPropagation: "MongoDB change stream; recipient authorization rechecked on each instance",
      typingPropagation: "process-local; not observed cross-instance" }));
  }, 180_000);
}, 180_000);
