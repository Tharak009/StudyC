import { createHmac } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { StreamChat } from "stream-chat";
import { afterEach, describe, expect, it } from "vitest";
import {
  createStreamWebhookOnlyProxyServer,
  STREAM_WEBHOOK_PROXY_BODY_LIMIT,
  STREAM_WEBHOOK_PROXY_PATH
} from "../src/services/stream-webhook-only-proxy.js";

const TEST_SECRET = "local-proxy-test-secret";
const client = new StreamChat("local-proxy-test-key", TEST_SECRET);
const servers: Server[] = [];

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

function send(port: number, options: { method?: string; path: string; body?: Buffer; headers?: Record<string, string> }): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      method: options.method ?? "POST",
      path: options.path,
      headers: options.headers
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject);
    if (options.body) request.end(options.body);
    else request.end();
  });
}

function sign(raw: Buffer): string {
  return createHmac("sha256", TEST_SECRET).update(raw).digest("hex");
}

describe("development Stream webhook-only listener", () => {
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(close));
  });

  it("forwards only the exact POST route and preserves body bytes and signature", async () => {
    const body = Buffer.from('{  "message": {"text":"keep spacing"} }\n');
    const signature = sign(body);
    let receivedBody = Buffer.alloc(0);
    let receivedSignature: string | undefined;
    const backend = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        receivedBody = Buffer.concat(chunks);
        receivedSignature = request.headers["x-signature"] as string | undefined;
        try {
          client.verifyAndParseWebhook(receivedBody, receivedSignature ?? "");
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ message: { type: "error", text: "blocked by backend" } }));
        } catch {
          response.writeHead(401);
          response.end();
        }
      });
    });
    servers.push(backend);
    const backendPort = await listen(backend);
    const proxy = createStreamWebhookOnlyProxyServer({ upstreamPort: backendPort });
    servers.push(proxy);
    const proxyPort = await listen(proxy);

    const result = await send(proxyPort, {
      path: STREAM_WEBHOOK_PROXY_PATH,
      body,
      headers: { "content-type": "application/json; charset=utf-8", "x-signature": signature }
    });

    expect(result.status).toBe(200);
    expect(JSON.parse(result.body.toString("utf8"))).toEqual({ message: { type: "error", text: "blocked by backend" } });
    expect(receivedBody).toEqual(body);
    expect(receivedSignature).toBe(signature);
  });

  it("relays a backend signature rejection without converting it to acceptance", async () => {
    const backend = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        try {
          client.verifyAndParseWebhook(Buffer.concat(chunks), request.headers["x-signature"] as string);
          response.writeHead(200);
        } catch {
          response.writeHead(401);
        }
        response.end();
      });
    });
    servers.push(backend);
    const backendPort = await listen(backend);
    const proxy = createStreamWebhookOnlyProxyServer({ upstreamPort: backendPort });
    servers.push(proxy);
    const proxyPort = await listen(proxy);
    const result = await send(proxyPort, {
      path: STREAM_WEBHOOK_PROXY_PATH,
      body: Buffer.from('{"event":"untrusted"}'),
      headers: { "content-type": "application/json", "x-signature": "invalid-signature" }
    });

    expect(result.status).toBe(401);
  });

  it.each([
    ["/api", "POST", 404],
    ["/health", "POST", 404],
    ["/uploads/file.png", "POST", 404],
    ["/socket.io/", "POST", 404],
    ["/anything-else", "POST", 404],
    [`${STREAM_WEBHOOK_PROXY_PATH}?extra=1`, "POST", 404],
    [STREAM_WEBHOOK_PROXY_PATH, "GET", 405],
    [STREAM_WEBHOOK_PROXY_PATH, "HEAD", 405],
    [STREAM_WEBHOOK_PROXY_PATH, "PUT", 405],
    [STREAM_WEBHOOK_PROXY_PATH, "DELETE", 405],
    [STREAM_WEBHOOK_PROXY_PATH, "OPTIONS", 405]
  ])("denies %s %s", async (path, method, expectedStatus) => {
    const proxy = createStreamWebhookOnlyProxyServer({ upstreamPort: 1 });
    servers.push(proxy);
    const proxyPort = await listen(proxy);
    const result = await send(proxyPort, { path, method });
    expect(result.status).toBe(expectedStatus);
  });

  it("rejects non-JSON and oversized request bodies before forwarding", async () => {
    const backend = createServer((_request, response) => response.writeHead(200).end());
    servers.push(backend);
    const backendPort = await listen(backend);
    const proxy = createStreamWebhookOnlyProxyServer({ upstreamPort: backendPort });
    servers.push(proxy);
    const proxyPort = await listen(proxy);

    const wrongType = await send(proxyPort, {
      path: STREAM_WEBHOOK_PROXY_PATH,
      body: Buffer.from("{}"),
      headers: { "content-type": "text/plain" }
    });
    expect(wrongType.status).toBe(415);

    const oversized = await send(proxyPort, {
      path: STREAM_WEBHOOK_PROXY_PATH,
      body: Buffer.alloc(STREAM_WEBHOOK_PROXY_BODY_LIMIT + 1),
      headers: { "content-type": "application/json" }
    });
    expect(oversized.status).toBe(413);
  });
});
