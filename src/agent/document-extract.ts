import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, type Stats } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Transform, addAbortSignal } from "node:stream";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { MemberToolSpec } from "../durable/tools.ts";
import { application, waitFor } from "../core/lifecycle.ts";
import { AsyncSemaphore } from "../core/async-semaphore.ts";
import { runProcess, timedCommand } from "../core/process.ts";
import type { IsolatedTask } from "../core/rootless-tasks.ts";
import { assertTaskPathAllowed, configuredRootlessTasks, finishTask, ISOLATED_PYTHON } from "../core/task-backend.ts";
import { log } from "../core/log.ts";
import { hashFile } from "../core/file-hash.ts";
import { ensureDocumentToolchain, venvPythonPath } from "./python-toolchain.ts";
import { readNormalizedUvLockHash } from "./document-manifest.ts";
import { loadExtractionsMap, lookupExtractionInDb, recordExtractionInDb, type ExtractionRecord } from "./materials-db.ts";
import { isPathInside } from "../contracts/paths.ts";
import { realToolPath } from "./tool-path.ts";
import { structuredResult } from "./structured-result.ts";
import { fileDigest } from "./deliverables.ts";

const script = fileURLToPath(new URL("./python/extract_document.py", import.meta.url));
const lock = fileURLToPath(new URL("../../uv.lock", import.meta.url));
const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const parserSlots = new AsyncSemaphore(2);

interface Extracted {
  path: string;
  digest: string;
  units: number;
  truncated: boolean;
  characters: number;
  cacheHit: boolean;
}
type Format = "pdf" | "docx" | "pptx" | "xlsx";
interface Flight {
  promise: Promise<Extracted>;
  controller: AbortController;
  consumers: number;
  done: boolean;
}
const flights = new Map<string, Flight>();

const sourceStamp = (s: Stats) =>
  JSON.stringify([s.size, s.mtimeMs, s.ctimeMs, s.ino, s.birthtimeMs]);

export interface DocumentOptions {
  workspaceDir: string;
  tempDir: string;
  artifactsDir?: string;
  indexPath: string;
  venvDir: string;
}

export async function currentParserIdentity(): Promise<string> {
  const [scriptBytes, lockHash] = await Promise.all([readFile(script), readNormalizedUvLockHash(lock)]);
  return createHash("sha256").update(scriptBytes).update(lockHash).digest("hex");
}

async function resolveOptionalDir(dir: string | undefined): Promise<string | undefined> {
  if (!dir) return undefined;
  try {
    return await realpath(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function validCache(dir: string, digest: string, signal?: AbortSignal): Promise<Extracted | null> {
  try {
    const metadata = JSON.parse(await readFile(join(dir, "metadata.json"), "utf8"));
    const path = join(dir, "text.txt");
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size > MAX_TEXT_BYTES ||
      metadata.digest !== digest ||
      !Number.isInteger(metadata.units) ||
      metadata.units < 0 ||
      typeof metadata.truncated !== "boolean" ||
      !Number.isInteger(metadata.characters) ||
      metadata.characters < 0 ||
      metadata.characters > 2_000_000 ||
      metadata.textHash !== await hashFile(path, signal)
    ) {
      return null;
    }
    await utimes(dir, new Date(), new Date()).catch(() => {});
    return {
      path,
      digest,
      units: metadata.units,
      truncated: metadata.truncated,
      characters: metadata.characters,
      cacheHit: true,
    };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

interface FastCandidate {
  path: string;
  digest: string;
  textHash: string;
  units: number;
  truncated: boolean;
  characters: number;
}

async function readSmallJson(path: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    signal?.throwIfAborted();
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) return null;
    const parsed = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function tryFastPath(params: {
  options: DocumentOptions;
  source: string;
  sourceRelPath: string | undefined;
  stamp: string;
  maxChars: number;
  parserIdentity: string;
  cacheRoot: string;
  pointerDir: string;
  signal: AbortSignal;
}): Promise<Extracted | null> {
  const { options, source, sourceRelPath, stamp, maxChars, parserIdentity, cacheRoot, pointerDir, signal } = params;
  const candidates: FastCandidate[] = [];

  const pointerKey = sourceRelPath ?? source;
  const pointerPath = join(pointerDir, createHash("sha256").update(pointerKey).digest("hex") + ".json");
  const raw = await readSmallJson(pointerPath, signal);
  if (raw) {
    const matchesSource = sourceRelPath !== undefined ? raw.sourceRelPath === sourceRelPath : raw.source === source;
    if (
      matchesSource &&
      raw.stamp === stamp &&
      raw.maxChars === maxChars &&
      raw.parserIdentity === parserIdentity &&
      typeof raw.path === "string" &&
      typeof raw.digest === "string" &&
      typeof raw.textHash === "string" &&
      Number.isInteger(raw.units) &&
      typeof raw.truncated === "boolean" &&
      Number.isInteger(raw.characters)
    ) {
      candidates.push({
        path: raw.path,
        digest: raw.digest,
        textHash: raw.textHash,
        units: raw.units as number,
        truncated: raw.truncated,
        characters: raw.characters as number,
      });
    }
  }

  if (sourceRelPath !== undefined) {
    const dbRecord = lookupExtractionInDb(options.indexPath, sourceRelPath);
    if (
      dbRecord &&
      dbRecord.stamp === stamp &&
      dbRecord.maxChars === maxChars &&
      dbRecord.parserId === parserIdentity
    ) {
      candidates.push({
        path: dbRecord.textPath,
        digest: dbRecord.digest,
        textHash: dbRecord.textHash,
        units: dbRecord.units,
        truncated: dbRecord.truncated,
        characters: dbRecord.characters,
      });
    }
  }

  for (const candidate of candidates) {
    try {
      if (
        !/^[a-f0-9]{64}$/.test(candidate.digest) ||
        !/^[a-f0-9]{64}$/.test(candidate.textHash) ||
        candidate.units < 0 ||
        candidate.characters < 0 ||
        candidate.characters > maxChars
      ) {
        continue;
      }
      const link = await lstat(candidate.path);
      if (!link.isFile() || link.isSymbolicLink() || link.size > MAX_TEXT_BYTES) continue;
      const realText = await realpath(candidate.path);
      await assertTaskPathAllowed(realText);
      if (!isPathInside(realText, cacheRoot)) continue;
      if (await hashFile(realText, signal) !== candidate.textHash) continue;
      if (sourceStamp(await stat(source)) !== stamp) continue;
      await utimes(dirname(realText), new Date(), new Date()).catch(() => {});
      return {
        path: realText,
        digest: candidate.digest,
        units: candidate.units,
        truncated: candidate.truncated,
        characters: candidate.characters,
        cacheHit: true,
      };
    } catch {
      signal.throwIfAborted();
    }
  }
  return null;
}

async function sourceDigest(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of addAbortSignal(signal, createReadStream(path))) {
    size += chunk.length;
    if (size > MAX_SOURCE_BYTES) throw new Error("文档在读取时增长超过上限");
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function publishExtractedText(sourceFile: string, destDir: string, signal: AbortSignal): Promise<string> {
  const info = await lstat(sourceFile);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_TEXT_BYTES) {
    throw new Error("文档解析文本输出无效或超过上限");
  }
  const tempDest = join(destDir, ".text-" + randomUUID());
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    await pipeline(
      createReadStream(sourceFile),
      new Transform({
        transform(chunk: Buffer, _encoding, next) {
          bytes += chunk.length;
          if (bytes > MAX_TEXT_BYTES) {
            next(new Error("文档解析文本超过 8 MiB 上限"));
            return;
          }
          hash.update(chunk);
          next(null, chunk);
        },
      }),
      createWriteStream(tempDest, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    await rename(tempDest, join(destDir, "text.txt"));
    return hash.digest("hex");
  } finally {
    await rm(tempDest, { force: true }).catch(() => {});
  }
}

async function pruneCache(root: string, keep: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  const candidates = await Promise.all(
    entries
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^[a-f0-9]{64}$/.test(entry.name))
      .map(async entry => ({ path: join(root, entry.name), at: (await stat(join(root, entry.name))).mtimeMs })),
  );
  candidates.sort((a, b) => b.at - a.at);
  for (const entry of candidates.slice(512)) {
    if (entry.path !== keep && !flights.has(entry.path) && isPathInside(resolve(entry.path), resolve(root))) {
      await rm(entry.path, { recursive: true, force: true });
    }
  }
}

export async function extractDocument(
  options: DocumentOptions,
  source: string,
  maxChars = 250000,
  signal?: AbortSignal,
): Promise<Extracted & { source: string; format: Format }> {
  signal = AbortSignal.any([application.signal, AbortSignal.timeout(180000), ...(signal ? [signal] : [])]);
  signal.throwIfAborted();
  if (!Number.isInteger(maxChars) || maxChars < 1000 || maxChars > 2000000) {
    throw new Error("maxChars 必须为 1000–2000000");
  }
  const [workspace, temp, artifactsReal] = await Promise.all([
    realpath(options.workspaceDir),
    realpath(options.tempDir),
    resolveOptionalDir(options.artifactsDir),
  ]);
  const path = await realToolPath(source, workspace);
  await assertTaskPathAllowed(path);
  const allowedRoots = [workspace, temp, ...(artifactsReal ? [artifactsReal] : [])];
  if (!allowedRoots.some(root => isPathInside(path, root))) {
    throw new Error("只能解析共享资料 workspace 或当前用户 tmp 中的文档");
  }
  const extension = extname(path).toLowerCase();
  if (![".pdf", ".docx", ".pptx", ".xlsx"].includes(extension)) {
    throw new Error("仅支持 PDF、DOCX、PPTX、XLSX；扫描件需要 OCR");
  }
  const located = { source: path, format: extension.slice(1) as Format };
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_SOURCE_BYTES) {
    throw new Error("文档必须为不超过 128 MiB 的普通文件");
  }

  const inWorkspace = isPathInside(path, workspace);
  const sourceRelPath = inWorkspace ? relative(workspace, path).replaceAll("\\", "/") : undefined;
  if (inWorkspace) await mkdir(dirname(options.indexPath), { recursive: true });
  const parent = inWorkspace ? await realpath(dirname(options.indexPath)) : (artifactsReal ?? temp);
  const root = join(parent, inWorkspace ? "parsed" : ".document-cache");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(root);
  if ((await lstat(root)).isSymbolicLink() || !isPathInside(realRoot, parent)) {
    throw new Error("解析缓存目录越界");
  }
  const pointerDir = inWorkspace ? join(parent, "parsed-sources") : join(realRoot, "sources");

  const stamp = sourceStamp(info);
  const parserIdentity = await currentParserIdentity();

  const fastHit = await tryFastPath({
    options,
    source: path,
    sourceRelPath,
    stamp,
    maxChars,
    parserIdentity,
    cacheRoot: realRoot,
    pointerDir,
    signal,
  });
  if (fastHit) {
    if (inWorkspace && sourceRelPath && !lookupExtractionInDb(options.indexPath, sourceRelPath)) {
      await rememberExtraction({
        options,
        source: path,
        sourceRelPath,
        pointerDir,
        before: info,
        maxChars,
        parserIdentity,
        extracted: fastHit,
        signal,
      });
    }
    return { ...fastHit, ...located };
  }

  const digest = await sourceDigest(path, signal);
  const key = createHash("sha256").update(JSON.stringify([digest, extension, parserIdentity, maxChars])).digest("hex");
  const dir = join(realRoot, key);
  try {
    if ((await lstat(dir)).isSymbolicLink()) throw new Error("解析缓存目录不能是链接");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const cached = await validCache(dir, digest, signal);
  if (cached) {
    await rememberExtraction({
      options,
      source: path,
      sourceRelPath,
      pointerDir,
      before: info,
      maxChars,
      parserIdentity,
      extracted: cached,
      signal,
    });
    return { ...cached, ...located };
  }

  const backend = configuredRootlessTasks();
  let flight = flights.get(dir);
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController();
    const budget = AbortSignal.any([application.signal, controller.signal, AbortSignal.timeout(180000)]);
    flight = { controller, consumers: 0, done: false, promise: Promise.resolve(null as unknown as Extracted) };
    const owner = flight;
    owner.promise = application.track((async () => {
      const release = await parserSlots.acquire(budget);
      let isolated: IsolatedTask | undefined;
      let hostScratch: string | undefined;
      try {
        const existing = await validCache(dir, digest, budget);
        if (existing) return existing;
        if (!backend && !await ensureDocumentToolchain(options.venvDir, budget)) {
          throw new Error("文档解析环境不可用");
        }
        isolated = await backend?.create(temp);
        let scratch: string;
        if (isolated) {
          scratch = join(isolated.path, ".work");
          await mkdir(scratch, { recursive: true });
        } else {
          hostScratch = join(realRoot, ".work-" + randomUUID());
          await mkdir(hostScratch, { recursive: true, mode: 0o700 });
          scratch = hostScratch;
        }
        const snapshot = join(scratch, ".document-" + randomUUID());
        const report = join(scratch, ".extract-report-" + randomUUID());
        const output = join(isolated?.path ?? scratch, ".extracted-" + randomUUID());
        let bytes = 0;
        await pipeline(
          createReadStream(path),
          new Transform({
            transform(chunk: Buffer, _encoding, next) {
              bytes += chunk.length;
              next(bytes > MAX_SOURCE_BYTES ? new Error("文档在读取时增长超过上限") : null, chunk);
            },
          }),
          createWriteStream(snapshot, { flags: "wx", mode: 0o600 }),
          { signal: budget },
        );
        if (await hashFile(snapshot, budget) !== digest) {
          throw new Error("文档在同步过程中发生变化，请重新调用解析工具");
        }
        const execution = {
          command: isolated ? ISOLATED_PYTHON : venvPythonPath(options.venvDir),
          args: [script, snapshot, extension, output, String(maxChars), report],
          cwd: scratch,
          timeoutMs: 120000,
          signal: budget,
          env: {
            ...process.env,
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
            PYTHONDONTWRITEBYTECODE: "1",
            TMP: scratch,
            TEMP: scratch,
            TMPDIR: scratch,
          },
        };
        const container = isolated;
        const result = container
          ? await timedCommand(() => container.run(execution, [dirname(script)]))
          : await runProcess(execution);
        if (result.exitCode !== 0) throw new Error("文档解析失败：" + result.output.slice(-1200));
        const reportInfo = await lstat(report);
        if (!reportInfo.isFile() || reportInfo.isSymbolicLink() || reportInfo.size > 4096) {
          throw new Error("文档解析结果文件无效");
        }
        const metadata = JSON.parse(await readFile(report, "utf8"));
        if (
          !Number.isInteger(metadata.units) ||
          metadata.units < 0 ||
          typeof metadata.truncated !== "boolean" ||
          !Number.isInteger(metadata.characters) ||
          metadata.characters < 0 ||
          metadata.characters > maxChars
        ) {
          throw new Error("文档解析结果格式无效");
        }
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if ((await lstat(dir)).isSymbolicLink() || !isPathInside(await realpath(dir), realRoot)) {
          throw new Error("解析缓存目录已改变");
        }
        const textHash = await publishExtractedText(output, dir, budget);
        const manifest = join(dir, ".metadata-" + randomUUID());
        try {
          await writeFile(
            manifest,
            JSON.stringify({
              ...metadata,
              digest,
              maxChars,
              textHash,
              parserIdentity,
              sourcePath: path,
              ...(sourceRelPath !== undefined ? { sourceRelPath } : {}),
              sourceStamp: sourceStamp(info),
            }),
            { mode: 0o600 },
          );
          await rename(manifest, join(dir, "metadata.json"));
        } finally {
          await rm(manifest, { force: true }).catch(() => {});
        }
        await pruneCache(realRoot, dir).catch(error => log.warn("解析缓存清理延后: " + String(error)));
        return { path: join(dir, "text.txt"), digest, ...metadata, cacheHit: false } as Extracted;
      } finally {
        try {
          if (isolated) {
            await finishTask(backend!, isolated, "discard");
          } else if (hostScratch) {
            await rm(hostScratch, { recursive: true, force: true }).catch(() => {});
          }
        } finally {
          release();
        }
      }
    })()).finally(() => {
      owner.done = true;
      if (flights.get(dir) === owner) flights.delete(dir);
    });
    flights.set(dir, owner);
  }

  flight.consumers++;
  try {
    const extracted = await waitFor(flight.promise, signal);
    await rememberExtraction({
      options,
      source: path,
      sourceRelPath,
      pointerDir,
      before: info,
      maxChars,
      parserIdentity,
      extracted,
      signal,
    });
    return { ...extracted, ...located };
  } finally {
    flight.consumers--;
    if (!flight.consumers && !flight.done) {
      flight.controller.abort(new Error("文档解析调用已全部取消"));
    }
  }
}

async function rememberExtraction(params: {
  options: DocumentOptions;
  source: string;
  sourceRelPath: string | undefined;
  pointerDir: string;
  before: Stats;
  maxChars: number;
  parserIdentity: string;
  extracted: Extracted;
  signal: AbortSignal;
}): Promise<void> {
  const { options, source, sourceRelPath, pointerDir, before, maxChars, parserIdentity, extracted, signal } = params;
  // Disposable lookup hints and FTS index sync. An unsuccessful hint write must not invalidate a successful extraction.
  try {
    const stamp = sourceStamp(before);
    if (stamp !== sourceStamp(await stat(source))) return;
    const textInfo = await lstat(extracted.path);
    if (!textInfo.isFile() || textInfo.isSymbolicLink() || textInfo.size > MAX_TEXT_BYTES) return;
    const textBuffer = await readFile(extracted.path, { signal });
    if (textBuffer.byteLength > MAX_TEXT_BYTES) return;
    const textHash = createHash("sha256").update(textBuffer).digest("hex");

    await mkdir(pointerDir, { recursive: true, mode: 0o700 });
    const pointerKey = sourceRelPath ?? source;
    const pointerPath = join(pointerDir, createHash("sha256").update(pointerKey).digest("hex") + ".json");
    const temp = pointerPath + "." + randomUUID();
    try {
      await writeFile(
        temp,
        JSON.stringify({
          ...(sourceRelPath !== undefined ? { sourceRelPath } : { source }),
          stamp,
          maxChars,
          parserIdentity,
          ...extracted,
          textHash,
        }),
        { mode: 0o600 },
      );
      await rename(temp, pointerPath);
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }

    if (sourceRelPath !== undefined) {
      await recordExtractionInDb(
        options.indexPath,
        {
          relPath: sourceRelPath,
          size: before.size,
          mtimeMs: before.mtimeMs,
          stamp,
          maxChars,
          parserId: parserIdentity,
          textPath: extracted.path,
          textHash,
          digest: extracted.digest,
          units: extracted.units,
          characters: extracted.characters,
          truncated: extracted.truncated,
        },
        textBuffer.toString("utf8"),
        signal,
      );
    }
  } catch {
    signal.throwIfAborted();
  }
}

type CachedText = { path: string; truncated: boolean };
type TextMetadata = { path: string; textHash: string; truncated: boolean; sourceStamp: string };

/** One cache catalogue per search, loaded only on a pointer miss. Never hashes binary sources or starts a parser. */
export function createDocumentTextLookup(
  options: DocumentOptions,
  signal: AbortSignal,
): (source: string) => Promise<CachedText | { reason: string }> {
  let roots: Promise<{ workspace: string; temp: string; index: string; artifacts?: string; hasIndexPointers: boolean }> | undefined;
  const locations = () =>
    (roots ??= Promise.all([
      realpath(options.workspaceDir),
      realpath(options.tempDir),
      realpath(dirname(options.indexPath)).catch(() => resolve(dirname(options.indexPath))),
      resolveOptionalDir(options.artifactsDir),
    ]).then(([workspace, temp, index, artifacts]) => ({
      workspace,
      temp,
      index,
      artifacts,
      hasIndexPointers: existsSync(join(index, "parsed-sources")),
    })));

  let dbExtractions: Map<string, ExtractionRecord> | undefined;
  let parserIdentityPromise: Promise<string> | undefined;
  let catalogue: Promise<Map<string, TextMetadata[]>> | undefined;
  const json = async (path: string) => {
    signal.throwIfAborted();
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) {
      throw new Error("解析缓存元数据无效");
    }
    return JSON.parse(await readFile(path, { encoding: "utf8", signal }));
  };

  async function loadCatalogue(index: string, workspace: string, expectedParserIdentity: string) {
    const sources = new Map<string, TextMetadata[]>();
    const addEntry = (resolvedSource: string, meta: TextMetadata) => {
      const list = sources.get(resolvedSource) ?? [];
      list.push(meta);
      sources.set(resolvedSource, list);
    };
    const root = join(index, "parsed");
    try {
      if ((await lstat(root)).isSymbolicLink() || !isPathInside(await realpath(root), index)) return sources;
      for (const dir of await readdir(root, { withFileTypes: true })) {
        signal.throwIfAborted();
        if (!dir.isDirectory() || dir.isSymbolicLink() || !/^[a-f0-9]{64}$/.test(dir.name)) continue;
        try {
          const metadata = await json(join(root, dir.name, "metadata.json"));
          if (typeof metadata.sourceStamp !== "string" || metadata.parserIdentity !== expectedParserIdentity) continue;
          const record: TextMetadata = {
            path: join(root, dir.name, "text.txt"),
            textHash: metadata.textHash,
            truncated: metadata.truncated,
            sourceStamp: metadata.sourceStamp,
          };
          const keys = new Set<string>();
          if (typeof metadata.sourceRelPath === "string" && metadata.sourceRelPath) {
            const resolved = resolve(workspace, metadata.sourceRelPath);
            if (isPathInside(resolved, workspace)) keys.add(resolved);
          }
          if (typeof metadata.sourcePath === "string" && metadata.sourcePath) {
            const resolved = resolve(workspace, metadata.sourcePath);
            if (isPathInside(resolved, workspace)) keys.add(resolved);
          }
          for (const key of keys) addEntry(key, record);
        } catch {
          signal.throwIfAborted();
        }
      }
    } catch {
      signal.throwIfAborted();
    }
    return sources;
  }

  return async source => {
    signal.throwIfAborted();
    const { workspace, temp, index, artifacts, hasIndexPointers } = await locations();
    const expectedParser = await (parserIdentityPromise ??= currentParserIdentity());
    const info = await stat(source);
    const stamp = sourceStamp(info);
    const missing = { reason: "缺少有效解析缓存；请单独调用 document_extract" };
    const allowedSourceRoots = [workspace, temp, ...(artifacts ? [artifacts] : [])];
    if (!info.isFile() || info.size > MAX_SOURCE_BYTES || !allowedSourceRoots.some(r => isPathInside(source, r))) {
      return missing;
    }

    const inWorkspace = isPathInside(source, workspace);
    const allowedTextRoots = inWorkspace ? [index] : [temp, ...(artifacts ? [artifacts] : [])];

    const verify = async (value: { path: string; textHash: string; truncated: boolean }): Promise<CachedText | undefined> => {
      const path = await realpath(value.path);
      await assertTaskPathAllowed(path);
      if (!allowedTextRoots.some(r => isPathInside(path, r))) return;
      const s = await stat(path);
      if (
        !s.isFile() ||
        s.size > MAX_TEXT_BYTES ||
        typeof value.truncated !== "boolean" ||
        await fileDigest(path, signal, MAX_TEXT_BYTES) !== value.textHash ||
        sourceStamp(await stat(source)) !== stamp
      ) {
        return;
      }
      return { path, truncated: value.truncated };
    };

    if (inWorkspace) {
      const relPath = relative(workspace, source).replaceAll("\\", "/");
      const dbRecord = (dbExtractions ??= loadExtractionsMap(options.indexPath)).get(relPath);
      if (dbRecord && dbRecord.stamp === stamp && dbRecord.parserId === expectedParser) {
        try {
          const hit = await verify({ path: dbRecord.textPath, textHash: dbRecord.textHash, truncated: dbRecord.truncated });
          if (hit) return hit;
        } catch {
          signal.throwIfAborted();
        }
      }
      if (hasIndexPointers) {
        try {
          const value = await json(join(index, "parsed-sources", createHash("sha256").update(relPath).digest("hex") + ".json"));
          if (value.sourceRelPath === relPath && value.stamp === stamp && value.parserIdentity === expectedParser) {
            const hit = await verify(value);
            if (hit) return hit;
          }
        } catch {
          signal.throwIfAborted();
        }
      }
      const cache = await (catalogue ??= loadCatalogue(index, workspace, expectedParser));
      for (const metadata of cache.get(source) ?? []) {
        if (metadata.sourceStamp !== stamp) continue;
        try {
          const hit = await verify(metadata);
          if (hit) return hit;
        } catch {
          signal.throwIfAborted();
        }
      }
      return missing;
    }

    const privateBase = artifacts ?? temp;
    try {
      const value = await json(join(privateBase, ".document-cache", "sources", createHash("sha256").update(source).digest("hex") + ".json"));
      if (value.source === source && value.stamp === stamp && value.parserIdentity === expectedParser) {
        const hit = await verify(value);
        if (hit) return hit;
      }
    } catch {
      signal.throwIfAborted();
    }
    return missing;
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asInt(value: unknown): unknown {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\s*-?\d+\s*$/.test(value)) return Number(value.trim());
  return value;
}

const extractOutput = obj({
  source: str({ description: "原件的实际路径" }),
  format: oneOf(["pdf", "docx", "pptx", "xlsx"]),
  path: str({ description: "提取出的文本文件，用 read/bash 按需读取；按关键词检索这份文档时把 source 传给 materials_grep 的 paths" }),
  digest: str({ description: "原件内容的 SHA-256 摘要" }),
  units: int({ minimum: 0, description: "已提取的页（PDF）、正文块（DOCX）、幻灯片（PPTX）或工作表（XLSX）数" }),
  characters: int({ minimum: 0 }),
  truncated: bool({ description: "为 true 时文本不完整" }),
  cacheHit: bool(),
  warnings: arr(str()),
});
const extractParams = obj({ source: str(), maxChars: opt(int({ minimum: 1000, maximum: 2000000 })) }, { open: true });

/** document_extract, run in the calling member's places. */
export function documentTools(): MemberToolSpec[] {
  const extract: MemberToolSpec<typeof extractParams> = {
    name: "document_extract",
    description: "提取资料库或当前用户 tmp 中的 PDF/DOCX/PPTX/XLSX 文本，按当前文件内容校验并复用缓存；保留页码、幻灯片或 sheet/行号。返回文本文件路径，再用 read/bash 按需检索。",
    parameters: extractParams,
    structuredOutputSchema: extractOutput,
    prepareArguments(args) {
      if (!isPlainRecord(args)) return args as never;
      return {
        ...args,
        ...(typeof args.source === "string" ? { source: args.source.trim() } : {}),
        ...(args.maxChars !== undefined ? { maxChars: asInt(args.maxChars) } : {}),
      } as never;
    },
    // 解析缓存是内部实现，对资料和用户文件只读。
    async run(args, { places }, { signal }) {
      const { source, format, path, digest, units, characters, truncated, cacheHit } =
        await extractDocument(places, args.source, args.maxChars, signal);
      return structuredResult({
        source,
        format,
        path,
        digest,
        units,
        characters,
        truncated,
        cacheHit,
        warnings: truncated ? ["提取已截断；需要更多内容时提高 maxChars 或定向解析原件"] : [],
      });
    },
  };
  return [extract];
}
