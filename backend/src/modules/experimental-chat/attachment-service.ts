import { createHash, randomBytes } from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import { env } from "../../config/env.js";
import { ApiError } from "../../utils/api-error.js";
import { GridFSStorageProvider } from "../../uploads/gridfs.provider.js";
import { inspectAttachment } from "./attachment-files.js";
import type { DirectService } from "./direct-service.js";
import { prepareDirectWrites } from "./direct-storage.js";
import { ChatAttachment, attachmentDto, type AttachmentScanState } from "./models/attachment.model.js";
import { DirectMessage } from "./models/direct-message.model.js";
import { approvedScan, ATTACHMENT_SCAN_TIMEOUT_MS, scanAttachment, type AttachmentScanner } from "./attachment-scanner.js";
import { countChatEvent, timeChatOperation } from "./diagnostics.js";

const minute = 60_000;
const pendingLimit = 8;
const privateStorage = new GridFSStorageProvider();
type UploadFile = Parameters<typeof inspectAttachment>[0];
type AttachmentStorage = Pick<GridFSStorageProvider, "savePrivate" | "openPrivate" | "deletePrivate">;

const inFuture = (minutes: number) => new Date(Date.now() + minute * minutes);
const unavailable = () => new ApiError(404, "Attachment is unavailable.", [], "ATTACHMENT_UNAVAILABLE");
const restart = () => new ApiError(409, "Select retry to stage the file again.", [], "ATTACHMENT_UPLOAD_RESTART");
const storageUnavailable = () => new ApiError(503, "Attachment storage is temporarily unavailable.", [], "ATTACHMENT_STORAGE_UNAVAILABLE");
const scannerUnavailable = () => new ApiError(503, "File scanning is temporarily unavailable.", [], "ATTACHMENT_SCAN_UNAVAILABLE");
const releaseSlot = { slot: 1 };

function isDuplicate(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

export async function claimAttachments(ids: string[], conversationId: string, uploaderId: string, messageId: Types.ObjectId,
  session: ClientSession) {
  const attachments = [];
  for (const id of ids) {
    const row = await ChatAttachment.findOneAndUpdate({
      _id: id, conversationId, uploaderId, status: "READY", expiresAt: { $gt: new Date() }, ...approvedScan()
    }, { $set: { status: "ATTACHED", messageId }, $unset: { ...releaseSlot, expiresAt: 1 } }, { session, new: true }).lean().exec();
    if (!row) throw unavailable();
    const { category, fileName, mime, size, durationMs, _id } = row;
    attachments.push({ _id, category, fileName, mime, size, durationMs });
  }
  return attachments;
}

export async function retireMessageAttachments(conversationId: string, messageId: string, session: ClientSession) {
  await ChatAttachment.updateMany({ conversationId, messageId, status: "ATTACHED" },
    { $set: { status: "PURGE", expiresAt: new Date() } }, { session }).exec();
}

export function createAttachmentService(direct: DirectService, storage: AttachmentStorage = privateStorage, scanner?: AttachmentScanner) {
  const activeUploads = new Map<string, AbortController>();
  async function reserve(uploaderId: string, conversationId: string, clientUploadId: string, file: UploadFile, signal: AbortSignal) {
    const details = await inspectAttachment(file, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
    signal.throwIfAborted();
    const digest = createHash("sha256").update(file.buffer).digest("hex");
    const key = { conversationId, uploaderId, clientUploadId };
    await prepareDirectWrites();
    for (let attempt = 0; attempt <= pendingLimit; attempt++) {
      const existing = await ChatAttachment.findOne(key).readConcern("majority").lean().exec();
      if (existing) {
        if (existing.digest !== digest || existing.fileName !== details.fileName || existing.mime !== details.mime) {
          throw new ApiError(409, "This upload ID belongs to a different file.", [], "ATTACHMENT_UPLOAD_CONFLICT");
        }
        if (existing.status === "UPLOADING" && existing.expiresAt && existing.expiresAt > new Date()) {
          throw new ApiError(409, "This upload is still being staged. Retry shortly.", [], "ATTACHMENT_UPLOAD_PENDING");
        }
        const compatible = existing.scanStatus === "CLEAN" || (!env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN
          && (existing.scanStatus === undefined || existing.scanStatus === "SKIPPED"));
        if (existing.status === "READY" && compatible && existing.expiresAt && existing.expiresAt > new Date()) {
          return { row: existing, fresh: false };
        }
        throw restart();
      }
      if (env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN && !scanner) throw scannerUnavailable();
      const occupied = new Set(await ChatAttachment.distinct("slot", { uploaderId, slot: { $exists: true } }));
      let slot = 0;
      while (occupied.has(slot)) slot++;
      if (slot >= pendingLimit) {
        countChatEvent("rateLimited");
        throw new ApiError(429, "Too many staged files. Cancel some uploads or wait for them to expire.", [], "ATTACHMENT_QUOTA");
      }
      try {
        const [row] = await ChatAttachment.create([{
          ...key, ...details, digest, storageId: new Types.ObjectId(randomBytes(12)), slot,
          status: "UPLOADING", scanStatus: scanner ? "PENDING_SCAN" : "SKIPPED", expiresAt: inFuture(15)
        }], { writeConcern: { w: "majority" } });
        if (!row) throw storageUnavailable();
        return { row, fresh: true };
      } catch (error) {
        if (!isDuplicate(error)) throw error;
      }
    }
    throw storageUnavailable();
  }

  return {
    async upload(uploaderId: string, conversationId: string, clientUploadId: string, file: UploadFile, signal: AbortSignal) {
      await direct.authorizeWrite(uploaderId, conversationId);
      signal.throwIfAborted();
      const { row, fresh } = await reserve(uploaderId, conversationId, clientUploadId, file, signal);
      if (!fresh) return attachmentDto(row);
      const cancellation = new AbortController();
      const rowId = String(row._id);
      activeUploads.set(rowId, cancellation);
      const uploadSignal = AbortSignal.any([signal, cancellation.signal]);
      let scanStatus: AttachmentScanState = scanner ? "SCAN_FAILED" : "SKIPPED";
      let scannedAt: Date | undefined;
      try {
        await storage.savePrivate(row.storageId, file.buffer, AbortSignal.any([uploadSignal, AbortSignal.timeout(30_000)]));
        if (scanner) {
          try {
            const privateFile = await storage.openPrivate(row.storageId, row.size);
            if (!privateFile) throw scannerUnavailable();
            scanStatus = await scanAttachment(scanner, privateFile, row.size, AbortSignal.any([uploadSignal, AbortSignal.timeout(ATTACHMENT_SCAN_TIMEOUT_MS)]));
            scannedAt = new Date();
          } catch { throw scannerUnavailable(); }
          if (scanStatus === "INFECTED") {
            throw new ApiError(422, "This file did not pass the security scan.", [], "ATTACHMENT_SCAN_REJECTED");
          }
        }
        await direct.authorizeWrite(uploaderId, conversationId);
        uploadSignal.throwIfAborted();
        const ready = await ChatAttachment.findOneAndUpdate({ _id: row._id, status: "UPLOADING", expiresAt: { $gt: new Date() } },
          { $set: { status: "READY", expiresAt: inFuture(60), scanStatus, scannedAt } }, { new: true, writeConcern: { w: "majority" } }).lean().exec();
        if (!ready) throw restart();
        return attachmentDto(ready);
      } catch (error) {
        await ChatAttachment.updateOne({ _id: row._id, status: "UPLOADING" },
          { $set: { status: "PURGE", expiresAt: inFuture(2), scanStatus, scannedAt }, $unset: releaseSlot }, { writeConcern: { w: "majority" } })
          .catch(() => {}); // The UPLOADING lease also makes an interrupted upload eligible for cleanup.
        if (error instanceof ApiError) throw error;
        if (!uploadSignal.aborted) countChatEvent("storageError");
        throw storageUnavailable();
      } finally {
        activeUploads.delete(rowId);
      }
    },

    async cancel(uploaderId: string, conversationId: string, clientUploadId: string) {
      await direct.authorize(uploaderId, conversationId);
      // An interrupted write can finish asynchronously. Allow it time to settle before deleting its bytes.
      const cancelled = await ChatAttachment.findOneAndUpdate({ uploaderId, conversationId, clientUploadId, status: { $in: ["UPLOADING", "READY"] } },
        { $set: { status: "PURGE", expiresAt: inFuture(2) }, $unset: releaseSlot }, { writeConcern: { w: "majority" } }).select("_id").lean().exec();
      if (cancelled) activeUploads.get(String(cancelled._id))?.abort();
    },

    async download(userId: string, conversationId: string, attachmentId: string) {
      await direct.authorize(userId, conversationId);
      const attached = { _id: attachmentId, conversationId, status: "ATTACHED", ...approvedScan() };
      const row = await ChatAttachment.findOne(attached).readConcern("majority").lean().exec();
      if (!row?.messageId || !(await DirectMessage.findOne({
        _id: row.messageId, conversationId, deletedAt: null, "attachments._id": row._id
      }).select("_id").readConcern("majority").lean().exec())) throw unavailable();
      const stream = await storage.openPrivate(row.storageId, row.size);
      if (!stream) throw unavailable();
      try {
        await direct.authorize(userId, conversationId);
        if (!(await ChatAttachment.exists(attached).readConcern("majority").exec())) throw unavailable();
        return { stream, ...attachmentDto(row) };
      } catch (error) {
        stream.destroy();
        throw error;
      }
    }
  };
}

export function sweepExperimentalAttachments(storage: Pick<AttachmentStorage, "deletePrivate"> = privateStorage, limit = 32) {
  return timeChatOperation("cleanup", () => sweep(storage, limit)).catch((error: unknown) => {
    countChatEvent("cleanupRetry");
    throw error;
  });
}

async function sweep(storage: Pick<AttachmentStorage, "deletePrivate">, limit: number) {
  const stopAt = performance.now() + 35_000;
  for (let item = 0; item < Math.min(limit, 32) && performance.now() < stopAt; item++) {
    const row = await ChatAttachment.findOneAndUpdate({
      expiresAt: { $lte: new Date() }, status: { $in: ["UPLOADING", "READY", "PURGE"] }
    }, { $set: { status: "PURGE", expiresAt: inFuture(5) }, $unset: releaseSlot },
    { new: true, sort: { expiresAt: 1 }, writeConcern: { w: "majority" }, timeoutMS: 5_000 }).lean().exec();
    if (!row) break;
    try {
      if (row.messageId && await DirectMessage.exists({
        _id: row.messageId, conversationId: row.conversationId, deletedAt: null, "attachments._id": row._id
      }).readConcern("majority").setOptions({ timeoutMS: 5_000 }).exec()) {
        console.warn("Experimental attachment cleanup deferred for a live message.");
        continue;
      }
      await storage.deletePrivate(row.storageId);
      await ChatAttachment.updateOne({ _id: row._id, status: "PURGE", expiresAt: row.expiresAt },
        { $set: { status: "PURGED", removeRecordAt: inFuture(24 * 60) }, $unset: { expiresAt: 1 } },
        { writeConcern: { w: "majority" }, timeoutMS: 5_000 }).exec();
    } catch {
      countChatEvent("cleanupRetry");
      console.warn("Experimental attachment cleanup will retry.");
    }
  }
}
