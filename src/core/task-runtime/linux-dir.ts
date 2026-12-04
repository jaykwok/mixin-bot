// Linux-only `/proc/self/fd` directory helper for isolated task directories (`RootlessTasks`).
// Each directory below `base` is created and opened through its held parent (`O_DIRECTORY | O_NOFOLLOW`), and entries are
// reached via `/proc/self/fd/<fd>/<name>` so path swaps cannot redirect reads, marker writes or permitted removals.
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type DirectoryRemoval, type Identity, type RemovalPermit, sameIdentity } from "../reclamation.ts";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const REFUSED = "isolated task directories must stay plain directories under the held root";

interface NewFile {
  readonly handle: FileHandle;
  readonly identity: Identity;
  close(): Promise<void>;
}

interface RemovalPolicy {
  requireRemoval?: boolean;
  permit?: RemovalPermit;
  select(name: string): boolean;
  beforeRemove(name: string, entries: Pick<Entries, "read">, identity: Identity): Promise<boolean>;
}

export interface Entries {
  read(name: string): Promise<string | undefined>;
  create(name: string): Promise<NewFile>;
  removeDirectories(policy: RemovalPolicy): Promise<DirectoryRemoval[]>;
}

export class HeldDirectory {
  #users = 0;
  #idle: (() => void) | undefined;
  #released = false;
  #releasing: Promise<void> | undefined;

  constructor(
    readonly identity: Identity,
    private readonly entries: Entries,
    private readonly close: () => Promise<void>,
  ) {}

  async use<T>(work: (entries: Entries) => Promise<T>): Promise<T> {
    if (this.#released) throw new Error("the isolated task directory is no longer held");
    this.#users++;
    try {
      return await work(this.entries);
    } finally {
      if (--this.#users === 0) this.#idle?.();
    }
  }

  release(): Promise<void> {
    this.#releasing ??= (async () => {
      this.#released = true;
      if (this.#users > 0) await new Promise<void>((resolve) => { this.#idle = resolve; });
      await this.close();
    })();
    return this.#releasing;
  }
}

function refused(path: string, why: string): Error {
  return Object.assign(new Error(`${path} ${why}: ${REFUSED}`), { code: "ENOTDIR" });
}

function failed(what: string, code: string, cause?: unknown): Error {
  return Object.assign(new Error(`could not ${what}: ${code}`, { cause }), { code });
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
}

export async function holdDirectory(base: string, names: readonly string[], create = true): Promise<HeldDirectory> {
  if (process.platform !== "linux") throw new Error(`isolated task directories require Linux (/proc/self/fd), not ${process.platform}`);
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = constants;
  let held: FileHandle = await open(base, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let path = base;
  try {
    const [own, named] = await Promise.all([held.stat({ bigint: true }), stat(`/proc/self/fd/${held.fd}`, { bigint: true }).catch(() => undefined)]);
    if (named === undefined || !sameIdentity(own, named)) {
      throw new Error(`isolated task directories need /proc mounted (procfs): /proc/self/fd does not name the open directory ${base}`);
    }
    for (const name of names) {
      path = join(path, name);
      const child = `/proc/self/fd/${held.fd}/${name}`;
      if (create) await mkdir(child, { mode: DIR_MODE }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw failed(`make directory ${path}`, codeOf(error), error);
      });
      const next = await open(child, O_RDONLY | O_DIRECTORY | O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ELOOP" || error.code === "ENOTDIR") throw refused(path, "is a link or not a directory");
        throw failed(`open directory ${path}`, codeOf(error), error);
      });
      // `next` is owned before `parent` closes, so a failing close still closes `next` in catch.
      const parent = held;
      held = next;
      await parent.close();
    }
    const info = await held.stat({ bigint: true });
    const fd = held.fd, final = held, directory = path;
    const entry = (name: string) => `/proc/self/fd/${fd}/${name}`;
    return new HeldDirectory({ dev: info.dev, ino: info.ino }, {
      read: (name) => readLinux(entry(name)),
      create: (name) => createLinux(entry, directory, name),
      removeDirectories: (policy) => removeLinuxDirectories(final, directory, policy),
    }, () => final.close());
  } catch (error) {
    await held.close();
    throw error;
  }
}

async function existingLinuxDirectory(path: string): Promise<FileHandle | undefined> {
  const observed = await lstat(path, { bigint: true }).catch((error) => { if (codeOf(error) !== "ENOENT") throw error; });
  if (!observed?.isDirectory()) return;
  const held = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error) => {
    if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(codeOf(error))) throw error;
  });
  if (!held) return;
  try {
    if (sameIdentity(observed, await held.stat({ bigint: true }))) return held;
  } catch (error) { await held.close(); throw error; }
  await held.close();
}

async function checkLinuxDevices(held: FileHandle, device: bigint): Promise<void> {
  for (const name of await readdir(`/proc/self/fd/${held.fd}`)) {
    const path = `/proc/self/fd/${held.fd}/${name}`;
    if ((await lstat(path, { bigint: true })).dev !== device) throw failed("reclaim across devices", "EXDEV");
    const child = await existingLinuxDirectory(path);
    if (child) { try { await checkLinuxDevices(child, device); } finally { await child.close(); } }
  }
}

async function emptyLinuxDirectory(held: FileHandle): Promise<void> {
  const root = `/proc/self/fd/${held.fd}`;
  for (const name of await readdir(root)) {
    const path = `${root}/${name}`;
    const child = await existingLinuxDirectory(path);
    if (child) {
      try { await emptyLinuxDirectory(child); await unlinkLinuxDirectory(path, child); }
      finally { await child.close(); }
    } else {
      await unlink(path).catch((error) => { if (codeOf(error) !== "ENOENT") throw error; });
    }
  }
}

async function unlinkLinuxDirectory(path: string, held: FileHandle): Promise<boolean> {
  const named = await lstat(path, { bigint: true }).catch((error) => { if (codeOf(error) !== "ENOENT") throw error; });
  if (named && sameIdentity(named, await held.stat({ bigint: true }))) {
    await rmdir(path).catch((error) => { if (!["ENOENT", "ENOTDIR"].includes(codeOf(error))) throw error; });
  }
  return (await held.stat()).nlink === 0;
}

async function removeLinuxDirectories(root: FileHandle, directory: string, policy: RemovalPolicy): Promise<DirectoryRemoval[]> {
  const removed: DirectoryRemoval[] = [], entry = (name: string) => `/proc/self/fd/${root.fd}/${name}`;
  for (const name of (await readdir(`/proc/self/fd/${root.fd}`)).sort()) {
    if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) throw new Error("Invalid removal candidate");
    if (!policy.select(name)) continue;
    const child = await existingLinuxDirectory(entry(name));
    if (!child) { removed.push({ name, status: "refused", reason: "entry-is-not-the-held-directory" }); continue; }
    try {
      const identity = await child.stat({ bigint: true });
      if (!await policy.beforeRemove(name, {
        read: (file) => readLinux(`/proc/self/fd/${child.fd}/${file}`),
      }, identity)) continue;
      const recorded = { dev: String(identity.dev), ino: String(identity.ino) };
      if (!policy.permit?.permits(await root.stat({ bigint: true }), identity)) {
        removed.push({ name, status: "deferred", identity: recorded, reason: "exclusive-writers-not-proven" }); continue;
      }
      await checkLinuxDevices(child, identity.dev);
      await emptyLinuxDirectory(child);
      const unlinked = await unlinkLinuxDirectory(entry(name), child);
      if (policy.requireRemoval && !unlinked) throw failed(`unlink moved directory ${join(directory, name)}`, "EBUSY");
      removed.push({ name, status: unlinked ? "removed" : "deferred", identity: recorded, ...(!unlinked ? { reason: "held-directory-moved" } : {}) });
    } catch (error) { throw failed(`remove directory ${join(directory, name)}`, codeOf(error), error); }
    finally { await child.close(); }
  }
  return removed;
}

async function createLinux(entry: (name: string) => string, directory: string, name: string): Promise<NewFile> {
  const handle = await open(entry(name), "wx", FILE_MODE).catch((error) => {
    throw failed(`create ${join(directory, name)}`, codeOf(error), error);
  });
  let closing: Promise<void> | undefined;
  try {
    const info = await handle.stat({ bigint: true });
    return {
      handle,
      identity: { dev: info.dev, ino: info.ino },
      close: () => closing ??= handle.close(),
    };
  } catch (error) { await handle.close(); throw error; }
}

async function readLinux(path: string): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (codeOf(error) !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error(`not a small regular file: ${path}`);
    return await file.readFile("utf8");
  } finally { await file.close(); }
}
