import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { arr, bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { MemberToolSpec } from "../durable/tools.ts";
import { materialsRecords, loadIgnorePrefixes, isIgnored } from "./materials-index.ts";
import { createDocumentTextLookup, extractDocument, type DocumentOptions } from "./document-extract.ts";
import {
  type ContentIndexItem, indexContentsInDb, loadIndexedSourceStamps, PLAIN_TEXT_EXTENSIONS, rankMaterialsFind, rankMaterialsGrep,
} from "./materials-db.ts";
import { venvPythonPath } from "./python-toolchain.ts";
import { structuredResult } from "./structured-result.ts";
import { isPathInside } from "../contracts/paths.ts";
import { assertTaskPathAllowed, configuredRootlessTasks } from "../core/task-backend.ts";
import { commandScope } from "../core/process.ts";
import { log } from "../core/log.ts";

const plain = PLAIN_TEXT_EXTENSIONS;
const binary = new Set([".docx", ".pptx", ".xlsx", ".pdf"]);
const INLINE_EXTRACT_MAX_FILES = 3;
const INLINE_EXTRACT_MAX_BYTES = 32 * 1024 * 1024;
const INLINE_EXTRACT_MAX_CHARS = 250_000;
const EXTRACTED_UNIT_RE = /^##\s+(页\s+\d+|幻灯片\s+\d+|Sheet:\s*.+|表格（段落位置\s+\d+）)\s*$/;

const keywords = arr(str({ minLength: 1, maxLength: 100 }), { minItems: 1, maxItems: 10 });
const mode = oneOf(["any", "all"]);
const findParams = obj({
  keywords: opt(keywords),
  mode: opt(mode),
  limit: opt(int({ minimum: 1, maximum: 200, default: 50 })),
}, { open: true });
const grepParams = obj({
  keywords,
  mode: opt(mode),
  paths: opt(arr(str({ maxLength: 1000 }), { maxItems: 200 })),
  limit: opt(int({ minimum: 1, maximum: 50, default: 20 })),
}, { open: true });

const findOutput = obj({
  files: arr(obj({
    path: str(),
    size: int({ minimum: 0 }),
    mtime: num({ minimum: 0 }),
  })),
  totalMatched: int({ minimum: 0 }),
  generatedAt: num({ minimum: 0 }),
  stale: bool(),
  truncated: bool(),
});

const grepOutput = obj({
  hits: arr(obj({
    path: str(),
    line: int({ minimum: 1 }),
    unit: opt(str()),
    snippet: str(),
    extracted: bool(),
    truncated: bool(),
  })),
  notIndexed: arr(obj({
    path: str(),
    reason: str(),
  })),
  notIndexedCount: int({ minimum: 0 }),
  unsupported: int({ minimum: 0 }),
  unmatchedPaths: opt(arr(str())),
  scanned: int({ minimum: 0 }),
  unscanned: int({ minimum: 0 }),
  incomplete: bool(),
  stale: bool(),
  generatedAt: num({ minimum: 0 }),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asInt(value: unknown): unknown {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\s*-?\d+\s*$/.test(value)) return Number(value.trim());
  return value;
}

function tryJsonArray(value: string): unknown[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function normalizeStringArray(value: unknown): unknown {
  if (typeof value === "string") {
    const json = tryJsonArray(value);
    if (json) return json.map(item => (typeof item === "string" ? item.trim() : item));
    return [value.trim()];
  }
  if (Array.isArray(value)) {
    return value.map(item => (typeof item === "string" ? item.trim() : item));
  }
  return value;
}

function matches(value: string, terms: string[], matchMode = "any") {
  const text = value.toLocaleLowerCase();
  const hits = terms.map(term => text.includes(term.toLocaleLowerCase()));
  return matchMode === "all" ? hits.every(Boolean) : hits.some(Boolean);
}

function scoreLineMatch(line: string, lowerTerms: readonly string[]): { matchedKw: number; occurrences: number } {
  const text = line.toLocaleLowerCase();
  let matchedKw = 0;
  let occurrences = 0;
  for (const term of lowerTerms) {
    let idx = text.indexOf(term);
    if (idx === -1) continue;
    matchedKw++;
    let count = 0;
    while (idx !== -1 && count < 5) {
      count++;
      idx = text.indexOf(term, idx + term.length);
    }
    occurrences += count;
  }
  return { matchedKw, occurrences };
}

const safeName = (name: string) =>
  !name.split(/[\\/]/).some(x => x === ".." || x.startsWith(".") || ["node_modules", "__pycache__", "$recycle.bin"].includes(x.toLowerCase()));

function searchTiming(started: number, files: number, hits: number) {
  const elapsed = performance.now() - started;
  const scope = commandScope.getStore();
  if (scope) {
    void Promise.resolve()
      .then(scope.describe)
      .then(label => log.info(`检索耗时 - ${label}, 工具: ${scope.tool}#${scope.toolTask}, 文件: ${files}, 命中: ${hits}, 总: ${(elapsed / 1000).toFixed(2)}秒`))
      .catch(() => {});
  }
}

async function boundedText(path: string, signal: AbortSignal): Promise<string> {
  const file = await open(path, "r");
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    if (!(await file.stat()).isFile()) throw new Error("不是普通文本文件");
    for (;;) {
      signal.throwIfAborted();
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await file.read(chunk);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > 8 * 1024 * 1024) throw new Error("文本超过读取上限");
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await file.close();
  }
}

/**
 * The document a path in `paths` stands for. document_extract returns the text it extracted (`<index>/parsed/<key>/text.txt`),
 * and the model has passed that path here to search "in this document": the cache records the document it came from, and
 * searching that document reads the same text. Any other path is returned as given.
 */
async function documentOfExtract(path: string, indexPath: string, workspaceDir: string): Promise<string> {
  const parsed = join(await realpath(dirname(indexPath)).catch(() => resolve(dirname(indexPath))), "parsed");
  const parts = isPathInside(path, parsed) ? relative(parsed, path).split(sep) : [];
  if (parts.length !== 2 || !/^[a-f0-9]{64}$/.test(parts[0]!) || parts[1] !== "text.txt") return path;
  try {
    const info = await lstat(join(parsed, parts[0]!, "metadata.json"));
    if (!info.isFile() || info.size > 64 * 1024) return path;
    const metadata = JSON.parse(await readFile(join(parsed, parts[0]!, "metadata.json"), "utf8")) as {
      sourceRelPath?: unknown;
      sourcePath?: unknown;
    };
    if (typeof metadata.sourceRelPath === "string" && metadata.sourceRelPath) {
      const resolved = resolve(workspaceDir, metadata.sourceRelPath);
      if (isPathInside(resolved, workspaceDir)) return resolved;
    }
    if (typeof metadata.sourcePath === "string" && metadata.sourcePath) {
      return resolve(workspaceDir, metadata.sourcePath);
    }
    return path;
  } catch {
    return path;
  }
}

/**
 * materials_find and materials_grep over the calling member's workspace and index; `ignorePath` is the administrator's
 * ignore list.
 */
export function materialsTools(ignorePath: string): MemberToolSpec[] {
  async function index(options: DocumentOptions) {
    const indexed = await materialsRecords({ ...options, ignorePath });
    const ignored = await loadIgnorePrefixes(ignorePath);
    return { ...indexed, entries: indexed.entries.filter(x => safeName(x.path) && !isIgnored(x.path, ignored)) };
  }

  const find: MemberToolSpec<typeof findParams> = {
    name: "materials_find",
    parameters: findParams,
    structuredOutputSchema: findOutput,
    description: "在共享资料索引内按文件名/路径的字面关键词查找（不启动进程）。按文件名相关度与修改时间排序，返回相对路径、字节数、修改时间及索引完整性；any 任一关键词、all 全部关键词。索引可能滞后，未命中不代表不存在。",
    prepareArguments(args) {
      if (!isPlainRecord(args)) return args as never;
      return {
        ...args,
        ...(args.keywords !== undefined ? { keywords: normalizeStringArray(args.keywords) } : {}),
        ...(typeof args.mode === "string" ? { mode: args.mode.trim() } : {}),
        ...(args.limit !== undefined ? { limit: asInt(args.limit) } : {}),
      } as never;
    },
    async run(params, { places }, { signal }) {
      const started = performance.now();
      signal?.throwIfAborted();
      const data = await index(places);
      const matched = data.entries.filter(x => !params.keywords?.length || matches(x.path, params.keywords, params.mode));
      const ranked = rankMaterialsFind(matched, params.keywords);
      const limit = params.limit ?? 50;
      const value = {
        files: ranked.slice(0, limit),
        totalMatched: ranked.length,
        generatedAt: data.summary.generatedAt,
        stale: data.stale,
        truncated: data.summary.truncated || ranked.length > limit,
      };
      searchTiming(started, data.entries.length, value.files.length);
      return structuredResult(value);
    },
  };

  const grep: MemberToolSpec<typeof grepParams> = {
    name: "materials_grep",
    parameters: grepParams,
    structuredOutputSchema: grepOutput,
    description: "在共享资料的纯文本及有效的 document_extract 缓存中检索字面关键词，any 任一命中、all 同一行全部命中；按相关性与修改时间排序，返回文件、行号、章节/页码单元与前后文。paths 限定只查其中几份资料或几个目录（最多 3 份未缓存文档可自动内联提取）；索引里找不到的路径列在 unmatchedPaths（先用 materials_find 核对路径）。其余缓存缺失返回 notIndexed；图片、压缩包、脚本等不支持正文检索的文件只计入 unsupported。最多 15 秒、12 KB 结果，每文件最多 5 个命中。",
    prepareArguments(args) {
      if (!isPlainRecord(args)) return args as never;
      return {
        ...args,
        ...(args.keywords !== undefined ? { keywords: normalizeStringArray(args.keywords) } : {}),
        ...(typeof args.mode === "string" ? { mode: args.mode.trim() } : {}),
        ...(args.paths !== undefined ? { paths: normalizeStringArray(args.paths) } : {}),
        ...(args.limit !== undefined ? { limit: asInt(args.limit) } : {}),
      } as never;
    },
    async run(params, { places: options }, { signal: callerSignal }) {
      const started = performance.now();
      const budget = AbortSignal.timeout(15_000);
      const signal = AbortSignal.any([budget, ...(callerSignal ? [callerSignal] : [])]);
      const data = await index(options);
      const root = await realpath(options.workspaceDir);
      const wanted = params.paths && await Promise.all(
        params.paths.map(x => documentOfExtract(resolve(root, x), options.indexPath, root)),
      );
      if (wanted?.some(x => !isPathInside(x, root))) {
        throw new Error("只能检索共享资料索引中的路径：paths 传资料原件的路径（materials_find 返回的路径，或 document_extract 结果里的 source）；检索原件时自动使用它的解析文本。其他位置的文本文件用 read 读取");
      }
      // A path names one document or a directory of them. One that matches nothing in the index is reported: a search
      // of no files would otherwise read as "searched, nothing found".
      const matched = new Set<number>();
      const scopedEntries = !wanted
        ? data.entries
        : data.entries.filter(x => {
            const full = resolve(root, x.path);
            let found = false;
            wanted.forEach((path, n) => {
              if (isPathInside(full, path)) {
                matched.add(n);
                found = true;
              }
            });
            return found;
          });
      const unmatchedPaths = (params.paths ?? []).filter((_, n) => !matched.has(n));
      const cachedText = createDocumentTextLookup(options, signal);
      const prechecked = new Map<string, Awaited<ReturnType<typeof cachedText>>>();

      const hits: { path: string; line: number; unit?: string; snippet: string; extracted: boolean; truncated: boolean }[] = [];
      const notIndexed: { path: string; reason: string }[] = [];
      let entries = rankMaterialsGrep(options.indexPath, scopedEntries, params.keywords, params.mode);
      let scanned = 0;
      let bytes = 0;
      let incomplete = data.summary.truncated || unmatchedPaths.length > 0;
      let missingCount = 0;
      let unsupported = 0;
      const lowerTerms = params.keywords.map(k => k.toLocaleLowerCase());
      const limit = params.limit ?? 20;
      const indexedStamps = loadIndexedSourceStamps(options.indexPath);
      const pendingIndex: ContentIndexItem[] = [];
      let pendingIndexBytes = 0;
      const flushPendingIndex = async () => {
        if (!pendingIndex.length) return;
        const batch = pendingIndex.splice(0, pendingIndex.length);
        pendingIndexBytes = 0;
        await indexContentsInDb(options.indexPath, batch, callerSignal);
      };

      try {
        const canInlineExtract =
          Boolean(params.paths?.length) &&
          (existsSync(venvPythonPath(options.venvDir)) || configuredRootlessTasks() !== undefined);

        if (canInlineExtract) {
          const uncachedBinaries: { source: string; size: number }[] = [];
          for (const entry of entries) {
            signal.throwIfAborted();
            const ext = extname(entry.path).toLowerCase();
            if (!binary.has(ext)) continue;
            try {
              const requested = resolve(root, entry.path);
              const link = await lstat(requested);
              if (link.isSymbolicLink() || !link.isFile()) continue;
              const source = await realpath(requested);
              if (!isPathInside(source, root) || source !== requested) continue;
              await assertTaskPathAllowed(source);
              const cached = await cachedText(source);
              prechecked.set(source, cached);
              if ("reason" in cached) {
                uncachedBinaries.push({ source, size: link.size });
                if (uncachedBinaries.length > INLINE_EXTRACT_MAX_FILES) break;
              }
            } catch (error) {
              if (signal.aborted) throw error;
            }
          }

          if (
            uncachedBinaries.length >= 1 &&
            uncachedBinaries.length <= INLINE_EXTRACT_MAX_FILES &&
            uncachedBinaries.every(item => item.size <= INLINE_EXTRACT_MAX_BYTES)
          ) {
            let extractedAny = false;
            for (const item of uncachedBinaries) {
              signal.throwIfAborted();
              try {
                const extracted = await extractDocument(options, item.source, INLINE_EXTRACT_MAX_CHARS, signal);
                prechecked.set(item.source, { path: extracted.path, truncated: extracted.truncated });
                extractedAny = true;
              } catch (error) {
                if (signal.aborted) throw error;
              }
            }
            if (extractedAny) {
              entries = rankMaterialsGrep(options.indexPath, entries, params.keywords, params.mode);
            }
          }
        }

        for (const entry of entries) {
          if (scanned > 0 && scanned % 64 === 0) await Bun.sleep(0);
          signal.throwIfAborted();
          if (hits.length >= limit || bytes >= 12_000) {
            incomplete = true;
            break;
          }
          const miss = (reason: string) => {
            missingCount++;
            incomplete = true;
            const v = { path: entry.path, reason };
            const size = Buffer.byteLength(JSON.stringify(v));
            if (notIndexed.length < 20 && bytes + size < 12_000) {
              notIndexed.push(v);
              bytes += size;
            }
          };
          try {
            const requested = resolve(root, entry.path);
            const link = await lstat(requested);
            if (link.isSymbolicLink() || !link.isFile()) {
              miss("不是普通资料文件");
              continue;
            }
            const source = await realpath(requested);
            if (!isPathInside(source, root) || source !== requested) {
              miss("资料路径含链接或已变化");
              continue;
            }
            await assertTaskPathAllowed(source);
            const extension = extname(source).toLowerCase();
            let path: string;
            let extracted = false;
            let truncated = false;
            if (plain.has(extension)) {
              if (link.size > 8 * 1024 * 1024) {
                miss("纯文本超过 8 MiB");
                continue;
              }
              path = source;
            } else if (binary.has(extension)) {
              const cached = prechecked.get(source) ?? await cachedText(source);
              if ("reason" in cached) {
                miss(cached.reason);
                continue;
              }
              path = cached.path;
              extracted = true;
              truncated = cached.truncated;
              if (truncated) incomplete = true;
            } else {
              unsupported++;
              continue;
            }
            const content = await boundedText(path, signal);
            if (Buffer.byteLength(content) > 8 * 1024 * 1024) {
              miss("文件读取期间超过上限");
              continue;
            }
            const current = await stat(source);
            if (current.size !== link.size || current.mtimeMs !== link.mtimeMs || current.ctimeMs !== link.ctimeMs) {
              miss("读取期间原件变化");
              continue;
            }
            if (scanned < 64) {
              const kind = extracted ? "extracted" : "plain";
              const stamp = indexedStamps.get(entry.path);
              if (!stamp || stamp.kind !== kind || stamp.size !== link.size || stamp.mtimeMs !== link.mtimeMs) {
                const textHash = createHash("sha256").update(content).digest("hex");
                pendingIndex.push({ relPath: entry.path, kind, size: link.size, mtimeMs: link.mtimeMs, textHash, content });
                indexedStamps.set(entry.path, { kind, size: link.size, mtimeMs: link.mtimeMs });
                pendingIndexBytes += content.length;
                if (pendingIndexBytes >= 1024 * 1024) await flushPendingIndex();
              }
            }
            const lines = content.split(/\r?\n/);
            let currentUnit: string | undefined;
            const fileCandidates: {
              lineIndex: number;
              unit: string | undefined;
              matchedKw: number;
              occurrences: number;
            }[] = [];

            for (let n = 0; n < lines.length; n++) {
              if (n > 0 && n % 1000 === 0) {
                await Bun.sleep(0);
                signal.throwIfAborted();
              }
              const lineText = lines[n]!;
              if (extracted) {
                const unitMatch = EXTRACTED_UNIT_RE.exec(lineText);
                if (unitMatch) currentUnit = unitMatch[1]!.trim();
              }
              if (!matches(lineText, params.keywords, params.mode)) continue;
              if (fileCandidates.length >= 64) {
                incomplete = true;
                break;
              }
              const { matchedKw, occurrences } = scoreLineMatch(lineText, lowerTerms);
              fileCandidates.push({ lineIndex: n, unit: currentUnit, matchedKw, occurrences });
            }

            if (fileCandidates.length > 5) incomplete = true;
            fileCandidates.sort(
              (a, b) => (b.matchedKw - a.matchedKw) || (b.occurrences - a.occurrences) || (a.lineIndex - b.lineIndex),
            );
            const selected = fileCandidates.slice(0, 5).sort((a, b) => a.lineIndex - b.lineIndex);

            for (const cand of selected) {
              if (hits.length >= limit || bytes >= 12_000) {
                incomplete = true;
                break;
              }
              const n = cand.lineIndex;
              const line = lines[n]!;
              const lower = line.toLocaleLowerCase();
              const at = Math.max(
                0,
                Math.min(...lowerTerms.map(x => lower.indexOf(x)).filter(x => x >= 0)) - 60,
              );
              const snippet =
                (at ? "…" : (lines[n - 1]?.slice(-40) ?? "") + "\n") +
                line.slice(at, at + 160) +
                "\n" +
                (lines[n + 1]?.slice(0, 40) ?? "");
              const hit = {
                path: entry.path,
                line: n + 1,
                ...(cand.unit ? { unit: cand.unit } : {}),
                snippet: snippet.slice(0, 200),
                extracted,
                truncated,
              };
              const size = Buffer.byteLength(JSON.stringify(hit));
              if (bytes + size > 12_000) {
                incomplete = true;
                break;
              }
              hits.push(hit);
              bytes += size;
            }
          } catch (error) {
            if (signal.aborted) throw error;
            miss("读取或缓存校验失败");
          } finally {
            scanned++;
          }
        }
      } catch (error) {
        callerSignal?.throwIfAborted();
        if (!budget.aborted) throw error;
        incomplete = true;
      } finally {
        if (!callerSignal?.aborted) await flushPendingIndex();
      }
      const value = {
        hits,
        notIndexed,
        notIndexedCount: missingCount,
        unsupported,
        ...(unmatchedPaths.length ? { unmatchedPaths } : {}),
        scanned,
        unscanned: Math.max(0, entries.length - scanned),
        incomplete,
        stale: data.stale,
        generatedAt: data.summary.generatedAt,
      };
      searchTiming(started, scanned, hits.length);
      return structuredResult(value);
    },
  };

  return [find, grep];
}
