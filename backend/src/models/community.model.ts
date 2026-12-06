import { Schema, model, type HydratedDocument, type Model, type Types } from "mongoose";
import {
  ALL_COMMUNITY_VISIBILITIES,
  COMMUNITY_JOIN_POLICY,
  COMMUNITY_STATUS,
  COMMUNITY_TYPES,
  COMMUNITY_VISIBILITY,
  type CommunityCategory,
  type CommunityJoinPolicy,
  type CommunityStatus,
  type CommunityType,
  type CommunityVisibility
} from "../constants/community.js";

export interface IChannel {
  _id?: Types.ObjectId | string;
  name: string;
  type: "text" | "voice" | "announcement";
  category?: "announcements" | "focus" | "watercooler" | "stages" | "text" | "voice";
  topic?: string;
  isPrivate?: boolean;
  isStrictStudyMode: boolean;
  academicContextTags: string[];
  strictnessThreshold: number;
  allowCodeSnippetsOnly: boolean;
  strikeLimitBeforeTimeout: number;
  timeoutDurationMinutes: number;
  isLocked?: boolean;
  lockedBy?: Types.ObjectId | string;
  lockedReason?: string;
  lockedAt?: Date;
  sprintState?: {
    isActive: boolean;
    title: string;
    durationMinutes: number;
    startedAt?: Date;
    endsAt?: Date;
    participants: string[];
  };
}

export interface ICommunitySprintState {
  isActive: boolean;
  durationMinutes: number;
  startedAt?: Date | string;
  endsAt?: Date | string;
  topic?: string;
  startedBy?: string;
  startedByName?: string;
  participants: string[];
}

/** Authoritative community-level scope for future server-side academic moderation. */
export interface IAcademicModerationConfig {
  enabled: boolean;
  subject?: string;
  permittedTopics: string[];
}

export interface ICommunity {
  name: string;
  slug: string;
  description: string;
  icon?: string;
  banner?: string;
  bannerImage?: string;
  category: CommunityCategory;
  type: CommunityType;
  tags: string[];
  visibility: CommunityVisibility;
  joinPolicy: CommunityJoinPolicy;
  status: CommunityStatus;
  owner: Types.ObjectId;
  ownerId?: string;
  collegeId?: Types.ObjectId;
  moderators: Types.ObjectId[];
  memberCount: number;
  groupCount: number;
  announcementGroupId?: Types.ObjectId | string;
  channels: IChannel[];
  academicModeration?: IAcademicModerationConfig;
  sprintState?: ICommunitySprintState;
  extensionPoints: {
    chatEnabled: boolean;
    resourcesEnabled: boolean;
    notificationsEnabled: boolean;
  };
  isDeleted: boolean;
  deletedAt?: Date;
  deletedBy?: Types.ObjectId;
  archivedAt?: Date;
  archivedBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export type CommunityDocument = HydratedDocument<ICommunity>;
type CommunityModel = Model<ICommunity>;

const channelSchema = new Schema<IChannel>(
  {
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: ["text", "voice", "announcement"], default: "text" },
    category: {
      type: String,
      enum: ["announcements", "focus", "watercooler", "stages", "text", "voice"],
      default: "focus"
    },
    topic: { type: String, trim: true, default: "" },
    isPrivate: { type: Boolean, default: false },
    isStrictStudyMode: { type: Boolean, default: true },
    academicContextTags: {
      type: [String],
      default: ["algorithms", "code", "homework", "exam", "syllabus", "lecture", "assignment"]
    },
    strictnessThreshold: { type: Number, default: 0.4, min: 0.2, max: 0.7 },
    allowCodeSnippetsOnly: { type: Boolean, default: false },
    strikeLimitBeforeTimeout: { type: Number, default: 3, min: 1, max: 10 },
    timeoutDurationMinutes: { type: Number, default: 5, min: 1, max: 60 },
    isLocked: { type: Boolean, default: false },
    lockedBy: { type: Schema.Types.ObjectId, ref: "User" },
    lockedReason: { type: String, trim: true, default: "" },
    lockedAt: Date,
    sprintState: {
      isActive: { type: Boolean, default: false },
      title: { type: String, default: "" },
      durationMinutes: { type: Number, default: 25 },
      startedAt: Date,
      endsAt: Date,
      participants: { type: [String], default: [] }
    }
  },
  { _id: true }
);

const academicModerationSchema = new Schema<IAcademicModerationConfig>(
  {
    enabled: { type: Boolean, default: false },
    subject: { type: String, trim: true, minlength: 1, maxlength: 120 },
    permittedTopics: {
      type: [{ type: String, trim: true, minlength: 1, maxlength: 60 }],
      default: [],
      validate: [
        (values: string[]) => values.length <= 20,
        "A maximum of 20 permitted topics is allowed"
      ]
    }
  },
  { _id: false, versionKey: false, strict: "throw" }
);

academicModerationSchema.path("permittedTopics").validate(
  (values: string[]) => {
    const normalized = values.map((value) => value.trim().toLocaleLowerCase());
    return new Set(normalized).size === normalized.length;
  },
  "Permitted topics must be unique"
);

const communitySchema = new Schema<ICommunity, CommunityModel>(
  {
    name: { type: String, required: true, unique: true, trim: true, minlength: 3, maxlength: 50 },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    description: { type: String, trim: true, maxlength: 1000, default: "" },
    icon: { type: String, trim: true, default: "" },
    banner: { type: String, trim: true, default: "" },
    bannerImage: { type: String },
    category: { type: String, required: true, index: true },
    type: {
      type: String,
      enum: Object.values(COMMUNITY_TYPES),
      default: COMMUNITY_TYPES.ACADEMIC,
      index: true
    },
    tags: {
      type: [{ type: String, trim: true, lowercase: true, maxlength: 30 }],
      default: [],
      validate: [(values: string[]) => values.length <= 10, "A maximum of 10 tags is allowed"]
    },
    visibility: {
      type: String,
      enum: ALL_COMMUNITY_VISIBILITIES,
      default: COMMUNITY_VISIBILITY.PUBLIC,
      index: true
    },
    joinPolicy: {
      type: String,
      enum: Object.values(COMMUNITY_JOIN_POLICY),
      default: COMMUNITY_JOIN_POLICY.OPEN
    },
    status: {
      type: String,
      enum: Object.values(COMMUNITY_STATUS),
      default: COMMUNITY_STATUS.ACTIVE,
      index: true
    },
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    collegeId: { type: Schema.Types.ObjectId, ref: "College", index: true },
    moderators: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
    memberCount: { type: Number, default: 0, min: 0 },
    groupCount: { type: Number, default: 0, min: 0 },
    announcementGroupId: { type: Schema.Types.ObjectId, ref: "CommunityGroup" },
    channels: { type: [channelSchema], default: [] },
    academicModeration: { type: academicModerationSchema, default: undefined },
    sprintState: {
      isActive: { type: Boolean, default: false },
      durationMinutes: { type: Number, default: 25 },
      startedAt: Date,
      endsAt: Date,
      topic: { type: String, default: "" },
      startedBy: String,
      startedByName: String,
      participants: { type: [String], default: [] }
    },
    extensionPoints: {
      chatEnabled: { type: Boolean, default: false },
      resourcesEnabled: { type: Boolean, default: false },
      notificationsEnabled: { type: Boolean, default: false }
    },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date },
    deletedBy: { type: Schema.Types.ObjectId, ref: "User" },
    archivedAt: { type: Date },
    archivedBy: { type: Schema.Types.ObjectId, ref: "User" }
  },
  {
    timestamps: true,
    versionKey: false,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
  }
);

communitySchema.virtual("ownerId").get(function () {
  if (!this.owner) return undefined;
  return (this.owner as any)._id ? (this.owner as any)._id.toString() : this.owner.toString();
});

communitySchema.index({ name: "text", description: "text", tags: "text" });
communitySchema.index({ category: 1, visibility: 1, createdAt: -1 });
communitySchema.index({ isDeleted: 1, status: 1, createdAt: -1 });
communitySchema.index({ collegeId: 1, isDeleted: 1 });

export const Community = model<ICommunity, CommunityModel>("Community", communitySchema);
