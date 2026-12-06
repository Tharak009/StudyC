import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Express } from "express";
import { Readable } from "node:stream";
import { isValidObjectId } from "mongoose";
import { env } from "../config/env.js";
import { COMMUNITY_ROLES } from "../constants/community-roles.js";
import { isActiveMember, isRestrictedMember } from "../constants/community-membership.js";
import { COMMUNITY_STATUS, COMMUNITY_VISIBILITY } from "../constants/community.js";
import { ACADEMIC_VAULT_SLUG, RESOURCE_VISIBILITY } from "../constants/resource.js";
import { USER_STATUS } from "../constants/user-status.js";
import { communityMemberRepository, type CommunityMemberRepository } from "../repositories/community-member.repository.js";
import { communityRepository } from "../repositories/community.repository.js";
import { resourceRepository, type ResourceRepository } from "../repositories/resource.repository.js";
import { userRepository } from "../repositories/user.repository.js";
import type { ResourceDocument } from "../models/resource.model.js";
import { UploadSession, type UploadSessionDocument } from "../models/upload-session.model.js";
import { ApiError } from "../utils/api-error.js";
import { normalizedUploadKey, resourceUploadKey, RESOURCE_FILE_LINK_TTL, signResourceFile } from "../utils/resource-file-access.js";
import { StorageService, sharedStorageService } from "./storage.service.js";
import { previewConverterService } from "./preview-converter.service.js";
import type {
  CreateResourceInput,
  ListResourcesQuery,
  UpdateResourceInput,
  InitiateUploadInput,
  CompleteUploadInput
} from "../validators/resource.validator.js";

const writableSessionStatuses = ["INITIATED", "IN_PROGRESS"] as const;

export class ResourceService {
  constructor(
    private readonly resources: ResourceRepository,
    private readonly members: CommunityMemberRepository,
    private readonly storage: StorageService
  ) {}

  private async resolveCommunity(identifier: string) {
    const community = await (isValidObjectId(identifier)
      ? communityRepository.findById(identifier)
      : communityRepository.findBySlug(identifier));
    if (!community || community.isDeleted || community.status !== COMMUNITY_STATUS.ACTIVE) {
      throw new ApiError(404, "Community not found", [], "COMMUNITY_NOT_FOUND");
    }
    return {
      id: String(community._id),
      isVault: String(community._id) === env.ACADEMIC_VAULT_COMMUNITY_ID.toLowerCase()
        && community.slug === ACADEMIC_VAULT_SLUG && community.visibility.toUpperCase() === COMMUNITY_VISIBILITY.PUBLIC
    };
  }

  private async configuredVault() {
    if (!env.ACADEMIC_VAULT_COMMUNITY_ID) return undefined;
    const community = await this.resolveCommunity(env.ACADEMIC_VAULT_COMMUNITY_ID);
    if (!community.isVault) throw new ApiError(404, "Academic Vault is unavailable", [], "COMMUNITY_NOT_FOUND");
    return community.id;
  }

  private async contributionDestination(identifier: string | undefined, userId: string) {
    if (!identifier || identifier === ACADEMIC_VAULT_SLUG) {
      const id = await this.configuredVault();
      if (id) await this.requireVaultParticipation(id, userId);
      return id;
    }
    const { id, isVault } = await this.resolveCommunity(identifier);
    if (isVault) await this.requireVaultParticipation(id, userId);
    else await this.requireMembership(id, userId);
    return id;
  }

  private async requireVaultParticipation(communityId: string, userId: string) {
    const membership = await this.members.findMembership(communityId, userId);
    if (isRestrictedMember(membership?.status)) {
      throw new ApiError(403, `Access restricted (${membership?.status})`, [], "MEMBERSHIP_RESTRICTED");
    }
  }

  private async recheckContribution(communityId: string | undefined, userId: string) {
    const user = await userRepository.findById(userId);
    if (user?.status !== USER_STATUS.ACTIVE) throw new ApiError(403, "Account is currently unavailable.", [], "ACCOUNT_UNAVAILABLE");
    if (communityId) await this.contributionDestination(communityId, userId);
  }

  private resourceCommunityId(resource: ResourceDocument): string | undefined {
    // Populating a dangling reference produces null. Use the original reference to fail closed.
    const id = resource.populated?.("communityId") ?? resource.communityId?._id ?? resource.communityId;
    return id ? String(id) : undefined;
  }

  private async requireReadAccess(resource: ResourceDocument, userId: string) {
    const communityId = this.resourceCommunityId(resource);
    if (!communityId) return;
    const { id, isVault } = await this.resolveCommunity(communityId);
    if (resource.visibility === RESOURCE_VISIBILITY.PUBLIC) return;
    if (isVault) await this.requireVaultParticipation(id, userId);
    else await this.requireMembership(id, userId);
  }

  async authorizeFile(resourceId: string, userId: string, key: string) {
    const user = await userRepository.findById(userId);
    if (user?.status !== USER_STATUS.ACTIVE) throw new ApiError(403, "Account is currently unavailable.", [], "ACCOUNT_UNAVAILABLE");
    const resource = await this.getResource(resourceId, userId);
    const cloudKey = this.storage.extractCloudKey(resource.fileUrl);
    if (key !== resourceUploadKey(resource.fileUrl) && key !== `previews/preview_${resource.id}.pdf`
      && (!cloudKey || key !== normalizedUploadKey(cloudKey))) {
      throw new ApiError(403, "This resource file link is no longer valid", [], "RESOURCE_FILE_FORBIDDEN");
    }
  }

  private async duplicateResource(userId: string, existing: ResourceDocument | null) {
    let metadata;
    if (existing) {
      try {
        await this.requireReadAccess(existing, userId);
        metadata = { existingResource: { id: existing.id, title: existing.title, fileName: existing.fileName } };
      } catch (error) {
        if (!(error instanceof ApiError) || ![403, 404].includes(error.statusCode)) throw error;
      }
    }
    return new ApiError(409, "A resource with identical file content already exists in the Academic Vault", [], "DUPLICATE_RESOURCE", metadata);
  }

  async listResources(communityId: string | undefined, userId: string, query: ListResourcesQuery) {
    if (communityId === ACADEMIC_VAULT_SLUG) {
      const id = await this.configuredVault();
      if (id) await this.requireVaultParticipation(id, userId);
      return this.resources.list({ ...query, communityId: id ?? null });
    }
    if (communityId) {
      const { id, isVault } = await this.resolveCommunity(communityId);
      if (isVault) await this.requireVaultParticipation(id, userId);
      else await this.requireMembership(id, userId);
      return this.resources.list({ ...query, communityId: id });
    }
    // Global discovery includes campus-wide entries and explicitly public resources from available communities.
    const vaultId = await this.configuredVault().catch((error: unknown) => {
      if (error instanceof ApiError && error.statusCode === 404) return undefined;
      throw error;
    });
    const membership = vaultId ? await this.members.findMembership(vaultId, userId) : undefined;
    return this.resources.list({ ...query, discover: { vaultId: isRestrictedMember(membership?.status) ? undefined : vaultId } });
  }

  async getResource(resourceId: string, userId: string) {
    const resource = await this.resources.findById(resourceId);
    if (!resource) throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");
    await this.requireReadAccess(resource, userId);
    return resource;
  }

  async createResource(
    communityId: string | undefined,
    userId: string,
    input: CreateResourceInput,
    file: Express.Multer.File
  ) {
    const targetCommunityId = await this.contributionDestination(communityId, userId);

    if (!file) throw new ApiError(400, "File is required", [], "FILE_REQUIRED");

    let contentHash: string | undefined;
    if (file.buffer) {
      contentHash = createHash("sha256").update(file.buffer).digest("hex");
      const existing = await this.resources.findByContentHash(contentHash);
      if (existing) {
        throw await this.duplicateResource(userId, existing);
      }
    }

    const stored = await this.storage.uploadResource(file);
    try {
      await this.recheckContribution(targetCommunityId, userId);
    } catch (error) {
      await this.storage.delete(stored.key).catch(() => {});
      throw error;
    }

    const extMatch = (file.originalname || "").match(/\.([a-zA-Z0-9]+)$/);
    const ext = extMatch && extMatch[1] ? extMatch[1].toLowerCase() : "";
    const format = ext === "ipynb" ? "ipynb" : ["zip", "tar", "gz", "7z", "rar"].includes(ext) ? "zip" : ["pptx", "ppt"].includes(ext) ? "pptx" : ["docx", "doc"].includes(ext) ? "docx" : "pdf";

    try {
      const resource = await this.resources.create({
        title: input.title,
        description: input.description,
        fileName: file.originalname,
        fileUrl: stored.url,
        fileSize: stored.size,
        fileType: stored.mimeType,
        category: input.category,
        department: (input as any).department,
        semester: (input as any).semester,
        subjectCode: (input as any).subjectCode || input.tags?.[0]?.toUpperCase(),
        format,
        tags: input.tags,
        uploadedBy: userId,
        communityId: targetCommunityId,
        visibility: input.visibility,
        contentHash
      });

      // Background preview pre-conversion for Office documents to eliminate cold-start delay
      if (["pptx", "ppt", "docx", "doc"].includes(ext)) {
        void previewConverterService.getOrGeneratePreviewUrl(
          resource.id,
          resource.fileUrl,
          resource.fileName
        ).catch((err) => {
          console.warn(`[ResourceService] Background preview generation failed for ${resource.id}:`, err);
        });
      }

      return this.resources.findById(resource.id);
    } catch (err: any) {
      if (err?.code === 11000 && contentHash) {
        await this.storage.delete(stored.key).catch(() => {});
        throw await this.duplicateResource(userId, await this.resources.findByContentHash(contentHash));
      }
      throw err;
    }
  }

  async updateResource(
    resourceId: string,
    userId: string,
    input: UpdateResourceInput,
    file?: Express.Multer.File
  ) {
    const existing = await this.resources.findById(resourceId);
    if (!existing) throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");
    if (existing.uploadedBy._id.toString() !== userId) {
      throw new ApiError(403, "Only the uploader can edit this resource", [], "RESOURCE_EDIT_FORBIDDEN");
    }
    const communityId = this.resourceCommunityId(existing);
    if (communityId) await this.contributionDestination(communityId, userId);

    const update: Record<string, unknown> = {};
    if (input.title !== undefined) update.title = input.title;
    if (input.description !== undefined) update.description = input.description;
    if (input.category !== undefined) update.category = input.category;
    if (input.tags !== undefined) update.tags = input.tags;
    if (input.visibility !== undefined) update.visibility = input.visibility;

    if (file) {
      const stored = await this.storage.uploadResource(file);
      try {
        await this.recheckContribution(communityId, userId);
      } catch (error) {
        await this.storage.delete(stored.key).catch(() => {});
        throw error;
      }
      update.fileName = file.originalname;
      update.fileUrl = stored.url;
      update.fileSize = stored.size;
      update.fileType = stored.mimeType;
      if (file.buffer) {
        update.contentHash = createHash("sha256").update(file.buffer).digest("hex");
      }
    }

    const updated = await this.resources.updateById(resourceId, { $set: update });
    if (!updated) throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");
    if (file && existing.fileUrl !== updated.fileUrl
      && await this.resources.countOtherReferences(existing.fileUrl, existing.contentHash, resourceId) === 0) {
      const oldKey = resourceUploadKey(existing.fileUrl);
      if (oldKey) await this.storage.delete(oldKey).catch(() => {});
    }
    return updated;
  }

  async deleteResource(resourceId: string, userId: string, userRole?: string) {
    const resource = await this.resources.findById(resourceId);
    if (!resource) throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");

    const uploaderIdStr = (resource.uploadedBy as any)?._id?.toString() || resource.uploadedBy?.toString();
    const isUploader = uploaderIdStr === userId;
    const isPlatformAdmin = userRole === "ADMIN";

    let isOwnerOrMod = false;
    const communityId = this.resourceCommunityId(resource);
    if (!isUploader && !isPlatformAdmin && communityId) {
      const { id, isVault } = await this.resolveCommunity(communityId);
      const membership = isVault ? null : await this.members.findMembership(id, userId);
      isOwnerOrMod = membership?.status === "ACTIVE"
        && (membership.role === COMMUNITY_ROLES.OWNER || membership.role === COMMUNITY_ROLES.MODERATOR);
    }

    if (!isUploader && !isPlatformAdmin && !isOwnerOrMod) {
      throw new ApiError(403, "Only the uploader or an authorized administrator can delete this resource", [], "RESOURCE_DELETE_FORBIDDEN");
    }

    // Clean up raw storage file if no other resource references it
    const otherRefCount = await this.resources.countOtherReferences(resource.fileUrl, resource.contentHash, resourceId);
    if (otherRefCount === 0) {
      if (resource.fileUrl.startsWith("/") || resource.fileUrl.startsWith("uploads/")) {
        const key = resource.fileUrl.replace(/^\/uploads\//, "");
        await this.storage.delete(key).catch(() => {});
      } else if (this.storage.isCloudActive()) {
        await this.storage.deleteCloudObject(resource.fileUrl);
      }
    }

    // Clean up temporary converted preview file if any
    await previewConverterService.cleanPreviewFile(resourceId).catch(() => {});

    const deleted = await this.resources.deleteById(resourceId);
    return deleted;
  }

  async trackDownload(resourceId: string, userId: string) {
    const resource = await this.resources.findById(resourceId);
    if (!resource) throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");
    await this.requireReadAccess(resource, userId);

    const updated = await this.resources.incrementDownloadCount(resourceId);
    return updated;
  }

  // ── Smart Cloud Upload Engine Methods ─────────────────────────────────────

  async initiateUpload(communityId: string | undefined, userId: string, input: InitiateUploadInput) {
    const resolvedId = await this.contributionDestination(communityId, userId);

    if (input.fileSize > 1024 * 1024 * 1024) {
      throw new ApiError(400, "File size exceeds 1 GB limit", [], "FILE_TOO_LARGE");
    }

    const sanitizedFileName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const pathPrefix = resolvedId || "vault";
    const s3Key = `${pathPrefix}/${randomUUID()}_${sanitizedFileName}`;

    const uploadId = await this.storage.initiateMultipartUpload(s3Key, input.mimeType);

    const session = await this.recheckContribution(resolvedId, userId).then(() => UploadSession.create({
      s3Key,
      uploadId,
      communityId: resolvedId,
      userId,
      fileName: input.fileName,
      fileSize: input.fileSize,
      mimeType: input.mimeType,
      totalParts: input.totalParts,
      title: input.title,
      description: input.description,
      category: input.category,
      department: input.department,
      semester: input.semester,
      subjectCode: input.subjectCode,
      visibility: input.visibility,
      tags: input.tags,
      status: "INITIATED"
    })).catch(async (error: unknown) => {
      await this.storage.abortMultipartUpload(s3Key, uploadId).catch(() => {});
      throw error;
    });

    const partSize = Math.ceil(input.fileSize / input.totalParts);

    return {
      sessionId: session._id.toString(),
      uploadId: session.uploadId,
      key: session.s3Key,
      totalParts: session.totalParts,
      partSize,
      directCloud: this.storage.isCloudActive()
    };
  }

  async getPartUrls(sessionId: string, userId: string, partNumbers: number[]) {
    const session = await UploadSession.findById(sessionId);
    if (!session) {
      throw new ApiError(404, "Upload session not found", [], "SESSION_NOT_FOUND");
    }
    if (session.userId.toString() !== userId) {
      throw new ApiError(403, "Access denied: session belongs to another user", [], "SESSION_FORBIDDEN");
    }
    if (session.status === "COMPLETED" || session.status === "ABORTED") {
      throw new ApiError(400, `Upload session is already ${session.status.toLowerCase()}`, [], "SESSION_INACTIVE");
    }
    if (session.status === "COMPLETING") throw new ApiError(409, "Upload is being finalized", [], "SESSION_INACTIVE");
    if (session.expiresAt < new Date()) {
      throw new ApiError(400, "Upload session has expired", [], "SESSION_EXPIRED");
    }
    await this.requireSessionDestination(session, userId);

    const partUrls = await Promise.all(
      partNumbers.map(async (partNum) => {
        if (partNum < 1 || partNum > session.totalParts) {
          throw new ApiError(400, `Invalid part number: ${partNum}`, [], "INVALID_PART_NUMBER");
        }
        const url = await this.storage.generatePresignedPartUrl(session.s3Key, session.uploadId, partNum);
        return { partNumber: partNum, url };
      })
    );

    if (session.status === "INITIATED") {
      await UploadSession.updateOne({ _id: session._id, status: "INITIATED" }, { $set: { status: "IN_PROGRESS" } });
    }

    return partUrls;
  }

  async completeUpload(sessionId: string, userId: string, input: CompleteUploadInput) {
    const session = await UploadSession.findById(sessionId);
    if (!session) {
      throw new ApiError(404, "Upload session not found", [], "SESSION_NOT_FOUND");
    }
    if (session.userId.toString() !== userId) {
      throw new ApiError(403, "Access denied: session belongs to another user", [], "SESSION_FORBIDDEN");
    }
    if (session.status === "COMPLETED") {
      throw new ApiError(400, "Upload session has already been completed", [], "SESSION_ALREADY_COMPLETED");
    }
    if (session.status === "ABORTED") {
      throw new ApiError(400, "Upload session has been aborted", [], "SESSION_ABORTED");
    }
    if (session.status === "COMPLETING") throw new ApiError(409, "Upload is being finalized", [], "SESSION_INACTIVE");
    if (session.expiresAt < new Date()) {
      throw new ApiError(400, "Upload session has expired", [], "SESSION_EXPIRED");
    }
    await this.requireSessionDestination(session, userId);

    const seenParts = new Set<number>();
    for (const part of input.completedParts) {
      if (part.partNumber < 1 || part.partNumber > session.totalParts) {
        throw new ApiError(400, `Invalid part number: ${part.partNumber}`, [], "INVALID_PART_NUMBER");
      }
      if (seenParts.has(part.partNumber)) {
        throw new ApiError(400, `Duplicate part number: ${part.partNumber}`, [], "DUPLICATE_PART");
      }
      seenParts.add(part.partNumber);
      if (!part.etag || !part.etag.trim()) {
        throw new ApiError(400, `Missing or invalid ETag for part ${part.partNumber}`, [], "MISSING_ETAG");
      }
    }
    if (seenParts.size !== session.totalParts) throw new ApiError(400, "Every upload part is required", [], "MISSING_UPLOAD_PARTS");

    const claim = await UploadSession.updateOne({ _id: session._id, userId, status: { $in: writableSessionStatuses }, expiresAt: { $gt: new Date() } },
      { $set: { status: "COMPLETING" } });
    if (!claim.modifiedCount) throw new ApiError(409, "Upload can no longer be finalized", [], "SESSION_INACTIVE");

    const { fileUrl, contentHash } = await this.storage.completeMultipartUpload(
      session.s3Key,
      session.uploadId,
      input.completedParts
    );

    try {
      if (session.expiresAt <= new Date()) throw new ApiError(400, "Upload session has expired", [], "SESSION_EXPIRED");
      await this.recheckContribution(session.communityId?.toString(), userId);
    } catch (error) {
      await this.removeFinalizedUpload(session, fileUrl);
      session.status = "ABORTED";
      await session.save();
      throw error;
    }

    if (contentHash) {
      const existing = await this.resources.findByContentHash(contentHash);
      if (existing) {
        await this.removeFinalizedUpload(session, fileUrl);
        session.status = "ABORTED";
        await session.save();
        throw await this.duplicateResource(userId, existing);
      }
    }

    const extMatch = (session.fileName || "").match(/\.([a-zA-Z0-9]+)$/);
    const ext = extMatch && extMatch[1] ? extMatch[1].toLowerCase() : "";
    const format = ext === "ipynb" ? "ipynb" : ["zip", "tar", "gz", "7z", "rar"].includes(ext) ? "zip" : ["pptx", "ppt"].includes(ext) ? "pptx" : ["docx", "doc"].includes(ext) ? "docx" : "pdf";

    try {
      const resource = await this.resources.create({
        title: session.title,
        description: session.description,
        fileName: session.fileName,
        fileUrl,
        fileSize: session.fileSize,
        fileType: session.mimeType,
        category: session.category as any,
        department: session.department,
        semester: session.semester,
        subjectCode: session.subjectCode || session.tags?.[0]?.toUpperCase(),
        format,
        tags: session.tags,
        uploadedBy: session.userId.toString(),
        communityId: session.communityId ? session.communityId.toString() : undefined,
        visibility: session.visibility as any,
        contentHash
      });
      session.completedParts = input.completedParts;
      session.status = "COMPLETED";
      await session.save();

      // Background preview pre-conversion for Office documents to eliminate cold-start delay
      if (["pptx", "ppt", "docx", "doc"].includes(ext)) {
        void previewConverterService.getOrGeneratePreviewUrl(
          resource.id,
          resource.fileUrl,
          resource.fileName
        ).catch((err) => {
          console.warn(`[ResourceService] Background preview generation failed for ${resource.id}:`, err);
        });
      }

      return this.resources.findById(resource.id);
    } catch (err: any) {
      if (err?.code === 11000 && contentHash) {
        await this.removeFinalizedUpload(session, fileUrl);
        session.status = "ABORTED";
        await session.save();
        throw await this.duplicateResource(userId, await this.resources.findByContentHash(contentHash));
      }
      throw err;
    }
  }

  private async removeFinalizedUpload(session: UploadSessionDocument, fileUrl: string) {
    if (this.storage.isCloudActive()) await this.storage.deleteCloudObject(fileUrl).catch(() => {});
    else await this.storage.delete(session.s3Key).catch(() => {});
  }

  async abortUpload(sessionId: string, userId: string) {
    const session = await UploadSession.findById(sessionId);
    if (!session) return;
    if (session.userId.toString() !== userId) {
      throw new ApiError(403, "Access denied: session belongs to another user", [], "SESSION_FORBIDDEN");
    }
    if (session.status === "COMPLETED" || session.status === "ABORTED") {
      return;
    }
    const claim = await UploadSession.updateOne({ _id: session._id, userId, status: { $in: writableSessionStatuses } },
      { $set: { status: "ABORTED" } });
    if (!claim.modifiedCount) throw new ApiError(409, "Upload is being finalized", [], "SESSION_INACTIVE");

    await this.storage.abortMultipartUpload(session.s3Key, session.uploadId);
  }

  async getDownloadUrl(resourceId: string, userId: string) {
    const resource = await this.resources.findById(resourceId);
    if (!resource) {
      throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");
    }

    await this.requireReadAccess(resource, userId);

    await this.resources.incrementDownloadCount(resourceId);

    const downloadUrl = await this.storage.generatePresignedDownloadUrl(
      resource.fileUrl,
      resource.fileName
    );

    const expiresAtSeconds = resourceUploadKey(downloadUrl) ? RESOURCE_FILE_LINK_TTL : this.storage.isCloudActive() ? 3600 : 0;
    return { downloadUrl: signResourceFile(downloadUrl, resource.id, userId), expiresAtSeconds };
  }

  async getPreviewUrl(resourceId: string, userId: string) {
    const resource = await this.resources.findById(resourceId);
    if (!resource) {
      throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");
    }

    await this.requireReadAccess(resource, userId);

    const convertedUrl = await previewConverterService.getOrGeneratePreviewUrl(
      resource.id,
      resource.fileUrl,
      resource.fileName
    );

    let previewUrl = convertedUrl || resource.fileUrl;
    const isConvertedPdf = Boolean(convertedUrl && convertedUrl !== resource.fileUrl);

    // If unconverted and stored in cloud, prioritize local file if it exists on disk for zero-latency HTTP 206 range streaming
    if (!isConvertedPdf && previewUrl && (previewUrl.startsWith("http://") || previewUrl.startsWith("https://"))) {
      const key = this.storage.extractCloudKey(previewUrl);
      if (key) {
        const uploadsRoot = path.resolve(process.cwd(), env.UPLOAD_DIR);
        const candidatePaths = [
          path.resolve(uploadsRoot, key),
          path.resolve(process.cwd(), "backend", env.UPLOAD_DIR, key)
        ];
        for (const cand of candidatePaths) {
          if (fs.existsSync(cand)) {
            previewUrl = `/uploads/${key.replace(/\\/g, "/")}`;
            break;
          }
        }
      }
    }

    // If previewing an unconverted cloud file from private B2 storage and no local file exists, generate a short-lived presigned GET URL
    if (!isConvertedPdf && this.storage.isCloudActive() && previewUrl && !previewUrl.startsWith("/")) {
      previewUrl = await this.storage.generatePresignedPreviewUrl(previewUrl);
    }

    return {
      previewUrl: signResourceFile(previewUrl, resource.id, userId),
      isConvertedPdf,
      originalFileUrl: resource.fileUrl,
      fileName: resource.fileName,
      fileType: resource.fileType
    };
  }

  async saveLocalPart(sessionIdOrUploadId: string, userId: string, partNumber: number, inputStream: Readable) {
    const session = isValidObjectId(sessionIdOrUploadId)
      ? await UploadSession.findById(sessionIdOrUploadId)
      : await UploadSession.findOne({ uploadId: sessionIdOrUploadId });

    if (!session) {
      throw new ApiError(404, "Upload session not found", [], "SESSION_NOT_FOUND");
    }
    if (session.userId.toString() !== userId) {
      throw new ApiError(403, "Access denied: session belongs to another user", [], "SESSION_FORBIDDEN");
    }
    if (session.status !== "INITIATED" && session.status !== "IN_PROGRESS") {
      throw new ApiError(400, "Upload session is inactive", [], "SESSION_INACTIVE");
    }
    if (session.expiresAt <= new Date()) throw new ApiError(400, "Upload session has expired", [], "SESSION_EXPIRED");
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.totalParts) {
      throw new ApiError(400, "Invalid part number", [], "INVALID_PART_NUMBER");
    }
    await this.requireSessionDestination(session, userId);
    const etag = await this.storage.saveLocalPart(session.uploadId, partNumber, inputStream);
    return etag;
  }

  async rateResource(resourceId: string, userId: string, rating: number) {
    const resource = await this.resources.findById(resourceId);
    if (!resource) throw new ApiError(404, "Resource not found", [], "RESOURCE_NOT_FOUND");
    await this.requireReadAccess(resource, userId);
    const updated = await this.resources.addRating(resourceId, rating);
    return updated;
  }

  private async requireSessionDestination(session: UploadSessionDocument, userId: string) {
    if (session.communityId) await this.contributionDestination(session.communityId.toString(), userId);
  }

  private async requireMembership(communityId: string, userId: string) {
    const membership = await this.members.findMembership(communityId, userId);
    if (!membership || !isActiveMember(membership.status)) {
      if (membership && isRestrictedMember(membership.status)) {
        throw new ApiError(403, `Access restricted (${membership.status})`, [], "MEMBERSHIP_RESTRICTED");
      }
      throw new ApiError(403, "Active community membership is required", [], "RESOURCE_MEMBERSHIP_REQUIRED");
    }
    return membership;
  }
}

export const resourceService = new ResourceService(
  resourceRepository,
  communityMemberRepository,
  sharedStorageService
);
