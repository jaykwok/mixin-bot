// 发送图片消息必须带宽高，入站图片解码前也须校验尺寸：从文件头读取 PNG、JPEG、GIF、WebP、BMP 的格式与宽高。
import { open } from "node:fs/promises";

export interface ImageInfo {
  readonly width: number;
  readonly height: number;
  /** 扩展名，不带点。 */
  readonly format: "png" | "jpg" | "gif" | "webp" | "bmp";
}

export type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp";

export type RawImageHeader =
  | { readonly kind: "parsed"; readonly format: ImageInfo["format"]; readonly mimeType: ImageMimeType;
      readonly width: number; readonly height: number; readonly animatedPng?: boolean }
  | { readonly kind: "invalid_png" }
  | { readonly kind: "unknown" };

const HEADER_BYTES = 512 * 1024;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const startsWithBytes = (buf: Uint8Array, prefix: readonly number[]) =>
  buf.length >= prefix.length && prefix.every((b, i) => buf[i] === b);

const startsWithAscii = (buf: Uint8Array, offset: number, text: string) => {
  if (buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) if (buf[offset + i] !== text.charCodeAt(i)) return false;
  return true;
};

const u16LE = (b: Uint8Array, o: number) => (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
const u16BE = (b: Uint8Array, o: number) => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const u32BE = (b: Uint8Array, o: number) => ((b[o] ?? 0) * 0x1000000) + ((b[o + 1] ?? 0) << 16) + ((b[o + 2] ?? 0) << 8) + (b[o + 3] ?? 0);
const u32LE = (b: Uint8Array, o: number) => (b[o] ?? 0) + ((b[o + 1] ?? 0) << 8) + ((b[o + 2] ?? 0) << 16) + ((b[o + 3] ?? 0) * 0x1000000);
const i32LE = (b: Uint8Array, o: number) => ((b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16) | ((b[o + 3] ?? 0) << 24));

function isAnimatedPngBytes(bytes: Uint8Array): boolean {
  let offset = PNG_SIG.length;
  while (offset + 8 <= bytes.length) {
    const chunkLen = u32BE(bytes, offset);
    if (startsWithAscii(bytes, offset + 4, "acTL")) return true;
    if (startsWithAscii(bytes, offset + 4, "IDAT")) return false;
    const next = offset + 8 + chunkLen + 4;
    if (next <= offset || next > bytes.length) return false;
    offset = next;
  }
  return false;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset++]!;
    // Standalone markers without length: TEM (0x01), RST0-7 (0xD0-0xD7), SOI (0xD8), EOI (0xD9).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
    // Start of scan: no SOF follows.
    if (marker === 0xda || offset + 2 > bytes.length) return undefined;
    const segmentLen = u16BE(bytes, offset);
    if (segmentLen < 2) return undefined;
    // SOF0–SOF15，除去 DHT(C4)、JPG(C8)、DAC(CC)。
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (segmentLen < 7 || offset + 7 > bytes.length) return undefined;
      return { height: u16BE(bytes, offset + 3), width: u16BE(bytes, offset + 5) };
    }
    if (offset + segmentLen > bytes.length) return undefined;
    offset += segmentLen;
  }
  return undefined;
}

/** 解析原始图片头部信息（不解码像素）；保留原始宽高与动图 PNG 标记供解码守卫分类错误原因。 */
export function parseRawImageHeader(bytes: Uint8Array): RawImageHeader {
  if (startsWithBytes(bytes, PNG_SIG)) {
    if (bytes.length < 24 || u32BE(bytes, 8) !== 13 || !startsWithAscii(bytes, 12, "IHDR")) return { kind: "invalid_png" };
    return {
      kind: "parsed", format: "png", mimeType: "image/png",
      width: u32BE(bytes, 16), height: u32BE(bytes, 20), animatedPng: isAnimatedPngBytes(bytes),
    };
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff]) && bytes[3] !== 0xf7) {
    const dims = jpegDimensions(bytes);
    return dims ? { kind: "parsed", format: "jpg", mimeType: "image/jpeg", width: dims.width, height: dims.height } : { kind: "unknown" };
  }
  if ((startsWithAscii(bytes, 0, "GIF87a") || startsWithAscii(bytes, 0, "GIF89a")) && bytes.length >= 10) {
    return { kind: "parsed", format: "gif", mimeType: "image/gif", width: u16LE(bytes, 6), height: u16LE(bytes, 8) };
  }
  if (startsWithAscii(bytes, 0, "RIFF") && startsWithAscii(bytes, 8, "WEBP") && bytes.length >= 25) {
    if (startsWithAscii(bytes, 12, "VP8 ") && bytes.length >= 30) {
      return { kind: "parsed", format: "webp", mimeType: "image/webp", width: u16LE(bytes, 26) & 0x3fff, height: u16LE(bytes, 28) & 0x3fff };
    }
    if (startsWithAscii(bytes, 12, "VP8L")) {
      const bits = u32LE(bytes, 21);
      return { kind: "parsed", format: "webp", mimeType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (startsWithAscii(bytes, 12, "VP8X") && bytes.length >= 30) {
      const u24 = (o: number) => u16LE(bytes, o) + ((bytes[o + 2] ?? 0) << 16);
      return { kind: "parsed", format: "webp", mimeType: "image/webp", width: u24(24) + 1, height: u24(27) + 1 };
    }
    return { kind: "unknown" };
  }
  if (startsWithAscii(bytes, 0, "BM") && bytes.length >= 22) {
    const dibSize = u32LE(bytes, 14);
    if (dibSize === 12) return { kind: "parsed", format: "bmp", mimeType: "image/bmp", width: u16LE(bytes, 18), height: u16LE(bytes, 20) };
    if (dibSize >= 40 && dibSize <= 124 && bytes.length >= 26) {
      return { kind: "parsed", format: "bmp", mimeType: "image/bmp", width: Math.abs(i32LE(bytes, 18)), height: Math.abs(i32LE(bytes, 22)) };
    }
  }
  return { kind: "unknown" };
}

/** 读不出尺寸时返回 undefined（不是支持的图片格式，或文件头损坏）。 */
export async function imageInfo(path: string): Promise<ImageInfo | undefined> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await file.read(buffer, 0, HEADER_BYTES, 0);
    return parseImageHeader(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

/** @internal */
export function parseImageHeader(bytes: Uint8Array): ImageInfo | undefined {
  const raw = parseRawImageHeader(bytes);
  return raw.kind === "parsed" && raw.width > 0 && raw.height > 0
    ? { width: raw.width, height: raw.height, format: raw.format }
    : undefined;
}
