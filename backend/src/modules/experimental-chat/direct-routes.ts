import { Router } from "express";
import { z } from "zod";
import { validate } from "../../middlewares/validate.middleware.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";
import { directMessageInput, directPage, directPeer, directTarget, editMessageInput, invalidDirectInput, messageTarget, type DirectMessageInput, type DirectPage } from "./direct-contracts.js";
import { directOperation, type DirectService } from "./direct-service.js";
import { createMessageMutations } from "./message-mutations.js";
import { createMessageEngagement } from "./message-engagement.js";
import { supportedReactions } from "./models/message-reaction.model.js";
import { experimentalId } from "./contracts.js";
import { experimentalWriteLimit as writeLimiter } from "./rate-limits.js";
import { timeChatOperation } from "./diagnostics.js";

type Notify = (conversationId: string, sequence: number) => Promise<void>;
const targetPage = z.object({ params: directTarget, query: directPage });

export function createDirectRouter(direct: DirectService, notify?: Notify) {
  const router = Router();
  const mutations = createMessageMutations(direct);
  const engagement = createMessageEngagement(direct);
  const reactionInput = z.object({
    emoji: z.string().max(12).transform((emoji) => emoji.trim().normalize("NFC").replace(/^❤$/, "❤️")).pipe(z.enum(supportedReactions)),
    active: z.boolean()
  }).strict();
  function hint(conversationId: string, changeSeq?: number) {
    if (changeSeq !== undefined && notify) void notify(conversationId, changeSeq).catch(() => {});
  }
  router.post(/.*/, writeLimiter, (req, _res, next) => {
    if (!req.is("application/json")) return next(invalidDirectInput());
    next();
  });

  router.post("/direct", validate(z.object({ body: directPeer })), asyncHandler(async (req, res) => {
    const { peerUserId } = req.body as z.infer<typeof directPeer>;
    const result = await directOperation(() => direct.createOrGet(req.user!.id, peerUserId));
    res.json(new ApiResponse(200, result));
  }));
  router.get("/", validate(z.object({ query: directPage })), asyncHandler(async (req, res) => {
    res.json(new ApiResponse(200, await directOperation(() => direct.list(req.user!.id, req.validated!.query as DirectPage))));
  }));
  router.get("/:conversationId", validate(z.object({ params: directTarget })), asyncHandler(async (req, res) => {
    const { conversationId } = req.validated!.params as z.infer<typeof directTarget>;
    res.json(new ApiResponse(200, await directOperation(() => direct.get(req.user!.id, conversationId))));
  }));
  router.get("/:conversationId/messages", validate(targetPage), asyncHandler(async (req, res) => {
    const { params, query } = req.validated as z.infer<typeof targetPage>;
    const result = await timeChatOperation("history", () => directOperation(() => direct.history(req.user!.id, params.conversationId, query)));
    res.json(new ApiResponse(200, result));
  }));
  router.get("/:conversationId/changes", validate(targetPage), asyncHandler(async (req, res) => {
    const { params, query } = req.validated as z.infer<typeof targetPage>;
    const result = await timeChatOperation("recovery", () => directOperation(() => direct.changes(req.user!.id, params.conversationId, query)));
    res.json(new ApiResponse(200, result));
  }));
  router.post("/:conversationId/messages", validate(z.object({ params: directTarget, body: directMessageInput })),
    asyncHandler(async (req, res) => {
      const { conversationId } = req.validated!.params as z.infer<typeof directTarget>;
      const result = await timeChatOperation("save", () => directOperation(() => direct.send(req.user!.id, conversationId, req.body as DirectMessageInput)));
      res.json(new ApiResponse(200, result.message));
      if (result.created) hint(conversationId, result.changeSeq);
    })
  );
  router.get("/:conversationId/messages/:messageId/thread", validate(z.object({ params: messageTarget, query: directPage })),
    asyncHandler(async (req, res) => {
      const { params, query } = req.validated as { params: z.infer<typeof messageTarget>; query: DirectPage };
      const result = await directOperation(() => direct.thread(req.user!.id, params.conversationId, params.messageId, query));
      res.json(new ApiResponse(200, result));
    }));
  router.get("/:conversationId/messages/:messageId", validate(z.object({ params: messageTarget })),
    asyncHandler(async (req, res) => {
      const { conversationId, messageId } = req.validated!.params as z.infer<typeof messageTarget>;
      res.json(new ApiResponse(200, await directOperation(() => direct.readMessage(req.user!.id, conversationId, messageId))));
    }));
  router.patch("/:conversationId/messages/:messageId", writeLimiter, validate(z.object({ params: messageTarget, body: editMessageInput })),
    asyncHandler(async (req, res) => {
      const { conversationId, messageId } = req.validated!.params as z.infer<typeof messageTarget>;
      const result = await directOperation(() => mutations.edit(req.user!.id, conversationId, messageId, req.body as z.infer<typeof editMessageInput>));
      res.json(new ApiResponse(200, result.data));
      hint(conversationId, result.changeSeq);
    }));
  router.delete("/:conversationId/messages/:messageId", writeLimiter, validate(z.object({ params: messageTarget })),
    asyncHandler(async (req, res) => {
      const { conversationId, messageId } = req.validated!.params as z.infer<typeof messageTarget>;
      const result = await directOperation(() => mutations.remove(req.user!.id, conversationId, messageId));
      res.json(new ApiResponse(200, result.data));
      hint(conversationId, result.changeSeq);
    }));
  router.put("/:conversationId/messages/:messageId/reaction", writeLimiter,
    validate(z.object({ params: messageTarget, body: reactionInput })), asyncHandler(async (req, res) => {
      const { conversationId, messageId } = req.validated!.params as z.infer<typeof messageTarget>;
      const { emoji, active } = req.body as z.infer<typeof reactionInput>;
      const result = await directOperation(() => engagement.react(req.user!.id, conversationId, messageId, emoji, active));
      res.json(new ApiResponse(200, result.value));
      hint(conversationId, result.changeSeq);
    }));
  router.put("/:conversationId/read", writeLimiter,
    validate(z.object({ params: directTarget, body: z.object({ messageId: experimentalId }).strict() })),
    asyncHandler(async (req, res) => {
      const { conversationId } = req.validated!.params as z.infer<typeof directTarget>;
      const { messageId } = req.body as { messageId: string };
      const result = await directOperation(() => engagement.markRead(req.user!.id, conversationId, messageId));
      res.json(new ApiResponse(200, { lastReadSequence: result.value.lastReadSequence }));
      if (result.value.notifyPeer) hint(conversationId, result.changeSeq);
    }));
  return router;
}
