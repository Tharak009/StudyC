import { Schema, model, type Types } from "mongoose";
import { DIRECT_TEXT_LIMIT } from "../direct-contracts.js";
import { ATTACHMENT_LIMIT } from "../attachment-files.js";
import { attachmentFields, type AttachmentDetails } from "./attachment.model.js";

type MessageAttachment = AttachmentDetails & { _id: Types.ObjectId };
const attachmentSchema = new Schema<MessageAttachment>({
  _id: { type: Schema.Types.ObjectId, required: true },
  ...attachmentFields
});

export interface DirectMessageRecord {
  _id: Types.ObjectId;
  conversationId: Types.ObjectId;
  senderId: Types.ObjectId;
  clientMessageId: string;
  text: string;
  sequence: number;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  replyToMessageId?: Types.ObjectId;
  threadRootId?: Types.ObjectId;
  threadReplyCount?: number;
  sendFingerprint?: string;
  editedAt?: Date;
  deletedAt?: Date;
  deletedBy?: Types.ObjectId;
  attachments?: MessageAttachment[];
}

const schema = new Schema<DirectMessageRecord>({
  conversationId: { type: Schema.Types.ObjectId, ref: "ExperimentalDirectConversation", required: true, immutable: true },
  senderId: { type: Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
  clientMessageId: { type: String, required: true, maxlength: 36, immutable: true },
  text: { type: String, required: function () { return !this.deletedAt && !this.attachments?.length; }, trim: true, maxlength: DIRECT_TEXT_LIMIT },
  sequence: { type: Number, required: true, min: 1, immutable: true },
  revision: { type: Number, required: true, min: 1, default: 1 },
  replyToMessageId: { type: Schema.Types.ObjectId, immutable: true },
  threadRootId: { type: Schema.Types.ObjectId, immutable: true },
  threadReplyCount: { type: Number, min: 0 },
  sendFingerprint: { type: String, select: false },
  attachments: { type: [attachmentSchema], immutable: true, default: undefined,
    validate: (value: MessageAttachment[]) => value.length <= ATTACHMENT_LIMIT },
  editedAt: Date,
  deletedAt: Date,
  deletedBy: Schema.Types.ObjectId
}, { timestamps: true, versionKey: false, autoIndex: false, autoCreate: false });

schema.index({ conversationId: 1, senderId: 1, clientMessageId: 1 }, { unique: true });
schema.index({ conversationId: 1, sequence: 1 }, { unique: true });
schema.index({ conversationId: 1, threadRootId: 1, sequence: 1 });

export const DirectMessage = model("ExperimentalDirectMessage", schema, "experimental_chat_messages");
