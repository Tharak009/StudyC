import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { StreamWebhookController } from "../src/controllers/stream-webhook.controller.js";
import { captureStreamWebhookRawBody, createStreamWebhookRouter, streamWebhookErrorHandler, streamWebhookJsonParser } from "../src/routes/stream-webhook.routes.js";

describe("Stream webhook HTTP boundary", () => {
  it("mounts the route-specific parser before the controller and captures original bytes", () => {
    const handle = vi.fn(async () => ({ status: 200 }));
    const router = createStreamWebhookRouter(new StreamWebhookController({ handle }));
    const route = router.stack.find((layer) => layer.route?.path === "/before-message-send")?.route;
    expect(route?.stack[0]?.handle).toBe(streamWebhookJsonParser);
    expect(route?.stack[1]?.handle).toBeTypeOf("function");

    const bytes = Buffer.from('{  "text": "spaces remain signed" }\n');
    const request = {} as Request & { streamRawBody?: Buffer };
    captureStreamWebhookRawBody(request, {} as Response, bytes);
    expect(request.streamRawBody?.toString("utf8")).toBe(bytes.toString("utf8"));
    expect(request.streamRawBody).not.toBe(bytes);
  });

  it("forwards signature and raw bytes to the service and writes its response unchanged", async () => {
    const rawBody = Buffer.from("original provider bytes");
    const handle = vi.fn(async () => ({
      status: 200,
      body: { message: { type: "error" as const, text: "Study Circle policy" } }
    }));
    const controller = new StreamWebhookController({ handle });
    const request = { get: vi.fn(() => "provider-signature"), streamRawBody: rawBody } as unknown as Request & { streamRawBody: Buffer };
    const response = {
      status: vi.fn(function (this: unknown) { return this; }),
      json: vi.fn(),
      end: vi.fn()
    } as unknown as Response;

    await controller.beforeMessageSend(request, response);

    expect(handle).toHaveBeenCalledWith(rawBody, "provider-signature");
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ message: { type: "error", text: "Study Circle policy" } });
    expect(response.end).not.toHaveBeenCalled();
  });

  it.each([
    [{ type: "entity.too.large" }, 413],
    [{ type: "encoding.unsupported" }, 415],
    [{ type: "entity.parse.failed" }, 400],
    [new Error("private verifier details"), 503]
  ])("maps parser and unexpected failures to a generic HTTP %i", (error, expectedStatus) => {
    const response = { headersSent: false, status: vi.fn().mockReturnThis(), end: vi.fn() };
    const next = vi.fn();
    streamWebhookErrorHandler(error, {} as Request, response as unknown as Response, next);
    expect(response.status).toHaveBeenCalledWith(expectedStatus);
    expect(response.end).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });

  it("does not convert an already-started response into a second response", () => {
    const error = new Error("write failure");
    const response = { headersSent: true, status: vi.fn(), end: vi.fn() };
    const next = vi.fn();
    streamWebhookErrorHandler(error, {} as Request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledWith(error);
    expect(response.status).not.toHaveBeenCalled();
  });
});
