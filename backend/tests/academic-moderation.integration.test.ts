import { MongoMemoryServer } from "mongodb-memory-server";
import request from "supertest";
import { app } from "../src/app.js";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { COMMUNITY_ROLES } from "../src/constants/community-roles.js";
import { MEMBERSHIP_STATUS } from "../src/constants/community-membership.js";
import { ROLES, type Role } from "../src/constants/roles.js";
import { AdminLog } from "../src/models/admin-log.model.js";
import { Community } from "../src/models/community.model.js";
import { CommunityMember } from "../src/models/community-member.model.js";
import { User } from "../src/models/user.model.js";
import { createAccessToken } from "../src/utils/tokens.js";

let mongo: MongoMemoryServer;
let sequence = 0;
let communitySequence = 0;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 120000 } });
  await connectDatabase(mongo.getUri());
});

afterEach(async () => {
  await Promise.all([
    Community.deleteMany({}),
    CommunityMember.deleteMany({}),
    User.deleteMany({}),
    AdminLog.deleteMany({})
  ]);
});

afterAll(async () => {
  await disconnectDatabase();
  if (mongo) await mongo.stop();
});

async function makeUser(role: Role = ROLES.STUDENT) {
  sequence += 1;
  const user = await User.create({
    fullName: `Student ${sequence}`,
    rollNumber: `CS-${sequence}`,
    department: "Computer Science",
    academicYear: 2,
    email: `student${sequence}@college.edu`,
    password: "SecurePass1",
    role
  });
  return { user, token: createAccessToken(user.id, user.role) };
}

async function makeCommunity(ownerId: string) {
  communitySequence += 1;
  const community = await Community.create({
    name: `Study Circle ${communitySequence}`,
    slug: `study-circle-${communitySequence}`,
    category: "SUBJECT",
    owner: ownerId
  });
  await CommunityMember.create({
    communityId: community._id,
    userId: ownerId,
    role: COMMUNITY_ROLES.OWNER,
    status: MEMBERSHIP_STATUS.ACTIVE
  });
  return community;
}

async function addMembership(communityId: string, userId: string, role: "MODERATOR" | "MEMBER") {
  await CommunityMember.create({
    communityId,
    userId,
    role: COMMUNITY_ROLES[role],
    status: MEMBERSHIP_STATUS.ACTIVE
  });
  if (role === "MODERATOR") {
    await Community.findByIdAndUpdate(communityId, { $addToSet: { moderators: userId } });
  }
}

describe("academic moderation settings API", () => {
  it("scopes writes to the community owner/moderators and global ADMIN", async () => {
    const ownerA = await makeUser();
    const ownerB = await makeUser();
    const moderator = await makeUser();
    const member = await makeUser();
    const platformAdmin = await makeUser(ROLES.ADMIN);
    const globalModerator = await makeUser(ROLES.MODERATOR);
    const globalCommunityAdmin = await makeUser(ROLES.COMMUNITY_ADMIN);
    const communityA = await makeCommunity(ownerA.user.id);
    const communityB = await makeCommunity(ownerB.user.id);
    await addMembership(communityA.id, moderator.user.id, "MODERATOR");
    await addMembership(communityA.id, member.user.id, "MEMBER");

    await request(app)
      .patch(`/api/communities/${communityA.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${member.token}`)
      .send({ enabled: true })
      .expect(403);

    await request(app)
      .patch(`/api/communities/${communityA.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${ownerA.token}`)
      .send({ enabled: false, subject: "Java" })
      .expect(200);

    const ownUpdate = await request(app)
      .patch(`/api/communities/${communityA.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${moderator.token}`)
      .send({ enabled: true, subject: "Java Programming", permittedTopics: ["JDBC", "Collections"] })
      .expect(200);
    expect(ownUpdate.body.data).toEqual({
      enabled: true,
      subject: "Java Programming",
      permittedTopics: ["JDBC", "Collections"]
    });

    await request(app)
      .patch(`/api/communities/${communityB.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${moderator.token}`)
      .send({ enabled: true })
      .expect(403);

    const adminUpdate = await request(app)
      .patch(`/api/communities/${communityB.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${platformAdmin.token}`)
      .send({ enabled: true })
      .expect(200);
    expect(adminUpdate.body.data.enabled).toBe(true);

    await request(app)
      .patch(`/api/communities/${communityB.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${globalModerator.token}`)
      .send({ enabled: true })
      .expect(403);

    await request(app)
      .patch(`/api/communities/${communityB.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${globalCommunityAdmin.token}`)
      .send({ enabled: true })
      .expect(403);

    const logs = await AdminLog.find({ action: "UPDATE_ACADEMIC_MODERATION_SETTINGS" }).lean();
    expect(logs).toHaveLength(3);
    expect(logs[0].details).toHaveProperty("changedFields");
    expect(logs[0].details).not.toHaveProperty("subject");
  });

  it("allows an active community OWNER membership and denies removed or inactive memberships", async () => {
    const communityOwner = await makeUser();
    const scopedOwner = await makeUser();
    const removedModerator = await makeUser();
    const inactiveMember = await makeUser();
    const community = await makeCommunity(communityOwner.user.id);

    await CommunityMember.create({
      communityId: community.id,
      userId: scopedOwner.user.id,
      role: COMMUNITY_ROLES.OWNER,
      status: MEMBERSHIP_STATUS.ACTIVE
    });
    await CommunityMember.create({
      communityId: community.id,
      userId: removedModerator.user.id,
      role: COMMUNITY_ROLES.MODERATOR,
      status: MEMBERSHIP_STATUS.LEFT
    });
    await CommunityMember.create({
      communityId: community.id,
      userId: inactiveMember.user.id,
      role: COMMUNITY_ROLES.MODERATOR,
      status: MEMBERSHIP_STATUS.SUSPENDED
    });

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${scopedOwner.token}`)
      .send({ enabled: true })
      .expect(200);

    for (const user of [removedModerator, inactiveMember]) {
      await request(app)
        .patch(`/api/communities/${community.id}/academic-moderation-settings`)
        .set("Authorization", `Bearer ${user.token}`)
        .send({ enabled: false })
        .expect(403);
    }
  });

  it("requires authentication and rejects client-supplied roles or unsupported settings", async () => {
    const owner = await makeUser();
    const member = await makeUser();
    const unrelatedUser = await makeUser();
    const community = await makeCommunity(owner.user.id);
    await addMembership(community.id, member.user.id, "MEMBER");

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .send({ enabled: true })
      .expect(401);

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ enabled: true, role: "ADMIN" })
      .expect(422);

    // The middleware reloads the user from MongoDB; a stale/forged ADMIN claim
    // in an otherwise valid JWT must not elevate a persisted student account.
    const forgedAdminToken = createAccessToken(member.user.id, ROLES.ADMIN);
    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${forgedAdminToken}`)
      .send({ enabled: true })
      .expect(403);

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${unrelatedUser.token}`)
      .send({ enabled: true })
      .expect(403);

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ enabled: true, strictnessThreshold: 0.2 })
      .expect(422);

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ enabled: true, subject: "Java", permittedTopics: Array.from({ length: 21 }, (_, i) => `topic ${i}`) })
      .expect(422);

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ enabled: "true" })
      .expect(422);

    const reloaded = await Community.findById(community.id).lean();
    expect(reloaded?.academicModeration).toBeUndefined();
  });

  it("keeps policy reads member-safe and handles missing configuration without migration", async () => {
    const owner = await makeUser();
    const member = await makeUser();
    const community = await makeCommunity(owner.user.id);
    await addMembership(community.id, member.user.id, "MEMBER");

    const policy = await request(app)
      .get(`/api/communities/${community.id}/academic-policy`)
      .set("Authorization", `Bearer ${member.token}`)
      .expect(200);
    expect(policy.body.data).toEqual({
      title: "Academic-Only Discussion",
      description: expect.any(String),
      enabled: false,
      subject: "",
      permittedTopics: []
    });

    const settings = await request(app)
      .get(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${member.token}`)
      .expect(403);
    expect(settings.body.success).toBe(false);

    const details = await request(app)
      .get(`/api/communities/${community.id}`)
      .set("Authorization", `Bearer ${member.token}`)
      .expect(200);
    expect(details.body.data).not.toHaveProperty("academicModeration");

    const ownerSettings = await request(app)
      .get(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);
    expect(ownerSettings.body.data).toEqual({ enabled: false, subject: "", permittedTopics: [] });
  });

  it("rejects invalid updates atomically and returns not found for missing communities", async () => {
    const owner = await makeUser();
    const community = await makeCommunity(owner.user.id);
    await Community.findByIdAndUpdate(community.id, {
      $set: { academicModeration: { enabled: false, subject: "Mathematics", permittedTopics: ["Algebra"] } }
    });

    await request(app)
      .patch(`/api/communities/${community.id}/academic-moderation-settings`)
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ enabled: "yes", subject: "" })
      .expect(422);

    const unchanged = await Community.findById(community.id).lean();
    expect(unchanged?.academicModeration).toMatchObject({
      enabled: false,
      subject: "Mathematics",
      permittedTopics: ["Algebra"]
    });

    await request(app)
      .patch("/api/communities/507f1f77bcf86cd799439011/academic-moderation-settings")
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ enabled: true })
      .expect(404);

    await request(app)
      .patch("/api/communities/not-an-id/academic-moderation-settings")
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ enabled: true })
      .expect(422);
  });
});
