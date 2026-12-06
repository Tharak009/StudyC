import type { Readable } from "node:stream";
import { env } from "../../config/env.js";
import { MAX_ATTACHMENT_BYTES } from "./attachment-files.js";

export const ATTACHMENT_SCAN_TIMEOUT_MS = 15_000;

/** Implementations must stream bytes, honor cancellation, and never log or forward file data. */
export interface AttachmentScanner {
  scan(bytes: AsyncIterable<Buffer>, signal: AbortSignal): Promise<"clean" | "infected">;
}

export function approvedScan() {
  return env.EXPERIMENTAL_CHAT_REQUIRE_MALWARE_SCAN
    ? { scanStatus: "CLEAN" }
    : { $or: [{ scanStatus: { $exists: false } }, { scanStatus: { $in: ["CLEAN", "SKIPPED"] } }] };
}

export async function scanAttachment(scanner: AttachmentScanner, file: Readable, expectedSize: number, signal: AbortSignal) {
  let consumed = 0;
  let complete = false;
  let abort: () => void = () => {};
  async function* input() {
    for await (const bytes of file) {
      signal.throwIfAborted();
      if (!Buffer.isBuffer(bytes)) throw new Error("Unexpected file stream data");
      consumed += bytes.length;
      if (consumed > expectedSize || consumed > MAX_ATTACHMENT_BYTES) throw new Error("Attachment scan size exceeded");
      yield bytes;
    }
    complete = consumed === expectedSize;
  }
  try {
    signal.throwIfAborted();
    const interrupted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new Error("Attachment scan interrupted"));
      signal.addEventListener("abort", abort, { once: true });
    });
    const verdict = await Promise.race([interrupted, scanner.scan(input(), signal)]);
    signal.throwIfAborted();
    if (verdict === "infected") return "INFECTED" as const;
    if (verdict === "clean" && complete) return "CLEAN" as const;
    throw new Error("Attachment scan did not finish");
  } finally {
    signal.removeEventListener("abort", abort);
    file.destroy();
  }
}
