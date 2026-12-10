// Only a durable job receipt authorizes cleanup. Never scan system TEMP by prefix or age.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishJson } from "../lib/atomic-file.ts";
import { log } from "../core/log.ts";

export interface OfficeProfileRemoval {
  name: string;
  status: "removed" | "deferred" | "refused";
  reason?: string;
  completedEarlier?: true;
}

const owner = randomBytes(16).toString("hex");
const marker = ".mixin-office-owner.json";
type Receipt = { version: 1; id: string; owner: string; pid: number; incarnation?: string; tempRoot: string; systemRoot: string };
const retryAfter = new Map<string, number>();
const announced = new Map<string, number>();

async function linuxIncarnation(pid: number): Promise<string> {
  const [boot, namespace, raw] = await Promise.all([readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    readlink(`/proc/${pid}/ns/pid`), readFile(`/proc/${pid}/stat`, "utf8")]);
  const start = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/)[19];
  if (!/^\d+$/.test(start ?? "")) throw new Error("无法读取 Office 所有者的进程世代");
  return `${boot.trim()}:${namespace}:${start}`;
}

/** The owner's process identity across PID reuse, where the platform gives one cheaply. */
async function incarnation(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") return linuxIncarnation(pid);
  return undefined;
}

async function ownerLive(receipt: Receipt): Promise<boolean> {
  try {
    if (process.platform !== "win32" && receipt.incarnation !== undefined) return await incarnation(receipt.pid) === receipt.incarnation;
    // Windows receipts (and any without start identity) fall back to checking whether the PID is still alive.
    process.kill(receipt.pid, 0); return true;
  } catch (error) { return !["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? ""); }
}

/** Read a small regular file without following symlinks or blocking on a writerless FIFO. */
async function readSmallRegularFile(path: string): Promise<string | undefined> {
  const before = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (before === undefined) return undefined;
  if (before.isSymbolicLink()) {
    throw Object.assign(new Error(`ELOOP: symbolic link not allowed, open '${path}'`), { code: "ELOOP" });
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.size > 1024n * 1024n || info.dev !== before.dev || info.ino !== before.ino) {
      throw new Error(`not a small regular file: ${path}`);
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

const JOURNAL = ".office-jobs", RECEIPT = /^[a-f0-9]{16}\.json$/;

async function journalRoot(tempDir: string) {
  const temp = await realpath(tempDir), root = join(temp, JOURNAL);
  await mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  const info = await lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory() || await realpath(root) !== root) {
    throw new Error("Office 清理记录目录不是普通目录");
  }
  return { temp, root };
}

async function writeNew(path: string, value: Receipt) {
  const temporary = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    await link(temporary, path);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
}

async function removeOwned(root: string, receipt: Receipt): Promise<OfficeProfileRemoval> {
  const name = `mixin-office-${receipt.id}`;
  const sysStat = await lstat(receipt.systemRoot);
  if (sysStat.isSymbolicLink() || !sysStat.isDirectory()) {
    throw new Error("Office 系统临时目录不是普通目录");
  }
  const path = join(receipt.systemRoot, name);
  const dirStat = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  let result: OfficeProfileRemoval;
  if (dirStat === undefined) {
    result = { name, status: "removed", completedEarlier: true };
  } else {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error("Office 配置目录身份已变化，保留清理记录");
    }
    const mark = await readSmallRegularFile(join(path, marker));
    if (!mark) {
      // mkdir, or the marker's creation, may have completed before its content. Only an otherwise empty directory is safe here.
      if ((await readdir(path)).some(entry => entry !== marker)) {
        throw new Error("Office 所有权标记缺失，保留清理记录");
      }
    } else if (JSON.stringify(JSON.parse(mark)) !== JSON.stringify(receipt)) {
      throw new Error("Office 所有权标记不匹配，保留清理记录");
    }
    const verifyStat = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (verifyStat === undefined) {
      result = { name, status: "removed", completedEarlier: true };
    } else if (verifyStat.isSymbolicLink() || !verifyStat.isDirectory() || verifyStat.dev !== dirStat.dev || verifyStat.ino !== dirStat.ino) {
      throw new Error("Office 配置目录身份已变化，保留清理记录");
    } else {
      try {
        await rm(path, { recursive: true, force: true });
        result = { name, status: "removed" };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!code || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code)) throw error;
        result = { name, status: "deferred", reason: String(error) };
      }
    }
  }
  if (result.status === "removed") {
    await rm(join(root, receipt.id + ".json"), { force: true });
    await rm(join(root, receipt.id + ".deferred.json"), { force: true });
    retryAfter.delete(join(root, receipt.id));
  } else {
    await publishJson(join(root, receipt.id + ".deferred.json"), { version: 1, id: receipt.id, result, attemptedAt: Date.now() });
    retryAfter.set(join(root, receipt.id), Date.now() + 60_000);
  }
  return result;
}

/** Record the planned path before mkdir; the receipt lives in the caller's persistent member tmp. */
export async function createOfficeProfile(tempDir: string): Promise<{ path: string; close(): Promise<OfficeProfileRemoval> }> {
  const { temp, root } = await journalRoot(tempDir);
  const receipt: Receipt = { version: 1, id: randomBytes(8).toString("hex"), owner, pid: process.pid,
    incarnation: await incarnation(process.pid),
    tempRoot: temp, systemRoot: await realpath(tmpdir()) };
  await writeNew(join(root, receipt.id + ".json"), receipt);
  const path = join(receipt.systemRoot, `mixin-office-${receipt.id}`);
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) {
    // Nothing was made: the receipt has nothing to clean.
    await rm(join(root, receipt.id + ".json"), { force: true });
    throw error;
  }
  await writeNew(join(path, marker), receipt);
  let confirmed: OfficeProfileRemoval | undefined, closing: Promise<OfficeProfileRemoval> | undefined;
  return { path, close: () => confirmed ? Promise.resolve(confirmed) : closing ??= removeOwned(root, receipt).then(result => {
    if (result.status === "removed") confirmed = result;
    return result;
  }).finally(() => { closing = undefined; }) };
}

/** Call before group scheduling resumes and during idle maintenance. Live owners and unproved paths are left alone. */
export async function recoverOfficeProfiles(tempDir: string, report?: (deferred: number) => void): Promise<number> {
  try { await lstat(tempDir); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
  // Receipts are written only under a journal `createOfficeProfile` made first. Without a receipt listed there is nothing
  // to recover: a space's preparation neither creates the journal in every member's tmp nor resolves it. Anything else
  // than a listing or a missing journal goes on to the checks below, which refuse it.
  const listed = await readdir(join(tempDir, JOURNAL)).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : undefined);
  if (listed !== undefined && !listed.some(name => RECEIPT.test(name))) return 0;
  const { temp, root } = await journalRoot(tempDir), systemRoot = await realpath(tmpdir());
  let removed = 0, deferred = 0, refusal: unknown;
  for (const name of await readdir(root)) {
    if (!RECEIPT.test(name)) continue;
    let receipt: Receipt;
    try {
      const raw = await readSmallRegularFile(join(root, name));
      if (raw === undefined) continue;
      receipt = JSON.parse(raw) as Receipt;
      if (!receipt || typeof receipt !== "object" || receipt.version !== 1 || receipt.id + ".json" !== name
        || !/^[a-f0-9]{32}$/.test(receipt.owner) || !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0
        || receipt.incarnation !== undefined && (typeof receipt.incarnation !== "string" || !receipt.incarnation || receipt.incarnation.length > 256)) {
        log.warn(`跳过身份不匹配的 Office 清理记录 ${name}，保留目录`);
        continue;
      }
      // A restored backup can carry a receipt from a different machine/root. Keep it; it grants no authority here.
      if (receipt.tempRoot !== temp || receipt.systemRoot !== systemRoot) continue;
      if (receipt.owner === owner) { if (retryAfter.has(join(root, receipt.id))) deferred++; continue; }
      if (await ownerLive(receipt)) continue;
      const key = join(root, receipt.id);
      if ((retryAfter.get(key) ?? 0) > Date.now()) { deferred++; continue; }
      const deferredRaw = await readSmallRegularFile(join(root, receipt.id + ".deferred.json"));
      if (deferredRaw !== undefined) {
        const record = JSON.parse(deferredRaw) as { version?: unknown; id?: unknown; attemptedAt?: unknown } | null;
        if (!record || typeof record !== "object" || record.version !== 1 || record.id !== receipt.id || !Number.isFinite(record.attemptedAt)) {
          log.warn(`跳过损坏的 Office 延后记录 ${receipt.id}.deferred.json`);
          continue;
        }
        if ((record.attemptedAt as number) + 60_000 > Date.now()) { deferred++; continue; }
      }
    } catch (error) {
      log.warn(`跳过损坏或不可读的 Office 清理记录 ${name}：${String(error)}`);
      continue;
    }
    try {
      const result = await removeOwned(root, receipt);
      if (result.status === "removed") removed++; else deferred++;
    } catch (error) {
      log.warn(`Office 配置目录清理被拒绝（${name}），保留记录：${String(error)}`);
      refusal ??= error;
    }
  }
  if (report && announced.get(root) !== deferred) { announced.set(root, deferred); if (deferred) report(deferred); }
  if (refusal !== undefined) throw refusal;
  return removed;
}
