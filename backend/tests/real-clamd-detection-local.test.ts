import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { User } from "../src/models/user.model.js";
import { sweepExperimentalAttachments } from "../src/modules/experimental-chat/attachment-service.js";
import { ClamdScanner } from "../src/modules/experimental-chat/clamd-scanner.js";
import { ChatAttachment } from "../src/modules/experimental-chat/models/attachment.model.js";
import { ConversationChange } from "../src/modules/experimental-chat/models/conversation-change.model.js";
import { DirectConversation } from "../src/modules/experimental-chat/models/direct-conversation.model.js";
import { DirectMessage } from "../src/modules/experimental-chat/models/direct-message.model.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { createAccessToken } from "../src/utils/tokens.js";

async function shutDownFixtureDaemon() {
  const socket = createConnection({ host: "127.0.0.1", port: 3310, signal: AbortSignal.timeout(5_000) });
  socket.write("zSHUTDOWN\0");
  for await (const _chunk of socket) { /* Drain the shutdown response. */ }
}

it("verifies real detection, cleanup, clean access and outage denial in disposable GridFS", async () => {
  expect(env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN).toBe(true);
  const eicar = await readFile(process.env.STUDYCONNECT_EICAR_PATH!);
  expect(eicar.length).toBe(68);
  expect(createHash("sha256").update(eicar).digest("hex")).toBe("275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f");
  const database = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 60_000 }] });
  try {
    await connectDatabase(database.getUri());
    const users = await User.insertMany(["Uploader", "Peer", "Outsider"].map((name, index) => ({
      fullName: `Scanner Fixture ${name}`, email: `clam-fixture-${index}@college.edu`, rollNumber: `CLAM-TEST-${index}`,
      department: "Computer Science", academicYear: 2, password: "FixturePassword1"
    })));
    const [uploader, peer, outsider] = users.map((user) => user.id) as [string, string, string];
    const gate = (id: string) => [uploader, peer, outsider].includes(id);
    const auth = (id: string) => "Bearer " + createAccessToken(id, "STUDENT");
    const notify = vi.fn(async () => {});
    const http = express();
    http.use(express.json());
    const scanner = new ClamdScanner(3310);
    http.use("/verify", createExperimentalChatRouter(gate, notify, scanner));
    http.use("/legacy", createExperimentalChatRouter(gate, async () => {}));
    expect(await scanner.health()).toMatchObject({ reachable: true, responsive: true, signatureDatabase: "reported_loaded" });
    const opened = await request(http).post("/verify/conversations/direct").set("Authorization", auth(uploader))
      .send({ peerUserId: peer }).expect(200);
    const conversationId = opened.body.data.id;
    const path = `/conversations/${conversationId}`;
    const stage = (prefix: string, key: string, bytes: Buffer) => request(http).put(prefix + path + "/attachments/" + key)
      .set("Authorization", auth(uploader)).attach("file", bytes, { filename: "Notes.txt", contentType: "text/plain" });
    const send = (prefix: string, body: Record<string, unknown>) => request(http).post(prefix + path + "/messages")
      .set("Authorization", auth(uploader)).send({ clientMessageId: randomUUID(), text: "", ...body });
    const download = (attachmentId: string, userId: string) => request(http)
      .get(`/verify${path}/attachments/${attachmentId}/download`).set("Authorization", auth(userId));
    const before = await DirectConversation.findById(conversationId).lean().orFail();
    const rejectionKey = randomUUID();
    const response = await stage("/verify", rejectionKey, eicar);
    if (response.body.code !== "ATTACHMENT_SCAN_REJECTED") {
      throw new Error(`No ClamAV detection verdict: HTTP ${response.status}, ${response.body.code ?? "unknown"}`);
    }
    expect(response.status).toBe(422);
    const infected = await ChatAttachment.findOne({ clientUploadId: rejectionKey }).lean().orFail();
    expect(infected).toMatchObject({ status: "PURGE", scanStatus: "INFECTED", scannedAt: expect.any(Date) });
    await send("/verify", { attachmentIds: [String(infected._id)] }).expect(404);
    await download(String(infected._id), peer).expect(404);
    await download(String(infected._id), outsider).expect(403);
    expect(await DirectConversation.findById(conversationId).lean()).toMatchObject({
      lastSequence: before.lastSequence, lastChangeSeq: before.lastChangeSeq
    });
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    console.log("EICAR: 422 ATTACHMENT_SCAN_REJECTED, PURGE/INFECTED, claim 404, participant download 404, outsider 403; no message, sequence, mutation or hint");

    const cleanBytes = Buffer.from("Harmless notes for the isolated ClamAV detection readiness test.\n");
    const clean = (await stage("/verify", randomUUID(), cleanBytes).expect(200)).body.data;
    const preserved = await ChatAttachment.findById(clean.id).lean().orFail();
    expect(preserved).toMatchObject({ status: "READY", scanStatus: "CLEAN" });
    await send("/verify", { attachmentIds: [clean.id] }).expect(200);
    await ChatAttachment.updateOne({ _id: infected._id }, { $set: { expiresAt: new Date(0) } });
    await sweepExperimentalAttachments();
    expect(await ChatAttachment.findById(infected._id).lean()).toMatchObject({ status: "PURGED", scanStatus: "INFECTED" });
    const db = mongoose.connection.db!;
    expect(await db.collection("experimental_chat_files.files").countDocuments({ _id: infected.storageId })).toBe(0);
    expect(await db.collection("experimental_chat_files.chunks").countDocuments({ files_id: infected.storageId })).toBe(0);
    expect((await download(clean.id, peer).expect(200)).text).toBe(cleanBytes.toString());
    await download(clean.id, outsider).expect(403);
    console.log("Cleanup: rejected fixture bytes retired, unrelated CLEAN attachment preserved; claim and participant download 200, outsider 403");

    // Create synthetic pre-activation records in the same disposable database.
    env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = false;
    const staged = (await stage("/legacy", randomUUID(), Buffer.from("Historical staged fixture.\n")).expect(200)).body.data;
    const legacy = (await stage("/legacy", randomUUID(), Buffer.from("Historical linked fixture.\n")).expect(200)).body.data;
    await send("/legacy", { attachmentIds: [legacy.id] }).expect(200);
    const absent = (await stage("/legacy", randomUUID(), Buffer.from("Missing verdict fixture.\n")).expect(200)).body.data;
    await send("/legacy", { attachmentIds: [absent.id] }).expect(200);
    await ChatAttachment.findByIdAndUpdate(absent.id, { $unset: { scanStatus: 1 } });
    await download(legacy.id, peer).expect(200);
    await download(absent.id, peer).expect(200);
    env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN = true;
    await shutDownFixtureDaemon().catch(() => {});
    await expect.poll(async () => (await scanner.health()).reachable, { timeout: 20_000 }).toBe(false);
    const unavailableKey = randomUUID();
    expect((await stage("/verify", unavailableKey, cleanBytes).expect(503)).body.code).toBe("ATTACHMENT_SCAN_UNAVAILABLE");
    expect(await ChatAttachment.findOne({ clientUploadId: unavailableKey }).lean()).toMatchObject({
      status: "PURGE", scanStatus: "SCAN_FAILED"
    });
    await send("/verify", { attachmentIds: [staged.id] }).expect(404);
    await download(legacy.id, peer).expect(404);
    await download(absent.id, peer).expect(404);
    await download(clean.id, peer).expect(200);
    await send("/verify", { text: "Text messages remain available." }).expect(200);
    console.log("Outage: new upload 503 SCAN_FAILED, unscanned claim and downloads 404, CLEAN download and text send 200");
  } finally {
    await disconnectDatabase();
    await database.stop();
  }
}, 150_000);
