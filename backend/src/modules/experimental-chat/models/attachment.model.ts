import { Schema, model, type Types } from "mongoose";

export const attachmentCategories = ["image", "document", "voice"] as const;
export type AttachmentCategory = typeof attachmentCategories[number];
const statuses = ["UPLOADING", "READY", "ATTACHED", "PURGE", "PURGED"] as const;
const scanStates = ["SKIPPED", "PENDING_SCAN", "CLEAN", "INFECTED", "SCAN_FAILED"] as const;
export type AttachmentScanState = typeof scanStates[number];

export interface AttachmentDetails {
  category: AttachmentCategory;
  fileName: string;
  mime: string;
  size: number;
  durationMs?: number;
}

interface AttachmentRecord extends AttachmentDetails {
  _id: Types.ObjectId;
  storageId: Types.ObjectId;
  conversationId: Types.ObjectId;
  uploaderId: Types.ObjectId;
  clientUploadId: string;
  digest: string;
  status: typeof statuses[number];
  scanStatus?: AttachmentScanState;
  scannedAt?: Date;
  slot?: number;
  messageId?: Types.ObjectId;
  expiresAt?: Date;
  removeRecordAt?: Date;
}

export const attachmentFields = {
  category: { type: String, enum: attachmentCategories, required: true },
  fileName: { type: String, required: true, maxlength: 120 },
  mime: { type: String, required: true },
  size: { type: Number, required: true, min: 1 },
  durationMs: { type: Number, min: 1, max: 60_000 }
} as const;

const schema = new Schema<AttachmentRecord>({
  ...attachmentFields,
  storageId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  conversationId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  uploaderId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  clientUploadId: { type: String, required: true, immutable: true },
  digest: { type: String, required: true, immutable: true },
  status: { type: String, enum: statuses, required: true },
  scanStatus: { type: String, enum: scanStates },
  scannedAt: Date,
  slot: Number,
  messageId: Schema.Types.ObjectId,
  expiresAt: Date,
  removeRecordAt: Date
}, { timestamps: true, versionKey: false, autoCreate: false, autoIndex: false });

schema.index({ conversationId: 1, uploaderId: 1, clientUploadId: 1 }, { unique: true });
schema.index({ storageId: 1 }, { unique: true });
schema.index({ uploaderId: 1, slot: 1 }, { unique: true, partialFilterExpression: { slot: { $exists: true } } });
schema.index({ expiresAt: 1 });
schema.index({ conversationId: 1, messageId: 1 });
schema.index({ removeRecordAt: 1 }, { expireAfterSeconds: 0 });

export const ChatAttachment = model("ExperimentalChatAttachment", schema, "experimental_chat_attachments");

export function attachmentDto(row: AttachmentDetails & { _id: Types.ObjectId }) {
  const { category, fileName, mime, size, durationMs } = row;
  return { id: row._id.toHexString(), category, fileName, mime, size, durationMs };
}
