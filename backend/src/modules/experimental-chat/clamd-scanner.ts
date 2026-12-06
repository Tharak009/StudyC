import { createConnection, type Socket } from "node:net";
import { MAX_ATTACHMENT_BYTES } from "./attachment-files.js";
import { ATTACHMENT_SCAN_TIMEOUT_MS, type AttachmentScanner } from "./attachment-scanner.js";

const responseLimit = 1024;
const concurrentScanLimit = 2;
const healthTimeoutMs = 2_000;
type Failure = "busy" | "timeout" | "interrupted" | "connection" | "incomplete" | "invalid_reply" | "size_limit" | "engine_error" | "input_error";

class ScannerError extends Error {
  constructor(readonly category: Failure) {
    super(category);
  }
}

function write(socket: Socket, data: Buffer) {
  return new Promise<void>((resolve, reject) => {
    socket.write(data, (error) => error ? reject(new ScannerError("connection")) : resolve());
  });
}

async function reply(socket: Socket, onFirstBytes?: () => void) {
  let result = Buffer.alloc(0);
  for await (const chunk of socket) {
    if (result.length === 0) onFirstBytes?.();
    if (result.length + chunk.length > responseLimit) throw new ScannerError("invalid_reply");
    result = Buffer.concat([result, chunk]);
  }
  const terminator = result.indexOf(0);
  if (terminator < 0) throw new ScannerError("incomplete");
  if (terminator !== result.length - 1 || terminator === 0) throw new ScannerError("invalid_reply");
  const body = result.subarray(0, terminator);
  if (body.some((byte) => byte < 32 || byte === 127)) throw new ScannerError("invalid_reply");
  const record = body.toString("utf8");
  if (record.includes("\ufffd")) throw new ScannerError("invalid_reply");
  return record;
}

async function exchange(port: number, command: string, signal: AbortSignal,
  send?: (socket: Socket) => Promise<void>, onConnect?: () => void, onFirstBytes?: () => void) {
  signal.throwIfAborted();
  const socket = createConnection({ host: "127.0.0.1", port });
  if (onConnect) socket.once("connect", onConnect);
  const stop = () => socket.destroy(new ScannerError(signal.reason?.name === "TimeoutError" ? "timeout" : "interrupted"));
  signal.addEventListener("abort", stop, { once: true });
  try {
    // Read while writing: clamd may close early for a rejected stream.
    const sending = (async () => {
      await write(socket, Buffer.from(`z${command}\0`));
      await send?.(socket);
    })();
    const [record] = await Promise.all([reply(socket, onFirstBytes), sending]);
    signal.throwIfAborted();
    return record;
  } finally {
    signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}

export class ClamdScanner implements AttachmentScanner {
  private active = 0;
  private lastScanError: Failure | null = null;
  private lastScanDurationMs: number | null = null;
  private healthProbe?: ReturnType<ClamdScanner["probe"]>;

  constructor(private readonly port: number, private readonly timeoutMs = ATTACHMENT_SCAN_TIMEOUT_MS) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("Invalid clamd port");
  }

  async scan(bytes: AsyncIterable<Buffer>, signal: AbortSignal) {
    if (this.active >= concurrentScanLimit) {
      this.lastScanError = "busy";
      throw new ScannerError("busy");
    }
    this.active++;
    const started = performance.now();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    let finishedSending = false;
    let receivedReply = false;
    try {
      const record = await exchange(this.port, "INSTREAM", deadline, async (socket) => {
        let size = 0;
        try {
          for await (const chunk of bytes) {
            deadline.throwIfAborted();
            if (!Buffer.isBuffer(chunk)) throw new ScannerError("input_error");
            size += chunk.length;
            if (size > MAX_ATTACHMENT_BYTES) throw new ScannerError("size_limit");
            for (let offset = 0; offset < chunk.length; offset += 64 * 1024) {
              const part = chunk.subarray(offset, offset + 64 * 1024);
              const header = Buffer.alloc(4);
              header.writeUInt32BE(part.length);
              await write(socket, header);
              await write(socket, part);
            }
          }
        } catch (error) {
          if (error instanceof ScannerError) throw error;
          throw new ScannerError("input_error");
        }
        if (size === 0) throw new ScannerError("input_error");
        finishedSending = true;
        await write(socket, Buffer.alloc(4));
      }, undefined, () => { receivedReply = finishedSending; });
      if (!receivedReply) throw new ScannerError("incomplete");
      if (record === "stream: OK") return "clean";
      if (/^stream: \S.* FOUND$/.test(record)) return "infected";
      throw new ScannerError(record.endsWith(" ERROR") ? "engine_error" : "invalid_reply");
    } catch (error) {
      const category = deadline.aborted
        ? deadline.reason?.name === "TimeoutError" ? "timeout" : "interrupted"
        : error instanceof ScannerError ? error.category : "connection";
      this.lastScanError = category;
      throw new ScannerError(category);
    } finally {
      this.active--;
      this.lastScanDurationMs = Math.round(performance.now() - started);
    }
  }

  private async probe() {
    const signal = AbortSignal.timeout(healthTimeoutMs);
    const state = { reachable: false, responsive: false, signatureDatabase: "unknown" as "unknown" | "reported_loaded" };
    try {
      state.responsive = await exchange(this.port, "PING", signal, undefined, () => { state.reachable = true; }) === "PONG";
      if (state.responsive) {
        const version = await exchange(this.port, "VERSION", signal);
        if (/^ClamAV [^/\s]+\/[1-9]\d*\/.+$/.test(version)) state.signatureDatabase = "reported_loaded";
      }
    } catch {
      // Missing VERSION information is distinct from failing PING.
    }
    return state;
  }

  async health() {
    this.healthProbe ??= this.probe().finally(() => { this.healthProbe = undefined; });
    return { configured: true, ...await this.healthProbe, lastScanError: this.lastScanError,
      lastScanDurationMs: this.lastScanDurationMs };
  }
}
