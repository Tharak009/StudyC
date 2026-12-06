import { resourceRepository } from "../repositories/resource.repository.js";
import { resourceService } from "../services/resource.service.js";
import { ApiError } from "../utils/api-error.js";
import { asyncHandler } from "../utils/async-handler.js";
import { normalizedUploadKey, RESOURCE_FILE_TOKEN, verifyResourceFile } from "../utils/resource-file-access.js";

export const protectResourceFiles = asyncHandler(async (request, response, next) => {
  if (request.method !== "GET" && request.method !== "HEAD") return next();
  let key: string;
  try { key = normalizedUploadKey(request.path); }
  catch { throw new ApiError(400, "Invalid file path", [], "INVALID_PATH"); }
  const namespace = key.split("/", 1)[0]?.replace(/[. ]+$/, "").toLowerCase();
  if (namespace === "temp-sessions") throw new ApiError(404, "File not found", [], "FILE_NOT_FOUND");
  const token = request.query[RESOURCE_FILE_TOKEN];
  const isResourcePath = namespace === "resources" || namespace === "previews" || namespace === "vault"
    || /^[a-f0-9]{24}$/.test(namespace ?? "");
  if (!token && !isResourcePath) {
    // Existing image and banner namespaces are independent of resource storage.
    if (["profiles", "events", "communities", "chat", "direct-messages"].includes(namespace ?? "")) return next();
    if (!(await resourceRepository.findByLocalFileKey(key))) return next();
  }
  response.set("Cache-Control", "private, no-store");
  response.set("Referrer-Policy", "no-referrer");
  const claims = verifyResourceFile(token, key);
  if (!claims) throw new ApiError(403, "An authorized resource file link is required", [], "RESOURCE_FILE_FORBIDDEN");
  await resourceService.authorizeFile(claims.resourceId, claims.userId, key);
  next();
});
