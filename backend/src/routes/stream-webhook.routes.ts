import express, { Router, type ErrorRequestHandler, type Request, type Response } from "express";
import { streamWebhookController, type StreamWebhookController } from "../controllers/stream-webhook.controller.js";
import { STREAM_WEBHOOK_BODY_LIMIT } from "../services/stream-academic-moderation.service.js";

/** Capture the SDK-verifiable unparsed bytes before JSON decoding. */
export function captureStreamWebhookRawBody(request: Request, _response: Response, body: Buffer): void {
  (request as Request & { streamRawBody?: Buffer }).streamRawBody = Buffer.from(body);
}

export const streamWebhookJsonParser = express.json({
  type: "application/json",
  limit: STREAM_WEBHOOK_BODY_LIMIT,
  verify: captureStreamWebhookRawBody
});

export const streamWebhookErrorHandler: ErrorRequestHandler = (error, _request, response, next) => {
  if (error?.type === "entity.too.large") {
    response.status(413).end();
    return;
  }
  if (error?.type === "encoding.unsupported") {
    response.status(415).end();
    return;
  }
  if (error?.type === "entity.parse.failed") {
    response.status(400).end();
    return;
  }
  if (response.headersSent) {
    next(error);
    return;
  }
  response.status(503).end();
};

export function createStreamWebhookRouter(controller: StreamWebhookController = streamWebhookController): Router {
  const router = Router();
  router.post(
    "/before-message-send",
    streamWebhookJsonParser,
    (request, response, next) => {
      void controller.beforeMessageSend(request, response).catch(next);
    }
  );

  // Keep all webhook failures out of the app's general error serializer, which
  // includes development stack traces. Stream treats non-2xx responses as a
  // hook failure (and fails open), so return only a generic service error here.
  router.use(streamWebhookErrorHandler);
  return router;
}

export const streamWebhookRouter = createStreamWebhookRouter();
