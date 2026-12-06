import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { inspectAttachment, MAX_ATTACHMENT_BYTES } from "../src/modules/experimental-chat/attachment-files.js";
import { scanAttachment } from "../src/modules/experimental-chat/attachment-scanner.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQ0bD5DwACRAF4aig0hQAAAABJRU5ErkJggg==", "base64");

function overexpandedPng() {
  // A valid IDAT CRC with 256 decoded bytes for a 1 × 1 RGBA image.
  const idat = Buffer.from("0000000c49444154789c636018d900000100000183fa77ba", "hex");
  return Buffer.concat([png.subarray(0, 33), idat, png.subarray(-12)]);
}

function pdf() {
  const prefix = "%PDF-1.7\n";
  const catalog = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
  const pages = "2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n";
  return Buffer.from(prefix + catalog + pages + [
    "xref\n0 3\n0000000000 65535 f \n",
    String(prefix.length).padStart(10, "0") + " 00000 n \n",
    String(prefix.length + catalog.length).padStart(10, "0") + " 00000 n \n",
    "trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n",
    String(prefix.length + catalog.length + pages.length) + "\n%%EOF\n"
  ].join(""));
}

function voice(seconds: number) {
  const samples = 16_000 * seconds;
  const data = Buffer.alloc(44 + samples * 2);
  data.write("RIFF", 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16_000, 24);
  data.writeUInt32LE(32_000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(samples * 2, 40);
  return data;
}

function file(originalname: string, mimetype: string, buffer: Buffer) {
  return inspectAttachment({ originalname, mimetype, buffer });
}

describe("experimental attachment validation", () => {
  it("validates PNG CRC, dimensions, and streamed expansion", async () => {
    await expect(file("Diagram.png", "image/png", png)).resolves.toMatchObject({ category: "image", mime: "image/png", size: png.length });
    const large = Buffer.from(png);
    large.writeUInt32BE(8193, 16);
    const damaged = Buffer.from(png);
    damaged[38] = damaged[38]! ^ 1;
    for (const input of [large, damaged, overexpandedPng(), png.subarray(0, -2)]) {
      await expect(file("Diagram.png", "image/png", input)).rejects.toThrow();
    }
    await expect(file("Diagram.jpg", "image/jpeg", png)).rejects.toThrow();
    await expect(file("Diagram.png", "application/octet-stream", png)).rejects.toThrow();
  });

  it("accepts a PDF with a cross-reference table and Unicode text, rejecting fake PDF wrappers and binary or oversized text", async () => {
    await expect(file("Notes.pdf", "application/pdf", pdf())).resolves.toMatchObject({ category: "document" });
    await expect(file("Caf\u00c3\u00a9.txt", "text/plain", Buffer.from("café"))).resolves.toMatchObject({ fileName: "Café.txt" });
    await expect(file("Notes.pdf", "application/pdf", Buffer.from("%PDF-1.7\n%%EOF\n"))).rejects.toThrow();
    await expect(file("Notes.pdf", "application/pdf", Buffer.from(pdf().toString().replace(/startxref\n\d+/, "startxref\n999999")))).rejects.toThrow();
    await expect(file("Notes.txt", "text/plain", Buffer.from([0xff]))).rejects.toThrow();
    await expect(file("Blob.txt", "text/plain", Buffer.from([0x00]))).rejects.toThrow();
    await expect(file("Notes.txt", "text/plain", Buffer.alloc(0))).rejects.toThrow();
    await expect(file("Notes.txt", "text/plain", Buffer.alloc(MAX_ATTACHMENT_BYTES + 1))).rejects.toThrow();
    await expect(file("file.svg", "image/svg+xml", Buffer.from("<svg/>"))).rejects.toThrow();
  });

  it("rejects traversal, unsafe double extensions, device names, and response-header characters", async () => {
    for (const name of ["../Notes.txt", "C:\\Notes.txt", "doc/Notes.txt", "Notes\".txt", "Notes\r\nX-Header: value.txt", "notes.exe .txt", "NUL.txt", "notes．html．txt"]) {
      await expect(file(name, "text/plain", Buffer.from("notes"))).rejects.toThrow();
    }
    await expect(file("Notes.v2.txt", "text/plain", Buffer.from("notes"))).resolves.toMatchObject({ fileName: "Notes.v2.txt" });
  });

  it("verifies a 60-second voice limit using the PCM bytes and rejects altered WAV headers", async () => {
    await expect(file("Voice note.wav", "audio/wav", voice(60))).resolves.toMatchObject({ category: "voice", durationMs: 60_000 });
    await expect(file("Voice note.wav", "audio/wav", voice(61))).rejects.toThrow();
    const invalidHeader = voice(1);
    invalidHeader.writeUInt16LE(2, 22);
    await expect(file("Voice note.wav", "audio/wav", invalidHeader)).rejects.toThrow();
    await expect(file("Voice note.wav", "audio/wav", Buffer.concat([voice(1), Buffer.from([1, 2])]))).rejects.toThrow();
  });

  it("requires the scanner to read the complete bounded stream and aborts interrupted scans", async () => {
    const signal = new AbortController().signal;
    const bytes = Buffer.from("sample");
    await expect(scanAttachment({ scan: async () => "clean" }, Readable.from([bytes]), bytes.length, signal)).rejects.toThrow();
    const drain = { async scan(input: AsyncIterable<Buffer>) {
      for await (const chunk of input) expect(Buffer.isBuffer(chunk)).toBe(true);
      return "clean" as const;
    } };
    await expect(scanAttachment(drain, Readable.from([bytes]), bytes.length - 1, signal)).rejects.toThrow();
    await expect(scanAttachment(drain, Readable.from([bytes]), bytes.length, signal)).resolves.toBe("CLEAN");
    const controller = new AbortController();
    const stream = Readable.from([bytes]);
    const pending = scanAttachment({ scan: () => new Promise(() => {}) }, stream, bytes.length, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
  });
});
