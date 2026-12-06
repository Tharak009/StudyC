import { createHmac } from "node:crypto";
import { StreamChat } from "stream-chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureStreamWebhookRawBody } from "../src/routes/stream-webhook.routes.js";
import {
  createStreamAcademicModerationService,
  STREAM_WEBHOOK_BODY_LIMIT,
  type StreamAcademicModerationRepository,
  type StreamGroupAssociation,
  type StreamCommunitySettings
} from "../src/services/stream-academic-moderation.service.js";
import type { AcademicClassificationResult } from "../src/services/academic-classifier.service.js";

const SECRET = "stream-test-secret";
const communityId = "64b000000000000000000001";
const groupId = "64b000000000000000000002";
const channelId = "group-channel-1";
const userId = "stream-student-1";

function streamClient() {
  return new StreamChat("test-api-key", SECRET);
}

function sign(raw: Buffer): string {
  return createHmac("sha256", SECRET).update(raw).digest("hex");
}

function payload(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    message: { id: "message-1", type: "regular", text: "Buy now crypto giveaway. Click here https://spam.example", user_id: userId },
    user: { id: userId, role: "user" },
    channel: {
      id: channelId,
      cid: `messaging:${channelId}`,
      type: "messaging",
      studyConnectType: "community_group",
      communityId,
      groupId
    },
    ...overrides
  };
}

const validGroup: StreamGroupAssociation = {
  _id: groupId,
  communityId,
  streamChannelId: channelId,
  type: "STUDY",
  status: "ACTIVE",
  isDeleted: false,
  isAnnouncement: false
};
const enabledCommunity: StreamCommunitySettings = {
  _id: communityId,
  isDeleted: false,
  academicModeration: { enabled: true, subject: "Java Programming", permittedTopics: ["Collections"] }
};

function setup(options: {
  group?: StreamGroupAssociation | null;
  community?: StreamCommunitySettings | null;
  groupError?: Error;
  communityError?: Error;
  classification?: AcademicClassificationResult;
  classifyError?: Error;
} = {}) {
  const repository: StreamAcademicModerationRepository = {
    findGroupByAssociation: vi.fn(async () => {
      if (options.groupError) throw options.groupError;
      return options.group === undefined ? validGroup : options.group;
    }),
    findCommunitySettings: vi.fn(async () => {
      if (options.communityError) throw options.communityError;
      return options.community === undefined ? enabledCommunity : options.community;
    })
  };
  const classification = options.classification ?? {
    decision: "BLOCK",
    reason: "Internal detail that must not leave the service.",
    reasonCode: "PROMOTIONAL_SPAM",
    inputStatus: "VALID",
    classifierVersion: "academic-scope-v1"
  } satisfies AcademicClassificationResult;
  const classify = vi.fn(() => {
    if (options.classifyError) throw options.classifyError;
    return classification;
  });
  const client = streamClient();
  const service = createStreamAcademicModerationService({
    verifyAndParseWebhook: (rawBody, signature) => client.verifyAndParseWebhook(rawBody, signature),
    verificationConfigured: () => true,
    repository,
    classify
  });
  return { service, repository, classify };
}

async function invoke(service: ReturnType<typeof setup>["service"], data: unknown = payload(), signatureTransform?: (value: string) => string) {
  const raw = Buffer.from(JSON.stringify(data));
  return { raw, result: await service.handle(raw, signatureTransform ? signatureTransform(sign(raw)) : sign(raw)) };
}

describe("Stream Before Message Send academic moderation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses the SDK verifier and rejects missing or invalid signatures without leaking details", async () => {
    const { service } = setup();
    const raw = Buffer.from(JSON.stringify(payload()));
    await expect(service.handle(raw, undefined)).resolves.toEqual({ status: 401 });
    await expect(service.handle(raw, "forged-signature")).resolves.toEqual({ status: 401 });
  });

  it("verifies the exact raw bytes before parsing the signed event", async () => {
    const { service, classify } = setup();
    const raw = Buffer.from(` {  "message" : ${JSON.stringify(payload().message)}, "user" : ${JSON.stringify(payload().user)}, "channel" : ${JSON.stringify(payload().channel)} }\n`);
    const result = await service.handle(raw, sign(raw));
    expect(result).toEqual({ status: 200, body: { message: { type: "error", text: "This message appears unrelated to the Study Circle's academic focus. Please keep discussion focused on learning." } } });
    expect(classify).toHaveBeenCalledOnce();
  });

  it("rejects malformed JSON and invalid signed event structures", async () => {
    const { service } = setup();
    const malformed = Buffer.from("{");
    await expect(service.handle(malformed, sign(malformed))).resolves.toEqual({ status: 401 });
    await expect(invoke(service, { message: {}, user: {}, channel: {} })).resolves.toMatchObject({ result: { status: 400 } });
    await expect(invoke(service, { ...payload(), channel: { ...payload().channel, cid: "messaging:wrong" } })).resolves.toMatchObject({ result: { status: 400 } });
  });

  it("maps BLOCK to Stream's HTTP 200 structured error message", async () => {
    const { service } = setup();
    const { result } = await invoke(service);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ message: { type: "error", text: "This message appears unrelated to the Study Circle's academic focus. Please keep discussion focused on learning." } });
    expect(JSON.stringify(result)).not.toContain("PROMOTIONAL_SPAM");
    expect(JSON.stringify(result)).not.toContain("Internal detail");
  });

  it.each(["ALLOW", "WARN_ALLOW"] as const)("accepts %s unchanged with an empty HTTP 200 response", async (decision) => {
    const { service } = setup({ classification: {
      decision,
      reason: "safe internal text",
      reasonCode: "AMBIGUOUS_CONTENT",
      inputStatus: "VALID",
      classifierVersion: "academic-scope-v1"
    } });
    const { result } = await invoke(service);
    expect(result).toEqual({ status: 200 });
  });

  it.each([
    ["direct messages", { studyConnectType: "dm" }],
    ["meeting channels", { studyConnectType: "study_meeting" }],
    ["announcement channels", { studyConnectType: "community_announcement" }],
    ["legacy community channels", { studyConnectType: "community" }],
    ["unknown channel types", { studyConnectType: "other" }]
  ])("does not classify %s", async (_label, metadata) => {
    const { service, repository, classify } = setup();
    const { result } = await invoke(service, { ...payload(), channel: { ...payload().channel, ...metadata } });
    expect(result).toEqual({ status: 200 });
    expect(repository.findGroupByAssociation).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });

  it("does not classify system messages or announcement groups", async () => {
    const system = setup();
    expect((await invoke(system.service, { ...payload(), message: { ...payload().message, type: "system" } })).result).toEqual({ status: 200 });
    expect(system.classify).not.toHaveBeenCalled();

    const announcement = setup({ group: { ...validGroup, isAnnouncement: true, type: "ANNOUNCEMENT" } });
    expect((await invoke(announcement.service)).result).toEqual({ status: 200 });
    expect(announcement.classify).not.toHaveBeenCalled();
  });

  it("passes through missing, archived, deleted, or announcement group associations", async () => {
    const invalidGroups: Array<StreamGroupAssociation | null> = [
      null,
      { ...validGroup, status: "ARCHIVED" },
      { ...validGroup, isDeleted: true },
      { ...validGroup, isAnnouncement: true, type: "ANNOUNCEMENT" }
    ];
    for (const group of invalidGroups) {
      const { service, repository, classify } = setup({ group });
      expect((await invoke(service)).result).toEqual({ status: 200 });
      expect(repository.findCommunitySettings).not.toHaveBeenCalled();
      expect(classify).not.toHaveBeenCalled();
    }
  });

  it("safely skips missing or unverifiable community/group metadata and mismatched persisted associations", async () => {
    for (const channel of [
      { ...payload().channel, communityId: undefined },
      { ...payload().channel, groupId: undefined },
      { ...payload().channel, communityId: "not-an-object-id" }
    ]) {
      const missing = setup();
      expect((await invoke(missing.service, { ...payload(), channel })).result).toEqual({ status: 200 });
      expect(missing.repository.findGroupByAssociation).not.toHaveBeenCalled();
    }

    const mismatch = setup({ group: { ...validGroup, streamChannelId: "another-channel" } });
    expect((await invoke(mismatch.service)).result).toEqual({ status: 200 });
    expect(mismatch.repository.findCommunitySettings).not.toHaveBeenCalled();

    const wrongGroup = setup({ group: { ...validGroup, _id: "64b000000000000000000099" } });
    expect((await invoke(wrongGroup.service)).result).toEqual({ status: 200 });
    expect(wrongGroup.repository.findCommunitySettings).not.toHaveBeenCalled();

    const otherCommunity = setup({ group: { ...validGroup, communityId: "64b000000000000000000099" } });
    expect((await invoke(otherCommunity.service)).result).toEqual({ status: 200 });
    expect(otherCommunity.repository.findCommunitySettings).not.toHaveBeenCalled();

    const missingCommunity = setup({ community: null });
    expect((await invoke(missingCommunity.service)).result).toEqual({ status: 200 });
    expect(missingCommunity.classify).not.toHaveBeenCalled();
  });

  it("loads persisted settings and does not use client-supplied configuration", async () => {
    const { service, classify } = setup();
    await invoke(service, {
      ...payload(),
      academicModeration: { enabled: true, subject: "client override", permittedTopics: ["Crypto"] },
      subject: "client override",
      enabled: false
    });
    expect(classify).toHaveBeenCalledWith(expect.objectContaining({
      configuration: enabledCommunity.academicModeration,
      senderKind: "user"
    }));
    expect(classify.mock.calls[0]?.[0]).not.toHaveProperty("subject");
  });

  it("keeps missing and disabled settings compatible and invalid text follows WARN_ALLOW", async () => {
    const noSettings = setup({ community: { _id: communityId, isDeleted: false } });
    const missing = await invoke(noSettings.service);
    expect(missing.result).toEqual({ status: 200 });
    expect(noSettings.classify).not.toHaveBeenCalled();

    const disabled = setup({ community: { ...enabledCommunity, academicModeration: { enabled: false, subject: "Java", permittedTopics: [] } } });
    expect((await invoke(disabled.service)).result).toEqual({ status: 200 });
    expect(disabled.classify).not.toHaveBeenCalled();

    const attachmentOnly = setup({ classification: {
      decision: "WARN_ALLOW", reason: "invalid", reasonCode: "INVALID_TEXT", inputStatus: "INVALID", classifierVersion: "academic-scope-v1"
    } });
    const { result } = await invoke(attachmentOnly.service, { ...payload(), message: { ...payload().message, text: undefined, attachments: [{ type: "image", image_url: "https://private.example/image" }] } });
    expect(result).toEqual({ status: 200 });
    expect(attachmentOnly.classify).toHaveBeenCalledWith(expect.objectContaining({ text: undefined }));
  });

  it("returns generic 503 for persistence or classifier errors without message logging", async () => {
    const error = vi.spyOn(console, "error");
    const log = vi.spyOn(console, "log");
    const dbFailure = setup({ groupError: new Error("database details") });
    expect((await invoke(dbFailure.service)).result).toEqual({ status: 503 });
    const classifierFailure = setup({ classifyError: new Error("classifier internals") });
    expect((await invoke(classifierFailure.service)).result).toEqual({ status: 503 });
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("captures the exact unparsed byte sequence for SDK verification", () => {
    const raw = ` { "message": {"text":"raw   bytes"} }\n`;
    const request = {} as import("express").Request & { streamRawBody?: Buffer };
    const originalBuffer = Buffer.from(raw);
    captureStreamWebhookRawBody(request, {} as import("express").Response, originalBuffer);
    expect(request.streamRawBody).toEqual(originalBuffer);
    expect(request.streamRawBody?.toString("utf8")).toBe(raw);
    expect(request.streamRawBody).not.toBe(originalBuffer);
  });

  it("sets a bounded webhook request size", () => {
    expect(STREAM_WEBHOOK_BODY_LIMIT).toBe("256kb");
  });
});
