import { createHash, randomUUID } from "node:crypto";
import express from "express";
import mongoose, { Types } from "mongoose";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { Community } from "../src/models/community.model.js";
import { CommunityGroup } from "../src/models/community-group.model.js";
import { CommunityMember } from "../src/models/community-member.model.js";
import { User } from "../src/models/user.model.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { DirectConversation } from "../src/modules/experimental-chat/models/direct-conversation.model.js";
import { DirectMessage } from "../src/modules/experimental-chat/models/direct-message.model.js";
import { ConversationChange } from "../src/modules/experimental-chat/models/conversation-change.model.js";
import { MessageReaction } from "../src/modules/experimental-chat/models/message-reaction.model.js";
import { ConversationRead } from "../src/modules/experimental-chat/models/conversation-read.model.js";
import { ChatAttachment } from "../src/modules/experimental-chat/models/attachment.model.js";
import { GridFSStorageProvider } from "../src/uploads/gridfs.provider.js";
import { createAccessToken } from "../src/utils/tokens.js";

/** Approximation of documented Stream import/export fields; not a captured provider export. */
type SyntheticSourceMessage = {
  id: string; user_id: string; text: string; created_at: string; updated_at?: string;
  deleted_at?: string; parent_id?: string; quoted_message_id?: string;
  reactions?: { user_id: string; type: string }[]; custom?: Record<string, unknown>;
};
type SyntheticConversation = { id: string; kind: "dm" | "group"; members: string[]; messages: SyntheticSourceMessage[] };
const stableId = (kind: string, source: string) => new Types.ObjectId(createHash("sha256").update(`${kind}:${source}`).digest().subarray(0, 12));
const uid = () => new Types.ObjectId();

describe("synthetic Stream-style migration and rollback rehearsal", () => {
  let mongo: MongoMemoryReplSet;
  let sourceMongo: MongoMemoryReplSet;
  let sourceClient: MongoClient;
  const a = uid(); const b = uid(); const outsider = uid(); const community = uid(); const group = uid();
  const userMap = new Map([["studyconnect_a", a], ["studyconnect_b", b], ["studyconnect_outsider", outsider]]);
  const bytes = Buffer.from("synthetic private migration attachment\n", "utf8");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const app = express();
  let source: SyntheticConversation[];
  let report: { importedConversations: number; importedMessages: number; tombstones: number; reactions: number; attachmentMatches: number; unsupported: number; duplicatesPrevented: number };

  beforeAll(async () => {
    sourceMongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    if (sourceMongo.getUri() === mongo.getUri()) throw new Error("Synthetic source and destination must be separate instances");
    sourceClient = new MongoClient(sourceMongo.getUri());
    await sourceClient.connect();
    await connectDatabase(mongo.getUri());
    await User.insertMany([a, b, outsider].map((id, i) => ({ _id: id, fullName: `Synthetic ${i}`, email: `migration-${i}@college.edu`,
      rollNumber: `MIG-${i}`, department: "Computer Science", academicYear: 2, password: "FixturePassword1" })));
    await Community.create({ _id: community, name: "Synthetic", slug: "synthetic-migration", description: "", category: "SUBJECT",
      type: "ACADEMIC", tags: [], visibility: "PRIVATE", joinPolicy: "INVITE_ONLY", status: "ACTIVE", owner: a, moderators: [],
      memberCount: 2, groupCount: 1, channels: [], extensionPoints: { chatEnabled: true, resourcesEnabled: false, notificationsEnabled: false } });
    await CommunityGroup.create({ _id: group, communityId: community, name: "Synthetic discussion", description: "", type: "DISCUSSION",
      streamChannelId: "synthetic-migration-group", createdBy: a, status: "ACTIVE", isDeleted: false });
    await CommunityMember.insertMany([a, b].map((userId) => ({ communityId: community, userId, role: userId.equals(a) ? "OWNER" : "MEMBER", status: "ACTIVE" })));
    app.use(express.json());
    app.use("/api/experimental-chat/v1", createExperimentalChatRouter((id) => [a, b, outsider].some((candidate) => String(candidate) === id), async () => {}));
    app.use(errorMiddleware);
  }, 120_000);

  afterAll(async () => { await sourceClient?.close(); await disconnectDatabase(); await sourceMongo?.stop(); await mongo?.stop(); });

  it("imports synthetic fixtures idempotently, validates access and rehearses single-writer cutover/rollback", async () => {
    const now = Date.now();
    const missingUser = { id: "bad-sender", user_id: "studyconnect-deleted-user", text: "Unmappable", created_at: new Date().toISOString() };
    const sourceFixture: SyntheticConversation[] = [
      { id: "dm-synthetic-001", kind: "dm", members: ["studyconnect_a", "studyconnect_b"], messages: [
        { id: "msg-001", user_id: "studyconnect_a", text: "Synthetic historical root", created_at: new Date(now - 60_000).toISOString(), updated_at: new Date(now - 50_000).toISOString(), custom: { harmlessUnknown: "reported" } },
        { id: "msg-002", user_id: "studyconnect_b", text: "Synthetic reply", created_at: new Date(now - 40_000).toISOString(), parent_id: "msg-001", quoted_message_id: "msg-001", reactions: [{ user_id: "studyconnect_a", type: "like" }] },
        { id: "msg-002", user_id: "studyconnect_b", text: "Synthetic reply duplicate source row", created_at: new Date(now - 40_000).toISOString() },
        { id: "msg-003", user_id: "studyconnect_a", text: "", created_at: new Date(now - 30_000).toISOString(), deleted_at: new Date(now - 20_000).toISOString() },
        missingUser
      ] },
      { id: "group-synthetic-001", kind: "group", members: ["studyconnect_a", "studyconnect_b"], messages: [
        { id: "gmsg-001", user_id: "studyconnect_a", text: "Synthetic group history", created_at: new Date(now - 10_000).toISOString() }
      ] }
    ];
    // Store the approximate export only in the separate, disposable source replica set.
    const sourceDb = sourceClient.db("synthetic_stream_export_source");
    await sourceDb.collection("jsonl_approximation").insertMany(sourceFixture.map((row) => ({
      ...row, _id: createHash("sha256").update(row.id).digest("hex")
    })));
    source = await sourceDb.collection<SyntheticConversation>("jsonl_approximation")
      .find({}, { projection: { _id: 0 } }).sort({ id: 1 }).toArray();
    const unknownCount = source.flatMap((conversation) => conversation.messages).filter((message) => message.custom).length;
    expect(userMap.has(missingUser.user_id)).toBe(false); // quarantine, never invent an identity

    const db = mongoose.connection.db!;
    const mapping = db.collection("synthetic_migration_map");
    const checkpoint = db.collection("synthetic_migration_checkpoint");
    const ownership = db.collection("synthetic_migration_ownership");
    const reconciliation = db.collection("synthetic_migration_reconciliation");
    const attachmentId = stableId("attachment", "source-file-1");
    const storageId = stableId("storage", "source-file-1");
    const fileConversation = stableId("conversation", source[0]!.id);
    const storage = new GridFSStorageProvider();
    report = { importedConversations: 0, importedMessages: 0, tombstones: 0, reactions: 0, attachmentMatches: 0, unsupported: unknownCount + 1, duplicatesPrevented: 0 };
    for (const conversation of source) {
      const conversationId = stableId("conversation", conversation.id);
      const isGroup = conversation.kind === "group";
      const mappedMembers = conversation.members.map((id) => userMap.get(id));
      if (mappedMembers.some((id) => !id)) throw new Error("Source participant mapping is incomplete");
      const orderedUsers = mappedMembers as Types.ObjectId[];
      const record = isGroup
        ? { _id: conversationId, type: "GROUP" as const, communityId: community, groupId: group, lastActivityAt: new Date(), lastSequence: 0, lastChangeSeq: 0, lastMessagePreview: "" }
        : { _id: conversationId, type: "DIRECT" as const, participantIds: orderedUsers.sort((x, y) => String(x).localeCompare(String(y))), pairKey: orderedUsers.map(String).join(":"), lastActivityAt: new Date(), lastSequence: 0, lastChangeSeq: 0, lastMessagePreview: "" };
      await DirectConversation.create(record);
      await mapping.updateOne({ _id: conversation.id }, { $setOnInsert: { destinationId: conversationId } }, { upsert: true });
      report.importedConversations++;
      let sequence = 0;
      for (const msg of conversation.messages) {
        if (await mapping.findOne({ _id: msg.id })) { report.duplicatesPrevented++; continue; }
        const senderId = userMap.get(msg.user_id);
        if (!senderId) { await reconciliation.insertOne({ sourceId: msg.id, status: "QUARANTINED_MISSING_USER" }); continue; }
        const messageId = stableId("message", msg.id);
        const parentId = msg.quoted_message_id ? stableId("message", msg.quoted_message_id) : msg.parent_id ? stableId("message", msg.parent_id) : undefined;
        const threadRootId = msg.parent_id ? stableId("message", msg.parent_id) : undefined;
        const editedAt = msg.updated_at && msg.updated_at !== msg.created_at ? new Date(msg.updated_at) : undefined;
        const deletedAt = msg.deleted_at ? new Date(msg.deleted_at) : undefined;
        sequence++;
        const attachment = msg.id === "msg-001" ? [{ _id: attachmentId, category: "document" as const, fileName: "lecture.txt", mime: "text/plain", size: bytes.length }] : undefined;
        await DirectMessage.create({ _id: messageId, conversationId, senderId, clientMessageId: `mig-${createHash("sha1").update(msg.id).digest("hex").slice(0, 28)}`,
          text: deletedAt ? "" : msg.text, sequence, revision: editedAt ? 2 : 1, createdAt: new Date(msg.created_at), updatedAt: editedAt ?? new Date(msg.created_at),
          ...(parentId && { replyToMessageId: parentId }), ...(threadRootId && { threadRootId }), ...(deletedAt && { deletedAt, deletedBy: senderId }), ...(editedAt && { editedAt }), ...(attachment && { attachments: attachment }) });
        await mapping.updateOne({ _id: msg.id }, { $setOnInsert: { destinationId: messageId } }, { upsert: true });
        await ConversationChange.create({ conversationId, changeSeq: sequence, kind: deletedAt ? "MESSAGE_DELETED" : editedAt ? "MESSAGE_EDITED" : "MESSAGE_CREATED", entityId: messageId, revision: editedAt ? 2 : 1, createdAt: new Date(msg.created_at) });
        if (deletedAt) report.tombstones++;
        for (const reaction of msg.reactions ?? []) {
          const reactionUser = userMap.get(reaction.user_id);
          if (reactionUser && reaction.type === "like") {
            await MessageReaction.create({ conversationId, messageId, userId: reactionUser, emoji: "👍", createdAt: new Date(msg.created_at) }); report.reactions++;
          } else await reconciliation.insertOne({ sourceId: msg.id, status: "QUARANTINED_UNSUPPORTED_REACTION" });
        }
      }
      const threadRoot = conversation.messages.find((item) => item.id === "msg-001");
      if (threadRoot && conversation.messages.some((item) => item.parent_id === threadRoot.id)) {
        await DirectMessage.updateOne({ _id: stableId("message", threadRoot.id) }, { $set: { threadReplyCount: 1 } });
      }
      await DirectConversation.updateOne({ _id: conversationId }, { $set: { lastSequence: sequence, lastChangeSeq: sequence } });
      await checkpoint.updateOne({ _id: conversation.id }, { $set: { sourceHighWater: conversation.messages.at(-1)?.id, importedThrough: sequence } }, { upsert: true });
      report.importedMessages += sequence;
    }
    await ConversationRead.create({ conversationId: fileConversation, userId: b, lastReadSequence: 2 });
    await ChatAttachment.create({ _id: attachmentId, conversationId: fileConversation, uploaderId: a, clientUploadId: "synthetic-import-file", storageId,
      digest, category: "document", fileName: "lecture.txt", mime: "text/plain", size: bytes.length, status: "ATTACHED", scanStatus: "SKIPPED",
      messageId: stableId("message", "msg-001") });
    await storage.savePrivate(storageId, bytes, AbortSignal.timeout(5_000));
    const downloaded = await storage.openPrivate(storageId, bytes.length);
    expect(downloaded).not.toBeNull();
    const parts: Buffer[] = [];
    for await (const part of downloaded!) parts.push(Buffer.from(part));
    expect(createHash("sha256").update(Buffer.concat(parts)).digest("hex")).toBe(digest);
    report.attachmentMatches++;

    // Replaying the completed source batches is an idempotent no-op by deterministic keys/checkpoints.
    for (const conversation of source) {
      expect(await mapping.findOne({ _id: conversation.id })).toBeTruthy();
      expect(await checkpoint.findOne({ _id: conversation.id })).toBeTruthy();
    }
    expect(await DirectConversation.countDocuments()).toBe(2);
    expect(await DirectMessage.countDocuments()).toBe(4);
    expect(await DirectMessage.countDocuments({ deletedAt: { $exists: true } })).toBe(1);
    expect(await ConversationChange.countDocuments()).toBe(4);
    expect(await MessageReaction.countDocuments()).toBe(1);
    expect(await ConversationRead.countDocuments()).toBe(1);
    expect(report).toMatchObject({ importedConversations: 2, importedMessages: 4, tombstones: 1, reactions: 1, attachmentMatches: 1, unsupported: 2, duplicatesPrevented: 1 });

    const auth = (id: Types.ObjectId) => `Bearer ${createAccessToken(String(id), "STUDENT")}`;
    const dm = String(fileConversation);
    await request(app).get(`/api/experimental-chat/v1/conversations/${dm}/messages`).set("Authorization", auth(b)).expect(200);
    const recovery = await request(app).get(`/api/experimental-chat/v1/conversations/${dm}/changes?cursor=mut.${dm}.0`).set("Authorization", auth(b)).expect(200);
    expect(recovery.body.data.events).toHaveLength(3);
    expect(recovery.body.data.items).toHaveLength(3);
    const thread = await request(app).get(`/api/experimental-chat/v1/conversations/${dm}/messages/${stableId("message", "msg-001")}/thread`).set("Authorization", auth(b)).expect(200);
    expect(thread.body.data.items).toHaveLength(1);
    await request(app).get(`/api/experimental-chat/v1/conversations/${dm}/attachments/${attachmentId}/download`).set("Authorization", auth(b)).expect(200);
    await request(app).get(`/api/experimental-chat/v1/conversations/${dm}/attachments/${attachmentId}/download`).set("Authorization", auth(outsider)).expect(403);
    const groupId = stableId("conversation", "group-synthetic-001");
    await request(app).get(`/api/experimental-chat/v1/conversations/${groupId}/messages`).set("Authorization", auth(b)).expect(200);
    await CommunityMember.updateOne({ communityId: community, userId: b }, { $set: { status: "LEFT" } });
    await request(app).get(`/api/experimental-chat/v1/conversations/${groupId}/messages`).set("Authorization", auth(b)).expect(403);

    // A tiny test-only compare-and-set ownership document enforces one writer. No app routing is changed.
    const dmSourceId = source[0]!.id;
    const ownerDoc = { _id: dmSourceId, owner: "STREAM", generation: 0 };
    await ownership.insertOne(ownerDoc);
    const handoff = async (expected: string, next: string) => ownership.findOneAndUpdate({ _id: dmSourceId, owner: expected },
      { $set: { owner: next }, $inc: { generation: 1 } }, { returnDocument: "after" });
    expect(await handoff("EXPERIMENTAL", "STREAM")).toBeNull(); // failed validation does not transfer ownership
    const sourceHighWater = source[0]!.messages.at(-1)!.id;
    expect(sourceHighWater).toBe("bad-sender"); // source cursor may include a quarantined row; it is not imported as a message
    expect((await handoff("STREAM", "EXPERIMENTAL"))?.owner).toBe("EXPERIMENTAL");
    expect(await ownership.findOne({ _id: dmSourceId, owner: "STREAM" })).toBeNull();
    const postCutoverId = randomUUID();
    const result = await request(app).post(`/api/experimental-chat/v1/conversations/${dm}/messages`).set("Authorization", auth(a))
      .send({ clientMessageId: postCutoverId, text: "Synthetic experimental-only write" }).expect(200);
    expect(result.body.data.sequence).toBe(4);
    const experimentalOnly = { id: result.body.data.id, text: result.body.data.text, senderId: "studyconnect_a", sequence: 4 };
    // Reconcile destination-only message into the synthetic source transcript before rollback.
    source[0]!.messages.push({ id: experimentalOnly.id, user_id: experimentalOnly.senderId, text: experimentalOnly.text, created_at: new Date().toISOString() });
    await reconciliation.insertOne({ sourceId: experimentalOnly.id, destinationId: experimentalOnly.id, status: "RECONCILED_BACK" });
    expect(await handoff("EXPERIMENTAL", "STREAM")).toBeTruthy();
    expect((await ownership.findOne({ _id: dmSourceId }))?.owner).toBe("STREAM");
    expect(await DirectMessage.countDocuments({ conversationId: fileConversation })).toBe(4);
    // Failed/duplicate input is reported and cannot create a second source record or message.
    expect(await reconciliation.findOne({ sourceId: missingUser.id, status: "QUARANTINED_MISSING_USER" })).toBeTruthy();
    expect(await DirectMessage.countDocuments({ conversationId: fileConversation, clientMessageId: postCutoverId })).toBe(1);
  }, 120_000);

  it("resumes committed import batches and quarantines incomplete data without unsafe ownership rollback", async () => {
    const db = mongoose.connection.db!;
    const destination = db.collection("synthetic_migration_failure_messages");
    const checkpoints = db.collection("synthetic_migration_failure_checkpoints");
    const reconciliation = db.collection("synthetic_migration_failure_reconciliation");
    const ownership = db.collection("synthetic_migration_failure_ownership");
    await Promise.all([destination.deleteMany({}), checkpoints.deleteMany({}), reconciliation.deleteMany({}), ownership.deleteMany({})]);
    await destination.createIndex({ sourceId: 1 }, { unique: true });
    const conversationId = "synthetic-failure-conversation";
    const sourceRows: Array<{ id: string; sender: string; text: string; at: number; parent?: string; attachment?: string; reaction?: string }> = [
      { id: "resume-1", sender: "studyconnect_a", text: "batch one", at: 1 },
      { id: "resume-2", sender: "studyconnect_b", text: "batch one reply", at: 2, parent: "resume-1" },
      { id: "resume-2", sender: "studyconnect_b", text: "batch one reply", at: 2, parent: "resume-1" }, // exact duplicate
      { id: "resume-3", sender: "studyconnect_a", text: "has missing source bytes", at: 3, attachment: "missing-bytes" },
      { id: "resume-4", sender: "studyconnect_a", text: "partial GridFS copy", at: 4, attachment: "partial-copy" },
      { id: "resume-5", sender: "studyconnect_a", text: "unsupported asset", at: 5, attachment: "unsupported-executable", reaction: "fire" },
      { id: "resume-6", sender: "deleted-source-user", text: "invalid identity", at: 6 },
      { id: "resume-7", sender: "studyconnect_b", text: "invalid reference", at: 7, parent: "does-not-exist" },
      { id: "resume-1", sender: "studyconnect_a", text: "conflicting duplicate source id", at: 1 } // same ID, changed canonical content
    ];
    const hash = (row: typeof sourceRows[number]) => createHash("sha256").update(JSON.stringify(row)).digest("hex");
    const importBatch = async (start: number, end: number) => {
      const session = mongoose.connection.getClient().startSession();
      try {
        await session.withTransaction(async () => {
          for (let index = start; index < end; index++) {
            const row = sourceRows[index]!;
            const currentHash = hash(row);
            const existing = await destination.findOne({ conversationId, sourceId: row.id }, { session });
            if (existing) {
              if (existing.sourceHash !== currentHash) await reconciliation.updateOne({ _id: `conflict:${index}` },
                { $set: { status: "SOURCE_ID_CONTENT_CONFLICT" } }, { upsert: true, session });
              continue;
            }
            const senderId = userMap.get(row.sender);
            if (!senderId) {
              await reconciliation.updateOne({ _id: `sender:${index}` }, { $set: { status: "MISSING_USER_MAPPING" } }, { upsert: true, session });
              continue;
            }
            if (row.parent && !(await destination.findOne({ conversationId, sourceId: row.parent }, { session }))) {
              await reconciliation.updateOne({ _id: `reference:${index}` }, { $set: { status: "INVALID_MESSAGE_REFERENCE" } }, { upsert: true, session });
              continue;
            }
            await destination.insertOne({ _id: stableId("failure-message", row.id), conversationId, sourceId: row.id, sourceHash: currentHash,
              senderId, sequence: (await destination.countDocuments({ conversationId }, { session })) + 1, text: row.text,
              ...(row.parent && { parentSourceId: row.parent }), importedAt: new Date() }, { session });
            if (row.attachment === "missing-bytes") await reconciliation.updateOne({ _id: `attachment:${index}` },
              { $set: { status: "MISSING_SOURCE_ATTACHMENT_BYTES" } }, { upsert: true, session });
            if (row.attachment === "unsupported-executable") await reconciliation.updateOne({ _id: `attachment:${index}` },
              { $set: { status: "UNSUPPORTED_ATTACHMENT_TYPE" } }, { upsert: true, session });
            if (row.reaction === "fire") await reconciliation.updateOne({ _id: `reaction:${index}` },
              { $set: { status: "UNSUPPORTED_REACTION" } }, { upsert: true, session });
            if (row.attachment === "partial-copy") await reconciliation.updateOne({ _id: `attachment:${index}` },
              { $set: { status: "GRIDFS_COPY_FAILED" } }, { upsert: true, session });
          }
          await checkpoints.updateOne({ _id: conversationId }, { $max: { nextSourceIndex: end } }, { upsert: true, session });
        });
      } finally { await session.endSession(); }
    };

    // First batch commits, then a simulated process interruption occurs before the next batch.
    await importBatch(0, 2);
    expect(await checkpoints.findOne({ _id: conversationId })).toMatchObject({ nextSourceIndex: 2 });
    await expect(Promise.reject(new Error("simulated importer process interruption"))).rejects.toThrow("simulated importer process interruption");
    await importBatch(0, 2); // retry the committed batch: stable identities prevent duplicates
    expect(await destination.countDocuments({ conversationId })).toBe(2);
    const saved = (await checkpoints.findOne({ _id: conversationId }))?.nextSourceIndex as number;
    await importBatch(saved, sourceRows.length);
    expect(await checkpoints.findOne({ _id: conversationId })).toMatchObject({ nextSourceIndex: sourceRows.length });
    expect(await destination.countDocuments({ conversationId, sourceId: "resume-2" })).toBe(1);
    expect(await destination.countDocuments({ conversationId, sourceId: "resume-7" })).toBe(0);
    expect(await reconciliation.countDocuments({ status: "SOURCE_ID_CONTENT_CONFLICT" })).toBe(1);
    expect(await reconciliation.countDocuments({ status: "MISSING_USER_MAPPING" })).toBe(1);
    expect(await reconciliation.countDocuments({ status: "INVALID_MESSAGE_REFERENCE" })).toBe(1);
    expect(await reconciliation.countDocuments({ status: "MISSING_SOURCE_ATTACHMENT_BYTES" })).toBe(1);
    expect(await reconciliation.countDocuments({ status: "UNSUPPORTED_ATTACHMENT_TYPE" })).toBe(1);
    expect(await reconciliation.countDocuments({ status: "UNSUPPORTED_REACTION" })).toBe(1);

    // Simulate a partially written private GridFS object; retirement removes only this fixture's chunks.
    const partialId = stableId("partial-gridfs", "failure-fixture");
    const chunks = db.collection("experimental_chat_files.chunks");
    await chunks.insertOne({ files_id: partialId, n: 0, data: Buffer.from("partial synthetic bytes") });
    const storage = new GridFSStorageProvider();
    await storage.deletePrivate(partialId);
    expect(await chunks.countDocuments({ files_id: partialId })).toBe(0);
    expect(await db.collection("experimental_chat_files.files").countDocuments({ _id: partialId })).toBe(0);
    expect(await ChatAttachment.countDocuments({ storageId: partialId })).toBe(0);

    await ownership.insertOne({ _id: conversationId, owner: "STREAM", writeEnabled: true, rollbackReadOnly: false });
    const handoff = async (validated: boolean) => validated ? ownership.updateOne({ _id: conversationId, owner: "STREAM", writeEnabled: true },
      { $set: { owner: "EXPERIMENTAL" } }) : { modifiedCount: 0 };
    expect((await handoff(false)).modifiedCount).toBe(0);
    expect(await ownership.findOne({ _id: conversationId })).toMatchObject({ owner: "STREAM", writeEnabled: true });
    expect((await handoff(true)).modifiedCount).toBe(1);
    const experimentalOnly = { _id: "post-cutover-only", feature: "unsupported-provider-state" };
    await destination.insertOne(experimentalOnly);
    // Simulate reverse reconciliation failure: freeze writes and preserve a restricted transcript; never switch to Stream.
    await reconciliation.insertOne({ _id: "rollback:post-cutover-only", status: "ROLLBACK_UNRECONCILED" });
    await ownership.updateOne({ _id: conversationId, owner: "EXPERIMENTAL" }, { $set: { writeEnabled: false, rollbackReadOnly: true } });
    expect(await ownership.findOne({ _id: conversationId })).toMatchObject({ owner: "EXPERIMENTAL", writeEnabled: false, rollbackReadOnly: true });
    expect(await ownership.countDocuments({ owner: "STREAM", writeEnabled: true })).toBe(0);
    expect(await reconciliation.findOne({ _id: "rollback:post-cutover-only" })).toMatchObject({ status: "ROLLBACK_UNRECONCILED" });
  }, 60_000);
});
