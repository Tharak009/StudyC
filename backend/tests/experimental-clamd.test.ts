import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { ClamdScanner } from "../src/modules/experimental-chat/clamd-scanner.js";
import { MAX_ATTACHMENT_BYTES } from "../src/modules/experimental-chat/attachment-files.js";
import { deferred } from "./helpers/deferred.js";

const listeners: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(listeners.splice(0).map((close) => close())); });

async function daemon(receive: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    receive(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port");
  const close = () => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  listeners.push(close);
  return { port: address.port, close };
}

async function* input() {
  yield Buffer.from("study ");
  yield Buffer.from("notes");
}

function framed(socket: Socket, onFile: (file: Buffer) => void) {
  let buffer = Buffer.alloc(0);
  let started = false;
  const parts: Buffer[] = [];
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!started) {
      if (buffer.length < 10) return;
      expect(buffer.subarray(0, 10).toString()).toBe("zINSTREAM\0");
      buffer = buffer.subarray(10);
      started = true;
    }
    while (buffer.length >= 4) {
      const size = buffer.readUInt32BE();
      if (!size) {
        expect(buffer.length).toBe(4);
        onFile(Buffer.concat(parts));
        return;
      }
      if (buffer.length < size + 4) return;
      parts.push(buffer.subarray(4, size + 4));
      buffer = buffer.subarray(size + 4);
    }
  });
}

describe("ClamAV loopback protocol", () => {
  it.each([["stream: OK\0", "clean"], ["stream: Fixture.Signature FOUND\0", "infected"]] as const)(
    "handles one complete fragmented verdict", async (response, verdict) => {
      const { port } = await daemon((socket) => framed(socket, (file) => {
        expect(file.toString()).toBe("study notes");
        socket.write(response.slice(0, 4));
        socket.end(response.slice(4));
      }));
      await expect(new ClamdScanner(port).scan(input(), new AbortController().signal)).resolves.toBe(verdict);
    }
  );

  it.each([
    ["stream: OK", "incomplete"], ["invalid: OK\0", "invalid_reply"],
    ["stream: OK\0unexpected\0", "invalid_reply"], ["stream: scan ERROR\0", "engine_error"],
    ["x".repeat(1025) + "\0", "invalid_reply"], ["", "incomplete"]
  ])("rejects an unknown or broken reply", async (response, category) => {
    const { port } = await daemon((socket) => framed(socket, () => socket.end(response)));
    await expect(new ClamdScanner(port).scan(input(), new AbortController().signal)).rejects.toMatchObject({ category });
  });

  it("rejects a premature clean reply", async () => {
    const closed = deferred<void>();
    const { port } = await daemon((socket) => {
      socket.once("data", () => socket.end("stream: OK\0"));
      socket.once("close", () => closed.resolve());
    });
    async function* slowSource() {
      await closed.promise;
      yield Buffer.from("late");
    }
    await expect(new ClamdScanner(port, 1000).scan(slowSource(), new AbortController().signal)).rejects.toThrow();
  });

  it("rejects missing connections, stalled scans and oversized input", async () => {
    const { port, close } = await daemon(() => {});
    const scanner = new ClamdScanner(port, 100);
    const signal = new AbortController().signal;
    await expect(scanner.scan(input(), signal)).rejects.toMatchObject({ category: "timeout" });
    async function* oversized() { yield Buffer.alloc(MAX_ATTACHMENT_BYTES + 1); }
    await expect(scanner.scan(oversized(), signal)).rejects.toMatchObject({ category: "size_limit" });
    await close();
    await expect(scanner.scan(input(), signal)).rejects.toMatchObject({ category: "connection" });
  });

  it("bounds concurrency, cancels sockets, then accepts a scan after recovery", async () => {
    const arrived = deferred<void>();
    let count = 0;
    const { port } = await daemon((socket) => framed(socket, () => {
      if (++count === 2) arrived.resolve();
      if (count === 3) socket.end("stream: OK\0");
    }));
    const scanner = new ClamdScanner(port);
    const a = new AbortController();
    const b = new AbortController();
    const scans = [scanner.scan(input(), a.signal), scanner.scan(input(), b.signal)];
    const rejected = Promise.allSettled(scans);
    await arrived.promise;
    await expect(scanner.scan(input(), a.signal)).rejects.toMatchObject({ category: "busy" });
    a.abort();
    b.abort();
    for (const result of await rejected) expect(result).toMatchObject({ status: "rejected", reason: { category: "interrupted" } });
    await expect(scanner.scan(input(), new AbortController().signal)).resolves.toBe("clean");
  });

  it("separates protocol liveness from reported signatures", async () => {
    let version = "ClamAV 1.4.3/12345/sample date\0";
    const { port } = await daemon((socket) => socket.once("data", (record) => {
      socket.end(record.toString() === "zPING\0" ? "PONG\0" : version);
    }));
    const scanner = new ClamdScanner(port);
    await expect(scanner.health()).resolves.toMatchObject({ configured: true, reachable: true, responsive: true,
      signatureDatabase: "reported_loaded", lastScanError: null });
    version = "COMMAND UNAVAILABLE\0";
    await expect(scanner.health()).resolves.toMatchObject({ responsive: true, signatureDatabase: "unknown" });
  });
});
