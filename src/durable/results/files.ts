// Result directories in a member's service-owned artifacts root: the files a tool call hands to the
// member (codemode's full output and images, MCP's large results and images, generated images).
//
// Each call that saves a file gets a directory `codemode/<task>-<call>/` below the member's base directory, which the
// member's `read` tool can open read-only while member `write`/`edit`/`bash` cannot modify it, and no other member can
// read it. Ownership is committed (./ownership.ts) before the first file is created. Each file is written to an
// exclusive temporary name (`wx`, 0600), synced, closed and renamed into place so a path never names a partial file.
// Links along `baseDir`, `codemode/` or the call directory are refused via `lstat` + `realpath` before creating or
// removing anything.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { isPathInside } from "../../contracts/paths.ts";
import type { DirectoryRemoval } from "../../core/reclamation.ts";
import type { ReferenceText } from "../../core/reference-text.ts";

const IMAGE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const BASH_LOG_NAME = /^pi-bash-[A-Za-z0-9_.-]+\.log$/;
const REFUSED = "results are only written inside the caller's artifacts directory";
const fold = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;

/** Directory name of one call: unique per task in the space's database; the call ID made path-safe. */
export function resultsDirName(taskId: number, callId: string): string {
  return `${taskId}-${callId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80)}`;
}

/** Whether `name` is a result directory name (`resultsDirName`). */
function isResultsDirName(name: string): boolean {
  return /^\d+-[A-Za-z0-9_.-]+$/.test(name);
}

/** Results root of a member: the call directories live directly under it. */
export function resultsRoot(baseDir: string): string {
  return join(baseDir, "codemode");
}

function refused(path: string, why = "is a link or not a directory"): Error {
  return Object.assign(new Error(`${path} ${why}: ${REFUSED}`), { code: "ENOTDIR" });
}

function gone(path: string): Error {
  return new Error(`${path} no longer names what this call wrote there (moved or replaced): ${REFUSED}`);
}

/** Names compare as the volume compares them: Windows without case, Linux with case. */
function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function ensurePlainDirectory(path: string, expectedReal?: string): Promise<string> {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isDirectory())) {
    throw refused(path);
  }
  if (existing === undefined) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) throw refused(path);
  const actual = await realpath(path);
  if (expectedReal !== undefined && !samePath(actual, expectedReal)) throw refused(path);
  return actual;
}

async function verifyPlainDirectory(path: string, expectedReal?: string): Promise<string> {
  const info = await lstat(path).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) throw refused(path);
  const actual = await realpath(path).catch(() => undefined);
  if (!actual || (expectedReal !== undefined && !samePath(actual, expectedReal))) throw refused(path);
  return actual;
}

/** The files of one call in a member's service-owned artifacts directory. */
export class ResultFiles {
  readonly dir: string;
  #prepared: Promise<string> | undefined;
  #active = 0;
  #idle: (() => void) | undefined;
  #released = false;
  #releasing: Promise<void> | undefined;
  readonly #outputs = new Set<string>();

  constructor(private readonly baseDir: string, readonly name: string, private readonly register?: () => Promise<void>) {
    this.dir = join(resultsRoot(baseDir), name);
  }

  async #prepare(): Promise<string> {
    this.#prepared ??= (async () => {
      await this.register?.();
      const baseExisting = await lstat(this.baseDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (baseExisting !== undefined && (baseExisting.isSymbolicLink() || !baseExisting.isDirectory())) {
        throw refused(this.baseDir);
      }
      if (baseExisting === undefined) {
        await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
      }
      const baseReal = await verifyPlainDirectory(this.baseDir);
      const rootDir = resultsRoot(this.baseDir);
      await ensurePlainDirectory(rootDir, join(baseReal, "codemode"));
      await ensurePlainDirectory(this.dir, join(baseReal, "codemode", this.name));
      return baseReal;
    })();
    return this.#prepared;
  }

  async #use<T>(work: (baseReal: string) => Promise<T>): Promise<T> {
    if (this.#released) throw new Error("the call's results directory is no longer held");
    this.#active++;
    try {
      const baseReal = await this.#prepare();
      await verifyPlainDirectory(this.baseDir, baseReal);
      await verifyPlainDirectory(resultsRoot(this.baseDir), join(baseReal, "codemode"));
      await verifyPlainDirectory(this.dir, join(baseReal, "codemode", this.name));
      return await work(baseReal);
    } finally {
      if (--this.#active === 0) this.#idle?.();
    }
  }

  /** Verify every saved output file is still a non-symlink regular file inside the verified base directory. */
  async recheck(): Promise<Map<string, string>> {
    const stale = new Map<string, string>();
    const baseReal = await this.#prepared?.catch(() => undefined);
    if (baseReal === undefined) return stale;
    for (const path of this.#outputs) {
      const info = await lstat(path).catch(() => undefined);
      const real = await realpath(path).catch(() => undefined);
      if (!info || info.isSymbolicLink() || !info.isFile() || !real || !isPathInside(real, baseReal)) {
        stale.set(path, gone(path).message);
      }
    }
    return stale;
  }

  /** Wait for any in-flight write to finish and forbid subsequent writes. Idempotent. */
  release(): Promise<void> {
    this.#releasing ??= (async () => {
      this.#released = true;
      if (this.#active > 0) await new Promise<void>(resolve => { this.#idle = resolve; });
      await this.#prepared?.catch(() => undefined);
    })();
    return this.#releasing;
  }

  /**
   * Save an output file under `name` (a plain file name): exclusive temporary file (`wx`, 0600), sync, close, rename
   * into place. Returns its path, verified to be a regular file inside `baseDir`.
   */
  async saveOutput(name: string, data: Uint8Array): Promise<string> {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name) || name.startsWith(".") || name.endsWith(".tmp")) {
      throw new Error(`invalid result file name ${JSON.stringify(name)}`);
    }
    return this.#use(async (baseReal) => {
      const tmpPath = join(this.dir, `${name}.${randomBytes(6).toString("hex")}.tmp`);
      const finalPath = join(this.dir, name);
      const handle = await open(tmpPath, "wx", 0o600);
      let written = false;
      try {
        await handle.writeFile(data);
        await handle.sync();
        written = true;
      } finally {
        await handle.close().catch(error => { if (written) throw error; });
        if (!written) await unlink(tmpPath).catch(() => {});
      }
      try {
        await rename(tmpPath, finalPath);
      } catch (error) {
        await unlink(tmpPath).catch(() => {});
        throw error;
      }
      const info = await lstat(finalPath).catch(() => undefined);
      const real = await realpath(finalPath).catch(() => undefined);
      if (!info || info.isSymbolicLink() || !info.isFile() || !real || !isPathInside(real, baseReal)) {
        throw gone(finalPath);
      }
      this.#outputs.add(finalPath);
      return finalPath;
    });
  }

  /** Save the full output text as `output.txt`; returns its path. */
  saveOutputText(text: string): Promise<string> {
    return this.saveOutput("output.txt", Buffer.from(text, "utf8"));
  }

  /** Save image `k` of the output as `output-<k>.<ext>`; returns its path. */
  saveOutputImage(k: number, data: Buffer, mimeType: string): Promise<string> {
    return this.saveOutput(`output-${k}.${IMAGE_EXTENSIONS[mimeType] ?? "bin"}`, data);
  }
}

/**
 * Remove a member's result directories last changed before `before` (epoch ms; `Infinity` removes all, for `/clear`).
 * Only non-symlink directories named like `resultsDirName` directly under `resultsRoot(baseDir)` are removed; links are
 * never followed.
 */
export async function removeResultDirectories(baseDir: string, before: number, policy?: {
  registered: ReadonlySet<string>;
  protected: ReadonlySet<string>;
  expire(names: string[]): Promise<void>;
  record?(results: DirectoryRemoval[]): Promise<void>;
}): Promise<string[]> {
  const results: DirectoryRemoval[] = [];
  const finish = async () => {
    await policy?.record?.(results);
    return results.filter(result => result.status === "removed").map(result => result.name);
  };
  const rootDir = resultsRoot(baseDir);
  let baseReal: string;
  try {
    const baseInfo = await lstat(resolve(baseDir));
    if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) return finish();
    baseReal = await realpath(baseDir);
    const rootInfo = await lstat(rootDir);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return finish();
    const rootReal = await realpath(rootDir);
    if (!samePath(rootReal, join(baseReal, "codemode"))) return finish();
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return finish();
    throw error;
  }
  const names = (await readdir(rootDir)).sort();
  for (const name of names) {
    if (!isResultsDirName(name) || policy && (!policy.registered.has(name) || policy.protected.has(name))) continue;
    const entryPath = join(rootDir, name);
    const info = await lstat(entryPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isDirectory()) {
      results.push({ name, status: "refused", reason: "entry-is-not-a-directory" });
      continue;
    }
    const indexInfo = await lstat(join(entryPath, "index.txt")).catch((error: NodeJS.ErrnoException) => {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code ?? "")) return undefined;
      throw error;
    });
    const changedAt = Math.max(Number(info.mtimeMs), indexInfo?.isFile() && !indexInfo.isSymbolicLink() ? indexInfo.mtimeMs : 0);
    if (changedAt >= before) continue;
    // Keep expiry commit failures outside the recoverable filesystem-error path.
    await policy?.expire([name]);
    // Re-verify neither `codemode/` nor the call directory was replaced by a symlink/other entity while committing expiry.
    const rootNow = await lstat(rootDir).catch(() => undefined);
    const rootRealNow = rootNow && !rootNow.isSymbolicLink() && rootNow.isDirectory() ? await realpath(rootDir).catch(() => undefined) : undefined;
    if (!rootRealNow || !samePath(rootRealNow, join(baseReal, "codemode"))) {
      results.push({ name, status: "refused", reason: "results-root-moved-or-replaced" });
      continue;
    }
    const entryNow = await lstat(entryPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "missing" as const;
      throw error;
    });
    if (entryNow === "missing") {
      results.push({ name, status: "removed", completedEarlier: true });
      continue;
    }
    if (entryNow.isSymbolicLink() || !entryNow.isDirectory() || entryNow.dev !== info.dev || entryNow.ino !== info.ino) {
      results.push({ name, status: "refused", reason: "entry-moved-or-replaced" });
      continue;
    }
    try {
      await rm(entryPath, { recursive: true, force: true });
      results.push({ name, status: "removed" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !["EBUSY", "EPERM", "EACCES", "ENOENT", "ENOTDIR", "ENOTEMPTY"].includes(code)) throw error;
      results.push({ name, status: "deferred", reason: String(error) });
    }
  }
  return finish();
}

/**
 * Remove expired, unreferenced `bash-logs/pi-bash-*.log` spill files under a member's artifacts directory.
 * Refuses symlinks on `baseDir`, `bash-logs/` and every log file.
 */
export async function removeBashLogs(baseDir: string, before: number, references: ReferenceText): Promise<string[]> {
  const logsDir = join(baseDir, "bash-logs");
  let baseReal: string;
  let dirReal: string;
  try {
    const baseInfo = await lstat(resolve(baseDir));
    if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) return [];
    baseReal = await realpath(baseDir);
    const dirInfo = await lstat(logsDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return [];
    dirReal = await realpath(logsDir);
    if (!samePath(dirReal, join(baseReal, "bash-logs"))) return [];
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
  const removed: string[] = [];
  const logicalRoot = resolve(logsDir);
  const prefixes = [...new Set([logicalRoot, dirReal])].map(dir => ({ dir, prefix: fold(dir + sep) }));
  for (const name of (await readdir(logsDir)).sort()) {
    if (!BASH_LOG_NAME.test(name)) continue;
    const filePath = join(logsDir, name);
    const info = await lstat(filePath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    if (Number(info.mtimeMs) >= before) continue;
    if (prefixes.some(({ dir, prefix }) => references.includes(fold(join(dir, name)), prefix))) continue;
    try {
      await unlink(filePath);
      removed.push(name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !["EBUSY", "EPERM", "EACCES", "ENOENT"].includes(code)) throw error;
    }
  }
  return removed;
}
