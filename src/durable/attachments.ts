// Inbound attachments of direct chats: registered in arrival order, downloaded in the background, bound to the
// member's next admitted request in its admission commit.
//
// - Registration (DurableService.attach) commits the receipt and a `pending` record in one commit; a registration that
//   arrives behind an admitted /clear boundary is void at once (a /stop leaves it for the next message, as it does an
//   attachment registered before it).
// - Download: `received/<id>.part` in the member's service-owned artifacts directory, renamed
//   to `<id>-<safe name>`, then `ready` is committed only if the record is still `pending`: a late completion never
//   revives a void attachment. Left-overs of an interrupted download are removed before it starts again, so a crash
//   between rename and commit is harmless.
// - No project size limit (a product decision, not a platform guarantee): downloads stream to disk; a member holds at
//   most `memberCount` unconsumed records and at most `concurrency` downloads run at once. Disk errors fail the download.
// - Void: a /stop or /clear voids what its cancelled requests bound, a /clear also the unbound ones received before it,
//   and unbound ones expire after `retentionMs`. Void records keep no path; their files are removed best effort here and
//   otherwise by offline maintenance (non-void paths are protected as run-record references).
// - Held: an attachment of a message recorded as a reply to a push belongs to that reply too (`heldBy`, set once its
//   request ran): no control voids it and its record outlives the request's, until the push releases it.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { AsyncSemaphore } from "../core/async-semaphore.ts";
import { isPathInside } from "../contracts/paths.ts";
import type { DownloadResult } from "../integrations/open-platform/files.ts";
import type { Attachment, MemberRecords, ReplyContext } from "./records.ts";
import { scopeKey, userTmpSegments, type Layout, type Scope } from "../core/layout.ts";

export const ATTACHMENT_LIMITS = {
  memberCount: 10,
  concurrency: 2,
  /** A request waits this long for the downloads it bound before it starts. */
  waitMs: 120_000,
  /** Unbound attachments are void after this. */
  retentionMs: 24 * 3600_000,
};
export type AttachmentLimits = typeof ATTACHMENT_LIMITS;

/** What an attachment event declares. */
export type AttachmentEvent = { fileId: string; kind: Attachment["kind"]; name: string; size?: number; mimeType?: string };

/** The platform's download (src/integrations/open-platform/files.ts downloadFile). */
export type AttachmentSource = (fileId: string, destination: string, options: { signal?: AbortSignal }) => Promise<DownloadResult>;

const KIND_LABEL: Record<Attachment["kind"], string> = { image: "图片", file: "文件", video: "视频" };

export const newAttachmentId = () => randomUUID().replaceAll("-", "").slice(0, 16);

function receivedDir(tempDir: string): string {
  return join(tempDir, "received");
}

/** The user-facing label: `文件「a.pdf」`, or just `图片` when the event had no name. */
export function attachmentLabel(attachment: Pick<Attachment, "kind" | "name">): string {
  return attachment.name && attachment.name !== KIND_LABEL[attachment.kind] ? `${KIND_LABEL[attachment.kind]}「${attachment.name}」` : KIND_LABEL[attachment.kind];
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

/** A file name that is safe on every host: letters, digits, `._-`, at most 80 chars and `maxBytes` UTF-8 bytes, never hidden. */
export function safeFileName(name: string, extension = "", maxBytes = 180): string {
  let base = name.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "_").replace(/_+/g, "_").replace(/^[._]+/, "");
  const ext = /^\.[A-Za-z0-9]{1,10}$/.test(extension) ? extension.toLowerCase() : "";
  if (!base) return `attachment${ext}`;
  if (ext && !base.toLowerCase().endsWith(ext)) base += ext;
  let chars = [...base];
  if (chars.length > 80) chars = chars.slice(chars.length - 80);
  let bytes = 0;
  let start = chars.length;
  while (start > 0) {
    const next = Buffer.byteLength(chars[start - 1]!, "utf8");
    if (bytes + next > maxBytes) break;
    bytes += next;
    start--;
  }
  base = chars.slice(start).join("").replace(/^[._]+/, "");
  return base || `attachment${ext}`;
}

/** Registered for the member's next request: not bound yet, not held by a push and not void. */
export function unconsumed(records: Readonly<MemberRecords>): Attachment[] {
  return Object.values(records.attachments).filter(attachment => attachment.boundTo === undefined && attachment.heldBy === undefined && attachment.state !== "void");
}

/** Where the holders want each attachment they settle: a holder, or undefined to let it go (`settleHeld`). */
export type HeldDecision = (attachments: Readonly<Record<string, Readonly<Attachment>>>) => ReadonlyMap<string, string | undefined>;
/** A settled attachment: its record as it was before (a released one's may be gone; its file stays) and its holder now. */
export type SettledAttachment = { attachment: Attachment; heldBy: string | undefined };

/**
 * In the commit: `decide` sees the member's attachments as they are and says where each one it names belongs. A holder
 * holds it from now on, taking it over from any other (a void one is not held). One let go whose request still has its
 * record is the request's alone again; the others' records go (`expireAttachments` would have dropped them with the
 * request; their files stay for the tmp lifecycle). Returns the named ones that exist.
 */
export function settleHeld(records: MemberRecords, decide: HeldDecision): Map<string, SettledAttachment> {
  const settled = new Map<string, SettledAttachment>();
  for (const [id, holder] of decide(records.attachments)) {
    const attachment = records.attachments[id];
    if (!attachment) continue;
    const before = copy(attachment);
    if (holder !== undefined) { if (attachment.state !== "void") attachment.heldBy = holder; }
    else if (attachment.heldBy !== undefined) {
      if (attachment.boundTo !== undefined && records.requests[attachment.boundTo] !== undefined) delete attachment.heldBy;
      else delete records.attachments[id];
    }
    settled.set(id, { attachment: before, heldBy: records.attachments[id]?.heldBy });
  }
  return settled;
}

/** Arrived before the given point (an inbox item or a control): an older epoch, or the same one and not later. */
export function arrivedBefore(attachment: Pick<Attachment, "epoch" | "receivedAt">, point: { epoch?: number; receivedAt: number }): boolean {
  const epoch = point.epoch ?? 0;
  return attachment.epoch < epoch || (attachment.epoch === epoch && attachment.receivedAt <= point.receivedAt);
}

/** In the admission commit: the request takes every earlier unconsumed attachment. A cancelled request voids them. */
export function bindAttachments(records: MemberRecords, requestId: string, item: { epoch: number; receivedAt: number }, cancelled: boolean, now: number): Attachment[] {
  const bound = unconsumed(records).filter(attachment => arrivedBefore(attachment, item));
  for (const attachment of bound) {
    attachment.boundTo = requestId;
    if (cancelled) voidAttachment(attachment, now);
  }
  return cancelled ? bound.map(copy) : [];
}

/** Returns the attachment as it was (its path is what to remove), or undefined when it was void already. */
function voidAttachment(attachment: Attachment, now: number): Attachment | undefined {
  if (attachment.state === "void") return undefined;
  const before = copy(attachment);
  attachment.state = "void";
  delete attachment.path;
  attachment.at = now;
  return before;
}

/** Void what matches; returns the previous records of the voided ones. */
export function voidWhere(records: MemberRecords, match: (attachment: Attachment) => boolean, now: number): Attachment[] {
  return Object.values(records.attachments).filter(match).flatMap(attachment => voidAttachment(attachment, now) ?? []);
}

/**
 * Maintenance: unbound attachments expire; records bound to a request that is gone (pruned after its retention) are
 * dropped with it, unless a push holds them. Returns the voided attachments.
 */
export function expireAttachments(records: MemberRecords, now: number, retentionMs = ATTACHMENT_LIMITS.retentionMs): Attachment[] {
  for (const [id, attachment] of Object.entries(records.attachments)) {
    if (attachment.boundTo !== undefined && attachment.heldBy === undefined && attachment.state !== "void" && records.requests[attachment.boundTo] === undefined) delete records.attachments[id];
  }
  return voidWhere(records, attachment => attachment.boundTo === undefined && attachment.heldBy === undefined && now - attachment.receivedAt > retentionMs, now);
}

/** The lines the model sees after the member's text. */
export function attachmentPrompt(attachments: readonly Attachment[], options: {
  inlined?: ReadonlySet<string>;
  deferred?: ReadonlySet<string>;
  unreadable?: ReadonlyMap<string, string>;
} = {}): string {
  if (!attachments.length) return "";
  const inlined = options.inlined;
  const deferred = options.deferred;
  const unreadable = options.unreadable;
  const lines = attachments.map(attachment => {
    const label = attachmentLabel(attachment);
    switch (attachment.state) {
      case "ready": {
        const path = attachment.path!.replace(/\\/g, "/");
        const blockedReason = unreadable?.get(attachment.id);
        const suffix = inlined?.has(attachment.id)
          ? `（图片已附在本条消息中，可直接查看；原文件路径：${path}）`
          : deferred?.has(attachment.id)
            ? `（超出单条自动附带上限，可尝试用 read 查看；原文件路径：${path}）`
            : blockedReason !== undefined
              ? `（${blockedReason}，未自动附带，也无法用 read 查看；原文件路径：${path}）`
              : `：${path}`;
        return `- ${label}，${formatBytes(attachment.actualSize ?? 0)}${attachment.mimeType ? `，类型 ${attachment.mimeType}` : ""}${suffix}`;
      }
      case "pending": return `- ${label}：等待下载超时，本次无法使用`;
      case "rejected": return `- ${label}：未接收，${attachment.error ?? "服务未接收"}`;
      case "failed": return `- ${label}：下载失败，${attachment.error ?? "原因未知"}`;
      default: return `- ${label}：已作废`;
    }
  });
  const uncheckedImages = attachments.some(attachment =>
    attachment.state === "ready" && attachment.kind === "image"
    && !inlined?.has(attachment.id) && !deferred?.has(attachment.id) && !unreadable?.has(attachment.id));
  const hint = uncheckedImages ? "\n图片可尝试用 read 工具查看。" : "";
  return `\n\n[用户在这条消息之前发送的附件]\n${lines.join("\n")}${hint}`;
}

/** Remove an attachment's files (`<id>.part`, `<id>-*`) inside the member's own `received` directory; missing is fine. */
export async function removeAttachmentFiles(tempDir: string, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const dir = await ownReceivedDir(tempDir, false);
  if (dir === undefined) return;
  const names = await readdir(dir);
  for (const name of names) {
    if (ids.some(id => name === `${id}.part` || name.startsWith(`${id}-`))) await rm(join(dir, name), { force: true });
  }
}

type AttachmentFileCheck = "ok" | "missing" | "untrusted";
type AttachmentLayout = Pick<Layout, "artifacts">;

export type AttachmentReadBytesResult =
  | { kind: "ok"; bytes: Buffer }
  | { kind: "missing" }
  | { kind: "untrusted" }
  | { kind: "too_large"; size: number };

function samePathString(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Verify `attachmentPath` resides directly inside the member's own `received` directory under `layout.artifacts`
 * (`<data>/state/artifacts/<space>/<member>/received`), refusing symlinks/junctions on every intermediate segment
 * and on the file itself, then open the file with `O_NOFOLLOW` and verify handle identity before running `work`.
 */
async function withVerifiedAttachmentHandle<T>(
  layout: AttachmentLayout,
  scope: Scope,
  phone: string,
  attachmentPath: string,
  onStatus: (status: "missing" | "untrusted") => T,
  work: (handle: FileHandle, size: bigint) => Promise<T>,
): Promise<T> {
  const name = basename(attachmentPath);
  if (!isAbsolute(attachmentPath) || !name || name === "." || name === ".." || /[\\/\0]/.test(name)) return onStatus("untrusted");
  if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(attachmentPath)) return onStatus("untrusted");
  const segments = [...userTmpSegments(scope, phone), "received"];
  const parent = resolve(dirname(attachmentPath));
  const root = resolve(layout.artifacts);
  const logicalMatch = samePathString(parent, join(root, ...segments));
  let rootReal: string | undefined;
  try {
    const rootInfo = await lstat(root);
    if (!rootInfo.isSymbolicLink() && rootInfo.isDirectory()) rootReal = await realpath(root);
    else if (logicalMatch) return onStatus("untrusted");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && logicalMatch) return onStatus("untrusted");
  }
  if (!logicalMatch && !(rootReal !== undefined && samePathString(parent, join(rootReal, ...segments)))) {
    return onStatus("untrusted");
  }
  if (!rootReal) return onStatus("missing");

  let cursor = rootReal;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    let info;
    try { info = await lstat(cursor, { bigint: true }); }
    catch (error) { return onStatus((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "untrusted"); }
    if (info.isSymbolicLink() || !info.isDirectory()) return onStatus("untrusted");
  }
  const dirReal = await realpath(cursor).catch(() => undefined);
  if (!dirReal || !samePathString(dirReal, cursor)) return onStatus("untrusted");

  const target = join(cursor, name);
  let fileInfo;
  try { fileInfo = await lstat(target, { bigint: true }); }
  catch (error) { return onStatus((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "untrusted"); }
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) return onStatus("untrusted");

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try { handle = await open(target, flags); }
  catch (error) { return onStatus((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "untrusted"); }
  try {
    const openedInfo = await handle.stat({ bigint: true });
    const targetReal = await realpath(target).catch(() => undefined);
    if (!openedInfo.isFile() || openedInfo.dev !== fileInfo.dev || openedInfo.ino !== fileInfo.ino
      || !targetReal || !samePathString(targetReal, target)) {
      return onStatus("untrusted");
    }
    return await work(handle, openedInfo.size);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Verify an attachment is a non-symlink regular file under the member's `received` directory. */
export function verifyOwnAttachment(layout: AttachmentLayout, scope: Scope, phone: string, attachmentPath: string): Promise<AttachmentFileCheck> {
  return withVerifiedAttachmentHandle<AttachmentFileCheck>(layout, scope, phone, attachmentPath, status => status, async () => "ok");
}

/**
 * Open and read at most `maxBytes` of a direct-chat attachment under `layout.artifacts`,
 * refusing symlinks/junctions along the member path and reading strictly from the verified handle.
 */
export function readOwnAttachmentBytes(
  layout: AttachmentLayout,
  scope: Scope,
  phone: string,
  attachmentPath: string,
  maxBytes: number,
): Promise<AttachmentReadBytesResult> {
  return withVerifiedAttachmentHandle<AttachmentReadBytesResult>(layout, scope, phone, attachmentPath, kind => ({ kind }),
    async (handle, size) => {
      if (size > BigInt(maxBytes)) return { kind: "too_large", size: Number(size) };
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) return { kind: "too_large", size: total };
        chunks.push(buf.subarray(0, bytesRead));
      }
      return { kind: "ok", bytes: Buffer.concat(chunks, total) };
    });
}

/** The member's `received` directory, refused when it is not a plain directory inside the member's base directory. */
async function ownReceivedDir(tempDir: string, create: boolean): Promise<string | undefined> {
  if (create) await mkdir(tempDir, { recursive: true, mode: 0o700 });
  const dir = receivedDir(tempDir);
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  let info;
  try { info = await lstat(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const root = await realpath(tempDir), actual = await realpath(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || actual === root || !isPathInside(actual, root)) throw new Error("附件接收目录不是成员产物目录下的普通目录");
  return actual;
}

/** What the downloader needs from the service. */
export interface DownloadHost {
  read(space: Scope, phone: string): Promise<Readonly<MemberRecords>>;
  /** One commit on the member's records. */
  update<T>(space: Scope, phone: string, change: (records: MemberRecords) => T): Promise<T>;
  tempDir(space: Scope, phone: string): string;
  notify(reply: ReplyContext, text: string): void;
  report(error: unknown): void;
}

type Active = { controller: AbortController; space: Scope; phone: string };

/** Background downloads of pending attachments; at most `concurrency` at once across the process. */
export class AttachmentDownloads {
  readonly #slots: AsyncSemaphore;
  readonly #active = new Map<string, Active>();
  readonly #work = new Set<Promise<void>>();
  readonly #listeners = new Map<string, Set<() => void>>();

  constructor(private readonly source: AttachmentSource, private readonly host: DownloadHost, private readonly signal: AbortSignal,
    readonly limits: AttachmentLimits = ATTACHMENT_LIMITS) {
    this.#slots = new AsyncSemaphore(limits.concurrency);
  }

  /** Subscribe to download settlement events for one member; returns an unsubscribe callback. */
  onChange(space: Scope, phone: string, listener: () => void): () => void {
    const key = `${scopeKey(space)}\u0000${phone}`;
    let listeners = this.#listeners.get(key);
    if (!listeners) { listeners = new Set(); this.#listeners.set(key, listeners); }
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (listeners!.size === 0) this.#listeners.delete(key);
    };
  }

  /** Start (or keep) the download of a pending attachment. */
  schedule(space: Scope, phone: string, id: string): void {
    if (this.signal.aborted || this.#active.has(id)) return;
    const active: Active = { controller: new AbortController(), space, phone };
    this.#active.set(id, active);
    const work = this.#run(id, active).catch(error => { if (!this.signal.aborted) this.host.report(error); })
      .finally(() => {
        if (this.#active.get(id) === active) this.#active.delete(id);
        this.#notifyChange(space, phone);
      });
    this.#work.add(work);
    void work.finally(() => this.#work.delete(work));
  }

  #notifyChange(space: Scope, phone: string): void {
    const listeners = this.#listeners.get(`${scopeKey(space)}\u0000${phone}`);
    if (!listeners) return;
    for (const listener of [...listeners]) { try { listener(); } catch {} }
  }

  /** A voided attachment: stop its download (the record is already void, so nothing it finishes is kept). */
  cancel(ids: readonly string[]): void {
    for (const id of ids) this.#active.get(id)?.controller.abort(new Error("附件已作废"));
  }

  async idle(): Promise<void> {
    while (this.#work.size) await Promise.allSettled([...this.#work]);
  }

  async #run(id: string, active: Active): Promise<void> {
    const { space, phone } = active;
    const signal = AbortSignal.any([this.signal, active.controller.signal]);
    const release = await this.#slots.acquire(signal).catch(() => undefined);
    if (release === undefined) return;
    try {
      const records = await this.host.read(space, phone);
      const attachment = records.attachments[id];
      if (attachment?.state !== "pending" || signal.aborted) return;
      const tempDir = this.host.tempDir(space, phone);
      const dir = await ownReceivedDir(tempDir, true);
      await removeAttachmentFiles(tempDir, [id]);
      const part = join(dir!, `${id}.part`);
      let result: DownloadResult;
      try {
        result = await this.source(attachment.fileId, part, { signal });
      } catch (error) {
        await rm(part, { force: true }).catch(() => {});
        // Shutdown: stays pending, the next start downloads it again. Void: the record already says so.
        if (signal.aborted) return;
        await this.#fail(active, id, error instanceof Error ? error.message : String(error));
        return;
      }
      const final = join(dir!, `${id}-${safeFileName(result.fileName || attachment.name, result.mimeType)}`);
      try { await rename(part, final); }
      catch (error) {
        await rm(part, { force: true }).catch(() => {});
        await this.#fail(active, id, `保存文件失败（${(error as NodeJS.ErrnoException).code ?? String(error)}）`);
        return;
      }
      const kept = await this.host.update(space, phone, own => {
        const stored = own.attachments[id];
        if (stored?.state !== "pending") return false;
        stored.state = "ready"; stored.path = final; stored.actualSize = result.size; stored.at = Date.now();
        if (result.mimeType) stored.mimeType = result.mimeType;
        return true;
      });
      if (!kept) await rm(final, { force: true });
    } finally { release(); }
  }

  async #fail(active: Active, id: string, error: string): Promise<void> {
    const notice = await this.host.update(active.space, active.phone, own => {
      const stored = own.attachments[id];
      if (stored?.state !== "pending") return undefined;
      stored.state = "failed"; stored.error = error; stored.at = Date.now();
      return stored.boundTo === undefined ? { reply: copy(stored.reply), label: attachmentLabel(stored) } : undefined;
    });
    // A bound attachment is explained in its request's prompt; an unbound one gets a notice now.
    if (notice) this.host.notify(notice.reply, `${notice.label}没有下载成功：${error}。请再发一次。`);
  }
}

/** A plain copy of a record read inside a commit (transaction documents are proxies, which structuredClone refuses). */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
