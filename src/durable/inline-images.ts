// Bound attachment wait and direct-chat inline image fitting for a request's UserInput.
import type { Context } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { Harness, UserInput } from "@earendil-works/pi-durable";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { AsyncSemaphore } from "../core/async-semaphore.ts";
import type { Layout, Scope } from "../core/layout.ts";
import {
  ATTACHMENT_LIMITS, type AttachmentDownloads, attachmentPrompt,
  readOwnAttachmentBytes, verifyOwnAttachment,
} from "./attachments.ts";
import { nodeImages } from "./base-tools.ts";
import { inspectImageBeforeDecode, MAX_IMAGE_BYTES } from "./image-guard.ts";
import type { InboxItem } from "./inbox.ts";
import type { ModelSelection } from "./models.ts";
import { type Attachment, type MemberRecords, memberRecords } from "./records.ts";

/** Direct-chat images inlined directly into a user message when the active model supports vision. */
const MAX_INLINE_IMAGES = 4;
/** Process-wide cap on concurrent inline image reads + pi-images WASM decodes to bound peak memory and CPU. */
const INLINE_IMAGE_SLOTS = new AsyncSemaphore(2);

/**
 * Before a request starts, wait for the downloads it bound, up to the limit counted from its first wait in this
 * process. True when it waited (the caller reads its inbox again); a control arriving meanwhile ends the wait.
 */
export async function awaitBoundAttachments(
  harness: Harness,
  context: Context,
  downloads: AttachmentDownloads | undefined,
  attachmentWaits: Map<string, number>,
  member: {
    readonly scope: Scope;
    readonly phone: string;
    gate?: Promise<void>;
    readonly attachmentWaiters: Set<() => void>;
  },
  requestId: string,
  closingSignal: AbortSignal,
): Promise<boolean> {
  let dirty = false;
  let wakeNow: (() => void) | undefined;
  const notify = () => {
    dirty = true;
    const fn = wakeNow;
    wakeNow = undefined;
    fn?.();
  };
  const offDownload = downloads?.onChange(member.scope, member.phone, notify);
  member.attachmentWaiters.add(notify);
  closingSignal.addEventListener("abort", notify);
  try {
    for (let waited = false; ; waited = true) {
      dirty = false;
      const records = await memberRecords(harness, member.phone, context);
      if (!Object.values(records.attachments).some(attachment => attachment.boundTo === requestId && attachment.state === "pending")) return waited;
      const now = Date.now();
      let deadline = attachmentWaits.get(requestId);
      if (deadline === undefined) attachmentWaits.set(requestId, deadline = now + (downloads?.limits ?? ATTACHMENT_LIMITS).waitMs);
      if (now >= deadline || member.gate !== undefined || closingSignal.aborted) return waited;
      if (dirty) continue;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { wakeNow = undefined; resolve(); }, Math.max(0, deadline! - now));
        timer.unref?.();
        wakeNow = () => { clearTimeout(timer); resolve(); };
        if (dirty || member.gate !== undefined || closingSignal.aborted) {
          clearTimeout(timer);
          wakeNow = undefined;
          resolve();
        }
      });
    }
  } finally {
    offDownload?.();
    member.attachmentWaiters.delete(notify);
    closingSignal.removeEventListener("abort", notify);
  }
}

/**
 * The member's text and what the request bound; a ready file that is gone or fails ownership checks is reported as
 * such. When the active model supports image input, up to `MAX_INLINE_IMAGES` ready images inside the member's own
 * `received` directory are read once through a verified non-symlink handle, checked against pre-decode pixel limits
 * under a process-wide concurrency semaphore, and fitted through Pi's `fitImage` into the user message directly,
 * while keeping their local paths in text for tools (`send_image`, scripts).
 */
export async function buildRequestContent(options: {
  layout: Layout;
  model: ModelSelection["model"];
  scope: Scope;
  phone: string;
  records: Readonly<MemberRecords>;
  item: InboxItem;
  signal: AbortSignal;
}): Promise<UserInput> {
  const { layout, model, scope, phone, records, item, signal } = options;
  const bound = Object.values(records.attachments).filter(attachment => attachment.boundTo === item.requestId && attachment.state !== "void")
    .sort((a, b) => a.epoch - b.epoch || a.receivedAt - b.receivedAt);
  const canInlineImages = model.input.includes("image");
  const limits = canInlineImages ? imageLimits(model) : undefined;
  const inlinedImages: ImageContent[] = [];
  const inlinedIds = new Set<string>();
  const deferredIds = new Set<string>();
  const unreadableImages = new Map<string, string>();
  const shown: Attachment[] = [];
  for (const attachment of bound) {
    if (attachment.state !== "ready") { shown.push(attachment); continue; }
    const tryInline = canInlineImages && attachment.kind === "image" && inlinedImages.length < MAX_INLINE_IMAGES;
    if (!tryInline) {
      const check = await verifyOwnAttachment(layout, scope, phone, attachment.path!);
      if (check === "ok") {
        shown.push(attachment);
        if (canInlineImages && attachment.kind === "image") deferredIds.add(attachment.id);
      } else {
        shown.push({ ...attachment, state: "failed" as const, error: check === "missing" ? "文件已被清理" : "附件文件不可用" });
      }
      continue;
    }
    const release = await INLINE_IMAGE_SLOTS.acquire(signal);
    try {
      const loaded = await readOwnAttachmentBytes(layout, scope, phone, attachment.path!, MAX_IMAGE_BYTES);
      if (loaded.kind === "missing") { shown.push({ ...attachment, state: "failed" as const, error: "文件已被清理" }); continue; }
      if (loaded.kind === "untrusted") { shown.push({ ...attachment, state: "failed" as const, error: "附件文件不可用" }); continue; }
      shown.push(attachment);
      if (loaded.kind === "too_large") { unreadableImages.set(attachment.id, "超过图片安全大小上限"); continue; }
      // Pre-decode pixel/dimension check prevents high-resolution decompression bombs from reaching pi-images WASM.
      const inspected = inspectImageBeforeDecode(loaded.bytes);
      if (!inspected.ok) {
        unreadableImages.set(attachment.id, inspected.reason === "dimension_limit" || inspected.reason === "pixel_limit"
          ? "超过图片安全像素上限" : "图片格式不受支持或已损坏");
        continue;
      }
      try {
        const fitted = await fitImage(loaded.bytes, inspected.mimeType, limits!, nodeImages);
        if (fitted.kind === "fitted") {
          inlinedImages.push(fitted.image);
          inlinedIds.add(attachment.id);
        } else {
          unreadableImages.set(attachment.id, "图片无法安全解析");
        }
      } catch {
        // Unreadable/corrupt image is omitted from inline content so it never poisons the transcript; its path stays in text.
        unreadableImages.set(attachment.id, "图片无法安全解析");
      }
    } finally {
      release();
    }
  }
  const text = item.content + attachmentPrompt(shown, { inlined: inlinedIds, deferred: deferredIds, unreadable: unreadableImages });
  if (inlinedImages.length === 0) return text;
  const blocks: (TextContent | ImageContent)[] = [{ type: "text", text }, ...inlinedImages];
  return blocks;
}
