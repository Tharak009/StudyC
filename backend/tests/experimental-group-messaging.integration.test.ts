import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Server } from "socket.io";
import { io as connectSocket, type Socket } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { Community } from "../src/models/community.model.js";
import { CommunityGroup } from "../src/models/community-group.model.js";
import { CommunityMember } from "../src/models/community-member.model.js";
import { User } from "../src/models/user.model.js";
import { DirectConversation } from "../src/modules/experimental-chat/models/direct-conversation.model.js";
import { DirectMessage } from "../src/modules/experimental-chat/models/direct-message.model.js";
import { ConversationChange } from "../src/modules/experimental-chat/models/conversation-change.model.js";
import { ChatAttachment } from "../src/modules/experimental-chat/models/attachment.model.js";
import type { DirectMessageInput } from "../src/modules/experimental-chat/direct-contracts.js";
import { publishDirectChange } from "../src/modules/experimental-chat/direct-socket.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { registerExperimentalChatNamespace } from "../src/modules/experimental-chat/socket.js";
import { createAccessToken } from "../src/utils/tokens.js";
import { resetExperimentalRateLimits } from "../src/modules/experimental-chat/rate-limits.js";
import { benchmarkEnabled, measureChat, reportPlan } from "./helpers/experimental-chat-benchmark.js";

const id = () => new Types.ObjectId().toString();
const owner = id();
const moderator = id();
const member = id();
const stranger = id();
const community = id();
const otherCommunity = id();
const group = id();
const otherGroup = id();
const announcement = id();
const users = [owner, moderator, member, stranger];
const policy = { enabled: true, subject: "Java Programming", permittedTopics: ["Java", "Collections"] };
const api = express();
const server = createServer(api);
const io = new Server(server);
const eligible = (id: string) => users.includes(id);
const namespace = registerExperimentalChatNamespace(io, { isEligible: eligible, checkIntervalMs: 150 });
api.use(express.json());
api.use("/api/experimental-chat/v1", createExperimentalChatRouter(eligible, (id, sequence) => publishDirectChange(namespace, id, sequence)));
api.use(errorMiddleware);
let mongo: MongoMemoryReplSet | undefined;
let url: string;
const sockets: Socket[] = [];
const base = "/api/experimental-chat/v1";
const path = (conversationId: string) => `${base}/conversations/${conversationId}`;
const room = (conversationId: string) => `exp-chat:group-conversation:${conversationId}`;
const token = (userId: string) => createAccessToken(userId, userId === stranger ? "ADMIN" : "STUDENT");
const auth = (userId: string) => `Bearer ${token(userId)}`;
const body = (text: string) => ({ clientMessageId: randomUUID(), text });

function open(userId = owner, communityId = community, groupId = group) {
  return request(url).post(`${base}/communities/${communityId}/groups/${groupId}/conversation`)
    .set("Authorization", auth(userId)).send({});
}
async function openId(userId = owner, communityId = community, groupId = group) {
  return (await open(userId, communityId, groupId).expect(200)).body.data.id as string;
}
function send(conversationId: string, payload: DirectMessageInput, userId = owner) {
  return request(url).post(path(conversationId) + "/messages").set("Authorization", auth(userId)).send(payload);
}
function read(conversationId: string, userId = owner, suffix = "/messages") {
  return request(url).get(path(conversationId) + suffix).set("Authorization", auth(userId));
}
async function connect(userId: string) {
  const client = connectSocket(url + "/experimental-chat", {
    auth: { token: token(userId) }, transports: ["websocket"], forceNew: true, reconnection: false, autoConnect: false
  });
  sockets.push(client);
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve);
    client.once("connect_error", reject);
    client.connect();
  });
  return client;
}
const subscribe = (socket: Socket, conversationId: string) =>
  socket.timeout(4000).emitWithAck("conversation:subscribe", { conversationId });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await connectDatabase(mongo.getUri());
  await User.insertMany(users.map((userId, index) => ({
    _id: userId, fullName: `Member ${index}`, email: `group-${index}@college.edu`,
    rollNumber: `GROUP-${index}`, department: "Computer Science", academicYear: 2,
    password: "FixturePassword1", role: userId === stranger ? "ADMIN" : "STUDENT"
  })));
  await Community.insertMany([
    { _id: community, name: "Private Java", slug: "private-java", category: "SUBJECT", visibility: "PRIVATE", owner },
    { _id: otherCommunity, name: "Private Other", slug: "private-other", category: "SUBJECT", visibility: "PRIVATE", owner: stranger }
  ]);
  await CommunityGroup.insertMany([
    { _id: group, communityId: community, name: "Java group", createdBy: owner },
    { _id: otherGroup, communityId: otherCommunity, name: "Other group", createdBy: stranger },
    { _id: announcement, communityId: community, name: "Announcements", createdBy: owner, isAnnouncement: true, type: "ANNOUNCEMENT" }
  ].map((item) => ({ ...item, streamChannelId: `fixture-${item._id}` })));
  await CommunityMember.insertMany([
    { communityId: community, userId: owner, role: "OWNER" },
    { communityId: community, userId: moderator, role: "MODERATOR" },
    { communityId: community, userId: member, role: "MEMBER" },
    { communityId: otherCommunity, userId: stranger, role: "OWNER" }
  ].map((item) => ({ ...item, status: "ACTIVE" })));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

beforeEach(async () => {
  await Promise.all(users.map(resetExperimentalRateLimits));
  await Promise.all([
    DirectConversation.deleteMany({}), DirectMessage.deleteMany({}), ChatAttachment.deleteMany({}),
    Community.updateOne({ _id: community }, { $set: { status: "ACTIVE", isDeleted: false }, $unset: { academicModeration: 1 } }),
    CommunityGroup.updateOne({ _id: group }, { status: "ACTIVE", isDeleted: false }),
    CommunityMember.updateMany({ communityId: community, userId: { $in: [member, moderator] } }, { status: "ACTIVE" }),
    User.updateOne({ _id: member }, { status: "ACTIVE" })
  ]);
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.disconnect();
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (server.listening) await io.close();
  await disconnectDatabase();
  await mongo?.stop();
});

describe("experimental group conversations", () => {
  if (benchmarkEnabled) it("measures group subscriptions, simultaneous sends, hints and recovery locally", async () => {
    const conversationId = await openId();
    const independent = await openId(stranger, otherCommunity, otherGroup);
    const writers = [owner, moderator, member];
    const viewers = await Promise.all(writers.map(connect));
    const hints = viewers.map(() => vi.fn());
    viewers.forEach((socket, i) => socket.on("conversation:changed", hints[i]!));
    await measureChat("group-subscribe", 3, 3, async (i) => {
      expect(await subscribe(viewers[i]!, conversationId)).toEqual({ ok: true });
    }, 3);
    await measureChat("group-shared-conversation-send", 3, 24, async (i) => {
      const result = await viewers[i % 3]!.timeout(5_000).emitWithAck("message:send", {
        conversationId, ...body("Can you explain Java collections?")
      });
      expect(result).toMatchObject({ ok: true });
    }, 3);
    await vi.waitFor(() => hints.forEach((hint) => expect(hint).toHaveBeenCalledTimes(24)), { timeout: 10_000 });
    await measureChat("group-independent-conversation-send", 4, 24, async (i) => {
      await send(i % 2 ? independent : conversationId, body("What is a Java interface?"), i % 2 ? stranger : writers[i % 3]).expect(200);
    }, 4);
    viewers[2]!.disconnect();
    await send(conversationId, body("How do Java records work?")).expect(200);
    const restored = await connect(member);
    expect(await subscribe(restored, conversationId)).toEqual({ ok: true });
    await measureChat("group-mutation-recovery", 3, 24, async (i) => {
      const result = await read(conversationId, writers[i % 3], "/changes").query({ cursor: `mut.${conversationId}.0` }).expect(200);
      expect(result.body.data.items).toHaveLength(37);
    }, 4);
    await CommunityMember.updateOne({ communityId: community, userId: member }, { status: "LEFT" });
    await measureChat("group-revoked-recovery", 1, 1, async () => {
      await read(conversationId, member, "/changes").query({ cursor: `mut.${conversationId}.0` }).expect(403);
    });
    reportPlan("group-lookup", await DirectConversation.find({ type: "GROUP", groupId: group }).limit(1).explain("executionStats"));
    reportPlan("group-membership", await CommunityMember.find({ communityId: community, userId: owner }).limit(1).explain("executionStats"));
  }, 45_000);
  it("rechecks academic policy and membership after staging writes and never emits a rejected change", async () => {
    const conversationId = await openId();
    const observer = await connect(owner);
    expect(await subscribe(observer, conversationId)).toMatchObject({ ok: true });
    const hint = vi.fn();
    observer.on("conversation:changed", hint);
    const insert = ConversationChange.create;
    vi.spyOn(ConversationChange, "create").mockImplementationOnce(async (...args) => {
      const saved = await Reflect.apply(insert, ConversationChange, args);
      await Community.updateOne({ _id: community }, { $set: { academicModeration: policy } });
      return saved;
    });
    const blocked = await send(conversationId, body("Let's watch a movie!"), member).expect(422);
    expect(blocked.body.code).toBe("ACADEMIC_POLICY_BLOCKED");
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(0);

    const sender = await connect(member);
    vi.spyOn(ConversationChange, "create").mockImplementationOnce(async (...args) => {
      const saved = await Reflect.apply(insert, ConversationChange, args);
      await CommunityMember.updateOne({ communityId: community, userId: member }, { status: "LEFT" });
      return saved;
    });
    const result = await sender.timeout(4000).emitWithAck("message:send", {
      ...body("How does Java type erasure work?"), conversationId
    });
    expect(result).toEqual({ ok: false, code: "ACCESS_DENIED" });
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(0);
    expect(hint).not.toHaveBeenCalled();

    await CommunityMember.updateOne({ communityId: community, userId: member }, { status: "ACTIVE" });
    await Community.updateOne({ _id: community }, { $unset: { academicModeration: 1 } });
    const initial = (await send(conversationId, body("How does Java type erasure work?"), member).expect(200)).body.data;
    vi.spyOn(ConversationChange, "create").mockImplementationOnce(async (...args) => {
      const saved = await Reflect.apply(insert, ConversationChange, args);
      await Community.updateOne({ _id: community }, { $set: { academicModeration: policy } });
      return saved;
    });
    await request(url).patch(`${path(conversationId)}/messages/${initial.id}`).set("Authorization", auth(member))
      .send({ text: "Let's watch a movie!", expectedRevision: initial.revision }).expect(422);
    expect(await DirectMessage.findById(initial.id).lean()).toMatchObject({ text: initial.text, revision: initial.revision });
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(1);
  });

  it("rolls back group conversation initialization if the community was deleted before the final check", async () => {
    const save = DirectConversation.prototype.save;
    vi.spyOn(DirectConversation.prototype, "save").mockImplementationOnce(async function (this: object, ...args: unknown[]) {
      const created = await Reflect.apply(save, this, args);
      await Community.updateOne({ _id: community }, { isDeleted: true });
      return created;
    });
    await open().expect(403);
    expect(await DirectConversation.countDocuments({ type: "GROUP", groupId: group })).toBe(0);
  });

  it("rolls back staged messages when a group is archived before the final access check", async () => {
    const conversationId = await openId();
    const insert = ConversationChange.create;
    vi.spyOn(ConversationChange, "create").mockImplementationOnce(async (...args) => {
      const saved = await Reflect.apply(insert, ConversationChange, args);
      await CommunityGroup.collection.updateOne({ _id: new Types.ObjectId(group) }, { $set: { status: "ARCHIVED" } });
      return saved;
    });
    await send(conversationId, body("How does Java type erasure work?"), member).expect(403);
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(0);
    expect(await ConversationChange.countDocuments({ conversationId })).toBe(0);
    expect(await DirectConversation.findById(conversationId).lean().exec()).toMatchObject({ lastSequence: 0, lastChangeSeq: 0 });
  });

  it("applies posting permissions and caption moderation to attachment-bearing group threads", async () => {
    const conversationId = await openId();
    await Community.updateOne({ _id: community }, { academicModeration: policy });
    const root = (await send(conversationId, body("How does Java type erasure work?")).expect(200)).body.data;
    const key = randomUUID();
    const upload = () => request(url).put(`${path(conversationId)}/attachments/${key}`)
      .set("Authorization", auth(member)).attach("file", Buffer.from("Generics notes"), { filename: "Notes.txt", contentType: "text/plain" });
    const membership = { communityId: community, userId: member };
    await CommunityMember.updateOne(membership, { status: "MUTED" });
    await upload().expect(403);
    await CommunityMember.updateOne(membership, { status: "ACTIVE" });
    const file = (await upload().expect(200)).body.data;
    const quoted = { ...body("Let's watch a movie!"), attachmentIds: [file.id], threadRootId: root.id, replyToMessageId: root.id };
    const blocked = await send(conversationId, quoted, member).expect(422);
    expect(blocked.body.code).toBe("ACADEMIC_POLICY_BLOCKED");
    expect(await ChatAttachment.findById(file.id).lean()).toMatchObject({ status: "READY" });
    const socket = await connect(member);
    const allowed = await socket.timeout(4000).emitWithAck("message:send", { ...quoted, text: "", conversationId });
    expect(allowed).toMatchObject({ ok: true, message: { attachments: [file], threadRootId: root.id, replyToMessageId: root.id } });
    const thread = await read(conversationId, owner, `/messages/${root.id}/thread`).expect(200);
    expect(thread.body.data.items[0].attachments).toEqual([file]);
    const download = (userId: string) => read(conversationId, userId, `/attachments/${file.id}/download`);
    await download(stranger).expect(403);
    await CommunityMember.updateOne(membership, { status: "MUTED" });
    await download(member).expect(200);
    await CommunityMember.updateOne(membership, { status: "LEFT" });
    await download(member).expect(403);
  });

  it("initializes exactly one group record concurrently without creating memberships or Stream identities", async () => {
    const before = await CommunityMember.find({}).lean();
    const opened = await Promise.all([openId(), openId(moderator), openId(member)]);
    expect(new Set(opened).size).toBe(1);
    expect(await DirectConversation.countDocuments()).toBe(1);
    expect(await DirectConversation.findById(opened[0]).lean()).toMatchObject({
      type: "GROUP", communityId: new Types.ObjectId(community), groupId: new Types.ObjectId(group), participantIds: []
    });
    expect(await CommunityMember.find({}).lean()).toEqual(before);
    expect(await CommunityGroup.countDocuments()).toBe(3);
    const inbox = await request(url).get(base + "/conversations").set("Authorization", auth(owner)).expect(200);
    expect(inbox.body.data.items).toEqual([]);
    const summary = await read(opened[0]!, member, "").expect(200);
    expect(summary.body.data).toMatchObject({ type: "GROUP", groupId: group, membershipRole: "MEMBER" });
  });

  it("enforces roles and current membership independently on history, recovery and sends", async () => {
    const conversationId = await openId();
    for (const [userId, role] of [[owner, "OWNER"], [moderator, "MODERATOR"], [member, "MEMBER"]] as const) {
      const result = await open(userId).expect(200);
      expect(result.body.data).toMatchObject({ membershipRole: role, permissions: { canRead: true, canPost: true } });
      await send(conversationId, body("Group message"), userId).expect(200);
    }
    await CommunityMember.updateOne({ communityId: community, userId: member }, { status: "MUTED" });
    await open(member).expect(200);
    await read(conversationId, member).expect(200);
    const muted = await send(conversationId, body("Muted attempt"), member).expect(403);
    expect(muted.body.code).toBe("GROUP_READ_ONLY");
    for (const status of ["PENDING", "INVITED", "LEFT", "BANNED", "SUSPENDED"]) {
      await CommunityMember.updateOne({ communityId: community, userId: member }, { status });
      await read(conversationId, member, "/changes").expect(403);
    }
    await open(stranger).expect(403);
    await read(conversationId, stranger).expect(403);
    await CommunityMember.updateOne({ communityId: community, userId: member }, { status: "ACTIVE" });
    await User.updateOne({ _id: member }, { status: "SUSPENDED" });
    await send(conversationId, body("Suspended attempt"), member).expect(403);
    expect(await DirectMessage.countDocuments()).toBe(3);
  });

  it("rejects cross-community, announcement, archived and deleted groups without allocating records", async () => {
    await open(owner, community, otherGroup).expect(403);
    await open(owner, community, announcement).expect(403);
    for (const [model, target] of [[Community, community], [CommunityGroup, group]] as const) {
      await model.collection.updateOne({ _id: new Types.ObjectId(target) }, { $set: { status: "ARCHIVED" } });
      await open().expect(403);
      await model.collection.updateOne({ _id: new Types.ObjectId(target) }, { $set: { status: "ACTIVE", isDeleted: true } });
      await open().expect(403);
      await model.collection.updateOne({ _id: new Types.ObjectId(target) }, { $set: { isDeleted: false } });
    }
    expect(await DirectConversation.countDocuments()).toBe(0);
  });

  it("shares ordered writes, stable retry IDs and transaction rollback", async () => {
    const conversationId = await openId();
    const payload = body("One message");
    const results = await Promise.all([
      send(conversationId, payload).expect(200), send(conversationId, payload).expect(200),
      send(conversationId, body("Second message"), member).expect(200)
    ]);
    expect(results[0]?.body.data.id).toBe(results[1]?.body.data.id);
    expect((await send(conversationId, { ...payload, text: "Conflicting text" }).expect(409)).body.code).toBe("IDEMPOTENCY_CONFLICT");
    vi.spyOn(DirectMessage, "create").mockRejectedValueOnce(new Error("fixture write failure"));
    await send(conversationId, body("Failed insert")).expect(503);
    const history = await read(conversationId, member).expect(200);
    expect(history.body.data.items.map((message: { sequence: number }) => message.sequence)).toEqual([1, 2]);
    expect(history.body.data.items.find((message: { senderId: string }) => message.senderId === owner).sender)
      .toEqual({ id: owner, name: "Member 0" });
    expect((await DirectConversation.findById(conversationId))?.lastSequence).toBe(2);
  });

  it("applies persisted policy only to new group content and never stores or announces a block", async () => {
    const conversationId = await openId();
    const movie = "Let's watch a movie!";
    const previouslySaved = body(movie);
    await send(conversationId, previouslySaved).expect(200);
    await Community.updateOne({ _id: community }, { academicModeration: { ...policy, enabled: false } });
    await send(conversationId, body(movie)).expect(200);
    await Community.updateOne({ _id: community }, { academicModeration: policy });
    await send(conversationId, previouslySaved).expect(200);
    for (const text of ["How do I handle Java exceptions?", "Hi!", "Why?", "Anyone want to talk about weekend plans?"]) {
      await send(conversationId, body(text)).expect(200);
    }
    const peer = await connect(member);
    expect(await subscribe(peer, conversationId)).toEqual({ ok: true });
    const hints = vi.fn();
    peer.on("conversation:changed", hints);
    const rejected = await send(conversationId, body(movie)).expect(422);
    expect(rejected.body.code).toBe("ACADEMIC_POLICY_BLOCKED");
    const sender = await connect(owner);
    const blocked = await sender.timeout(4000).emitWithAck("message:send", {
      conversationId, ...body("Learn Java: 80% discount, buy now. Click here https://spam.example")
    });
    expect(blocked).toEqual({ ok: false, code: "ACADEMIC_POLICY_BLOCKED" });
    await Community.collection.updateOne({ _id: new Types.ObjectId(community) }, { $set: { academicModeration: { enabled: true } } });
    const unusable = await send(conversationId, body("Hi!")).expect(503);
    expect(unusable.body.code).toBe("ACADEMIC_POLICY_UNAVAILABLE");
    expect(await DirectMessage.countDocuments({ conversationId })).toBe(6);
    expect(await DirectMessage.countDocuments({ text: movie })).toBe(2);
    expect(hints).not.toHaveBeenCalled();
  });

  it("moderates edits and replies and limits deletion and receipt visibility to current permissions", async () => {
    const conversationId = await openId(member);
    await Community.updateOne({ _id: community }, { academicModeration: policy });
    const text = "How do Java Collections handle null?";
    const initial = (await send(conversationId, body(text), member).expect(200)).body.data;
    const snapshot = (await read(conversationId).expect(200)).body.data;
    const messagePath = `${path(conversationId)}/messages/${initial.id}`;
    const edit = (text: string, userId = member) => request(url).patch(messagePath)
      .set("Authorization", auth(userId)).send({ text, expectedRevision: initial.revision });
    const bad = "Let's watch a movie!";
    expect((await edit(bad).expect(422)).body.code).toBe("ACADEMIC_POLICY_BLOCKED");
    const reply = { ...body(bad), threadRootId: initial.id };
    await send(conversationId, reply, member).expect(422);
    expect((await read(conversationId, owner, "/changes").query({ cursor: snapshot.mutationCursor }).expect(200)).body.data.events).toEqual([]);
    expect(await DirectMessage.findById(initial.id).lean()).toMatchObject({ text, revision: initial.revision });
    await edit("Can you explain Java generics?", moderator).expect(403);
    await edit("Why?").expect(200);
    await send(conversationId, { ...body("How does Java type erasure work?"), threadRootId: initial.id }, owner).expect(200);
    await request(url).put(`${path(conversationId)}/read`).set("Authorization", auth(owner)).send({ messageId: initial.id }).expect(200);
    const changes = async (userId: string) => (await read(conversationId, userId, "/changes")
      .query({ cursor: snapshot.mutationCursor }).expect(200)).body.data;
    expect((await changes(owner)).readState).toEqual({ own: initial.sequence });
    expect((await changes(member)).events.map((event: { kind: string }) => event.kind)).toEqual([
      "MESSAGE_EDITED", "MESSAGE_CREATED", "THREAD_UPDATED"
    ]);
    expect((await changes(member)).readState).toEqual({ own: 0 });

    await CommunityMember.updateOne({ communityId: community, userId: moderator }, { status: "MUTED" });
    const remove = (userId: string) => request(url).delete(messagePath).set("Authorization", auth(userId));
    await remove(stranger).expect(403);
    await remove(moderator).expect(403);
    await request(url).put(`${messagePath}/reaction`).set("Authorization", auth(moderator))
      .send({ emoji: "👍", active: true }).expect(403);
    await request(url).put(`${path(conversationId)}/read`).set("Authorization", auth(moderator))
      .send({ messageId: initial.id }).expect(200);
    await CommunityMember.updateOne({ communityId: community, userId: moderator }, { status: "ACTIVE" });
    expect((await remove(moderator).expect(200)).body.data.text).toBe("");
    expect((await changes(member)).events.at(-1).kind).toBe("MESSAGE_DELETED");
    const thread = (await read(conversationId, member, `/messages/${initial.id}/thread`).expect(200)).body.data;
    expect(thread.root.text).toBe("");
    expect(thread.items).toHaveLength(1);
  });

  it("delivers only content-free hints within an authorized room and recovers missed commits", async () => {
    const conversationId = await openId();
    const different = await openId(stranger, otherCommunity, otherGroup);
    const sender = await connect(owner);
    const peer = await connect(member);
    const outsider = await connect(stranger);
    expect(await subscribe(outsider, conversationId)).toEqual({ ok: false, code: "ACCESS_DENIED" });
    expect(await subscribe(outsider, different)).toEqual({ ok: true });
    expect(await subscribe(sender, conversationId)).toEqual({ ok: true });
    expect(await subscribe(peer, conversationId)).toEqual({ ok: true });
    const leaks = vi.fn();
    outsider.on("conversation:changed", leaks);
    outsider.on("inbox:changed", leaks);
    const change = new Promise((resolve) => peer.once("conversation:changed", resolve));
    const ack = await sender.timeout(4000).emitWithAck("message:send", { conversationId, ...body("Group text") });
    expect(ack).toMatchObject({ ok: true, message: { sequence: 1, senderId: owner } });
    expect(await DirectMessage.exists({ _id: ack.message.id })).toBeTruthy();
    expect(await change).toEqual({ conversationId, sequence: 1 });
    expect(leaks).not.toHaveBeenCalled();
    const firstSocket = peer.id!;
    peer.disconnect();
    await vi.waitFor(() => expect(namespace.adapter.rooms.get(room(conversationId))?.has(firstSocket)).toBe(false));
    await send(conversationId, body("While offline")).expect(200);
    const reconnected = await connect(member);
    expect(await subscribe(reconnected, conversationId)).toEqual({ ok: true });
    const recovery = await read(conversationId, member, "/changes").query({ cursor: `after.${conversationId}.1` }).expect(200);
    expect(recovery.body.data.items).toEqual([expect.objectContaining({ text: "While offline", sequence: 2 })]);
    const revoked = new Promise((resolve) => reconnected.once("conversation:accessRevoked", resolve));
    await CommunityMember.updateOne({ communityId: community, userId: member }, { status: "LEFT" });
    expect(await revoked).toEqual({ conversationId });
    await read(conversationId, member, "/changes").expect(403);
    expect(namespace.adapter.rooms.get(room(conversationId))?.has(reconnected.id!)).toBe(false);
    expect(await sender.timeout(4000).emitWithAck("conversation:unsubscribe", { conversationId })).toEqual({ ok: true });
    expect(namespace.adapter.rooms.has(room(conversationId))).toBe(false);
  });
});
