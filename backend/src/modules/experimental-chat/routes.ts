import { Router, type ErrorRequestHandler } from "express";
import { z } from "zod";
import { authenticate } from "../../middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { ROLES } from "../../constants/roles.js";
import { validate } from "../../middlewares/validate.middleware.js";
import { ApiResponse } from "../../utils/api-response.js";
import { ApiError } from "../../utils/api-error.js";
import { asyncHandler } from "../../utils/async-handler.js";
import { createExperimentalAccess, experimentalAccessDenied, experimentalChatAccess } from "./access.js";
import { experimentalGroupTarget, experimentalId, experimentalPage, type ExperimentalGroupTarget, type ExperimentalPage } from "./contracts.js";
import { listExperimentalCommunities, listExperimentalGroups } from "./discovery.js";
import { canUseExperimentalChat } from "./gate.js";
import { createDirectRouter } from "./direct-routes.js";
import { createDirectService, directOperation } from "./direct-service.js";
import { publishDirectChange } from "./direct-socket.js";
import { createAttachmentRouter } from "./attachment-routes.js";
import type { AttachmentScanner } from "./attachment-scanner.js";
import { ClamdScanner } from "./clamd-scanner.js";
import { experimentalReadLimit, experimentalWriteLimit } from "./rate-limits.js";

const communityParams = z.object({ communityId: experimentalId });
const groupListRequest = z.object({ params: communityParams, query: experimentalPage });
const studentSearch = z.object({ query: z.object({
  q: z.string().max(80).trim().min(2).regex(/^[^\p{Cc}]+$/u)
}).strict() });
const configuredScanner = env.EXPERIMENTAL_CHAT_CLAMD_PORT === undefined
  ? undefined : new ClamdScanner(env.EXPERIMENTAL_CHAT_CLAMD_PORT);
const publicError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) return next(error);
  const safe = error instanceof ApiError
    ? error
    : new ApiError(503, "Experimental chat is temporarily unavailable.", [], "EXPERIMENTAL_CHAT_UNAVAILABLE");
  response.status(safe.statusCode).json({ success: false, message: safe.message, code: safe.code, errors: safe.errors });
};

export function createExperimentalChatRouter(
  isEligible = canUseExperimentalChat,
  notify = async (conversationId: string, sequence: number) => {
    const { getSocketServer } = await import("../../sockets/index.js");
    const io = getSocketServer();
    if (io) await publishDirectChange(io.of("/experimental-chat"), conversationId, sequence);
  },
  scanner: AttachmentScanner | undefined = configuredScanner
): Router {
  const access = isEligible === canUseExperimentalChat ? experimentalChatAccess : createExperimentalAccess(undefined, isEligible);
  const messaging = createDirectService(isEligible);
  const router = Router();
  router.use((_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });
  router.use(authenticate);
  router.get("/capabilities", (request, response) => {
    response.json(new ApiResponse(200, { enabled: isEligible(request.user!.id) }));
  });
  router.use((request, _response, next) => {
    if (!isEligible(request.user!.id)) return next(experimentalAccessDenied());
    next();
  });
  router.use((request, response, next) => {
    if (request.method === "GET" || request.method === "HEAD") experimentalReadLimit(request, response, next);
    else next();
  });
  router.get("/scanner/health", asyncHandler(async (request, response) => {
    if (request.user!.role !== ROLES.ADMIN) throw experimentalAccessDenied();
    const health = scanner instanceof ClamdScanner ? await scanner.health()
      : { configured: Boolean(scanner), reachable: false, responsive: false, signatureDatabase: "unknown",
        lastScanError: null, lastScanDurationMs: null };
    response.json(new ApiResponse(200, { required: env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN, ...health }));
  }));
  router.get("/students", validate(studentSearch), asyncHandler(async (request, response) => {
    const { q } = (request.validated as z.infer<typeof studentSearch>).query;
    const students = await directOperation(() => messaging.discoverStudents(request.user!.id, q));
    response.json(new ApiResponse(200, { items: students }));
  }));
  router.get("/communities", validate(z.object({ query: experimentalPage })), asyncHandler(async (request, response) => {
    response.json(new ApiResponse(200, await listExperimentalCommunities(
      request.user!.id, request.validated!.query as ExperimentalPage
    )));
  }));
  router.get("/communities/:communityId/groups", validate(groupListRequest), asyncHandler(async (request, response) => {
    const { params: { communityId }, query } = request.validated as z.infer<typeof groupListRequest>;
    await access.requireCommunity(request.user!.id, communityId);
    response.json(new ApiResponse(200, await listExperimentalGroups(communityId, query)));
  }));
  router.get("/communities/:communityId/groups/:groupId/access",
    validate(z.object({ params: experimentalGroupTarget })),
    asyncHandler(async (request, response) => {
      const { communityId, groupId } = request.validated!.params as ExperimentalGroupTarget;
      response.json(new ApiResponse(200, await access.requireGroupAccess(request.user!.id, communityId, groupId)));
    })
  );
  router.post("/communities/:communityId/groups/:groupId/conversation",
    experimentalWriteLimit,
    validate(z.object({ params: experimentalGroupTarget, body: z.object({}).strict().optional() })),
    asyncHandler(async (request, response) => {
      const { communityId, groupId } = request.validated!.params as ExperimentalGroupTarget;
      const result = await directOperation(() => messaging.openGroup(request.user!.id, communityId, groupId));
      response.json(new ApiResponse(200, result));
    })
  );
  router.use("/conversations", createAttachmentRouter(messaging, scanner));
  router.use("/conversations", createDirectRouter(messaging, notify));
  router.use(publicError);
  return router;
}
