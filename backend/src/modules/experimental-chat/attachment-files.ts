import { ApiError } from "../../utils/api-error.js";
import * as zlib from "node:zlib";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AttachmentDetails } from "./models/attachment.model.js";

export const ATTACHMENT_LIMIT = 4;
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_SECONDS = 60;
const maxPixels = 16_000_000;

function saneImage(width: number, height: number) {
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= maxPixels;
}

const pngDepths = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);
const pngChannels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);
const adam7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
// Node 20 lacks the native CRC helper.
const crcTable = Uint32Array.from({ length: 256 }, (_, start) => {
  let value = start;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
const crc32 = zlib.crc32 ?? ((data: Buffer) => {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
});

async function png(data: Buffer, signal?: AbortSignal) {
  if (data.length < 45 || !data.subarray(0, 8).equals(pngSignature)
    || data.readUInt32BE(8) !== 13 || data.toString("ascii", 12, 16) !== "IHDR"
    || !saneImage(data.readUInt32BE(16), data.readUInt32BE(20))) return false;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const [depth, color, compression, filter, interlace] = data.subarray(24, 29);
  if (depth === undefined || color === undefined || !pngDepths.get(color)?.includes(depth)
    || compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) return false;
  const bits = depth * pngChannels.get(color)!;
  const passes = interlace ? adam7 : [[0, 0, 1, 1]] as const;
  const expected = passes.reduce((sum, [x, y, stepX, stepY]) => {
    const cols = Math.ceil((width - x) / stepX);
    const rows = Math.ceil((height - y) / stepY);
    return cols > 0 && rows > 0 ? sum + rows * (1 + Math.ceil(cols * bits / 8)) : sum;
  }, 0);
  if (expected > 64 * 1024 * 1024) return false;

  const chunks: Buffer[] = [];
  let palette = false;
  let afterData = false;
  let ended = false;
  for (let pos = 8, count = 0; pos + 12 <= data.length && count < 2048; count++) {
    const length = data.readUInt32BE(pos);
    const kind = data.toString("latin1", pos + 4, pos + 8);
    const start = pos + 8;
    const end = start + length;
    if (end + 4 > data.length || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(kind) || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end)) return false;
    if (kind === "IHDR" && pos !== 8) return false;
    if (kind === "PLTE") {
      if (palette || chunks.length || !length || length % 3 || length > 768 || color === 0 || color === 4
        || (color === 3 && length / 3 > 2 ** depth)) return false;
      palette = true;
    }
    if (kind === "IDAT") {
      if (afterData || (color === 3 && !palette)) return false;
      chunks.push(data.subarray(start, end));
    } else if (chunks.length) afterData = true;
    if (kind === "IEND") { ended = length === 0 && end + 4 === data.length; break; }
    if (kind === "acTL" || kind === "fdAT" || kind === "fcTL") return false;
    if (/^[A-Z]/.test(kind) && !["IHDR", "PLTE", "IDAT"].includes(kind)) return false;
    pos = end + 4;
  }
  if (!ended || !chunks.length) return false;
  let decoded = 0;
  const inflater = zlib.createInflate();
  try {
    await pipeline(Readable.from(chunks), inflater, new Writable({
      write(chunk: Buffer, _encoding, callback) {
        decoded += chunk.length;
        callback(decoded > expected ? new Error("PNG expansion exceeds declared dimensions") : undefined);
      }
    }), { signal });
    return decoded === expected && inflater.bytesWritten === chunks.reduce((size, chunk) => size + chunk.length, 0);
  } catch { return false; }
}

function jpeg(data: Buffer) {
  if (data.length < 20 || data.readUInt16BE() !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false;
  let dimensions = false;
  let hasScan = false;
  for (let pos = 2; pos + 2 <= data.length;) {
    if (data[pos++] !== 0xff) return false;
    while (data[pos] === 0xff) pos++;
    const marker = data[pos++]!;
    if (marker === 0xd9) return hasScan && pos === data.length;
    if (pos + 2 > data.length || marker === 0xd8 || marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) return false;
    const length = data.readUInt16BE(pos);
    if (length < 2 || pos + length > data.length - 2) return false;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (dimensions || length < 8 || !saneImage(data.readUInt16BE(pos + 5), data.readUInt16BE(pos + 3))) return false;
      const components = data[pos + 7]!;
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components) return false;
      dimensions = true;
    }
    if (marker === 0xda) {
      if (!dimensions || length < 8 || length !== 6 + 2 * data[pos + 2]!) return false;
      const start = pos + length;
      let offset = start;
      for (;;) {
        const prefix = data.indexOf(0xff, offset);
        if (prefix < 0 || prefix + 1 >= data.length) return false;
        let code = prefix + 1;
        while (data[code] === 0xff) code++;
        const byte = data[code]!;
        if (byte === 0 || (byte >= 0xd0 && byte <= 0xd7)) { offset = code + 1; continue; }
        if (prefix === start) return false;
        pos = prefix;
        hasScan = true;
        break;
      }
      continue;
    }
    pos += length;
  }
  return false;
}

function webp(data: Buffer) {
  if (data.length < 26 || data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WEBP"
    || data.readUInt32LE(4) !== data.length - 8) return false;
  let dimensions: [number, number] | undefined;
  let canvas: [number, number] | undefined;
  const metadata = new Set<string>();
  for (let pos = 12, count = 0; pos < data.length; count++) {
    if (count >= 64) return false;
    if (pos + 8 > data.length) return false;
    const kind = data.toString("latin1", pos, pos + 4);
    const size = data.readUInt32LE(pos + 4);
    const start = pos + 8;
    pos = start + size + size % 2;
    if (pos > data.length || (size % 2 && data[pos - 1] !== 0) || kind === "ANIM" || kind === "ANMF") return false;
    if (kind === "VP8X") {
      if (count !== 0 || size !== 10 || (data[start]! & 0xc3) || data.readUIntBE(start + 1, 3) !== 0) return false;
      canvas = [1 + data.readUIntLE(start + 4, 3), 1 + data.readUIntLE(start + 7, 3)];
      if (!saneImage(...canvas)) return false;
    }
    if (kind === "VP8L") {
      if (dimensions || size < 6 || data[start] !== 0x2f) return false;
      const bits = data.readUInt32LE(start + 1);
      if (bits >>> 29) return false;
      dimensions = [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
    } else if (kind === "VP8 ") {
      if (dimensions || size < 11 || (data[start]! & 1) || data.readUIntBE(start + 3, 3) !== 0x9d012a) return false;
      dimensions = [data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff];
    } else if (["ICCP", "ALPH", "EXIF", "XMP "].includes(kind)) {
      if (!canvas || metadata.has(kind) || !size || (kind === "ALPH" && dimensions)) return false;
      metadata.add(kind);
    }
  }
  return Boolean(dimensions && saneImage(...dimensions)
    && (!canvas || (dimensions[0] === canvas[0] && dimensions[1] === canvas[1])));
}

function pdf(data: Buffer) {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(data.toString("latin1", 0, 12))) return false;
  const tail = data.subarray(-4096).toString("latin1");
  const ending = /(?:^|[\r\n])startxref[ \t]*[\r\n]+(\d{1,8})[ \t]*[\r\n]+%%EOF[ \t\r\n]*$/.exec(tail);
  const offset = Number(ending?.[1]);
  if (!ending || offset < 9 || offset >= data.length - tail.length + ending.index) return false;
  const xref = data.toString("latin1", offset, Math.min(offset + 2048, data.length));
  return /^xref[ \t]*[\r\n]+[0-9]+[ \t]+[1-9][0-9]*[ \t]*[\r\n]+[0-9]{10}[ \t]+[0-9]{5}[ \t]+[fn]\b/.test(xref)
    || (/^\d+[ \t]+\d+[ \t]+obj\s*<<[\s\S]*?\/Type\s*\/XRef\b/.test(xref) && /\bstream[\r\n]/.test(xref));
}

function plainText(data: Buffer) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) return false;
    }
    return text.length > 0;
  } catch { return false; }
}

function voiceDuration(data: Buffer) {
  if (data.length <= 44 || (data.length - 44) % 2 || data.toString("ascii", 0, 4) !== "RIFF"
    || data.readUInt32LE(4) !== data.length - 8 || data.toString("ascii", 8, 16) !== "WAVEfmt "
    || data.readUInt32LE(16) !== 16 || data.readUInt16LE(20) !== 1 || data.readUInt16LE(22) !== 1
    || data.readUInt32LE(24) !== VOICE_SAMPLE_RATE || data.readUInt32LE(28) !== 2 * VOICE_SAMPLE_RATE
    || data.readUInt16LE(32) !== 2 || data.readUInt16LE(34) !== 16 || data.toString("ascii", 36, 40) !== "data"
    || data.readUInt32LE(40) !== data.length - 44) return 0;
  const duration = Math.ceil((1000 * (data.length - 44)) / (2 * VOICE_SAMPLE_RATE));
  return duration <= VOICE_SECONDS * 1000 ? duration : 0;
}

const formats: Record<string, { mime: string; category: AttachmentDetails["category"]; check: (data: Buffer, signal?: AbortSignal) => boolean | Promise<boolean> }> = {
  jpg: { mime: "image/jpeg", category: "image", check: jpeg },
  jpeg: { mime: "image/jpeg", category: "image", check: jpeg },
  png: { mime: "image/png", category: "image", check: png },
  webp: { mime: "image/webp", category: "image", check: webp },
  pdf: { mime: "application/pdf", category: "document", check: pdf },
  txt: { mime: "text/plain", category: "document", check: plainText },
  wav: { mime: "audio/wav", category: "voice", check: () => true }
};

const unsafeSuffix = /^(?:exe|com|bat|cmd|msi|msix|scr|ps1|vbs|vbe|js|jse|wsf|hta|lnk|url|dll|jar|html?|svg|sh|app)$/iu;
const reservedWindowsFile = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

export async function inspectAttachment(file: { originalname: string; mimetype: string; buffer: Buffer }, signal?: AbortSignal): Promise<AttachmentDetails> {
  let original = file.originalname;
  // Multipart headers from browsers can carry UTF-8 bytes interpreted as Latin-1.
  const rawName = Buffer.from(original, "latin1");
  if (rawName.toString("latin1") === original) {
    try { original = new TextDecoder("utf-8", { fatal: true }).decode(rawName); }
    catch { /* Keep the original Latin-1 name. */ }
  }
  const name = original.normalize("NFKC").trim();
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  const format = Object.hasOwn(formats, ext) ? formats[ext] : undefined;
  const declared = file.mimetype.toLowerCase();
  const size = file.buffer.length;
  if (size > MAX_ATTACHMENT_BYTES) throw new ApiError(413, "Attachment exceeds 8 MiB.", [], "ATTACHMENT_TOO_LARGE");
  if (!/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._()-]{0,119}$/u.test(name) || name.includes("..")
    || reservedWindowsFile.test(name.split(".")[0]!.trim()) || name.split(".").slice(1, -1).some((part) => unsafeSuffix.test(part.trim()))) {
    throw new ApiError(422, "Rename the file using letters, numbers, spaces or ordinary filename punctuation.", [], "ATTACHMENT_FILENAME");
  }
  const durationMs = ext === "wav" ? voiceDuration(file.buffer) : undefined;
  if (!format || !size || (declared !== format.mime && !(ext === "wav" && declared === "audio/x-wav"))
    || !(await format.check(file.buffer, signal)) || durationMs === 0) {
    throw new ApiError(415, "Unsupported, empty, or malformed attachment.", [], "ATTACHMENT_FORMAT");
  }
  return { fileName: name, category: format.category, mime: format.mime, size, durationMs };
}
