import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { application } from "../core/lifecycle.ts";
import { log } from "../core/log.ts";
import { openReadable, openWritable } from "../lib/sqlite-open.ts";
import type { FileEntry } from "./materials-index.ts";

const SCHEMA_VERSION = 1;
const PLAIN_REBUILD_MAX_FILES = 256;
const PLAIN_REBUILD_MAX_FILE_BYTES = 2 * 1024 * 1024;
const PLAIN_REBUILD_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const CHUNK_TARGET_LINES = 40;
const CHUNK_TARGET_CHARS = 2000;
const TOKENIZE_SLICE_MS = 15;
const PURGE_BATCH_SIZE = 32;
const UPSERT_BATCH_SIZE = 200;
const WRITE_BATCH_FILES = 16;
const WRITE_BATCH_BYTES = 256 * 1024;
const SQLITE_BUSY_TIMEOUT_MS = 150;
const ASYNC_LOCK_RETRIES = 4;

const yieldEventLoop = () => new Promise<void>(resolve => setTimeout(resolve, 0));

interface PreparedDocumentChunks {
  pathTokens: string;
  rows: { chunk: TextChunk; headingTokens: string; tokens: string }[];
}

export const PLAIN_TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".csv", ".tsv", ".json", ".xml", ".html", ".htm", ".log", ".yaml", ".yml", ".ini", ".rst",
]);

const zhSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
const HAN_RUN_RE = /\p{Script=Han}+/gu;
const COMPOUND_ASCII_RE = /[a-z0-9]+(?:[-_.][a-z0-9]+)+/g;
const ALNUM_RUN_RE = /[a-z0-9]+/g;
const SAFE_TOKEN_RE = /^[\p{L}\p{N}]+$/u;
const EXTRACTED_UNIT_RE = /^##\s+(页\s+\d+|幻灯片\s+\d+|Sheet:\s*.+|表格（段落位置\s+\d+）)\s*$/;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+(.+?)\s*$/;

interface TextChunk {
  unit: string;
  heading: string;
  startLine: number;
  endLine: number;
  body: string;
}

export interface ExtractionRecord {
  relPath: string;
  size: number;
  mtimeMs: number;
  stamp: string;
  maxChars: number;
  parserId: string;
  textPath: string;
  textHash: string;
  digest: string;
  units: number;
  characters: number;
  truncated: boolean;
}

/** @internal */
export function materialsDbPath(indexPath: string): string {
  return join(dirname(resolve(indexPath)), "materials.sqlite");
}

function pushSafeToken(into: string[], token: string): void {
  if (token && SAFE_TOKEN_RE.test(token)) into.push(token);
}

function addAlphaDigitParts(into: Set<string>, part: string): void {
  if (!part) return;
  into.add(part);
  const sub = part.match(/[a-z]+|\d+/g);
  if (sub && sub.length > 1) {
    for (const item of sub) into.add(item);
  }
}

/**
 * Segments text into space-delimited FTS5 tokens using `Intl.Segmenter("zh", { granularity: "word" })`,
 * overlapping CJK character bigrams, and alphanumeric tokens (including hyphen/underscore/dot-joined
 * and split forms so `QKD-100` matches `QKD`, `100`, `QKD100`, and `QKD-100`).
 * Preserves occurrence multiplicity across spans so FTS5 BM25 reflects term frequency.
  * @internal
 */
export function tokenizeForFts(text: string): string {
  if (!text) return "";
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  for (const match of lower.matchAll(COMPOUND_ASCII_RE)) {
    const raw = match[0];
    const local = new Set<string>();
    local.add(raw.replace(/[-_.]+/g, ""));
    for (const part of raw.split(/[-_.]+/)) addAlphaDigitParts(local, part);
    for (const item of local) pushSafeToken(tokens, item);
  }

  const strippedCompounds = lower.replace(COMPOUND_ASCII_RE, " ");
  for (const match of strippedCompounds.matchAll(ALNUM_RUN_RE)) {
    const local = new Set<string>();
    addAlphaDigitParts(local, match[0]);
    for (const item of local) pushSafeToken(tokens, item);
  }

  for (const { segment, isWordLike } of zhSegmenter.segment(lower)) {
    if (!isWordLike) continue;
    const cleaned = segment.trim();
    if (/^[a-z0-9]+$/.test(cleaned)) continue;
    if (SAFE_TOKEN_RE.test(cleaned)) tokens.push(cleaned);
  }

  for (const match of lower.matchAll(HAN_RUN_RE)) {
    const run = match[0];
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i++) {
      tokens.push(run.slice(i, i + 2));
    }
  }

  return tokens.join(" ");
}

function quoteFtsToken(token: string): string {
  return `"${token.replaceAll('"', "")}"`;
}

function buildKeywordFtsClause(keyword: string): string | null {
  const lower = keyword.trim().toLowerCase();
  if (!lower) return null;
  const clauses: string[] = [];

  const compounds = [...lower.matchAll(COMPOUND_ASCII_RE)].map(m => m[0]);
  for (const raw of compounds) {
    const joined = raw.replace(/[-_.]+/g, "");
    const parts = raw.split(/[-_.]+/).filter(p => SAFE_TOKEN_RE.test(p));
    if (SAFE_TOKEN_RE.test(joined) && parts.length > 1) {
      clauses.push(`(${quoteFtsToken(joined)} OR (${parts.map(quoteFtsToken).join(" AND ")}))`);
    } else if (SAFE_TOKEN_RE.test(joined)) {
      clauses.push(quoteFtsToken(joined));
    }
  }

  const withoutCompounds = lower.replace(COMPOUND_ASCII_RE, " ");
  for (const match of withoutCompounds.matchAll(ALNUM_RUN_RE)) {
    const raw = match[0];
    if (!SAFE_TOKEN_RE.test(raw)) continue;
    const sub = raw.match(/[a-z]+|\d+/g);
    if (sub && sub.length > 1) {
      clauses.push(`(${quoteFtsToken(raw)} OR (${sub.map(quoteFtsToken).join(" AND ")}))`);
    } else {
      clauses.push(quoteFtsToken(raw));
    }
  }

  for (const match of lower.matchAll(HAN_RUN_RE)) {
    const run = match[0];
    if (run.length === 1) {
      clauses.push(`(${quoteFtsToken(run)} OR ${quoteFtsToken(run)}*)`);
      continue;
    }
    const bigrams = new Set<string>();
    for (let i = 0; i < run.length - 1; i++) bigrams.add(run.slice(i, i + 2));
    const words = new Set<string>();
    for (const { segment, isWordLike } of zhSegmenter.segment(run)) {
      if (isWordLike && segment.length >= 2 && SAFE_TOKEN_RE.test(segment) && !bigrams.has(segment)) {
        words.add(segment);
      }
    }
    const bigramExpr = [...bigrams].map(quoteFtsToken).join(" AND ");
    if (words.size > 0) {
      clauses.push(`((${bigramExpr}) OR (${[...words].map(quoteFtsToken).join(" AND ")}))`);
    } else {
      clauses.push(bigrams.size === 1 ? bigramExpr : `(${bigramExpr})`);
    }
  }

  if (clauses.length === 0) return null;
  return clauses.length === 1 ? clauses[0]! : `(${clauses.join(" AND ")})`;
}

/**
 * Parses extracted document text (`## 页 N`, `## 幻灯片 N`, `## Sheet: ...`, `## 表格（段落位置 N）`)
 * or plain text into unit-aware chunks and provides a 1-based line -> unit label lookup.
  * @internal
 */
export function parseTextUnits(content: string): {
  chunks: TextChunk[];
  unitAtLine: (line1Based: number) => string | undefined;
} {
  const lines = content.split(/\r?\n/);
  const unitRanges: { start: number; unit: string }[] = [];
  const chunks: TextChunk[] = [];

  let currentUnit = "";
  let currentMdHeading = "";
  let chunkStart = 1;
  let chunkLines: string[] = [];
  let chunkChars = 0;
  let chunkUnit = "";
  let chunkHeading = "";

  const effectiveHeading = (unit: string, md: string) =>
    unit && md && md !== unit ? `${unit} ${md}` : unit || md;

  const flush = (endLine: number) => {
    if (chunkLines.length === 0) return;
    const body = chunkLines.join("\n").trim();
    if (body.length > 0) {
      chunks.push({
        unit: chunkUnit,
        heading: chunkHeading,
        startLine: chunkStart,
        endLine,
        body,
      });
    }
    chunkLines = [];
    chunkChars = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i]!;
    const unitMatch = EXTRACTED_UNIT_RE.exec(line);
    if (unitMatch) {
      flush(lineNo - 1);
      currentUnit = unitMatch[1]!.trim();
      currentMdHeading = "";
      unitRanges.push({ start: lineNo, unit: currentUnit });
      chunkStart = lineNo;
      chunkUnit = currentUnit;
      chunkHeading = currentUnit;
      chunkLines.push(line);
      chunkChars += line.length + 1;
      continue;
    }

    const mdMatch = MARKDOWN_HEADING_RE.exec(line);
    if (mdMatch) {
      const headingText = mdMatch[1]!.trim();
      if (chunkLines.length >= 6 || chunkChars >= 400) {
        flush(lineNo - 1);
        chunkStart = lineNo;
        chunkUnit = currentUnit;
      }
      currentMdHeading = headingText;
      chunkHeading = effectiveHeading(currentUnit, currentMdHeading);
    }

    if (chunkLines.length === 0) {
      chunkStart = lineNo;
      chunkUnit = currentUnit;
      chunkHeading = effectiveHeading(currentUnit, currentMdHeading);
    }
    chunkLines.push(line);
    chunkChars += line.length + 1;

    const atParagraphBreak = line.trim() === "" && (chunkLines.length >= CHUNK_TARGET_LINES || chunkChars >= CHUNK_TARGET_CHARS);
    const atHardCap = chunkLines.length >= CHUNK_TARGET_LINES * 2 || chunkChars >= CHUNK_TARGET_CHARS * 2;
    if (atParagraphBreak || atHardCap) {
      flush(lineNo);
    }
  }
  flush(lines.length);

  const unitAtLine = (line1Based: number): string | undefined => {
    if (unitRanges.length === 0 || line1Based < unitRanges[0]!.start) return undefined;
    let lo = 0;
    let hi = unitRanges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (unitRanges[mid]!.start <= line1Based) lo = mid + 1;
      else hi = mid - 1;
    }
    return hi >= 0 ? unitRanges[hi]!.unit || undefined : undefined;
  };

  return { chunks, unitAtLine };
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { rmSync(dbPath + suffix, { force: true }); } catch { /* ignore */ }
  }
}

function verifyDbReadable(db: Database): void {
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  const hasFiles = !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'").get();
  const version = (db.query("PRAGMA user_version").get() as { user_version: number } | null)?.user_version ?? 0;
  if (version !== SCHEMA_VERSION || !hasFiles) {
    throw new Error(`materials.sqlite schema mismatch: ${version}`);
  }
  db.query("SELECT count(*) FROM files").get();
  db.query("SELECT rowid FROM chunks_fts LIMIT 1").get();
}

function initializeDb(db: Database): void {
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`);
  const hasFiles = !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'").get();
  const version = (db.query("PRAGMA user_version").get() as { user_version: number } | null)?.user_version ?? 0;
  if (!hasFiles && version === 0) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE files (
          rel_path TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          ext TEXT NOT NULL
        );
        CREATE TABLE extractions (
          rel_path TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          max_chars INTEGER NOT NULL,
          parser_id TEXT NOT NULL,
          text_path TEXT NOT NULL,
          text_hash TEXT NOT NULL,
          digest TEXT NOT NULL,
          units INTEGER NOT NULL,
          characters INTEGER NOT NULL,
          truncated INTEGER NOT NULL
        );
        CREATE TABLE extraction_stamps (
          rel_path TEXT PRIMARY KEY,
          stamp TEXT NOT NULL
        );
        CREATE TABLE indexed_sources (
          rel_path TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          text_hash TEXT NOT NULL
        );
        CREATE TABLE chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rel_path TEXT NOT NULL,
          unit TEXT NOT NULL,
          heading TEXT NOT NULL,
          start_line INTEGER NOT NULL,
          end_line INTEGER NOT NULL,
          body TEXT NOT NULL
        );
        CREATE INDEX idx_chunks_rel_path ON chunks(rel_path, start_line);
        CREATE VIRTUAL TABLE chunks_fts USING fts5(
          rel_path,
          heading,
          tokens,
          tokenize='unicode61'
        );
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    })();
    return;
  }
  if (version !== SCHEMA_VERSION || !hasFiles) {
    throw new Error(`materials.sqlite schema mismatch: ${version}`);
  }
  db.query("SELECT count(*) FROM files").get();
  db.query("SELECT rowid FROM chunks_fts LIMIT 1").get();
}

function isTransientLockError(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? "");
  const message = String(error);
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code === "EBUSY"
    || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
}

function isCorruptionOrSchemaError(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? "");
  const message = String(error);
  return code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB" || code === "SQLITE_FORMAT"
    || /materials\.sqlite schema mismatch|SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|malformed database schema|vtable constructor failed/i.test(message);
}

function withMaterialsDb<T>(indexPath: string, work: (db: Database) => T, fallback: T, create = true, throwOnLock = false): T {
  const dbPath = materialsDbPath(indexPath);
  const parent = dirname(dbPath);
  if (!existsSync(parent)) return fallback;
  if (!create && !existsSync(dbPath)) return fallback;

  if (!create) {
    let db: Database | undefined;
    try {
      db = openReadable(dbPath, { strict: true });
      verifyDbReadable(db);
      return work(db);
    } catch (error) {
      log.warn(`资料检索库读取跳过 (${dbPath}): ${String(error)}`);
      return fallback;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let db: Database | undefined;
    try {
      db = openWritable(dbPath, { create: true, strict: true });
      if (process.platform !== "win32") {
        try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
      }
      initializeDb(db);
      return work(db);
    } catch (error) {
      try { db?.close(); } catch { /* ignore */ }
      db = undefined;
      if (isTransientLockError(error)) {
        if (throwOnLock) throw error;
        log.warn(`资料检索库暂时忙，跳过本次读写 (${dbPath}): ${String(error)}`);
        return fallback;
      }
      if (!isCorruptionOrSchemaError(error) || attempt === 1) {
        log.warn(`资料检索库读写跳过 (${dbPath}): ${String(error)}`);
        return fallback;
      }
      log.warn(`资料检索库损坏或格式不匹配，将重建 (${dbPath}): ${String(error)}`);
      removeDbFiles(dbPath);
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  return fallback;
}

async function withMaterialsDbAsync<T>(
  indexPath: string,
  work: (db: Database) => T,
  fallback: T,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; attempt <= ASYNC_LOCK_RETRIES; attempt++) {
    if (signal?.aborted || application.signal.aborted) return fallback;
    try {
      return withMaterialsDb(indexPath, work, fallback, true, true);
    } catch (error) {
      if (!isTransientLockError(error) || attempt === ASYNC_LOCK_RETRIES) {
        log.warn(`资料检索库暂时忙，跳过本次读写 (${materialsDbPath(indexPath)}): ${String(error)}`);
        return fallback;
      }
      await new Promise<void>(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
  return fallback;
}

async function prepareDocumentChunksAsync(
  relPath: string,
  content: string,
  signal?: AbortSignal,
): Promise<PreparedDocumentChunks> {
  const { chunks } = parseTextUnits(content);
  const pathTokens = tokenizeForFts(relPath);
  const rows: PreparedDocumentChunks["rows"] = [];
  let sliceStart = performance.now();
  for (const chunk of chunks) {
    if (performance.now() - sliceStart >= TOKENIZE_SLICE_MS) {
      await yieldEventLoop();
      signal?.throwIfAborted();
      sliceStart = performance.now();
    }
    const tokens = tokenizeForFts(chunk.body);
    const headingTokens = tokenizeForFts(chunk.heading);
    if (!tokens && !headingTokens && !pathTokens) continue;
    rows.push({ chunk, headingTokens, tokens });
  }
  return { pathTokens, rows };
}

function writePreparedDocumentChunks(
  db: Database,
  relPath: string,
  kind: "plain" | "extracted",
  size: number,
  mtimeMs: number,
  textHash: string,
  prepared: PreparedDocumentChunks,
): void {
  const existing = db.query(
    "SELECT kind, size, mtime_ms, text_hash FROM indexed_sources WHERE rel_path = ?"
  ).get(relPath) as { kind: string; size: number; mtime_ms: number; text_hash: string } | null;
  if (existing && existing.kind === kind && existing.size === size && existing.mtime_ms === mtimeMs && existing.text_hash === textHash) {
    return;
  }

  db.query("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE rel_path = ?)").run(relPath);
  db.query("DELETE FROM chunks WHERE rel_path = ?").run(relPath);

  const insertChunk = db.query(
    "INSERT INTO chunks (rel_path, unit, heading, start_line, end_line, body) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const insertFts = db.query(
    "INSERT INTO chunks_fts (rowid, rel_path, heading, tokens) VALUES (?, ?, ?, ?)"
  );

  for (const { chunk, headingTokens, tokens } of prepared.rows) {
    const info = insertChunk.run(relPath, chunk.unit, chunk.heading, chunk.startLine, chunk.endLine, chunk.body);
    insertFts.run(Number(info.lastInsertRowid), prepared.pathTokens, headingTokens, tokens);
  }

  db.query(
    "INSERT OR REPLACE INTO indexed_sources (rel_path, kind, size, mtime_ms, text_hash) VALUES (?, ?, ?, ?, ?)"
  ).run(relPath, kind, size, mtimeMs, textHash);
}

function purgeRelPath(db: Database, relPath: string): void {
  db.query("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE rel_path = ?)").run(relPath);
  db.query("DELETE FROM chunks WHERE rel_path = ?").run(relPath);
  db.query("DELETE FROM indexed_sources WHERE rel_path = ?").run(relPath);
  db.query("DELETE FROM extractions WHERE rel_path = ?").run(relPath);
  db.query("DELETE FROM extraction_stamps WHERE rel_path = ?").run(relPath);
  db.query("DELETE FROM files WHERE rel_path = ?").run(relPath);
}

async function readBoundedPlainFile(fullPath: string, maxBytes: number): Promise<string | null> {
  let handle;
  try {
    const info = await lstat(fullPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) return null;
    handle = await open(fullPath, "r");
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      application.signal.throwIfAborted();
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
      const { bytesRead } = await handle.read(buf);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    application.signal.throwIfAborted();
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function hasMaterialsDbSynced(indexPath: string, expectedFiles: number): boolean {
  const dbPath = materialsDbPath(indexPath);
  if (!existsSync(dbPath)) return false;
  return withMaterialsDb(indexPath, db => {
    const row = db.query("SELECT count(*) AS count FROM files").get() as { count: number } | null;
    return row?.count === expectedFiles;
  }, false, false);
}

/**
 * Synchronizes scanned workspace file entries into `materials.sqlite`, purges deleted/ignored files,
 * and incrementally indexes modified plain-text files within a bounded per-rebuild budget.
 * Tokenization and SQLite writes run in small cooperative batches so `/health`, Stream heartbeats,
 * and interactive messages are never stalled by large workspace refreshes.
 */
export async function syncMaterialsIndexDb(
  workspaceDir: string,
  indexPath: string,
  entries: readonly FileEntry[],
): Promise<void> {
  const snapshot = await withMaterialsDbAsync(indexPath, db => {
    const existingRows = db.query("SELECT rel_path, size, mtime_ms, ext FROM files").all() as {
      rel_path: string;
      size: number;
      mtime_ms: number;
      ext: string;
    }[];
    const indexedRows = db.query("SELECT rel_path, size, mtime_ms FROM indexed_sources WHERE kind = 'plain'").all() as {
      rel_path: string;
      size: number;
      mtime_ms: number;
    }[];
    return { existingRows, indexedRows };
  }, null as {
    existingRows: { rel_path: string; size: number; mtime_ms: number; ext: string }[];
    indexedRows: { rel_path: string; size: number; mtime_ms: number }[];
  } | null);
  if (!snapshot) return;

  const existing = new Map(snapshot.existingRows.map(row => [row.rel_path, row]));
  const currentPaths = new Set<string>();
  const changed: { entry: FileEntry; ext: string }[] = [];
  for (const entry of entries) {
    currentPaths.add(entry.path);
    const ext = extname(entry.path).toLowerCase();
    const prev = existing.get(entry.path);
    if (!prev || prev.size !== entry.size || prev.mtime_ms !== entry.mtime || prev.ext !== ext) {
      changed.push({ entry, ext });
    }
  }
  const removed: string[] = [];
  for (const row of snapshot.existingRows) {
    if (!currentPaths.has(row.rel_path)) removed.push(row.rel_path);
  }

  for (let i = 0; i < removed.length; i += PURGE_BATCH_SIZE) {
    if (application.signal.aborted) return;
    const batch = removed.slice(i, i + PURGE_BATCH_SIZE);
    await withMaterialsDbAsync(indexPath, db => {
      db.transaction(() => {
        for (const relPath of batch) purgeRelPath(db, relPath);
      })();
    }, undefined);
    if (i + PURGE_BATCH_SIZE < removed.length || changed.length > 0) await yieldEventLoop();
  }

  for (let i = 0; i < changed.length; i += UPSERT_BATCH_SIZE) {
    if (application.signal.aborted) return;
    const batch = changed.slice(i, i + UPSERT_BATCH_SIZE);
    await withMaterialsDbAsync(indexPath, db => {
      db.transaction(() => {
        const upsertFile = db.query(
          "INSERT OR REPLACE INTO files (rel_path, size, mtime_ms, ext) VALUES (?, ?, ?, ?)"
        );
        for (const { entry, ext } of batch) {
          upsertFile.run(entry.path, entry.size, entry.mtime, ext);
        }
      })();
    }, undefined);
    if (i + UPSERT_BATCH_SIZE < changed.length) await yieldEventLoop();
  }

  const indexedMap = new Map(snapshot.indexedRows.map(row => [row.rel_path, row]));
  const plainToRead: FileEntry[] = [];
  let budgetedBytes = 0;
  const newestFirst = [...entries].sort((a, b) => b.mtime - a.mtime);
  for (const entry of newestFirst) {
    const ext = extname(entry.path).toLowerCase();
    if (!PLAIN_TEXT_EXTENSIONS.has(ext) || entry.size > PLAIN_REBUILD_MAX_FILE_BYTES) continue;
    const indexed = indexedMap.get(entry.path);
    if (indexed && indexed.size === entry.size && indexed.mtime_ms === entry.mtime) continue;
    if (plainToRead.length >= PLAIN_REBUILD_MAX_FILES || budgetedBytes + entry.size > PLAIN_REBUILD_MAX_TOTAL_BYTES) continue;
    plainToRead.push(entry);
    budgetedBytes += entry.size;
  }

  if (plainToRead.length === 0) return;
  const root = resolve(workspaceDir);
  type ReadyPlain = { entry: FileEntry; hash: string; prepared: PreparedDocumentChunks };
  const pendingWrites: ReadyPlain[] = [];
  let pendingBytes = 0;
  const flushPlainWrites = async () => {
    if (pendingWrites.length === 0) return;
    const batch = pendingWrites.splice(0, pendingWrites.length);
    pendingBytes = 0;
    await withMaterialsDbAsync(indexPath, db => {
      db.transaction(() => {
        for (const { entry, hash, prepared } of batch) {
          writePreparedDocumentChunks(db, entry.path, "plain", entry.size, entry.mtime, hash, prepared);
        }
      })();
    }, undefined);
    await yieldEventLoop();
  };
  for (const entry of plainToRead) {
    if (application.signal.aborted) return;
    const content = await readBoundedPlainFile(join(root, entry.path), PLAIN_REBUILD_MAX_FILE_BYTES);
    if (content === null || application.signal.aborted) continue;
    const hash = createHash("sha256").update(content).digest("hex");
    let prepared: PreparedDocumentChunks;
    try {
      prepared = await prepareDocumentChunksAsync(entry.path, content, application.signal);
    } catch {
      if (application.signal.aborted) return;
      continue;
    }
    if (application.signal.aborted) return;
    pendingWrites.push({ entry, hash, prepared });
    pendingBytes += content.length;
    if (pendingWrites.length >= WRITE_BATCH_FILES || pendingBytes >= WRITE_BATCH_BYTES) {
      await flushPlainWrites();
    }
  }
  if (!application.signal.aborted) await flushPlainWrites();
}

export async function recordExtractionInDb(
  indexPath: string,
  record: ExtractionRecord,
  textContent?: string,
  signal?: AbortSignal,
): Promise<void> {
  const prepared = textContent !== undefined
    ? await prepareDocumentChunksAsync(record.relPath, textContent, signal)
    : undefined;
  signal?.throwIfAborted();
  await withMaterialsDbAsync(indexPath, db => {
    db.transaction(() => {
      db.query(
        `INSERT OR REPLACE INTO extractions (
          rel_path, size, mtime_ms, max_chars, parser_id, text_path, text_hash, digest, units, characters, truncated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        record.relPath,
        record.size,
        record.mtimeMs,
        record.maxChars,
        record.parserId,
        record.textPath,
        record.textHash,
        record.digest,
        record.units,
        record.characters,
        record.truncated ? 1 : 0,
      );
      db.query("INSERT OR REPLACE INTO extraction_stamps (rel_path, stamp) VALUES (?, ?)").run(record.relPath, record.stamp);
      if (prepared !== undefined) {
        writePreparedDocumentChunks(db, record.relPath, "extracted", record.size, record.mtimeMs, record.textHash, prepared);
      }
    })();
  }, undefined, signal);
}

export function loadExtractionsMap(indexPath: string): Map<string, ExtractionRecord> {
  return withMaterialsDb(indexPath, db => {
    const rows = db.query(
      `SELECT e.rel_path, e.size, e.mtime_ms, e.max_chars, e.parser_id, e.text_path, e.text_hash,
              e.digest, e.units, e.characters, e.truncated, COALESCE(s.stamp, '') AS stamp
       FROM extractions e
       LEFT JOIN extraction_stamps s ON s.rel_path = e.rel_path`
    ).all() as {
      rel_path: string;
      size: number;
      mtime_ms: number;
      max_chars: number;
      parser_id: string;
      text_path: string;
      text_hash: string;
      digest: string;
      units: number;
      characters: number;
      truncated: number;
      stamp: string;
    }[];
    const map = new Map<string, ExtractionRecord>();
    for (const row of rows) {
      map.set(row.rel_path, {
        relPath: row.rel_path,
        size: row.size,
        mtimeMs: row.mtime_ms,
        stamp: row.stamp,
        maxChars: row.max_chars,
        parserId: row.parser_id,
        textPath: row.text_path,
        textHash: row.text_hash,
        digest: row.digest,
        units: row.units,
        characters: row.characters,
        truncated: row.truncated !== 0,
      });
    }
    return map;
  }, new Map<string, ExtractionRecord>(), false);
}

export function lookupExtractionInDb(indexPath: string, relPath: string): ExtractionRecord | null {
  return withMaterialsDb(indexPath, db => {
    const row = db.query(
      `SELECT e.rel_path, e.size, e.mtime_ms, e.max_chars, e.parser_id, e.text_path, e.text_hash,
              e.digest, e.units, e.characters, e.truncated, COALESCE(s.stamp, '') AS stamp
       FROM extractions e
       LEFT JOIN extraction_stamps s ON s.rel_path = e.rel_path
       WHERE e.rel_path = ?`
    ).get(relPath) as {
      rel_path: string;
      size: number;
      mtime_ms: number;
      max_chars: number;
      parser_id: string;
      text_path: string;
      text_hash: string;
      digest: string;
      units: number;
      characters: number;
      truncated: number;
      stamp: string;
    } | null;
    if (!row) return null;
    return {
      relPath: row.rel_path,
      size: row.size,
      mtimeMs: row.mtime_ms,
      stamp: row.stamp,
      maxChars: row.max_chars,
      parserId: row.parser_id,
      textPath: row.text_path,
      textHash: row.text_hash,
      digest: row.digest,
      units: row.units,
      characters: row.characters,
      truncated: row.truncated !== 0,
    };
  }, null, false);
}

export interface IndexedSourceStamp {
  kind: string;
  size: number;
  mtimeMs: number;
}

export interface ContentIndexItem {
  relPath: string;
  kind: "plain" | "extracted";
  size: number;
  mtimeMs: number;
  textHash: string;
  content: string;
}

export function loadIndexedSourceStamps(indexPath: string): Map<string, IndexedSourceStamp> {
  return withMaterialsDb(indexPath, db => {
    const rows = db.query("SELECT rel_path, kind, size, mtime_ms FROM indexed_sources").all() as {
      rel_path: string;
      kind: string;
      size: number;
      mtime_ms: number;
    }[];
    const map = new Map<string, IndexedSourceStamp>();
    for (const row of rows) {
      map.set(row.rel_path, { kind: row.kind, size: row.size, mtimeMs: row.mtime_ms });
    }
    return map;
  }, new Map<string, IndexedSourceStamp>(), false);
}

export async function indexContentsInDb(
  indexPath: string,
  items: readonly ContentIndexItem[],
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  const pendingWrites: { item: ContentIndexItem; prepared: PreparedDocumentChunks }[] = [];
  let pendingBytes = 0;
  const flush = async () => {
    if (pendingWrites.length === 0) return;
    const batch = pendingWrites.splice(0, pendingWrites.length);
    pendingBytes = 0;
    await withMaterialsDbAsync(indexPath, db => {
      db.transaction(() => {
        for (const { item, prepared } of batch) {
          writePreparedDocumentChunks(db, item.relPath, item.kind, item.size, item.mtimeMs, item.textHash, prepared);
        }
      })();
    }, undefined, signal);
    await yieldEventLoop();
  };
  for (const item of items) {
    if (signal?.aborted || application.signal.aborted) return;
    let prepared: PreparedDocumentChunks;
    try {
      prepared = await prepareDocumentChunksAsync(item.relPath, item.content, signal ?? application.signal);
    } catch {
      if (signal?.aborted || application.signal.aborted) return;
      continue;
    }
    if (signal?.aborted || application.signal.aborted) return;
    pendingWrites.push({ item, prepared });
    pendingBytes += item.content.length;
    if (pendingWrites.length >= WRITE_BATCH_FILES || pendingBytes >= WRITE_BATCH_BYTES) {
      await flush();
    }
  }
  if (!signal?.aborted && !application.signal.aborted) await flush();
}

function recencyScore(mtimeMs: number, now: number): number {
  const ageDays = Math.max(0, now - mtimeMs) / 86_400_000;
  return 3.0 / (1 + ageDays / 30);
}

function scoreFilenameMatch(relPath: string, keywords: readonly string[] | undefined): number {
  if (!keywords?.length) return 0;
  const lowerPath = relPath.toLocaleLowerCase();
  const base = basename(lowerPath);
  const stem = basename(lowerPath, extname(lowerPath));
  const normStem = stem.replace(/[-_.\s]+/g, "");
  const normBase = base.replace(/[-_.\s]+/g, "");
  let score = 0;
  let matchedCount = 0;

  for (const raw of keywords) {
    const kw = raw.toLocaleLowerCase();
    if (!kw) continue;
    const normKw = kw.replace(/[-_.\s]+/g, "");
    let matched = false;
    if (stem === kw || (normKw.length >= 2 && normStem === normKw)) {
      score += 20;
      matched = true;
    } else if (stem.startsWith(kw) || (normKw.length >= 2 && normStem.startsWith(normKw))) {
      score += 12;
      matched = true;
    } else if (base.includes(kw) || (normKw.length >= 2 && normBase.includes(normKw))) {
      score += 8;
      matched = true;
    } else if (lowerPath.includes(kw)) {
      score += 3;
      matched = true;
    }
    if (matched) matchedCount++;
  }

  if (matchedCount > 0) {
    score += matchedCount * 6 + 2 / (1 + stem.length / 20);
  }
  return score;
}

function compareScoredEntries(
  a: { entry: FileEntry; score: number },
  b: { entry: FileEntry; score: number },
): number {
  const diff = b.score - a.score;
  if (Math.abs(diff) > 1e-4) return diff;
  const mtimeDiff = b.entry.mtime - a.entry.mtime;
  if (Math.abs(mtimeDiff) >= 1000) return mtimeDiff;
  return a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0;
}

/**
 * Ranks `materials_find` matches by filename/basename match quality + `mtime` recency (newest first on ties;
 * simultaneous sub-second writes fall back to path order for determinism).
 */
export function rankMaterialsFind(
  entries: readonly FileEntry[],
  keywords: readonly string[] | undefined,
  now = Date.now(),
): FileEntry[] {
  if (entries.length <= 1) return [...entries];
  return entries
    .map(entry => ({
      entry,
      score: scoreFilenameMatch(entry.path, keywords) + recencyScore(entry.mtime, now),
    }))
    .sort(compareScoredEntries)
    .map(item => item.entry);
}

/**
 * Ranks `materials_grep` candidate files using FTS5 BM25 (path + heading + body tokens) +
 * filename match boost + `mtime` recency so newer/higher-relevance files win before hit/byte caps.
 */
export function rankMaterialsGrep(
  indexPath: string,
  entries: readonly FileEntry[],
  keywords: readonly string[],
  mode: "any" | "all" = "any",
  now = Date.now(),
): FileEntry[] {
  if (entries.length <= 1) return [...entries];

  const clauses = keywords.map(buildKeywordFtsClause).filter((c): c is string => c !== null);
  const ftsScores = new Map<string, number>();

  if (clauses.length > 0) {
    const anyExpr = clauses.length === 1 ? clauses[0]! : clauses.join(" OR ");
    const allExpr = mode === "all" && clauses.length > 1 ? clauses.join(" AND ") : null;

    withMaterialsDb(indexPath, db => {
      const rows = db.query(
        `WITH matched AS MATERIALIZED (
           SELECT rowid, -bm25(chunks_fts, 4.0, 2.5, 1.0) AS score
           FROM chunks_fts
           WHERE chunks_fts MATCH ?
         )
         SELECT c.rel_path AS relPath,
                MAX(m.score) AS bestBm25,
                SUM(m.score) AS sumBm25
         FROM matched m
         JOIN chunks c ON c.id = m.rowid
         GROUP BY c.rel_path`
      ).all(anyExpr) as { relPath: string; bestBm25: number; sumBm25: number }[];

      for (const row of rows) {
        const best = Number.isFinite(row.bestBm25) ? Math.max(0, row.bestBm25) : 0;
        const sum = Number.isFinite(row.sumBm25) ? Math.max(0, row.sumBm25) : 0;
        ftsScores.set(row.relPath, 10 + best * 4 + Math.min(sum, best * 5));
      }

      if (allExpr) {
        const strictRows = db.query(
          `WITH matched AS MATERIALIZED (
             SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?
           )
           SELECT DISTINCT c.rel_path AS relPath
           FROM matched m
           JOIN chunks c ON c.id = m.rowid`
        ).all(allExpr) as { relPath: string }[];
        for (const row of strictRows) {
          ftsScores.set(row.relPath, (ftsScores.get(row.relPath) ?? 10) + 25);
        }
      }
    }, undefined, false);
  }

  return entries
    .map(entry => ({
      entry,
      score:
        (ftsScores.get(entry.path) ?? 0) +
        scoreFilenameMatch(entry.path, keywords) * 0.8 +
        recencyScore(entry.mtime, now),
    }))
    .sort(compareScoredEntries)
    .map(item => item.entry);
}
