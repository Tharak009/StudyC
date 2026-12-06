import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as upstreamRequest } from "node:http";

export const STREAM_WEBHOOK_PROXY_PATH = "/webhooks/stream/before-message-send";
export const STREAM_WEBHOOK_PROXY_BODY_LIMIT = 256 * 1024;
const UPSTREAM_TIMEOUT_MS = 1_200;
const UPSTREAM_RESPONSE_LIMIT = 64 * 1024;

export interface StreamWebhookProxyOptions {
  /** Test seam only. The executable always targets loopback port 5000. */
  upstreamPort?: number;
}

function sendEmpty(response: ServerResponse, status: number): void {
  response.writeHead(status, { "content-length": "0", "cache-control": "no-store" });
  response.end();
}

function deny(request: IncomingMessage, response: ServerResponse): void {
  if (request.url !== STREAM_WEBHOOK_PROXY_PATH) {
    sendEmpty(response, 404);
    return;
  }
  sendEmpty(response, 405);
}

function readBoundedBody(request: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let oversized = false;
    request.on("data", (chunk: Buffer | string) => {
      if (oversized) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > STREAM_WEBHOOK_PROXY_BODY_LIMIT) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(bytes);
    });
    request.on("end", () => resolve(oversized ? null : Buffer.concat(chunks, size)));
    request.on("error", reject);
  });
}

function handleProxyRequest(request: IncomingMessage, response: ServerResponse, upstreamPort: number): void {
  if (request.method !== "POST" || request.url !== STREAM_WEBHOOK_PROXY_PATH) {
    deny(request, response);
    request.resume();
    return;
  }

  const contentType = request.headers["content-type"];
  const signature = request.headers["x-signature"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    sendEmpty(response, 415);
    request.resume();
    return;
  }

  void readBoundedBody(request).then((body) => {
    if (response.destroyed || response.writableEnded) return;
    if (!body) {
      sendEmpty(response, 413);
      return;
    }

    const headers: Record<string, string> = {
      "content-type": contentType,
      "content-length": String(body.length)
    };
    if (typeof signature === "string") headers["x-signature"] = signature;
    const contentEncoding = request.headers["content-encoding"];
    if (typeof contentEncoding === "string") headers["content-encoding"] = contentEncoding;

    const upstream = upstreamRequest({
      host: "127.0.0.1",
      port: upstreamPort,
      method: "POST",
      path: STREAM_WEBHOOK_PROXY_PATH,
      headers,
      timeout: UPSTREAM_TIMEOUT_MS
    }, (upstreamResponse) => {
      const responseChunks: Buffer[] = [];
      let responseSize = 0;
      upstreamResponse.on("data", (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        responseSize += bytes.length;
        if (responseSize > UPSTREAM_RESPONSE_LIMIT) {
          upstream.destroy(new Error("Webhook response exceeded proxy limit"));
          return;
        }
        responseChunks.push(bytes);
      });
      upstreamResponse.on("end", () => {
        if (response.destroyed || response.writableEnded) return;
        const responseBody = Buffer.concat(responseChunks, responseSize);
        const responseHeaders: Record<string, string> = { "cache-control": "no-store" };
        const upstreamContentType = upstreamResponse.headers["content-type"];
        if (typeof upstreamContentType === "string") responseHeaders["content-type"] = upstreamContentType;
        response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);
        response.end(responseBody);
      });
    });

    upstream.on("timeout", () => upstream.destroy(new Error("Webhook upstream timed out")));
    upstream.on("error", () => {
      if (!response.headersSent && !response.destroyed) sendEmpty(response, 503);
      else if (!response.destroyed) response.destroy();
    });
    upstream.end(body);
  }).catch(() => {
    if (!response.headersSent && !response.destroyed) sendEmpty(response, 400);
  });
}

export function createStreamWebhookOnlyProxyServer(options: StreamWebhookProxyOptions = {}): Server {
  const upstreamPort = options.upstreamPort ?? 5000;
  const server = createServer((request, response) => handleProxyRequest(request, response, upstreamPort));
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  });
  return server;
}

export function startStreamWebhookOnlyProxy(): Server {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("The Stream webhook-only proxy can run only when NODE_ENV=development");
  }
  if (process.env.STREAM_WEBHOOK_PROXY_ENABLED !== "true") {
    throw new Error("Set STREAM_WEBHOOK_PROXY_ENABLED=true to start this test-only listener");
  }
  const portValue = process.env.STREAM_WEBHOOK_PROXY_PORT;
  if (!portValue || !/^\d+$/.test(portValue)) {
    throw new Error("Set STREAM_WEBHOOK_PROXY_PORT to an available local port");
  }
  const port = Number(portValue);
  if (port < 1024 || port > 65535 || port === 5000) {
    throw new Error("STREAM_WEBHOOK_PROXY_PORT must be between 1024 and 65535 and must not be 5000");
  }

  const server = createStreamWebhookOnlyProxyServer();
  server.listen(port, "127.0.0.1", () => {
    console.info(`Development Stream webhook-only listener on http://127.0.0.1:${port}`);
  });
  return server;
}
