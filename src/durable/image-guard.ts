import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { AsyncSemaphore } from "../core/async-semaphore.ts";
import { type ImageMimeType, parseRawImageHeader } from "../integrations/open-platform/image.ts";

/** Safe bounds enforced before decoding any image in pi-images WASM memory. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 16_384;
const MAX_IMAGE_PIXELS = 25_000_000;
const IMAGE_DECODE_CONCURRENCY = 2;

type ImageInspectionResult =
  | { ok: true; mimeType: ImageMimeType; width: number; height: number }
  | { ok: false; reason: string };

/**
 * Inspect raw image headers without decoding pixels (fail-closed): rejects unknown/animated formats and images whose
 * declared dimensions or total pixels exceed the safe pre-decode bounds before handing bytes to pi-images WASM.
 */
export function inspectImageBeforeDecode(bytes: Uint8Array,
  limits: { maxDimension?: number; maxPixels?: number } = {}): ImageInspectionResult {
  const maxDimension = limits.maxDimension ?? MAX_IMAGE_DIMENSION;
  const maxPixels = limits.maxPixels ?? MAX_IMAGE_PIXELS;
  const raw = parseRawImageHeader(bytes);
  if (raw.kind === "invalid_png" || (raw.kind === "parsed" && raw.animatedPng)) {
    return { ok: false, reason: "unsupported_png" };
  }
  if (raw.kind !== "parsed") return { ok: false, reason: "unknown_or_invalid_header" };
  if (raw.width < 1 || raw.height < 1) return { ok: false, reason: "invalid_dimensions" };
  if (raw.width > maxDimension || raw.height > maxDimension) return { ok: false, reason: "dimension_limit" };
  if (raw.width * raw.height > maxPixels) return { ok: false, reason: "pixel_limit" };
  return { ok: true, mimeType: raw.mimeType, width: raw.width, height: raw.height };
}

/**
 * Wrap an `ImageProcessor` (pi-images) so EVERY decoding entry point (`read`, `fit-images`, direct-chat image inlining)
 * shares the exact same pre-decode byte/dimension/pixel guard and process-wide concurrency bound.
 */
export function guardImageProcessor(inner: ImageProcessor, options: {
  maxBytes?: number;
  maxDimension?: number;
  maxPixels?: number;
  concurrency?: number;
} = {}): ImageProcessor {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const maxDimension = options.maxDimension ?? MAX_IMAGE_DIMENSION;
  const maxPixels = options.maxPixels ?? MAX_IMAGE_PIXELS;
  const slots = new AsyncSemaphore(options.concurrency ?? IMAGE_DECODE_CONCURRENCY);
  return {
    async prepare(bytes, _mimeType, limits) {
      if (bytes.byteLength > maxBytes) return undefined;
      const inspected = inspectImageBeforeDecode(bytes, { maxDimension, maxPixels });
      if (!inspected.ok) return undefined;
      const release = await slots.acquire();
      try {
        return await inner.prepare(bytes, inspected.mimeType, limits);
      } finally {
        release();
      }
    },
  };
}
