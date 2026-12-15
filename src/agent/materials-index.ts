// 应用共享资料清单写在 workspace 之外，避免被外部同步覆盖。
// 提示词只提供资料检索入口；概览和正文按需检索，不随扫描结果改变缓存前缀。
import { existsSync } from "node:fs";
import { access, lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, extname, join, resolve } from "node:path";
import { formatSize } from "@earendil-works/pi-coding-agent";
import {
  MATERIALS_INDEX_MAX_DEPTH,
  MATERIALS_INDEX_MAX_FILES,
  MATERIALS_INDEX_TTL,
} from "../core/config.ts";
import { log } from "../core/log.ts";
import { application } from "../core/lifecycle.ts";
import { ReferenceText } from "../core/reference-text.ts";
import { configuredRootlessTasks } from "../core/task-backend.ts";
import { currentParserIdentity, extractDocument } from "./document-extract.ts";
import { hasMaterialsDbSynced, loadExtractionsMap, syncMaterialsIndexDb } from "./materials-db.ts";
import { documentToolchainReady, venvPythonPath } from "./python-toolchain.ts";

/** 与具体群无关的噪声目录；点开头的目录（.git/.venv/.cache）一律跳过。 */
export const ALWAYS_SKIPPED = new Set(["node_modules", "__pycache__", "$RECYCLE.BIN"]);
const PRE_EXTRACT_EXTENSIONS = new Set([".pdf", ".docx", ".pptx", ".xlsx"]);
const PRE_EXTRACT_MAX_BYTES = 32 * 1024 * 1024;
const PRE_EXTRACT_MAX_CHARS = 250_000;

export interface MaterialsIndexSummary {
  /** 索引标识路径（manifest 与 SQLite 检索库位于其同级目录）。 */
  path: string;
  totalFiles: number;
  totalBytes: number;
  generatedAt: number;
  /** 顶层目录概览。 */
  topLevel: { name: string; files: number; bytes: number }[];
  /** 触碰扫描上限或存在不可读条目时为 true。 */
  truncated: boolean;
}

export interface FileEntry {
  path: string;
  size: number;
  mtime: number;
}

interface ScanResult {
  entries: FileEntry[];
  truncated: boolean;
}

// 以 ANYWHERE 开头的规则匹配任意层级，其余规则从资料根目录起按前缀匹配。
const ANYWHERE = "**/";

export const IGNORE_TEMPLATE = [
  "# 共享资料索引的排除规则（首次运行时自动生成；可以手工编辑，也可以在控制台「资料与文档」页修改，注释行会保留）",
  "#",
  "# 每行一条，# 开头为注释，不区分大小写，路径分隔符用 /。例如：",
  "#   归档/2023        排除资料根目录下的 归档/2023/ 及其全部内容",
  "#   **/#recycle      排除任意层级名为 #recycle 的目录或文件",
  "# 除开头的 **/ 外不支持其他通配符。",
  "#",
  "# 影响资料索引和资料搜索，不限制机器人按路径直接读取这些文件。",
  `# 已默认跳过、无需填写：点开头的目录和文件、${[...ALWAYS_SKIPPED].join("、")}、软链接。`,
  "# 修改后下一轮对话自动重建索引。升级时本文件原位保留；数据格式变化需要在新目录全新部署时，它不会被带过去。",
  "",
].join("\n");

/** 首次运行时写入只含注释的模板；已有文件（包括链接或目录）一律不动。 */
async function ensureIgnoreTemplate(ignorePath: string): Promise<void> {
  try {
    await writeFile(ignorePath, IGNORE_TEMPLATE, { encoding: "utf8", flag: "wx" });
  } catch {
    // 已存在是常态；目录缺失或不可写时交给后面的索引校验报告。
  }
}

/**
 * 读取人工维护的排除规则。每行一个 workspace 相对路径（POSIX 分隔符），`#` 开头为注释；
 * 以 ANYWHERE 开头的规则匹配任意层级。同步盘常见的回收站、历史归档目录写在这里，避免上千个
 * 已删除文件顶掉真正的资料。
 */
export async function loadIgnorePrefixes(ignorePath: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(ignorePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => line.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase())
    // 单独的 `**` 没有名称，不能当成排除全部。
    .filter((line) => line !== "**" && line !== "");
}

export function isIgnored(relPath: string, prefixes: string[]): boolean {
  if (prefixes.length === 0) return false;
  const target = relPath.toLowerCase();
  return prefixes.some((prefix) => {
    if (!prefix.startsWith(ANYWHERE)) return target === prefix || target.startsWith(`${prefix}/`);
    const name = prefix.slice(ANYWHERE.length);
    return target === name || target.startsWith(`${name}/`) || target.endsWith(`/${name}`) || target.includes(`/${name}/`);
  });
}

/**
 * 遍历 workspace 收集文件。软链接整体跳过：同步盘里的链接可能指向树外甚至成环，而索引
 * 的用途只是定位共享资料。
  * @internal
 */
export async function scanWorkspace(
  workspaceDir: string,
  ignorePrefixes: string[] = [],
): Promise<ScanResult> {
  const root = resolve(workspaceDir);
  const entries: FileEntry[] = [];
  let truncated = false;

  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    application.signal.throwIfAborted();
    if (entries.length >= MATERIALS_INDEX_MAX_FILES) { truncated = true; return; }
    if (depth > MATERIALS_INDEX_MAX_DEPTH) {
      truncated = true;
      return;
    }
    let children;
    try {
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) { truncated = true; return; }
      children = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      log.warn(`资料索引跳过无法读取的目录: ${dir} (${String(e)})`);
      truncated = true;
      return;
    }
    const pending: Promise<void>[] = [];
    for (const child of children) {
      application.signal.throwIfAborted();
      if (entries.length + pending.length >= MATERIALS_INDEX_MAX_FILES) { truncated = true; break; }
      if (child.isSymbolicLink()) continue;
      if (child.name.startsWith(".") || ALWAYS_SKIPPED.has(child.name)) continue;
      const childRel = rel ? `${rel}/${child.name}` : child.name;
      if (isIgnored(childRel, ignorePrefixes)) continue;
      const childPath = join(dir, child.name);
      if (child.isDirectory()) {
        await Promise.all(pending.splice(0));
        await walk(childPath, childRel, depth + 1);
        continue;
      }
      if (!child.isFile()) continue;
      pending.push((async () => {
        try {
          const info = await lstat(childPath);
          if (!info.isFile() || info.isSymbolicLink()) return;
          entries.push({ path: childRel, size: info.size, mtime: info.mtimeMs });
        } catch (e) {
          log.warn(`资料索引跳过无法统计的文件: ${childPath} (${String(e)})`);
          truncated = true;
        }
      })());
      if (pending.length >= 16) await Promise.all(pending.splice(0));
    }
    await Promise.all(pending);
  };

  await walk(root, "", 1);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, truncated };
}

function summarizeTopLevel(entries: FileEntry[]): MaterialsIndexSummary["topLevel"] {
  const byTop = new Map<string, { files: number; bytes: number }>();
  for (const entry of entries) {
    const slash = entry.path.indexOf("/");
    const name = slash === -1 ? "（根目录）" : `${entry.path.slice(0, slash)}/`;
    const bucket = byTop.get(name) ?? { files: 0, bytes: 0 };
    bucket.files += 1;
    bucket.bytes += entry.size;
    byTop.set(name, bucket);
  }
  return [...byTop]
    .map(([name, bucket]) => ({ name, ...bucket }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function writeIndexFile(indexPath: string, content: string): Promise<void> {
  const temp = `${indexPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, indexPath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function rebuild(options: EnsureOptions): Promise<{ summary: MaterialsIndexSummary; identity: string }> {
  const started = Date.now();
  const builtIdentity = await identity(options);
  const ignorePrefixes = await loadIgnorePrefixes(options.ignorePath);
  const scan = await scanWorkspace(options.workspaceDir, ignorePrefixes);
  const digest = createHash("sha256").update(JSON.stringify(scan)).digest("hex");
  const previous = await readManifest(options);
  const generatedAt = previous?.digest === digest ? previous.summary.generatedAt : Date.now();
  const summary: MaterialsIndexSummary = {
    path: resolve(options.indexPath),
    totalFiles: scan.entries.length,
    totalBytes: scan.entries.reduce((sum, entry) => sum + entry.size, 0),
    generatedAt,
    topLevel: summarizeTopLevel(scan.entries),
    truncated: scan.truncated,
  };
  const manifest: Manifest = {
    version: 1,
    identity: builtIdentity,
    digest,
    summary,
    entries: scan.entries,
    checkedAt: Date.now(),
  };
  await writeIndexFile(options.indexPath + ".manifest.json", JSON.stringify(manifest));
  await syncMaterialsIndexDb(options.workspaceDir, options.indexPath, scan.entries);
  log.info(
    `资料索引已更新 - 文件: ${summary.totalFiles}, 大小: ${formatSize(summary.totalBytes)}, 耗时: ${((Date.now() - started) / 1000).toFixed(2)}秒, 路径: ${summary.path}`,
  );
  return { summary, identity: builtIdentity };
}

export interface EnsureOptions {
  workspaceDir: string;
  indexPath: string;
  ignorePath: string;
}

interface CacheEntry {
  summary: MaterialsIndexSummary;
  checkedAt: number;
  identity: string;
}

interface Manifest extends CacheEntry {
  version: 1;
  digest: string;
  entries?: FileEntry[];
}

/** Structured copy of the same index, with exact bytes/mtime. Older manifests are rebuilt once on demand. */
export async function materialsRecords(options: EnsureOptions) {
  const summary = await ensureMaterialsIndex(options);
  if (!summary) throw new Error("资料索引不可用，请检查资料目录");
  let manifest = await readManifest(options);
  if (!manifest?.entries) {
    await rebuild(options);
    manifest = await readManifest(options);
  }
  if (!manifest?.entries) throw new Error("资料索引刷新中，请稍后重试");
  if (!hasMaterialsDbSynced(options.indexPath, manifest.entries.length)) {
    await syncMaterialsIndexDb(options.workspaceDir, options.indexPath, manifest.entries);
  }
  return {
    entries: manifest.entries,
    summary: manifest.summary,
    stale: Date.now() - manifest.checkedAt >= MATERIALS_INDEX_TTL,
  };
}

async function fileStamp(path: string): Promise<string> {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("索引文件不是普通文件");
    const contentHash = info.size <= 1024n * 1024n
      ? createHash("sha256").update(await readFile(path)).digest("hex")
      : "";
    return JSON.stringify([String(info.size), String(info.mtimeNs), String(info.ctimeNs), String(info.ino), contentHash]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

async function identity(options: EnsureOptions): Promise<string> {
  return JSON.stringify([
    resolve(options.workspaceDir),
    resolve(options.ignorePath),
    await fileStamp(options.ignorePath),
    MATERIALS_INDEX_MAX_FILES,
    MATERIALS_INDEX_MAX_DEPTH,
  ]);
}

async function readManifest(options: EnsureOptions): Promise<Manifest | null> {
  try {
    const value = JSON.parse(await readFile(options.indexPath + ".manifest.json", "utf8")) as Manifest;
    if (
      value.version !== 1 ||
      !/^[a-f0-9]{64}$/.test(value.digest) ||
      !Number.isFinite(value.summary?.generatedAt) ||
      !Array.isArray(value.summary.topLevel) ||
      value.identity !== await identity(options) ||
      value.summary.path !== resolve(options.indexPath) ||
      !Number.isFinite(value.checkedAt) ||
      value.checkedAt > Date.now()
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

const cache = new Map<string, CacheEntry>();
const building = new Map<string, Promise<MaterialsIndexSummary | null>>();
const retryAt = new Map<string, number>();
const preExtracting = new Map<string, Promise<void>>();

/** The index as last built or checked in this process, without scanning; undefined before the first use. */
export function indexedSummary(indexPath: string): MaterialsIndexSummary | undefined {
  return cache.get(resolve(indexPath))?.summary;
}

function rememberSummary(key: string, entry: CacheEntry): void {
  cache.delete(key);
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  cache.set(key, entry);
}

async function preExtractToolchainAvailable(venvDir: string): Promise<boolean> {
  if (configuredRootlessTasks() !== undefined) return true;
  if (!existsSync(venvPythonPath(venvDir))) return false;
  return documentToolchainReady(venvDir, application.signal);
}

function scheduleBackgroundPreExtract(options: EnsureOptions, venvDir: string): void {
  const key = resolve(options.indexPath);
  if (preExtracting.has(key) || application.signal.aborted) return;

  const job = application.track((async () => {
    try {
      if (!await preExtractToolchainAvailable(venvDir)) return;
      const manifest = await readManifest(options);
      if (!manifest?.entries?.length || application.signal.aborted) return;

      const parserId = await currentParserIdentity();
      const existing = loadExtractionsMap(options.indexPath);
      const candidates: FileEntry[] = [];
      let checked = 0;
      for (const entry of manifest.entries) {
        if (application.signal.aborted) return;
        if (checked > 0 && checked % 64 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
        checked++;
        const ext = extname(entry.path).toLowerCase();
        if (!PRE_EXTRACT_EXTENSIONS.has(ext) || entry.size <= 0 || entry.size > PRE_EXTRACT_MAX_BYTES) {
          continue;
        }
        const rec = existing.get(entry.path);
        if (
          rec &&
          rec.size === entry.size &&
          rec.mtimeMs === entry.mtime &&
          rec.maxChars === PRE_EXTRACT_MAX_CHARS &&
          rec.parserId === parserId
        ) {
          const present = await access(rec.textPath).then(() => true, () => false);
          if (present) continue;
        }
        candidates.push(entry);
      }
      candidates.sort((a, b) => b.mtime - a.mtime);

      if (candidates.length === 0) return;

      const scratchTmp = join(dirname(resolve(options.indexPath)), ".preextract-tmp");
      await mkdir(scratchTmp, { recursive: true, mode: 0o700 });
      try {
        for (const entry of candidates) {
          if (application.signal.aborted) break;
          try {
            await extractDocument(
              {
                workspaceDir: options.workspaceDir,
                tempDir: scratchTmp,
                indexPath: options.indexPath,
                venvDir,
              },
              join(options.workspaceDir, entry.path),
              PRE_EXTRACT_MAX_CHARS,
              application.signal,
            );
          } catch {
            if (application.signal.aborted) break;
          }
        }
      } finally {
        const backend = configuredRootlessTasks();
        if (backend) {
          // Under rootless isolation, tasks in `.isolated-work` belong to RootlessTasks receipts; sweep them and only
          // remove empty directories so an unswept or deferred receipt's work tree is never deleted out from under it.
          await backend.sweep(scratchTmp, Infinity, new ReferenceText(() => "", "/")).catch(() => {});
          await rmdir(join(scratchTmp, ".isolated-work")).catch(() => {});
          await rmdir(scratchTmp).catch(() => {});
        } else {
          await rm(scratchTmp, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {
      // Background pre-extraction is strictly opportunistic; never surface errors to callers.
    }
  })()).finally(() => {
    if (preExtracting.get(key) === job) preExtracting.delete(key);
  });

  preExtracting.set(key, job);
}

/**
 * The index as the running service keeps it: the index directory, and the default workspace (`createWorkspace`), are made
 * on demand. An external workspace must exist already; the index reports what it could not read.
 * When `preExtract` is provided and the Python toolchain is ready, schedules a non-blocking 1-concurrency background pass
 * over unindexed binary documents (`<= 32 MiB`).
 */
export async function refreshMaterialsIndex(
  options: EnsureOptions,
  createWorkspace: boolean,
  preExtract?: { venvDir: string },
): Promise<MaterialsIndexSummary | null> {
  await Promise.all(
    [...(createWorkspace ? [options.workspaceDir] : []), dirname(options.indexPath)].map(dir =>
      mkdir(dir, { recursive: true }),
    ),
  ).catch(() => {});
  const summary = await ensureMaterialsIndex(options);
  if (summary && preExtract?.venvDir) {
    scheduleBackgroundPreExtract(options, preExtract.venvDir);
  }
  return summary;
}

/**
 * 返回可用的索引摘要，没有则重建。
 *
 * 无缓存时等待扫描；TTL 到期后返回旧摘要并在后台刷新。同一路径的所有扫描共用
 * building，缓存被淘汰后也不会与尚未完成的刷新重复写文件。
  * @internal
 */
export async function ensureMaterialsIndex(
  options: EnsureOptions,
  now = Date.now(),
): Promise<MaterialsIndexSummary | null> {
  const key = resolve(options.indexPath);
  await ensureIgnoreTemplate(options.ignorePath);
  let cached = cache.get(key);
  let stamp: string;
  try {
    stamp = await identity(options);
    if (cached && cached.identity !== stamp) {
      cache.delete(key);
      cached = undefined;
    }
  } catch (error) {
    if (Date.now() >= (retryAt.get(key) ?? 0)) {
      log.warn(`资料索引校验失败，本次退回目录遍历 - ${String(error)}`);
    }
    retryAt.set(key, Date.now() + 30000);
    if (retryAt.size > 128) retryAt.delete(retryAt.keys().next().value!);
    return null;
  }
  if (cached) rememberSummary(key, cached);
  if (cached && now - cached.checkedAt < MATERIALS_INDEX_TTL) return cached.summary;

  const inFlight = building.get(key);
  if (inFlight) return cached?.summary ?? inFlight;
  if (Date.now() < (retryAt.get(key) ?? 0)) return cached?.summary ?? null;

  const build = application.track((async () => {
    const persisted = cached ? null : await readManifest(options);
    if (persisted && now - persisted.checkedAt < MATERIALS_INDEX_TTL) {
      if (persisted.entries && !hasMaterialsDbSynced(options.indexPath, persisted.entries.length)) {
        await syncMaterialsIndexDb(options.workspaceDir, options.indexPath, persisted.entries);
      }
      rememberSummary(key, persisted);
      return persisted.summary;
    }
    const { summary, identity: builtIdentity } = await rebuild(options);
    rememberSummary(key, { summary, checkedAt: Date.now(), identity: builtIdentity });
    retryAt.delete(key);
    return summary;
  })())
    .catch((e) => {
      // 索引是加速手段，不是必需品：失败时退回让模型自己 find，不能阻断会话创建。
      log.error(`资料索引生成失败，本次会话退回目录遍历 - ${String(e)}`);
      retryAt.set(key, Date.now() + 30000);
      if (retryAt.size > 128) retryAt.delete(retryAt.keys().next().value!);
      return null;
    })
    .finally(() => {
      building.delete(key);
    });
  building.set(key, build);
  return cached?.summary ?? build;
}
