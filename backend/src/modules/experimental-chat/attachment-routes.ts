import { Router, type Request, type RequestHandler } from "express";
import multer from "multer";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { validate } from "../../middlewares/validate.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";
import { MAX_ATTACHMENT_BYTES } from "./attachment-files.js";
import { createAttachmentService } from "./attachment-service.js";
import { experimentalId } from "./contracts.js";
import { directTarget } from "./direct-contracts.js";
import { directOperation, type DirectService } from "./direct-service.js";
import type { AttachmentScanner } from "./attachment-scanner.js";
import { countChatEvent, startChatTimer } from "./diagnostics.js";
import { experimentalDownloadLimit, experimentalUploadLimit } from "./rate-limits.js";

const uploadTarget = directTarget.extend({ uploadId: z.string().uuid().transform((id) => id.toLowerCase()) });
const downloadTarget = directTarget.extend({ attachmentId: experimentalId });
const parseFile = multer({
  storage: multer.memoryStorage(), preservePath: true,
  limits: { fileSize: MAX_ATTACHMENT_BYTES + 1, files: 1, fields: 0, parts: 2, headerPairs: 20 }
}).single("file");
let activeUploads = 0;
const uploadSlots = new WeakMap<Request, () => void>();
let activeDownloads = 0;
const downloadsByAccount = new Map<string, number>();
const busy = () => {
  countChatEvent("rateLimited");
  return new ApiError(429, "File transfers are busy. Try again shortly.", [], "ATTACHMENT_BUSY");
};

function recordTransfer(operation: "upload" | "download"): RequestHandler {
  return (_req, res, next) => {
    const stop = startChatTimer(operation);
    res.once("close", stop);
    next();
  };
}

const uploadBody: RequestHandler = (req, res, next) => {
  if (!req.is("multipart/form-data")) return next(new ApiError(415, "Expected one multipart file."));
  if (activeUploads >= 4) return next(busy());
  activeUploads++;
  let handedOff = false;
  const release = () => { if (uploadSlots.delete(req)) activeUploads--; };
  uploadSlots.set(req, release);
  const deadline = setTimeout(() => req.destroy(), 45_000);
  res.once("close", () => {
    clearTimeout(deadline);
    if (!handedOff) release();
  });
  parseFile(req, res, (error: unknown) => {
    clearTimeout(deadline);
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return next(new ApiError(413, "Attachment exceeds 8 MiB.", [], "ATTACHMENT_TOO_LARGE"));
    }
    if (error || !req.file) return next(new ApiError(422, "Expected exactly one file.", [], "ATTACHMENT_FORMAT"));
    if (res.destroyed) { release(); return; }
    handedOff = true;
    next();
  });
};

export function createAttachmentRouter(direct: DirectService, scanner?: AttachmentScanner) {
  const router = Router();
  const attachments = createAttachmentService(direct, undefined, scanner);
  router.put("/:conversationId/attachments/:uploadId", experimentalUploadLimit, validate(z.object({ params: uploadTarget })), recordTransfer("upload"),
    asyncHandler(async (req, _res, next) => {
      const { conversationId } = req.validated!.params as z.infer<typeof uploadTarget>;
      await directOperation(() => direct.authorizeWrite(req.user!.id, conversationId));
      next();
    }), uploadBody, asyncHandler(async (req, res) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once("close", abort);
      try {
        if (res.destroyed) return;
        const { conversationId, uploadId } = req.validated!.params as z.infer<typeof uploadTarget>;
        const result = await directOperation(() => attachments.upload(req.user!.id, conversationId, uploadId, req.file!, controller.signal));
        if (!res.destroyed) res.json(new ApiResponse(200, result));
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        res.off("close", abort);
        uploadSlots.get(req)?.();
      }
    }));
  router.delete("/:conversationId/attachments/:uploadId", experimentalUploadLimit, validate(z.object({ params: uploadTarget })),
    asyncHandler(async (req, res) => {
      const { conversationId, uploadId } = req.validated!.params as z.infer<typeof uploadTarget>;
      await directOperation(() => attachments.cancel(req.user!.id, conversationId, uploadId));
      res.status(204).end();
    }));
  router.get("/:conversationId/attachments/:attachmentId/download", experimentalDownloadLimit, validate(z.object({ params: downloadTarget })), recordTransfer("download"),
    asyncHandler(async (req, res) => {
      const { conversationId, attachmentId } = req.validated!.params as z.infer<typeof downloadTarget>;
      const userId = req.user!.id;
      const active = downloadsByAccount.get(userId) ?? 0;
      if (activeDownloads >= 16 || active >= 6) throw busy();
      downloadsByAccount.set(userId, active + 1);
      activeDownloads++;
      try {
        const file = await directOperation(() => attachments.download(userId, conversationId, attachmentId));
        if (res.destroyed) { file.stream.destroy(); return; }
        res.attachment(file.fileName);
        res.set({
          "Content-Type": file.mime,
          "Content-Length": String(file.size),
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Cache-Control": "private, no-store"
        });
        if (req.method === "HEAD") { file.stream.destroy(); res.end(); return; }
        try { await pipeline(file.stream, res, { signal: AbortSignal.timeout(30_000) }); }
        catch { if (!res.destroyed) res.destroy(); }
      } finally {
        activeDownloads--;
        const remaining = downloadsByAccount.get(userId)! - 1;
        if (remaining) downloadsByAccount.set(userId, remaining);
        else downloadsByAccount.delete(userId);
      }
    }));
  return router;
}
