import { Schema, model, type Types } from "mongoose";

const kinds = ["MESSAGE_CREATED", "MESSAGE_EDITED", "MESSAGE_DELETED", "THREAD_UPDATED", "REACTION_ADDED", "REACTION_REMOVED", "READ_STATE_UPDATED"] as const;
export type ChangeKind = typeof kinds[number];
export interface ChangeRecord {
  conversationId: Types.ObjectId;
  changeSeq: number;
  kind: ChangeKind;
  entityId: Types.ObjectId;
  revision?: number;
  createdAt: Date;
}

const schema = new Schema<ChangeRecord>({
  conversationId: { type: Schema.Types.ObjectId, required: true },
  changeSeq: { type: Number, required: true, min: 1 },
  kind: { type: String, required: true, enum: kinds },
  entityId: { type: Schema.Types.ObjectId, required: true },
  revision: Number
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, autoCreate: false, autoIndex: false });
schema.index({ conversationId: 1, changeSeq: 1 }, { unique: true });
export const ConversationChange = model("ExperimentalConversationChange", schema, "experimental_chat_changes");
