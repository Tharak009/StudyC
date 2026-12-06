import { Types } from "mongoose";
import type { Event } from "stream-chat";
import { GROUP_STATUS, GROUP_TYPES } from "../constants/community-group.js";
import { Community } from "../models/community.model.js";
import { CommunityGroup } from "../models/community-group.model.js";
import { classifyAcademicMessage, type AcademicClassificationResult, type AcademicModerationConfiguration } from "./academic-classifier.service.js";
import { streamService } from "./stream.service.js";

export const STREAM_BEFORE_MESSAGE_SEND_PATH = "/webhooks/stream/before-message-send";
export const STREAM_WEBHOOK_BODY_LIMIT = "256kb";
const MAX_REJECTION_TEXT = "This message appears unrelated to the Study Circle's academic focus. Please keep discussion focused on learning.";

interface ProviderMessage {
  type: string;
  text?: unknown;
  user_id?: unknown;
}

interface ProviderChannel {
  id: string;
  cid: string;
  type: string;
  studyConnectType?: unknown;
  communityId?: unknown;
  groupId?: unknown;
}

interface ProviderBeforeSendPayload {
  message: ProviderMessage;
  user: { id: string };
  channel: ProviderChannel;
}

export interface StreamGroupAssociation {
  _id: Types.ObjectId | string;
  communityId: Types.ObjectId | string;
  streamChannelId: string;
  type: string;
  status: string;
  isDeleted: boolean;
  isAnnouncement: boolean;
}

export interface StreamCommunitySettings {
  _id: Types.ObjectId | string;
  isDeleted: boolean;
  academicModeration?: AcademicModerationConfiguration;
}

export interface StreamAcademicModerationRepository {
  findGroupByAssociation(input: { groupId: Types.ObjectId; communityId: Types.ObjectId; channelId: string }): Promise<StreamGroupAssociation | null>;
  findCommunitySettings(communityId: Types.ObjectId): Promise<StreamCommunitySettings | null>;
}

export interface StreamWebhookResponse {
  status: number;
  body?: { message: { type: "error"; text: string } };
}

export interface StreamAcademicModerationService {
  handle(rawBody: unknown, signature: unknown): Promise<StreamWebhookResponse>;
}

export interface StreamAcademicModerationDependencies {
  verifyAndParseWebhook(rawBody: Buffer, signature: string): Event | Record<string, unknown>;
  verificationConfigured?: () => boolean;
  repository: StreamAcademicModerationRepository;
  classify?: (input: Parameters<typeof classifyAcademicMessage>[0]) => AcademicClassificationResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parsePayload(value: unknown): ProviderBeforeSendPayload | null {
  if (!isRecord(value) || !isRecord(value.message) || !isRecord(value.user) || !isRecord(value.channel)) return null;
  const { message, user, channel } = value;
  if (typeof message.type !== "string" || typeof user.id !== "string" || !user.id.trim()) return null;
  if (message.user_id !== undefined && message.user_id !== user.id) return null;
  if (typeof channel.id !== "string" || !channel.id.trim()) return null;
  if (typeof channel.cid !== "string" || typeof channel.type !== "string") return null;
  if (channel.cid !== `${channel.type}:${channel.id}`) return null;
  return { message: message as unknown as ProviderMessage, user: user as { id: string }, channel: channel as unknown as ProviderChannel };
}

function isObjectId(value: unknown): value is string {
  return typeof value === "string" && Types.ObjectId.isValid(value) && new Types.ObjectId(value).toString() === value.toLowerCase();
}

function responseFor(result: AcademicClassificationResult): StreamWebhookResponse {
  if (result.decision === "BLOCK") {
    // Stream documents this HTTP 200 message envelope as the pre-send rejection response.
    return { status: 200, body: { message: { type: "error", text: MAX_REJECTION_TEXT } } };
  }
  // Returning no replacement message accepts the original provider message unchanged.
  return { status: 200 };
}

export function createMongoStreamAcademicModerationRepository(): StreamAcademicModerationRepository {
  return {
    async findGroupByAssociation({ groupId, communityId, channelId }) {
      return CommunityGroup.findOne({
        _id: groupId,
        communityId,
        streamChannelId: channelId,
        status: GROUP_STATUS.ACTIVE,
        isDeleted: false,
        isAnnouncement: false,
        type: { $ne: GROUP_TYPES.ANNOUNCEMENT }
      }).select({ _id: 1, communityId: 1, streamChannelId: 1, type: 1, status: 1, isDeleted: 1, isAnnouncement: 1 }).lean().exec() as Promise<StreamGroupAssociation | null>;
    },
    async findCommunitySettings(communityId) {
      return Community.findOne({ _id: communityId, isDeleted: false })
        .select({ _id: 1, isDeleted: 1, academicModeration: 1 })
        .lean()
        .exec() as Promise<StreamCommunitySettings | null>;
    }
  };
}

export function createStreamAcademicModerationService(dependencies: StreamAcademicModerationDependencies): StreamAcademicModerationService {
  const classify = dependencies.classify ?? classifyAcademicMessage;

  return {
    async handle(rawBody: unknown, signature: unknown): Promise<StreamWebhookResponse> {
      if (!Buffer.isBuffer(rawBody)) return { status: 400 };
      if (typeof signature !== "string" || !signature.trim()) return { status: 401 };
      if (dependencies.verificationConfigured && !dependencies.verificationConfigured()) return { status: 503 };

      let verifiedEvent: Event | Record<string, unknown>;
      try {
        // SDK method verifies the raw (or gzip-decompressed) bytes and only then parses JSON.
        verifiedEvent = dependencies.verifyAndParseWebhook(rawBody, signature);
      } catch {
        // Do not reveal whether parsing, compression, or signature comparison failed.
        return { status: 401 };
      }

      const payload = parsePayload(verifiedEvent);
      if (!payload) return { status: 400 };

      // Only regular user-authored messages in current Study Circle groups are in scope.
      // DMs, meetings, legacy community channels, announcements, and system messages pass unchanged.
      if (payload.message.type !== "regular" || payload.channel.type !== "messaging" || payload.channel.studyConnectType !== "community_group") {
        return { status: 200 };
      }

      if (!isObjectId(payload.channel.communityId) || !isObjectId(payload.channel.groupId)) {
        return { status: 200 };
      }

      const claimedCommunityId = new Types.ObjectId(payload.channel.communityId);
      const claimedGroupId = new Types.ObjectId(payload.channel.groupId);
      try {
        const group = await dependencies.repository.findGroupByAssociation({
          groupId: claimedGroupId,
          communityId: claimedCommunityId,
          channelId: payload.channel.id
        });
        if (!group) return { status: 200 };

        // Re-check returned fields rather than relying only on a query filter or provider metadata.
        if (
          String(group._id) !== claimedGroupId.toString()
          || String(group.communityId) !== claimedCommunityId.toString()
          || group.streamChannelId !== payload.channel.id
          || group.status !== GROUP_STATUS.ACTIVE
          || group.isDeleted
          || group.isAnnouncement
          || group.type === GROUP_TYPES.ANNOUNCEMENT
        ) return { status: 200 };

        const community = await dependencies.repository.findCommunitySettings(claimedCommunityId);
        if (!community || String(community._id) !== claimedCommunityId.toString() || community.isDeleted) return { status: 200 };
        if (community.academicModeration?.enabled !== true) return { status: 200 };

        const classification = classify({
          text: payload.message.text,
          configuration: community.academicModeration,
          senderKind: "user"
        });
        return responseFor(classification);
      } catch {
        // Stream fails open on 5xx/timeouts. Keep the failure generic and do not log message data.
        return { status: 503 };
      }
    }
  };
}

export const streamAcademicModerationService = createStreamAcademicModerationService({
  verifyAndParseWebhook: (rawBody, signature) => streamService.getClient().verifyAndParseWebhook(rawBody, signature),
  verificationConfigured: () => streamService.isConfigured(),
  repository: createMongoStreamAcademicModerationRepository()
});
