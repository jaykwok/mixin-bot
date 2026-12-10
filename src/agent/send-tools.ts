// 发送工具：send_image / send_file。
// agent 给 source（URL、共享资料 workspace 或当前用户 tmp 内路径），工具负责读取 + 上传 + 发送到当前请求的回复目标。
//
// 远程来源先限量下载到当前用户 tmp；超限本地文件由配置的外链后端分发，未配置则报大小限制。
import { randomUUID } from "node:crypto";
import { open, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { formatSize } from "@earendil-works/pi-coding-agent";
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Member, MemberCall, MemberToolSpec } from "../durable/tools.ts";
import {
  ATTACHMENT_HTTP_TIMEOUT,
  NATIVE_FILE_MAX_BYTES,
} from "../core/config.ts";
import { relayFile, relayNote, relayReference, type RelayConfig } from "../integrations/relay.ts";
import { imageInfo, type ImageInfo } from "../integrations/open-platform/image.ts";
import type { LinkNote } from "../durable/records.ts";
import type { RelayIndex } from "../integrations/relay-index.ts";
import { isPathInside } from "../contracts/paths.ts";
import { realToolPath } from "./tool-path.ts";
import { fileDigest } from "./deliverables.ts";
import { AsyncSemaphore } from "../core/async-semaphore.ts";
import { application } from "../core/lifecycle.ts";
import { runtimeSetting } from "../core/runtime-config.ts";
import { RUNTIME_DEFAULTS } from "../core/runtime-schema.ts";
import { assertTaskPathAllowed } from "../core/task-backend.ts";
import { downloadPublicBytes, DownloadTooLarge } from "../core/public-download.ts";

const attachmentSlots = new AsyncSemaphore(Number(runtimeSetting("BOT_ATTACHMENT_CONCURRENCY") ?? RUNTIME_DEFAULTS.BOT_ATTACHMENT_CONCURRENCY));

/** Upload and send under the process-wide attachment concurrency limit. */
async function withSlot<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const budget = AbortSignal.any([application.signal, ...(signal ? [signal] : [])]);
  const release = await attachmentSlots.acquire(budget);
  try { return await run(budget); } finally { release(); }
}

/** A remote source becomes an exclusive file in the member tmp; the caller removes it. */
async function localCopy(source: ResolvedSource, tempDir: string, name: string, signal?: AbortSignal): Promise<{ path: string; size: number; temporary: boolean }> {
  if (source.kind === "local") return { path: source.path, size: source.size, temporary: false };
  const data = await readBytes(source, signal);
  const path = join(tempDir, stagedFilename(name));
  await writeFile(path, data, { flag: "wx" });
  return { path, size: data.length, temporary: true };
}

/**
 * 定位来源但不读取内容。本地路径在这里就做完 canonical path/符号链接边界校验并拿到
 * 大小，让「多大」和「能不能碰」两个判断都发生在读取之前——外链那条路要靠这个大小来
 * 决定走哪边，也靠它避免把一个 2GB 文件先读进内存才发现放不下。
 */
export type ResolvedSource =
  | { kind: "remote"; url: string }
  | { kind: "local"; path: string; size: number };

export async function resolveSource(
  source: string,
  workspaceDir: string,
  tempDir: string,
  signal?: AbortSignal,
  extraRoots: readonly string[] = [],
): Promise<ResolvedSource> {
  signal?.throwIfAborted();
  if (/^https?:\/\//i.test(source)) return { kind: "remote", url: source };

  const baseRoots = await Promise.all([
    realpath(resolve(workspaceDir)),
    realpath(resolve(tempDir)),
  ]);
  const optionalRoots = (
    await Promise.all(extraRoots.map((root) => realpath(resolve(root)).catch(() => null)))
  ).filter((root): root is string => root !== null);
  const roots = [...baseRoots, ...optionalRoots];
  const path = await realToolPath(source, baseRoots[0]!);
  await assertTaskPathAllowed(path);
  if (!roots.some((root) => isPathInside(path, root))) {
    throw new Error("只能发送共享资料 workspace 或当前调用用户 tmp 目录内的文件");
  }
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`不是普通文件: ${source}`);
  return { kind: "local", path, size: info.size };
}

/**
 * 超限报错。这条消息会经模型转述进群里，未配置外链后端时它就是用户能得到的全部解释，
 * 所以给人看的单位和实际大小都要带上——原始字节数对着群成员没有意义。
 */
function oversizeError(kind: string, size: number): Error {
  return new Error(
    `${kind}（${formatSize(size)}）超过单条附件上限 ${formatSize(NATIVE_FILE_MAX_BYTES)}`
  );
}

/** Redirects followed, each hop checked and pinned like the first request. */
const REMOTE_REDIRECTS = 5;

/**
 * 下载远程内容。地址是成员或模型给的：两种模式都只连公网地址（DNS 全部结果校验后固定连接），
 * 不会替人去取内网、回环或云元数据地址上的内容；边收边卡上限，避免声明的 content-length 说谎。
 */
async function fetchRemoteBytes(
  url: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const budget = AbortSignal.any([AbortSignal.timeout(ATTACHMENT_HTTP_TIMEOUT), ...(signal ? [signal] : [])]);
  try {
    return await downloadPublicBytes(url, NATIVE_FILE_MAX_BYTES, budget, REMOTE_REDIRECTS);
  } catch (error) {
    if (error instanceof DownloadTooLarge) throw oversizeError("远程文件", error.size);
    throw error;
  }
}

/** 读进内存供 IM 直传；只在确认不超过单条附件上限后调用。 */
export async function readBytes(
  resolved: ResolvedSource,
  signal?: AbortSignal
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (resolved.kind === "remote") {
    return fetchRemoteBytes(resolved.url, signal);
  }
  if (resolved.size > NATIVE_FILE_MAX_BYTES) {
    throw oversizeError("本地文件", resolved.size);
  }
  const handle = await open(resolved.path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("来源不再是普通文件");
    if (info.size > NATIVE_FILE_MAX_BYTES) throw oversizeError("本地文件", info.size);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      signal?.throwIfAborted();
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, NATIVE_FILE_MAX_BYTES + 1 - total));
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > NATIVE_FILE_MAX_BYTES) throw oversizeError("本地文件", total);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    signal?.throwIfAborted();
    return Buffer.concat(chunks, total);
  } finally { await handle.close(); }
}

function filenameFromSource(source: string): string {
  const clean = source.split("?")[0];
  let name = clean.split(/[\\/]/).pop() || "file";
  try {
    name = decodeURIComponent(name);
  } catch {
    // 非法 URL 编码保持原样，后续统一清洗。
  }
  return sanitizeFilename(name);
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "", used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

/** Cap a filename to `maxBytes` UTF-8 bytes without splitting surrogate pairs, preserving its extension when possible. */
export function truncateUtf8Filename(filename: string, maxBytes = 200): string {
  if (Buffer.byteLength(filename, "utf8") <= maxBytes) return filename;
  const rawExt = extname(filename);
  const ext = rawExt.length > 0 && rawExt.length < filename.length ? rawExt : "";
  const extBytes = Buffer.byteLength(ext, "utf8");
  if (ext && extBytes < maxBytes) {
    const stem = truncateUtf8Bytes(filename.slice(0, -ext.length), maxBytes - extBytes).replace(/[. ]+$/g, "");
    if (stem) return stem + ext;
  }
  return truncateUtf8Bytes(filename, maxBytes).replace(/[. ]+$/g, "");
}

/** Short exclusive staged filename keeping at most a bounded UTF-8 extension so long display names avoid ENAMETOOLONG. */
export function stagedFilename(name: string): string {
  const rawExt = extname(sanitizeFilename(name));
  const ext = rawExt.length > 1 ? truncateUtf8Bytes(rawExt, 32).replace(/[. ]+$/g, "") : "";
  return `${randomUUID()}${ext.length > 1 ? ext : ""}`;
}

function sanitizeFilename(filename: string): string {
  const clean = truncateUtf8Filename(
    filename
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
      .replace(/[. ]+$/g, "")
      .trim(),
    200,
  );
  return clean || "file";
}

/**
 * 外链附注：由运行时原样保存在请求记录里，最终回复之后作为单独一条文本发送，避免模型复述 URL 引入错误。
 * 发送失败时自动重试，直到交付时限。
  * @internal
 */
export interface OutboundNotes {
  add(note: LinkNote): Promise<void>;
}

/** 发送没有得到确认。uncertain：平台可能已经收到，不能自动重发。 */
export class SendNotConfirmed extends Error {
  constructor(message: string, readonly uncertain: boolean) {
    super(message);
    this.name = "SendNotConfirmed";
  }
}

/** 当前请求的回复目标。dispatched 在不可撤回的发送调用之前调用。失败抛 SendNotConfirmed 或上传错误。 */
export interface SendChannel {
  file(file: { path: string; name: string; size: number }, signal: AbortSignal | undefined, dispatched: () => void): Promise<void>;
  image(image: { path: string; name: string; size: number } & ImageInfo, signal: AbortSignal | undefined, dispatched: () => void): Promise<void>;
}

export interface SendToolsOptions {
  channel: SendChannel;
  workspaceDir: string;
  tempDir: string;
  /** Additional canonicalized read-only local roots (such as `artifactsDir`) allowed for sending. */
  extraRoots?: readonly string[];
  /** 缺省或 null 表示未配置外链后端，超限文件按原样报错。 */
  relay?: RelayConfig | null;
  /** 覆盖默认的进程级外链去重索引。 */
  relayIndex?: RelayIndex;
  /** 外链地址交给运行时持久化并并入最终交付。 */
  notes: OutboundNotes;
  fileDelivery?: (source: ResolvedSource, name: string, signal: AbortSignal | undefined, send: (source: ResolvedSource, beforeSend: () => void) => Promise<FileTransfer>) => Promise<FileTransfer>;
  /**
   * The snapshot of a deliverable the running request registered, by the name send_file was given: its best version.
   * Rejects with the registered names when the name matches none. Absent where nothing is registered (no closeout).
   */
  deliverable?: (name: string) => Promise<{ path: string; name: string }>;
  /**
   * 1-step check + send: registers `status: "checked"` with the supplied review notes (enforcing `UNRENDERED` and
   * structural completeness before sending) and returns the snapshot to send.
   */
  registerChecked?: (input: { source?: string; deliverable?: string; checked: string[]; unchecked: string[]; issues: string[] }) => Promise<{ path: string; name: string }>;
}

export type FileTransfer = { mode: "direct"; alreadySent?: boolean } |
  { mode: "relay"; url: string; note: string; attachment: LinkNote; size: number };

/** One transport for model calls and server-side closeout. The callback marks the irreversible send boundary. */
export async function transferFile(source: ResolvedSource, name: string, options: Pick<SendToolsOptions, "channel" | "relay" | "relayIndex" | "tempDir">,
  signal?: AbortSignal, beforeSend: () => void = () => {}): Promise<FileTransfer> {
  signal?.throwIfAborted();
  if (options.relay && source.kind === "local" && source.size > NATIVE_FILE_MAX_BYTES) {
    const url = await relayFile({ config: options.relay, localPath: source.path, size: source.size, filename: name, signal, index: options.relayIndex, tempDir: options.tempDir });
    const note = relayNote(name, source.size, url);
    return { mode: "relay", url, note, size: source.size, attachment: { original: note, reference: relayReference(options.relay, url, name, source.size) } };
  }
  if (source.kind === "local" && source.size > NATIVE_FILE_MAX_BYTES) throw oversizeError("本地文件", source.size);
  const local = await localCopy(source, options.tempDir, name, signal);
  try {
    await withSlot(signal, budget => options.channel.file({ path: local.path, name, size: local.size }, budget, beforeSend));
    return { mode: "direct" };
  } finally { if (local.temporary) await unlink(local.path).catch(() => {}); }
}

// 消息发出就无法撤回：只允许模型逐条直接调用，脚本（codemode 经 executeTool 的调用）拿不到这两个工具。
const SEND_CALLERS = ["model"] as const;

const reviewItems = (description: string) => opt(arr(str({ maxLength: 300 }), { maxItems: 10, description }));

const imageParams = obj({
  source: str({ description: "图片来源：http(s) URL、共享资料 workspace 或当前用户 tmp 内的路径" }),
  width: opt(num({ description: "宽度（像素，可选；默认从图片读取）" })),
  height: opt(num({ description: "高度（像素，可选；默认从图片读取）" })),
}, { open: true });
const fileParams = obj({
  source: opt(str({ description: "文件来源：http(s) URL、共享资料 workspace 或当前用户 tmp 内的路径。与 deliverable 二选一" })),
  deliverable: opt(str({ description: "已登记交付物或自动保存草稿的名称（slot）：发送当前最佳版本；配合 checked 可一步完成 checked 登记并发送。与 source 二选一" })),
  filename: opt(str({ description: "文件名（可选，默认用原文件名）" })),
  checked: reviewItems("一步核对并发送时填写已检查项（自动登记为 checked 后立即发送）"),
  unchecked: reviewItems("一步核对并发送时填写未检查项（可选）"),
  issues: reviewItems("一步核对并发送时填写已知问题（可选）"),
}, { open: true });

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function trimOptString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
function normalizeReviewList(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item.trim() : item));
  }
  return value;
}
function cleanArgs(base: Record<string, unknown>, updates: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

/** What one call sends with: everything but the relay, which is fixed per registry. */
export type SendContext = Omit<SendToolsOptions, "relay">;

/**
 * send_image and send_file. `relay` shapes send_file's description and carries large files; `context` gives the calling
 * member's reply target, places and link notes.
 */
export function sendTools(relay: RelayConfig | null | undefined, context: (member: Member, call: MemberCall) => SendContext | Promise<SendContext>): MemberToolSpec[] {
  const sendImageTool: MemberToolSpec<typeof imageParams> = {
    name: "send_image",
    description:
      "向当前会话（提问所在的群或单聊）发送一张图片（PNG、JPEG、GIF、WebP、BMP），在聊天里直接显示；发送图片默认用本工具，包括资料库里的图片原件。source 为 http(s) URL、共享资料 workspace 或当前调用用户 tmp 内的路径。",
    callers: SEND_CALLERS,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    parameters: imageParams,
    prepareArguments(args) {
      if (!isPlainRecord(args)) return args as never;
      return {
        ...args,
        ...(typeof args.source === "string" ? { source: args.source.trim() } : {}),
      } as never;
    },
    async run(params, member, call) {
      const { signal } = call;
      const options = await context(member, call);
      if (
        (params.width !== undefined && (!Number.isInteger(params.width) || params.width <= 0)) ||
        (params.height !== undefined && (!Number.isInteger(params.height) || params.height <= 0))
      ) {
        throw new Error("图片 width/height 必须是正整数");
      }
      // 图片不走外链：群聊里图片的价值在于内联显示，换成一条链接就没有意义了，
      // 而且超过原生文件上限（NATIVE_FILE_MAX_BYTES）的图基本都是本该当文件发的东西。
      const resolved = await resolveSource(params.source, options.workspaceDir, options.tempDir, signal, options.extraRoots);
      if (resolved.kind === "local" && resolved.size > NATIVE_FILE_MAX_BYTES) throw oversizeError("本地图片", resolved.size);
      const name = filenameFromSource(params.source);
      let width = 0, height = 0;
      const send = async (source: ResolvedSource, beforeSend: () => void): Promise<FileTransfer> => {
        const local = await localCopy(source, options.tempDir, name, signal);
        try {
          const info = await imageInfo(local.path);
          if (!info) throw new Error(`无法识别图片格式或尺寸（支持 PNG、JPEG、GIF、WebP、BMP）: ${params.source}`);
          width = params.width ?? info.width; height = params.height ?? info.height;
          await withSlot(signal, budget => options.channel.image({ path: local.path, name, size: local.size, ...info, width, height }, budget, beforeSend));
          return { mode: "direct" };
        } finally { if (local.temporary) await unlink(local.path).catch(() => {}); }
      };
      // In the run record like a file, so the closeout's reminder and fallback know it went out.
      const result = options.fileDelivery ? await options.fileDelivery(resolved, name, signal, send) : await send(resolved, () => {});
      if (result.mode === "direct" && result.alreadySent) return { output: [{ type: "text", text: `该图片已发送，无需重复发送: ${name}` }], details: { source: params.source } };
      return {
        output: [{ type: "text", text: `已发送图片 (${width}×${height})` }],
        details: { source: params.source, width, height },
      };
    },
  };

  const relayNote = relay
    ? ` 超过 ${formatSize(NATIVE_FILE_MAX_BYTES)} 的本地文件会上传外部存储，下载链接由系统保存并附在本轮回复末尾；工具生成链接不代表平台已确认送达。`
    : "";

  const sendFileTool: MemberToolSpec<typeof fileParams> = {
    name: "send_file",
    description:
      "向当前会话（提问所在的群或单聊）发送一个文件。登记过的交付物（或自动保存的草稿）用 deliverable 填登记名称，传入 checked 可直接一步登记 checked 并发送；其他文件用 source 填 http(s) URL、共享资料 workspace 或当前调用用户 tmp 内的路径。" +
      "图片默认用 send_image 在聊天里显示，用户明确要文件形式时才用本工具发图片。" +
      relayNote,
    callers: SEND_CALLERS,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    parameters: fileParams,
    prepareArguments(args) {
      if (!isPlainRecord(args)) return args as never;
      return cleanArgs(args, {
        ...(args.source === undefined ? {} : { source: trimOptString(args.source) }),
        ...(args.deliverable === undefined ? {} : { deliverable: trimOptString(args.deliverable) }),
        ...(args.filename === undefined ? {} : { filename: trimOptString(args.filename) }),
        ...(args.checked === undefined ? {} : { checked: normalizeReviewList(args.checked) }),
        ...(args.unchecked === undefined ? {} : { unchecked: normalizeReviewList(args.unchecked) }),
        ...(args.issues === undefined ? {} : { issues: normalizeReviewList(args.issues) }),
      }) as never;
    },
    async run(params, member, call) {
      const { signal } = call;
      const options = { ...await context(member, call), relay };
      const named = params.deliverable?.trim(), given = params.source?.trim();
      const one = "source 和 deliverable 填其中一个：登记过的交付物填 deliverable（登记名称），其他文件填 source（路径或 URL）";
      if (!named && !given) throw new Error(one);
      if (named && !options.deliverable && !options.registerChecked) throw new Error("当前没有登记交付物的功能，请用 source 填文件路径");

      const hasReview = params.checked !== undefined || params.unchecked !== undefined || params.issues !== undefined;
      let registered: { path: string; name: string } | undefined;
      if (hasReview && options.registerChecked) {
        registered = await options.registerChecked({
          ...(given ? { source: given } : {}),
          ...(named ? { deliverable: named } : {}),
          checked: params.checked ?? [],
          unchecked: params.unchecked ?? [],
          issues: params.issues ?? [],
        });
      } else {
        registered = named ? await options.deliverable!(named) : undefined;
        // Both filled in: fine when source refers to the same registered content (models tend to fill every
        // parameter); two different files are not guessed between, even when they share a basename.
        if (registered && given) {
          let same = false;
          try {
            const candidate = await resolveSource(given, options.workspaceDir, options.tempDir, signal, options.extraRoots);
            if (candidate.kind === "local" && candidate.size === (await stat(registered.path)).size) {
              const [candidateDigest, registeredDigest] = await Promise.all([
                fileDigest(candidate.path, signal),
                fileDigest(registered.path, signal),
              ]);
              same = candidateDigest === registeredDigest;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              same = await options.deliverable!(given).then(found => found.path === registered!.path, () => false);
            }
          }
          if (!same) throw new Error(one);
        }
      }
      const origin = registered?.path ?? given!;
      const resolved = await resolveSource(origin, options.workspaceDir, options.tempDir, signal, options.extraRoots);
      const name = sanitizeFilename(params.filename ?? registered?.name ?? filenameFromSource(origin));

      const send = (source: ResolvedSource, beforeSend: () => void) => transferFile(source, name, options, signal, beforeSend);
      const result = options.fileDelivery ? await options.fileDelivery(resolved, name, signal, send) : await send(resolved, () => {});
      if (result.mode === "relay") {
        await options.notes.add(result.attachment);
        return {
          output: [
            {
              type: "text",
              // 明确告诉模型别再贴一遍：链接会由代码原样附在回复末尾，模型复述一遍只会
              // 让同一条消息里出现两个 URL。
              text:
                `文件超过 ${formatSize(NATIVE_FILE_MAX_BYTES)}，已改为链接分发，下载链接会由系统自动附在你本轮回复的末尾。` +
                `请说明文件链接已生成，不要声称已送达或重复粘贴链接地址。`,
            },
          ],
          details: { name, url: result.url, size: result.size, mode: "relay" },
        };
      }

      return { output: [{ type: "text", text: `${result.alreadySent ? "该版本已发送，无需重复发送" : "已发送文件"}: ${name}` }], details: { name } };
    },
  };

  return [sendImageTool, sendFileTool];
}
