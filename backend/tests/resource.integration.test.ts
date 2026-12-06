import { MongoMemoryServer } from "mongodb-memory-server";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.js";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { Community } from "../src/models/community.model.js";
import { CommunityMember } from "../src/models/community-member.model.js";
import { CommunityGroup } from "../src/models/community-group.model.js";
import { Resource } from "../src/models/resource.model.js";
import { UploadSession } from "../src/models/upload-session.model.js";
import { User } from "../src/models/user.model.js";
import { COMMUNITY_ROLES } from "../src/constants/community-roles.js";
import { RESOURCE_CATEGORIES } from "../src/constants/resource.js";
import { streamService } from "../src/services/stream.service.js";
import { sharedStorageService } from "../src/services/storage.service.js";
import { env } from "../src/config/env.js";

let mongo: MongoMemoryServer;

const userData = {
  fullName: "Aarav Sharma",
  rollNumber: "CS24-104",
  department: "Computer Science",
  academicYear: 2,
  email: "aarav@college.edu",
  password: "SecurePass1"
};

const memberData = {
  fullName: "Meera Rao",
  rollNumber: "CS24-110",
  department: "Computer Science",
  academicYear: 2,
  email: "meera@college.edu",
  password: "SecurePass1"
};

beforeAll(async () => {
  // Communities provision Stream channels before the resource routes can be exercised.
  const channel = { create: vi.fn().mockResolvedValue({}), addMembers: vi.fn().mockResolvedValue({}) };
  vi.spyOn(streamService, "isConfigured").mockReturnValue(true);
  vi.spyOn(streamService, "getClient").mockReturnValue({
    channel: vi.fn(() => channel)
  } as unknown as ReturnType<typeof streamService.getClient>);
  mongo = await MongoMemoryServer.create({
    instance: { launchTimeout: 120000 }
  });
  await connectDatabase(mongo.getUri());
}, 30_000);

afterEach(async () => {
  env.ACADEMIC_VAULT_COMMUNITY_ID = "";
  await Promise.all([
    Resource.deleteMany({}),
    Community.deleteMany({}),
    CommunityMember.deleteMany({}),
    CommunityGroup.deleteMany({}),
    User.deleteMany({}),
    UploadSession.deleteMany({})
  ]);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await disconnectDatabase();
  if (mongo) {
    await mongo.stop();
  }
});

const register = async (payload: typeof userData) => {
  const response = await request(app).post("/api/auth/register").send(payload).expect(201);
  return {
    token: response.body.data.accessToken as string,
    userId: response.body.data.user._id as string
  };
};

const createCommunity = async (token: string) => {
  const response = await request(app)
    .post("/api/communities")
    .set("Authorization", `Bearer ${token}`)
    .send({
      name: "Cyber Security",
      description: "CTFs, secure coding, and incident response.",
      category: "Cyber Security",
      tags: ["ctf", "security"],
      visibility: "public"
    })
    .expect(201);
  return response.body.data._id as string;
};

const bearer = (token: string) => `Bearer ${token}`;
const upload = (path: string, token: string, text: string, visibility = "COMMUNITY") => request(app).post(path)
  .set("Authorization", bearer(token)).field("title", text).field("category", "NOTES")
  .field("visibility", visibility).attach("file", Buffer.from(text), "notes.pdf");
const multipart = {
  title: "Multipart notes", category: "NOTES", visibility: "COMMUNITY", fileName: "notes.pdf",
  fileSize: 10, totalParts: 1, mimeType: "application/pdf"
};
const initiate = (communityId: string, token: string) => request(app).post(`/api/communities/${communityId}/resources/upload/initiate`)
  .set("Authorization", bearer(token)).send(multipart);
const complete = (id: string, token: string, etag = '"part"') => request(app).post(`/api/resources/upload/${id}/complete`)
  .set("Authorization", bearer(token)).send({ completedParts: [{ partNumber: 1, etag }] });

describe("Approved Academic Vault authorization", () => {
  it("opens only the platform scope and an explicitly configured, current Vault record", async () => {
    const owner = await register(userData);
    const outsider = await register(memberData);
    const alias = "/api/communities/campus-vault/resources";
    const vault = await Community.create({ slug: "campus-vault", name: "Fixture Vault", category: "SUBJECT", visibility: "public", owner: owner.userId });
    const ordinary = await Community.create({ slug: "ordinary", name: "Academic Vault Copy", category: "SUBJECT", visibility: "PUBLIC", tags: ["academic-vault"], owner: owner.userId });
    await upload(`/api/communities/${vault.id}/resources`, outsider.token, "Unconfigured slug record").expect(403);
    const platform = await upload(alias, outsider.token, "Platform notes").expect(201);
    expect(platform.body.data.communityId).toBeUndefined();
    await request(app).post("/api/resources").expect(401);

    env.ACADEMIC_VAULT_COMMUNITY_ID = vault.id;
    const configured = await upload(alias, outsider.token, "Official notes").expect(201);
    expect(configured.body.data.communityId._id).toBe(vault.id);
    await upload(`/api/communities/${vault.id}/resources`, outsider.token, "Official notes by id").expect(201);
    await initiate(vault.id, outsider.token).expect(201);
    await upload(`/api/communities/${ordinary.id}/resources`, outsider.token, "Tagged record").expect(403);
    await upload("/api/communities/ordinary/resources", outsider.token, "Ordinary slug").expect(403);
    await User.updateOne({ _id: outsider.userId }, { status: "SUSPENDED" });
    await upload(alias, outsider.token, "Suspended account").expect(403);
    await User.updateOne({ _id: outsider.userId }, { status: "ACTIVE" });
    await Community.updateOne({ _id: vault.id }, { status: "ARCHIVED" });
    await upload(alias, outsider.token, "Archived Vault").expect(404);
    expect(await Resource.countDocuments()).toBe(3);
  });

  it("uses current membership and lifecycle for public, private and invite-only uploads", async () => {
    const owner = await register(userData);
    const student = await register(memberData);
    const communityId = await createCommunity(owner.token);
    const path = `/api/communities/${communityId}/resources`;
    const membership = await CommunityMember.create({ communityId, userId: student.userId, role: "MEMBER", status: "ACTIVE" });
    const storage = vi.spyOn(sharedStorageService, "uploadResource");
    try {
      for (const status of ["LEFT", "INVITED", "PENDING", "BANNED", "SUSPENDED"]) {
        await CommunityMember.updateOne({ _id: membership.id }, { status });
        await upload(path, student.token, `Denied ${status}`).expect(403);
      }
      await CommunityMember.deleteOne({ _id: membership.id });
      for (const role of ["MODERATOR", "COMMUNITY_ADMIN", "ADMIN"]) {
        await User.updateOne({ _id: student.userId }, { role });
        await upload(path, student.token, `Unrelated ${role}`).expect(403);
      }
      for (const visibility of ["PRIVATE", "private", "INVITE_ONLY"]) {
        await Community.updateOne({ _id: communityId }, { visibility });
        await upload(path, student.token, `Protected ${visibility}`).expect(403);
      }
      expect(storage).not.toHaveBeenCalled();
      expect(await Resource.countDocuments({ communityId })).toBe(0);
      await CommunityMember.create({ communityId, userId: student.userId, role: "MEMBER", status: "ACTIVE" });
      for (const visibility of ["PRIVATE", "private", "INVITE_ONLY"]) {
        await Community.updateOne({ _id: communityId }, { visibility });
        await upload(path, student.token, `Member ${visibility}`).expect(201);
      }
      await CommunityMember.updateOne({ userId: student.userId, communityId }, { status: "MUTED" });
      await upload(path, student.token, "Muted resource member").expect(201);
      await Community.updateOne({ _id: communityId }, { status: "ARCHIVED" });
      await upload(path, student.token, "Archived destination").expect(404);
      await Community.updateOne({ _id: communityId }, { isDeleted: true, status: "DELETED" });
      await upload(path, student.token, "Deleted destination").expect(404);
      expect(await Resource.countDocuments({ communityId })).toBe(4);
    } finally {
      storage.mockRestore();
    }
  });

  it("shares the read rule across discovery, details, download, preview, ratings and local links", async () => {
    const owner = await register(userData);
    const outsider = await register(memberData);
    const communityId = await createCommunity(owner.token);
    const path = `/api/communities/${communityId}/resources`;
    const hidden = (await upload(path, owner.token, "Member-only notes").expect(201)).body.data;
    const open = (await upload(path, owner.token, "Published notes", "PUBLIC").expect(201)).body.data;
    const list = await request(app).get("/api/resources?limit=1").set("Authorization", bearer(outsider.token)).expect(200);
    expect(list.body.data.items.map((item: { _id: string }) => item._id)).toEqual([open._id]);
    expect(list.body.data.total).toBe(1);
    await request(app).get(path).set("Authorization", bearer(outsider.token)).expect(403);
    for (const [resource, status] of [[hidden, 403], [open, 200]] as const) {
      const endpoint = `/api/resources/${resource._id}`;
      for (const suffix of ["", "/download-url", "/preview-url"]) {
        await request(app).get(endpoint + suffix).set("Authorization", bearer(outsider.token)).expect(status);
      }
      await request(app).post(endpoint + "/download").set("Authorization", bearer(outsider.token)).expect(status);
      await request(app).post(endpoint + "/rate").set("Authorization", bearer(outsider.token)).send({ rating: 4 }).expect(status);
    }
    const duplicate = await upload("/api/resources", outsider.token, "Member-only notes").expect(409);
    expect(JSON.stringify(duplicate.body)).not.toContain(hidden._id);
    await request(app).get(hidden.fileUrl).expect(403);
    await request(app).get(hidden.fileUrl.replace("/uploads/", "/uploads/uploads/")).expect(403);
    const endpoint = `/api/resources/${hidden._id}`;
    const { body: preview } = await request(app).get(endpoint + "/preview-url").set("Authorization", bearer(owner.token)).expect(200);
    const { body: download } = await request(app).get(endpoint + "/download-url").set("Authorization", bearer(owner.token)).expect(200);
    await request(app).get(preview.data.previewUrl).expect("Cache-Control", "private, no-store").expect(200);
    await request(app).get(download.data.downloadUrl).set("Range", "bytes=0-2").expect(206);
    const signedLink = new URL(download.data.downloadUrl, "http://fixture.local");
    const wrongPath = open.fileUrl + signedLink.search;
    await request(app).get(wrongPath).expect(403);
    await request(app).get(endpoint).set("Authorization", bearer(signedLink.searchParams.get("resourceFile")!)).expect(401);
    await CommunityMember.updateOne({ communityId, userId: owner.userId }, { status: "LEFT" });
    await request(app).get(preview.data.previewUrl).expect(403);
    await Community.deleteOne({ _id: communityId });
    await request(app).get(`/api/resources/${open._id}`).set("Authorization", bearer(outsider.token)).expect(404);
    const orphanList = await request(app).get("/api/resources").set("Authorization", bearer(outsider.token)).expect(200);
    expect(orphanList.body.data.total).toBe(0);
  });

  it("checks multipart ownership, destination, expiration, and revocation before completion", async () => {
    const owner = await register(userData);
    const student = await register(memberData);
    const communityId = await createCommunity(owner.token);
    const membership = await CommunityMember.create({ communityId, userId: student.userId, role: "MEMBER", status: "ACTIVE" });
    await CommunityMember.updateOne({ _id: membership.id }, { status: "LEFT" });
    await initiate(communityId, student.token).expect(403);
    expect(await UploadSession.countDocuments()).toBe(0);
    await CommunityMember.updateOne({ _id: membership.id }, { status: "ACTIVE" });
    const first = (await initiate(communityId, student.token).expect(201)).body.data;
    await complete(first.sessionId, owner.token).expect(403);
    const partUrls = `/api/resources/upload/${first.sessionId}/part-urls?parts=1`;
    const urls = await request(app).get(partUrls).set("Authorization", bearer(student.token)).expect(200);
    const part = await request(app).put(urls.body.data[0].url).set("Authorization", bearer(student.token))
      .set("Content-Type", "application/octet-stream").send(Buffer.from("local part")).expect(200);
    await CommunityMember.updateOne({ _id: membership.id }, { status: "LEFT" });
    await request(app).get(partUrls).set("Authorization", bearer(student.token)).expect(403);
    await request(app).put(urls.body.data[0].url).set("Authorization", bearer(student.token))
      .set("Content-Type", "application/octet-stream").send(Buffer.from("new bytes")).expect(403);
    const finalize = vi.spyOn(sharedStorageService, "completeMultipartUpload");
    try {
      await complete(first.sessionId, student.token, part.headers.etag).expect(403);
      expect(finalize).not.toHaveBeenCalled();
      expect(await Resource.countDocuments()).toBe(0);
      expect(await UploadSession.findById(first.sessionId).lean()).toMatchObject({ status: "IN_PROGRESS" });
      await request(app).delete(`/api/resources/upload/${first.sessionId}/abort`).set("Authorization", bearer(student.token)).expect(200);
      expect(await UploadSession.findById(first.sessionId).lean()).toMatchObject({ status: "ABORTED" });
      expect(await Resource.countDocuments()).toBe(0);
    } finally {
      finalize.mockRestore();
    }
    const expired = (await initiate(communityId, owner.token).expect(201)).body.data;
    await UploadSession.updateOne({ _id: expired.sessionId }, { expiresAt: new Date(Date.now() - 1_000) });
    const response = await complete(expired.sessionId, owner.token).expect(400);
    expect(response.body.code).toBe("SESSION_EXPIRED");

    const valid = (await initiate(communityId, owner.token).expect(201)).body.data;
    const parts = await request(app).get(`/api/resources/upload/${valid.sessionId}/part-urls?parts=1`)
      .set("Authorization", bearer(owner.token)).expect(200);
    const savedPart = await request(app).put(parts.body.data[0].url).set("Authorization", bearer(owner.token))
      .set("Content-Type", "application/octet-stream").send(Buffer.from("good bytes")).expect(200);
    const done = await complete(valid.sessionId, owner.token, savedPart.headers.etag).expect(200);
    expect(done.body.data.communityId._id).toBe(communityId);
    expect(await Resource.countDocuments({ communityId })).toBe(1);
  });

  it("denies publication and retires only the staged upload when membership changes during finalization", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);
    const started = (await initiate(communityId, owner.token).expect(201)).body.data;
    const cleanup = vi.spyOn(sharedStorageService, "delete").mockResolvedValue();
    const finalize = vi.spyOn(sharedStorageService, "completeMultipartUpload").mockImplementationOnce(async (key) => {
      await CommunityMember.updateOne({ communityId, userId: owner.userId }, { status: "LEFT" });
      return { fileUrl: `/uploads/${key}`, contentHash: "revoked-finalization-fixture" };
    });
    try {
      const response = await complete(started.sessionId, owner.token).expect(403);
      expect(response.body.code).toBe("RESOURCE_MEMBERSHIP_REQUIRED");
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(started.key);
      expect(await UploadSession.findById(started.sessionId).lean()).toMatchObject({ status: "ABORTED" });
      expect(await Resource.countDocuments()).toBe(0);
    } finally {
      finalize.mockRestore();
      cleanup.mockRestore();
    }
  });
});

describe("Resource Upload", () => {
  it("rejects upload without authentication", async () => {
    await request(app)
      .post("/api/communities/507f1f77bcf86cd799439011/resources")
      .expect(401);
  });

  it("allows community members to upload a resource", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);

    const response = await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Network Security Notes")
      .field("category", RESOURCE_CATEGORIES[0])
      .attach("file", Buffer.from("test content"), "notes.pdf")
      .expect(201);

    expect(response.body.data._id).toBeDefined();
    expect(response.body.data.title).toBe("Network Security Notes");
    expect(response.body.data.fileName).toBe("notes.pdf");
    expect(response.body.data.uploadedBy._id).toBe(owner.userId);
  });

  it("rejects upload from non-members", async () => {
    const owner = await register(userData);
    const outsider = await register(memberData);
    const communityId = await createCommunity(owner.token);

    await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${outsider.token}`)
      .field("title", "Hacked Resource")
      .field("category", RESOURCE_CATEGORIES[0])
      .attach("file", Buffer.from("bad"), "hack.pdf")
      .expect(403);
    expect(await Resource.countDocuments({ communityId })).toBe(0);
  });

  it("rejects upload without a file", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);

    await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "No File")
      .field("category", RESOURCE_CATEGORIES[0])
      .expect(400);
  });
});

describe("Resource Listing", () => {
  it("lists resources in a community with pagination", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);

    for (let i = 1; i <= 3; i++) {
      await request(app)
        .post(`/api/communities/${communityId}/resources`)
        .set("Authorization", `Bearer ${owner.token}`)
        .field("title", `Resource ${i}`)
        .field("category", RESOURCE_CATEGORIES[0])
        .attach("file", Buffer.from(`content ${i}`), `file${i}.pdf`);
    }

    const response = await request(app)
      .get(`/api/communities/${communityId}/resources?page=1&limit=2`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);

    expect(response.body.data.items).toHaveLength(2);
    expect(response.body.data.total).toBe(3);
    expect(response.body.data.pages).toBe(2);
  });

  it("filters resources by category", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);

    await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Notes")
      .field("category", "NOTES")
      .attach("file", Buffer.from("notes"), "notes.pdf");

    await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Assignment")
      .field("category", "ASSIGNMENTS")
      .attach("file", Buffer.from("assign"), "assign.pdf");

    const response = await request(app)
      .get(`/api/communities/${communityId}/resources?category=NOTES`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);

    expect(response.body.data.items).toHaveLength(1);
    expect(response.body.data.items[0].title).toBe("Notes");
  });
});

describe("Resource Access", () => {
  it("returns resource details by id", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);

    const { body } = await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Lab Record")
      .field("category", "LAB_RECORDS")
      .attach("file", Buffer.from("lab data"), "lab.pdf");

    const resourceId = body.data._id;

    const detail = await request(app)
      .get(`/api/resources/${resourceId}`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);

    expect(detail.body.data._id).toBe(resourceId);
    expect(detail.body.data.title).toBe("Lab Record");
  });

  it("tracks download count", async () => {
    const owner = await register(userData);
    const member = await register(memberData);
    const communityId = await createCommunity(owner.token);

    await CommunityMember.create({
      communityId,
      userId: member.userId,
      role: COMMUNITY_ROLES.MEMBER
    });
    await Community.findByIdAndUpdate(communityId, { $inc: { memberCount: 1 } });

    const { body } = await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Download Test")
      .field("category", "OTHER")
      .attach("file", Buffer.from("data"), "test.pdf");

    const resourceId = body.data._id;

    await request(app)
      .post(`/api/resources/${resourceId}/download`)
      .set("Authorization", `Bearer ${member.token}`)
      .expect(200);

    const detail = await request(app)
      .get(`/api/resources/${resourceId}`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);

    expect(detail.body.data.downloadCount).toBe(1);
  });
});

describe("Resource Management", () => {
  it("allows owner to edit their resource", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);

    const { body } = await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Original Title")
      .field("category", "NOTES")
      .attach("file", Buffer.from("data"), "original.pdf");

    const resourceId = body.data._id;

    const updated = await request(app)
      .put(`/api/resources/${resourceId}`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Updated Title")
      .field("description", "New description")
      .expect(200);

    expect(updated.body.data.title).toBe("Updated Title");
    expect(updated.body.data.description).toBe("New description");
  });

  it("prevents non-owner from editing", async () => {
    const owner = await register(userData);
    const other = await register(memberData);
    const communityId = await createCommunity(owner.token);

    const { body } = await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "My Resource")
      .field("category", "NOTES")
      .attach("file", Buffer.from("data"), "mine.pdf");

    await request(app)
      .put(`/api/resources/${body.data._id}`)
      .set("Authorization", `Bearer ${other.token}`)
      .field("title", "Stolen")
      .expect(403);
  });

  it("allows resource uploader to delete their own resource", async () => {
    const owner = await register(userData);
    const communityId = await createCommunity(owner.token);

    const { body } = await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Owner Delete Me")
      .field("category", "OTHER")
      .attach("file", Buffer.from("data 123"), "delete_me.pdf");

    const resourceId = body.data._id;

    await request(app)
      .delete(`/api/resources/${resourceId}`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(200);

    await request(app)
      .get(`/api/resources/${resourceId}`)
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(404);
  });

  it("rejects non-owner deletion attempt with 403 Forbidden", async () => {
    const owner = await register(userData);
    const nonOwner = await register(memberData);
    const communityId = await createCommunity(owner.token);

    const { body } = await request(app)
      .post(`/api/communities/${communityId}/resources`)
      .set("Authorization", `Bearer ${owner.token}`)
      .field("title", "Protected Resource")
      .field("category", "OTHER")
      .attach("file", Buffer.from("data 456"), "protected.pdf");

    const resourceId = body.data._id;

    const res = await request(app)
      .delete(`/api/resources/${resourceId}`)
      .set("Authorization", `Bearer ${nonOwner.token}`)
      .expect(403);

    expect(res.body.code).toBe("RESOURCE_DELETE_FORBIDDEN");
  });

  it("rejects unauthenticated deletion attempt with 401 Unauthorized", async () => {
    await request(app)
      .delete("/api/resources/507f1f77bcf86cd799439011")
      .expect(401);
  });

  it("returns 404 Not Found when attempting to delete non-existent resource", async () => {
    const owner = await register(userData);
    await request(app)
      .delete("/api/resources/507f1f77bcf86cd799439011")
      .set("Authorization", `Bearer ${owner.token}`)
      .expect(404);
  });
});

describe("Platform-Wide Academic Vault & Duplicate Prevention", () => {
  it("allows any authenticated user to upload and browse platform-wide vault resources without community membership", async () => {
    const student = await register(memberData);

    const initiateRes = await request(app)
      .post("/api/resources/upload/initiate")
      .set("Authorization", `Bearer ${student.token}`)
      .send({
        fileName: "physics_lecture_notes.pdf",
        fileSize: 10240,
        mimeType: "application/pdf",
        totalParts: 1,
        title: "Quantum Physics Chapter 1",
        description: "Notes on wave-particle duality",
        category: "NOTES",
        tags: ["physics", "quantum"],
        visibility: "COMMUNITY"
      })
      .expect(201);

    expect(initiateRes.body.data.sessionId).toBeDefined();

    const uploadRes = await request(app)
      .post("/api/resources")
      .set("Authorization", `Bearer ${student.token}`)
      .field("title", "Chemistry Lab Report")
      .field("category", "LAB_RECORDS")
      .attach("file", Buffer.from("unique chemistry report content 12345"), "chem_lab.pdf")
      .expect(201);

    expect(uploadRes.body.data.title).toBe("Chemistry Lab Report");

    const listRes = await request(app)
      .get("/api/resources")
      .set("Authorization", `Bearer ${student.token}`)
      .expect(200);

    expect(listRes.body.data.items.length).toBeGreaterThanOrEqual(1);
  });

  it("rejects duplicate resource upload with 409 Conflict DUPLICATE_RESOURCE when content hash matches", async () => {
    const student1 = await register(userData);
    const student2 = await register(memberData);

    const fileBuffer = Buffer.from("IDENTICAL_ACADEMIC_RESOURCE_CONTENT_998877");

    const firstUpload = await request(app)
      .post("/api/resources")
      .set("Authorization", `Bearer ${student1.token}`)
      .field("title", "Canonical Operating Systems Notes")
      .field("category", "NOTES")
      .attach("file", fileBuffer, "os_notes_original.pdf")
      .expect(201);

    expect(firstUpload.body.data._id).toBeDefined();

    const duplicateUpload = await request(app)
      .post("/api/resources")
      .set("Authorization", `Bearer ${student2.token}`)
      .field("title", "Copy of OS Notes")
      .field("category", "NOTES")
      .attach("file", fileBuffer, "os_notes_copy.pdf")
      .expect(409);

    expect(duplicateUpload.body.code).toBe("DUPLICATE_RESOURCE");
    expect(duplicateUpload.body.message).toContain("identical file content");
    expect(duplicateUpload.body.data.existingResource.title).toBe("Canonical Operating Systems Notes");
  });
});
