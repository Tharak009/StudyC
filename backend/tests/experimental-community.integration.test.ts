import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Types } from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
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
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { registerExperimentalChatNamespace } from "../src/modules/experimental-chat/socket.js";
import { createAccessToken } from "../src/utils/tokens.js";

const prefix = "/api/experimental-chat/v1/communities";
const userId = new Types.ObjectId().toString();
const outsiderId = new Types.ObjectId().toString();
const ineligibleId = new Types.ObjectId().toString();
const communityId = new Types.ObjectId().toString();
const otherCommunityId = new Types.ObjectId().toString();
const archivedCommunityId = new Types.ObjectId().toString();
const deletedCommunityId = new Types.ObjectId().toString();
const groupId = new Types.ObjectId().toString();
const secondGroupId = new Types.ObjectId().toString();
const otherGroupId = new Types.ObjectId().toString();
const archivedGroupId = new Types.ObjectId().toString();
const deletedGroupId = new Types.ObjectId().toString();
const announcementId = new Types.ObjectId().toString();
const groupTarget = { communityId, groupId };
const roomFor = (id: string) => `exp-chat:group:${communityId}:${id}`;

let enabled = true;
const isEligible = (id: string) => enabled && [userId, outsiderId].includes(id);
const api = express();
api.use("/api/experimental-chat/v1", createExperimentalChatRouter(isEligible));
api.use(errorMiddleware);
const http = createServer(api);
const io = new Server(http);
const namespace = registerExperimentalChatNamespace(io, { isEligible, checkIntervalMs: 100 });
const clients: Socket[] = [];
let url: string;
let mongo: MongoMemoryServer | undefined;

function signedIn(id = userId) {
  return `Bearer ${createAccessToken(id, "ADMIN")}`;
}

async function socketFor(id = userId) {
  const client = connectSocket(`${url}/experimental-chat`, {
    auth: { token: createAccessToken(id, "ADMIN") },
    transports: ["websocket"],
    autoConnect: false,
    reconnection: false,
    forceNew: true
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve);
    client.once("connect_error", reject);
    client.connect();
  });
  return client;
}

function makeGroup(id: string, parent: string, fields: Record<string, unknown> = {}) {
  return {
    _id: id, communityId: parent, createdBy: userId, name: "Study group",
    description: "Review together", streamChannelId: `fixture-${id}`, ...fields
  };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await connectDatabase(mongo.getUri());
  await User.insertMany([userId, outsiderId, ineligibleId].map((id, index) => ({
    _id: id, email: `tester${index}@college.edu`, fullName: `Tester ${index}`,
    rollNumber: `EXP-${index}`, password: "FixturePassword1", department: "Computer Science",
    academicYear: 2, role: index === 1 ? "ADMIN" : "STUDENT"
  })));
  await Community.insertMany([
    { _id: communityId, name: "Private studies", slug: "private-studies", visibility: "PRIVATE" },
    { _id: otherCommunityId, name: "Other studies", slug: "other-studies", visibility: "INVITE_ONLY" },
    { _id: archivedCommunityId, name: "Archived studies", slug: "archived-studies", status: "ARCHIVED" },
    { _id: deletedCommunityId, name: "Deleted studies", slug: "deleted-studies", isDeleted: true }
  ].map((entry) => ({ category: "SUBJECT", owner: outsiderId, ...entry })));
  await CommunityGroup.insertMany([
    makeGroup(groupId, communityId),
    makeGroup(secondGroupId, communityId),
    makeGroup(otherGroupId, otherCommunityId),
    makeGroup(archivedGroupId, communityId, { status: "ARCHIVED" }),
    makeGroup(deletedGroupId, communityId, { isDeleted: true }),
    makeGroup(announcementId, communityId, { type: "ANNOUNCEMENT", isAnnouncement: true })
  ]);
  await CommunityMember.insertMany([communityId, otherCommunityId, archivedCommunityId, deletedCommunityId]
    .map((id) => ({ communityId: id, userId, status: "ACTIVE", role: "MEMBER" })));
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  enabled = true;
  await Promise.all([
    User.updateOne({ _id: userId }, { status: "ACTIVE" }),
    CommunityMember.updateOne({ communityId, userId }, { status: "ACTIVE", role: "MEMBER" })
  ]);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.disconnect();
});

afterAll(async () => {
  if (http.listening) await io.close();
  await disconnectDatabase();
  await mongo?.stop();
});

describe("experimental discovery", () => {
  it("lists only active memberships and active communities, paginates, and exposes no owner or provider fields", async () => {
    const first = await request(url).get(prefix).query({ limit: 1 }).set("Authorization", signedIn()).expect(200);
    expect(first.body.data.items).toEqual([{
      id: communityId, name: "Private studies", category: "SUBJECT", visibility: "PRIVATE",
      membershipRole: "MEMBER", permissions: { canRead: true, canPost: true, canModerate: false }
    }]);
    const next = await request(url).get(prefix).query({ after: first.body.data.nextCursor, limit: 1 })
      .set("Authorization", signedIn()).expect(200);
    expect(next.body.data.items.map((item: { id: string }) => item.id)).toEqual([otherCommunityId]);
    expect(next.body.data.nextCursor).toBeNull();
    const outsider = await request(url).get(prefix).set("Authorization", signedIn(outsiderId)).expect(200);
    expect(outsider.body.data.items).toEqual([]);
  });

  it("denies signed-out, ineligible, disabled and suspended users", async () => {
    await request(url).get(prefix).expect(401);
    await request(url).get(prefix).set("Authorization", signedIn(ineligibleId)).expect(403);
    enabled = false;
    await request(url).get(prefix).set("Authorization", signedIn()).expect(403);
    enabled = true;
    await User.updateOne({ _id: userId }, { status: "SUSPENDED" });
    await request(url).get(prefix).set("Authorization", signedIn()).expect(403);
  });

  it("filters groups, rejects invalid/cross-community IDs, and does not write memberships or provision groups", async () => {
    const before = await CommunityMember.find({}).lean();
    const groupsBefore = await CommunityGroup.countDocuments();
    const groups = await request(url).get(`${prefix}/${communityId}/groups`).query({ limit: 1 })
      .set("Authorization", signedIn()).expect(200);
    expect(groups.body.data.items).toEqual([{ id: groupId, name: "Study group", description: "Review together", type: "DISCUSSION" }]);
    const next = await request(url).get(`${prefix}/${communityId}/groups`).query({ after: groups.body.data.nextCursor })
      .set("Authorization", signedIn()).expect(200);
    expect(next.body.data.items.map((item: { id: string }) => item.id)).toEqual([secondGroupId]);
    await request(url).get(`${prefix}/invalid/groups`).set("Authorization", signedIn()).expect(422);
    await request(url).get(prefix).query({ limit: 51 }).set("Authorization", signedIn()).expect(422);
    await request(url).get(`${prefix}/${communityId}/groups`).set("Authorization", signedIn(outsiderId)).expect(403);
    for (const id of [otherGroupId, archivedGroupId, deletedGroupId, announcementId]) {
      await request(url).get(`${prefix}/${communityId}/groups/${id}/access`).set("Authorization", signedIn()).expect(403);
    }
    for (const id of [archivedCommunityId, deletedCommunityId]) {
      await request(url).get(`${prefix}/${id}/groups`).set("Authorization", signedIn()).expect(403);
    }
    expect(await CommunityMember.find({}).lean()).toEqual(before);
    expect(await CommunityGroup.countDocuments()).toBe(groupsBefore);
  });

  it("separates owner, moderator, member and muted permissions and rejects other statuses", async () => {
    const path = `${prefix}/${communityId}/groups/${groupId}/access`;
    for (const [role, status, canPost, canModerate] of [
      ["OWNER", "ACTIVE", true, true], ["MODERATOR", "ACTIVE", true, true],
      ["MEMBER", "ACTIVE", true, false], ["MODERATOR", "MUTED", false, false]
    ] as const) {
      await CommunityMember.updateOne({ communityId, userId }, { status, role });
      const result = await request(url).get(path).set("Authorization", signedIn()).expect(200);
      expect(result.body.data).toEqual({ membershipRole: role, permissions: { canRead: true, canPost, canModerate } });
    }
    for (const status of ["PENDING", "INVITED", "LEFT", "BANNED", "SUSPENDED"]) {
      await CommunityMember.updateOne({ communityId, userId }, { status });
      await request(url).get(path).set("Authorization", signedIn()).expect(403);
    }
  });
});

describe("experimental group subscriptions", () => {
  it("denies outsider and cross-community subscriptions and rejects a client room name", async () => {
    const outsider = await socketFor(outsiderId);
    const client = await socketFor();
    expect(await outsider.timeout(2000).emitWithAck("group:subscribe", groupTarget))
      .toEqual({ ok: false, code: "ACCESS_DENIED" });
    expect(await client.timeout(2000).emitWithAck("group:subscribe", { ...groupTarget, groupId: otherGroupId }))
      .toEqual({ ok: false, code: "ACCESS_DENIED" });
    expect(await client.timeout(2000).emitWithAck("group:subscribe", { ...groupTarget, room: roomFor(groupId) }))
      .toEqual({ ok: false, code: "INVALID_GROUP" });
    expect(namespace.adapter.rooms.has(roomFor(groupId))).toBe(false);
  });

  it("switches one room at a time and cleans up after unsubscribe and disconnect", async () => {
    const client = await socketFor();
    const subscribe = (id: string) => client.timeout(2000).emitWithAck("group:subscribe", { communityId, groupId: id });
    expect(await subscribe(groupId)).toEqual({ ok: true });
    expect(namespace.adapter.rooms.get(roomFor(groupId))?.size).toBe(1);
    expect(await subscribe(secondGroupId)).toEqual({ ok: true });
    expect(namespace.adapter.rooms.has(roomFor(groupId))).toBe(false);
    expect(await client.timeout(2000).emitWithAck("group:unsubscribe", { communityId, groupId: secondGroupId })).toEqual({ ok: true });
    expect(namespace.adapter.rooms.has(roomFor(secondGroupId))).toBe(false);
    await subscribe(groupId);
    client.disconnect();
    await vi.waitFor(() => expect(namespace.adapter.rooms.has(roomFor(groupId))).toBe(false));
  });

  it("keeps muted users subscribed, then revokes a removed membership", async () => {
    const client = await socketFor();
    expect(await client.timeout(2000).emitWithAck("group:subscribe", groupTarget)).toEqual({ ok: true });
    const changes = vi.fn();
    client.on("group:access-changed", changes);
    await CommunityMember.updateOne({ communityId, userId }, { status: "MUTED" });
    await vi.waitFor(() => expect(changes).toHaveBeenCalledWith({ ...groupTarget, allowed: true }));
    expect(namespace.adapter.rooms.get(roomFor(groupId))?.size).toBe(1);
    await CommunityMember.updateOne({ communityId, userId }, { status: "LEFT" });
    await vi.waitFor(() => expect(changes).toHaveBeenCalledWith({ ...groupTarget, allowed: false }));
    expect(namespace.adapter.rooms.has(roomFor(groupId))).toBe(false);
    expect(await client.timeout(2000).emitWithAck("group:subscribe", groupTarget))
      .toEqual({ ok: false, code: "ACCESS_DENIED" });
  });
});
