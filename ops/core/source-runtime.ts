// An immutable source package: all lazy workers and read helpers stay on the version which opened this console.
// This deliberately copies no data/, .env, node_modules, logs or exports. Bun and the browser bundle are separate.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

const TREES = ["console", "ops", "scripts", "src"];
const FILES = ["package.json", "bun.lock", "Dockerfile", "pyproject.toml", "uv.lock", ".python-version"];
const CODE = new Set([".ts", ".tsx", ".js", ".mjs", ".sh", ".ps1", ".py", ".json", ".css", ".svg", ".md", ".txt", ".conf"]);
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

const FILE_HASH_CACHE_MAX = 16_384;
/** Settled file stat → SHA-256 hex. Files modified within RACY_NS of now are hashed fresh to avoid same-tick stat collisions. */
const fileHashCache = new Map<string, string>();
const RACY_NS = 50_000_000n;

type SourceEntry = { name: string; path: string; size: number; digest: string };

function sourceEntries(project: string): SourceEntry[] {
  const base = resolve(project), nowNs = BigInt(Date.now()) * 1_000_000n;
  const rows: SourceEntry[] = [];
  let totalSize = 0;
  const recordFile = (name: string, path: string) => {
    const info = lstatSync(path, { bigint: true });
    if (info.isSymbolicLink()) throw new Error("控制台运行包的源码包含链接，拒绝固定版本");
    const fileSize = Number(info.size);
    if (!info.isFile() || fileSize > 32 * 1024 * 1024 || (totalSize += fileSize) > 128 * 1024 * 1024) {
      throw new Error("控制台源码文件类型或大小异常");
    }
    const key = `${base}\0${name}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}`;
    let digest = fileHashCache.get(key);
    if (digest !== undefined) {
      fileHashCache.delete(key);
      fileHashCache.set(key, digest);
    } else {
      digest = hash(readFileSync(path));
      if (info.mtimeNs + RACY_NS < nowNs && info.ctimeNs + RACY_NS < nowNs) {
        if (fileHashCache.size >= FILE_HASH_CACHE_MAX) fileHashCache.delete(fileHashCache.keys().next().value!);
        fileHashCache.set(key, digest);
      }
    }
    rows.push({ name, path, size: fileSize, digest });
  };
  const visitDir = (name: string, path: string) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error("控制台运行包的源码包含链接，拒绝固定版本");
    if (!info.isDirectory()) {
      if (FILES.includes(name) || CODE.has(extname(name)) || name.endsWith("/LICENSE")) recordFile(name, path);
      return;
    }
    const children = readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of children) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const childName = name + "/" + entry.name, childPath = join(path, entry.name);
      if (entry.isSymbolicLink()) throw new Error("控制台运行包的源码包含链接，拒绝固定版本");
      if (entry.isDirectory()) { visitDir(childName, childPath); continue; }
      if (!CODE.has(extname(childName)) && !childName.endsWith("/LICENSE")) continue;
      recordFile(childName, childPath);
    }
  };
  for (const name of TREES) visitDir(name, join(base, name));
  for (const name of FILES) {
    try {
      const path = join(base, name), info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error("控制台运行包的源码包含链接，拒绝固定版本");
      if (info.isDirectory()) visitDir(name, path);
      else recordFile(name, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

const digestOf = (rows: readonly Pick<SourceEntry, "name" | "digest">[]) => hash(JSON.stringify(rows.map(row => [row.name, row.digest])));
export function codeDigest(project: string): string { return digestOf(sourceEntries(project)); }

export function freezeRuntime(consoleDir: string, project: string): { root: string; digest: string } {
  const rows = sourceEntries(project), digest = digestOf(rows), parent = join(consoleDir, "runtime"), root = join(parent, "source-" + digest);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  let exists = false;
  try { const stat = lstatSync(root); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("固定版本运行包路径异常"); exists = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (!exists) {
    // The enclosing runtime directory stays private. Only these non-secret code trees may be bind-mounted read-only
    // into the service image, whose numeric user can differ from the host operator (rootful Docker).
    const stage = join(parent, ".source-" + randomUUID()); mkdirSync(stage, { mode: 0o755 });
    try {
      const directories = new Set([stage]);
      for (const row of rows) {
        const path = join(stage, row.name), dir = dirname(path);
        if (!directories.has(dir)) {
          mkdirSync(dir, { recursive: true, mode: 0o755 });
          for (let cur = dir; cur !== stage && !directories.has(cur); cur = dirname(cur)) directories.add(cur);
        }
        const bytes = readFileSync(row.path);
        if (bytes.length !== row.size || hash(bytes) !== row.digest) throw new Error("固定运行包期间源码变化，请重新启动控制台");
        writeFileSync(path, bytes, { mode: 0o644, flag: "wx" });
        if (process.platform !== "win32") chmodSync(path, 0o644);
      }
      if (process.platform !== "win32") for (const dir of directories) chmodSync(dir, 0o755);
      if (codeDigest(project) !== digest) throw new Error("固定运行包期间源码变化，请重新启动控制台");
      try { renameSync(stage, root); }
      catch (error) {
        const accepted = process.platform === "win32" ? ["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"] : ["EEXIST", "ENOTEMPTY"];
        if (!accepted.includes((error as NodeJS.ErrnoException).code ?? "") || codeDigest(root) !== digest) throw error;
      }
    } finally { rmSync(stage, { recursive: true, force: true }); }
  } else {
    if (codeDigest(root) !== digest) throw new Error("固定版本运行包摘要不符，已保留现场");
    // Reuse is use: pruneRuntimes keeps what was frozen or reused within its window.
    try { const now = new Date(); utimesSync(root, now, now); } catch { /* another identity's package: its age counts from creation */ }
  }
  return { root: resolve(root), digest };
}

const UNUSED_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Removes frozen versions (source-<digest>, executor bundles <digest>/ and stages left by an interrupted freeze) that are not
 * in `keep` and were not frozen or reused within 7 days. The caller holds deploy.lock and has found no unfinished task, open
 * transaction or unfinished maintenance, so nothing else can still name one. Each is first renamed aside, so a removal that
 * stops part-way never leaves a damaged package under its digest; what is left aside goes at the next prune.
 */
export function pruneRuntimes(consoleDir: string, keep: ReadonlySet<string>, now = Date.now()): string[] {
  const parent = join(consoleDir, "runtime"), removed: string[] = [];
  let names: string[];
  try { names = readdirSync(parent); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return removed; throw error; }
  for (const name of names) {
    const path = join(parent, name);
    if (/^\.removed-[a-f0-9-]{36}$/.test(name)) { try { rmSync(path, { recursive: true, force: true }); } catch { /* next prune */ } continue; }
    const match = /^(?:source-)?([a-f0-9]{64})$|^\.source-[a-f0-9-]{36}$/.exec(name);
    if (!match || match[1] && keep.has(match[1])) continue;
    const info = lstatSync(path);
    if (!info.isDirectory() || now - info.mtimeMs < UNUSED_MS) continue;
    const aside = join(parent, ".removed-" + randomUUID());
    try { renameSync(path, aside); } catch { continue; }
    removed.push(name);
    try { rmSync(aside, { recursive: true, force: true }); } catch { /* next prune */ }
  }
  return removed;
}

/** Once changed (including unreadable), never unlock an old session even if a rollback restores identical bytes. */
export class CodeFence {
  private stale = false;
  private checkedAt = Number.NEGATIVE_INFINITY;
  constructor(readonly project: string, readonly expected: string, readonly changed: () => void = () => {}, private readonly now: () => number = () => performance.now()) {}
  /** A full check hashes the whole source tree on the event loop; a read may rely on one that passed within `recentMs`. */
  current(recentMs = 0): boolean {
    if (this.stale) return false;
    const started = this.now();
    if (started - this.checkedAt < recentMs) return true;
    try { if (codeDigest(this.project) === this.expected) { this.checkedAt = started; return true; } } catch { /* unreadable fails closed */ }
    this.stale = true; this.changed(); return false;
  }
}
