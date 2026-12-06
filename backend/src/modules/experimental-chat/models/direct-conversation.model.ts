import { Schema, model, type Types } from "mongoose";

export interface DirectConversationRecord {
  _id: Types.ObjectId;
  type: "DIRECT" | "GROUP";
  participantIds: Types.ObjectId[];
  pairKey?: string;
  communityId?: Types.ObjectId;
  groupId?: Types.ObjectId;
  lastActivityAt: Date;
  lastSequence: number;
  lastChangeSeq?: number;
  lastMessagePreview: string;
}

const schema = new Schema<DirectConversationRecord>({
  type: { type: String, enum: ["DIRECT", "GROUP"], required: true, immutable: true },
  participantIds: {
    type: [{ type: Schema.Types.ObjectId, ref: "User" }],
    immutable: true
  },
  pairKey: {
    type: String, immutable: true,
    match: /^[a-f0-9]{24}:[a-f0-9]{24}$/
  },
  communityId: { type: Schema.Types.ObjectId, ref: "Community", immutable: true },
  groupId: { type: Schema.Types.ObjectId, ref: "CommunityGroup", immutable: true },
  lastActivityAt: { type: Date, required: true },
  lastSequence: { type: Number, required: true, min: 0, default: 0 },
  lastChangeSeq: { type: Number, min: 0, default: 0 },
  lastMessagePreview: { type: String, maxlength: 160, default: "" }
}, { timestamps: true, versionKey: false, autoIndex: false, autoCreate: false });

schema.pre("validate", function () {
  if (this.type === "DIRECT") {
    const ids = this.participantIds.map(String);
    if (ids.length !== 2 || !ids[0] || !ids[1] || ids[0] >= ids[1] || this.pairKey !== ids.join(":")) {
      this.invalidate("pairKey", "Direct conversations require two distinct, canonically ordered users");
    }
    if (this.groupId || this.communityId) this.invalidate("groupId", "Direct conversations cannot reference a group");
  } else if (this.type === "GROUP") {
    if (!this.groupId || !this.communityId || this.pairKey || this.participantIds.length) {
      this.invalidate("groupId", "Group conversations require a group and community without copied participants");
    }
  }
});
schema.index({ pairKey: 1 }, { unique: true, partialFilterExpression: { type: "DIRECT" } });
schema.index({ type: 1, participantIds: 1, lastActivityAt: -1, _id: -1 });
schema.index({ groupId: 1 }, { unique: true, partialFilterExpression: { type: "GROUP" } });

export const DirectConversation = model("ExperimentalDirectConversation", schema, "experimental_chat_conversations");
