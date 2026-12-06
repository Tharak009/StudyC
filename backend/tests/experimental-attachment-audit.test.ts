import mongoose, { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let mongo: MongoMemoryReplSet;

const pipeline = [
  {
    $lookup: {
      from: "experimental_chat_messages",
      let: { mid: "$messageId", cid: "$conversationId", aid: "$_id" },
      pipeline: [
        { $match: { $expr: { $and: [
          { $eq: ["$_id", "$$mid"] },
          { $eq: ["$conversationId", "$$cid"] },
          { $in: ["$$aid", { $ifNull: ["$attachments._id", []] }] }
        ] } } },
        { $limit: 1 },
        { $project: { _id: 1, deletedAt: 1 } }
      ],
      as: "linkedMessages"
    }
  },
  { $set: {
    linkedToCommittedMessage: { $gt: [{ $size: "$linkedMessages" }, 0] },
    linkedToLiveMessage: { $gt: [{ $size: { $filter: {
      input: "$linkedMessages", as: "message", cond: { $eq: ["$$message.deletedAt", null] }
    } } }, 0] }
  } },
  { $group: {
    _id: null,
    total: { $sum: 1 },
    clean: { $sum: { $cond: [{ $eq: ["$scanStatus", "CLEAN"] }, 1, 0] } },
    skipped: { $sum: { $cond: [{ $eq: ["$scanStatus", "SKIPPED"] }, 1, 0] } },
    pendingScan: { $sum: { $cond: [{ $eq: ["$scanStatus", "PENDING_SCAN"] }, 1, 0] } },
    scanFailed: { $sum: { $cond: [{ $eq: ["$scanStatus", "SCAN_FAILED"] }, 1, 0] } },
    infected: { $sum: { $cond: [{ $eq: ["$scanStatus", "INFECTED"] }, 1, 0] } },
    missingVerdict: { $sum: { $cond: [{ $in: [{ $type: "$scanStatus" }, ["missing", "null"]] }, 1, 0] } },
    markedForCleanup: { $sum: { $cond: [{ $in: ["$status", ["PURGE", "PURGED"]] }, 1, 0] } },
    linkedToCommittedMessage: { $sum: { $cond: ["$linkedToCommittedMessage", 1, 0] } },
    committedWithoutClean: { $sum: { $cond: [
      { $and: ["$linkedToCommittedMessage", { $ne: ["$scanStatus", "CLEAN"] }] }, 1, 0
    ] } },
    currentlyAccessibleButWouldBeBlocked: { $sum: { $cond: [
      { $and: [
        "$linkedToLiveMessage",
        { $eq: ["$status", "ATTACHED"] },
        { $in: [{ $ifNull: ["$scanStatus", "MISSING"] }, ["SKIPPED", "MISSING"]] }
      ] }, 1, 0
    ] } }
  } },
  { $project: { _id: 0 } }
];

describe("read-only experimental attachment metadata audit", () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    await mongoose.connect(mongo.getUri());
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });

  it("counts verdicts, cleanup, committed links, deleted messages, and clean-only impact without exposing records", async () => {
    const attachments = mongoose.connection.collection("experimental_chat_attachments");
    const messages = mongoose.connection.collection("experimental_chat_messages");
    const conversationId = new Types.ObjectId();
    const messageId = () => new Types.ObjectId();
    const attachmentId = () => new Types.ObjectId();
    const ids = Array.from({ length: 11 }, attachmentId);
    const liveMessage = messageId();
    const deletedMessage = messageId();

    await messages.insertMany([
      { _id: liveMessage, conversationId, deletedAt: null, attachments: ids.slice(0, 3).map((_id) => ({ _id })) },
      { _id: deletedMessage, conversationId, deletedAt: new Date(), attachments: ids.slice(7, 9).map((_id) => ({ _id })) }
    ]);
    const records = [
      { _id: ids[0], scanStatus: "CLEAN", status: "ATTACHED", messageId: liveMessage },
      { _id: ids[1], scanStatus: "SKIPPED", status: "ATTACHED", messageId: liveMessage },
      { _id: ids[2], status: "ATTACHED", messageId: liveMessage },
      { _id: ids[3], scanStatus: "PENDING_SCAN", status: "PURGE" },
      { _id: ids[4], scanStatus: "SCAN_FAILED", status: "PURGE" },
      { _id: ids[5], scanStatus: "INFECTED", status: "PURGE" },
      { _id: ids[6], scanStatus: null, status: "READY" },
      { _id: ids[7], scanStatus: "SKIPPED", status: "ATTACHED", messageId: deletedMessage },
      { _id: ids[8], scanStatus: "CLEAN", status: "PURGED", messageId: deletedMessage },
      { _id: ids[9], scanStatus: "CLEAN", status: "PURGE" },
      { _id: ids[10], scanStatus: "SKIPPED", status: "READY" }
    ].map((record) => ({
      conversationId,
      uploaderId: new Types.ObjectId(),
      clientUploadId: new Types.ObjectId().toString(),
      storageId: new Types.ObjectId(),
      digest: "a".repeat(64),
      fileName: "fixture.txt",
      mime: "text/plain",
      size: 1,
      ...record
    }));
    await attachments.insertMany(records);

    const [report] = await attachments.aggregate(pipeline, { readConcern: { level: "majority" }, allowDiskUse: false }).toArray();
    expect(report).toEqual({
      total: 11,
      clean: 3,
      skipped: 3,
      pendingScan: 1,
      scanFailed: 1,
      infected: 1,
      missingVerdict: 2,
      markedForCleanup: 5,
      linkedToCommittedMessage: 5,
      committedWithoutClean: 3,
      currentlyAccessibleButWouldBeBlocked: 2
    });
    expect(Object.keys(report).sort()).toEqual([
      "clean", "committedWithoutClean", "currentlyAccessibleButWouldBeBlocked", "infected",
      "linkedToCommittedMessage", "markedForCleanup", "missingVerdict", "pendingScan", "scanFailed", "skipped", "total"
    ].sort());
  });
});
