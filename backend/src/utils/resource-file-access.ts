import { createHmac } from "node:crypto";
import path from "node:path";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";

export const RESOURCE_FILE_LINK_TTL = 600;
export const RESOURCE_FILE_TOKEN = "resourceFile";
const audience = "studyconnect-resource-file";
const signingKey = createHmac("sha256", env.JWT_ACCESS_SECRET).update(audience).digest();

export function normalizedUploadKey(pathname: string) {
  const decoded = decodeURIComponent(pathname).replace(/\\/g, "/");
  return path.posix.normalize(`/${decoded}`).replace(/^\/+/, "").replace(/^(?:uploads\/)+/i, "");
}

export function resourceUploadKey(fileUrl: string) {
  if (!/^\/?uploads\//i.test(fileUrl)) return undefined;
  return normalizedUploadKey(fileUrl.split(/[?#]/, 1)[0]!);
}

export function signResourceFile(fileUrl: string, resourceId: string, userId: string) {
  const key = resourceUploadKey(fileUrl);
  if (!key) return fileUrl;
  const pathname = fileUrl.split(/[?#]/, 1)[0]!;
  const token = jwt.sign({ resourceId, key }, signingKey, {
    algorithm: "HS256", subject: userId, audience, expiresIn: RESOURCE_FILE_LINK_TTL
  });
  return `${pathname.startsWith("/") ? pathname : `/${pathname}`}?${RESOURCE_FILE_TOKEN}=${encodeURIComponent(token)}`;
}

export function verifyResourceFile(token: unknown, key: string) {
  if (typeof token !== "string" || token.length > 4096) return undefined;
  try {
    const claims = jwt.verify(token, signingKey, { algorithms: ["HS256"], audience });
    if (typeof claims === "string" || claims.key !== key || typeof claims.resourceId !== "string"
      || typeof claims.sub !== "string" || typeof claims.exp !== "number") return undefined;
    return { resourceId: claims.resourceId, userId: claims.sub };
  } catch {
    return undefined;
  }
}
