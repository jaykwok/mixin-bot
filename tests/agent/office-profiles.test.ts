import { expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createOfficeProfile, recoverOfficeProfiles } from "../../src/agent/office-profiles.ts";
import { tempFixture } from "../helpers/temp.ts";

async function until<T>(probe: () => Promise<T | undefined>) {
  const end = Date.now() + 30_000;
  for (;;) { const value = await probe(); if (value !== undefined) return value; if (Date.now() > end) throw new Error("Office cleanup wait timed out"); await Bun.sleep(25); }
}

test("a live registered profile is retained; normal close immediately removes its profile and receipt on all platforms", async () => {
  const fixture = await tempFixture("office-live-"), profile = await createOfficeProfile(fixture.root);
  try {
    await writeFile(join(profile.path, "work"), "owned");
    expect(await recoverOfficeProfiles(fixture.root)).toBe(0);
    expect(await readFile(join(profile.path, "work"), "utf8")).toBe("owned");
    const outcome = await profile.close();
    expect(outcome.status).toBe("removed");
    expect(existsSync(profile.path)).toBe(false);
    expect((await readdir(join(fixture.root, ".office-jobs"))).filter(name => /^[a-f0-9]{16}\.json$/.test(name))).toHaveLength(0);
  } finally { await profile.close(); await fixture.cleanup(); }
});

test("recovery without a receipt creates no journal and changes nothing; a journal that is not a directory is still refused", async () => {
  const fixture = await tempFixture("office-none-");
  try {
    expect(await recoverOfficeProfiles(join(fixture.root, "missing"))).toBe(0);
    expect(await recoverOfficeProfiles(fixture.root)).toBe(0);
    expect(await readdir(fixture.root)).toEqual([]);
    await mkdir(join(fixture.root, ".office-jobs"));
    await writeFile(join(fixture.root, ".office-jobs", "0123456789abcdef.deferred.json"), "{}");
    expect(await recoverOfficeProfiles(fixture.root)).toBe(0);
    expect(await readdir(join(fixture.root, ".office-jobs"))).toEqual(["0123456789abcdef.deferred.json"]);
    await rm(join(fixture.root, ".office-jobs"), { recursive: true });
    await writeFile(join(fixture.root, ".office-jobs"), "not a directory");
    await expect(recoverOfficeProfiles(fixture.root)).rejects.toThrow("Office 清理记录目录不是普通目录");
  } finally { await fixture.cleanup(); }
});

test("SIGKILL leaves a receipt; supervision stops the descendant; cold recovery cleans only the recorded Office profile", async () => {
  const fixture = await tempFixture("office-kill-"), unowned = await mkdtemp(join(tmpdir(), "mixin-office-"));
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("../helpers/office-profile-child.ts", import.meta.url)), fixture.root], { stdout: "ignore", stderr: "pipe" });
  try {
    await writeFile(join(unowned, "keep"), "not registered");
    const ready = await until(() => readFile(join(fixture.root, "descendant.json"), "utf8").then(text => JSON.parse(text) as { pid: number; path: string }).catch(() => undefined));
    child.kill("SIGKILL"); await child.exited;
    await until(async () => { try { process.kill(ready.pid, 0); return undefined; } catch { return true; } });
    expect(await recoverOfficeProfiles(fixture.root)).toBe(1);
    expect(await recoverOfficeProfiles(fixture.root)).toBe(0);
    expect(existsSync(ready.path)).toBe(false);
    expect(await readFile(join(unowned, "keep"), "utf8")).toBe("not registered");
    expect((await readdir(join(fixture.root, ".office-jobs"))).filter(name => /^[a-f0-9]{16}\.json$/.test(name))).toHaveLength(0);
  } finally { child.kill("SIGKILL"); await child.exited; await rm(unowned, { recursive: true, force: true }); await fixture.cleanup(); }
}, 90_000);

test.skipIf(process.platform !== "linux")("a reused container PID does not hide a retired Office owner", async () => {
  const fixture = await tempFixture("office-pid-reuse-"), profile = await createOfficeProfile(fixture.root);
  try {
    const marker = join(profile.path, ".mixin-office-owner.json"), record = JSON.parse(await readFile(marker, "utf8"));
    record.owner = "a".repeat(32); record.incarnation += ":previous-start";
    const journal = join(fixture.root, ".office-jobs");
    await writeFile(marker, JSON.stringify(record)); await writeFile(join(journal, record.id + ".json"), JSON.stringify(record));
    expect(await recoverOfficeProfiles(fixture.root)).toBe(1);
    expect(existsSync(profile.path)).toBe(false);
    expect((await readdir(journal)).filter(name => /^[a-f0-9]{16}\.json$/.test(name))).toHaveLength(0);
  } finally { await rm(profile.path, { recursive: true, force: true }); await fixture.cleanup(); }
});

test("a replaced or unmarked nonempty profile is refused, while a restored foreign-root receipt grants no deletion authority", async () => {
  const fixture = await tempFixture("office-proof-"), journal = join(fixture.root, ".office-jobs");
  await mkdir(journal); const id = "abcdefabcdefabcd", receipt = { version: 1, id, owner: "a".repeat(32), pid: 2147483647,
    tempRoot: await realpath(fixture.root), systemRoot: await realpath(tmpdir()) }, path = join(receipt.systemRoot, "mixin-office-" + id);
  await mkdir(path);
  try {
    await writeFile(join(path, "foreign"), "keep"); await writeFile(join(journal, id + ".json"), JSON.stringify(receipt));
    await expect(recoverOfficeProfiles(fixture.root)).rejects.toThrow(); expect(await readFile(join(path, "foreign"), "utf8")).toBe("keep");
    await writeFile(join(journal, id + ".json"), JSON.stringify({ ...receipt, tempRoot: "/old-root" }));
    expect(await recoverOfficeProfiles(fixture.root)).toBe(0);
  } finally { await rm(path, { recursive: true, force: true }); await fixture.cleanup(); }
});

test("cleanup refuses directory replacement if the profile inode changed before rm", async () => {
  const fixture = await tempFixture("office-exchange-"), profile = await createOfficeProfile(fixture.root);
  const foreign = await mkdtemp(join(tmpdir(), "office-foreign-")), moved = foreign + "-owned";
  await writeFile(join(foreign, "unrelated.txt"), "keep");
  const lstatOrig = fsPromises.lstat;
  let profileChecks = 0, exchanged = false;
  const spy = spyOn(fsPromises, "lstat").mockImplementation((async (...args: Parameters<typeof fsPromises.lstat>) => {
    if (String(args[0]) === profile.path && ++profileChecks === 2 && !exchanged) {
      exchanged = true;
      await rename(profile.path, moved);
      await rename(foreign, profile.path);
    }
    return lstatOrig(...args);
  }) as never);
  try {
    await expect(profile.close()).rejects.toThrow("身份已变化");
    expect(exchanged).toBe(true);
    expect(await readFile(join(profile.path, "unrelated.txt"), "utf8")).toBe("keep");
    expect((await readdir(join(fixture.root, ".office-jobs"))).filter(name => /^[a-f0-9]{16}\.json$/.test(name))).toHaveLength(1);
  } finally {
    spy.mockRestore();
    await rm(profile.path, { recursive: true, force: true });
    await rm(moved, { recursive: true, force: true });
    await rm(foreign, { recursive: true, force: true });
    await fixture.cleanup();
  }
});

test("a profile gone before its cleanup retires its receipt on all platforms", async () => {
  const fixture = await tempFixture("office-gone-"), journal = join(fixture.root, ".office-jobs");
  const receipts = async () => (await readdir(journal)).filter(name => /^[a-f0-9]{16}\.json$/.test(name));
  const profile = await createOfficeProfile(fixture.root);
  try {
    await rm(profile.path, { recursive: true });
    expect(await profile.close()).toMatchObject({ status: "removed", completedEarlier: true });
    expect(await receipts()).toHaveLength(0);
    const id = "0123456789abcdef";
    await writeFile(join(journal, id + ".json"), JSON.stringify({ version: 1, id, owner: "a".repeat(32), pid: 2147483647,
      tempRoot: await realpath(fixture.root), systemRoot: await realpath(tmpdir()) }));
    expect(await recoverOfficeProfiles(fixture.root)).toBe(1);
    expect((await receipts()).includes(id + ".json")).toBe(false);
  } finally { await fixture.cleanup(); }
});

test("a failed mkdir takes its receipt back", async () => {
  const fixture = await tempFixture("office-mkdir-"), make = fsPromises.mkdir;
  const failing = spyOn(fsPromises, "mkdir").mockImplementation((async (path: string, options?: { mode?: number }) => {
    if (path.includes("mixin-office-")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return make(path, options);
  }) as never);
  try {
    await expect(createOfficeProfile(fixture.root)).rejects.toThrow("no space left on device");
    expect(await readdir(join(fixture.root, ".office-jobs"))).toEqual([]);
  } finally { failing.mockRestore(); await fixture.cleanup(); }
});

test("a marker created but never written counts as none: the otherwise empty profile is still cleaned", async () => {
  const fixture = await tempFixture("office-unwritten-"), profile = await createOfficeProfile(fixture.root);
  try {
    await writeFile(join(profile.path, ".mixin-office-owner.json"), "");
    expect((await profile.close()).status).toBe("removed");
    expect(existsSync(profile.path)).toBe(false);
  } finally { await rm(profile.path, { recursive: true, force: true }); await fixture.cleanup(); }
});

test("a junction or symlink in place of the profile is refused and preserves its recovery receipt", async () => {
  const fixture = await tempFixture("office-junction-"), profile = await createOfficeProfile(fixture.root);
  const foreign = await mkdtemp(join(tmpdir(), "office-foreign-")), moved = foreign + "-owned";
  try {
    await writeFile(join(foreign, "unrelated.txt"), "keep"); await rename(profile.path, moved);
    await symlink(foreign, profile.path, process.platform === "win32" ? "junction" : "dir");
    await expect(profile.close()).rejects.toThrow();
    expect(await readdir(join(fixture.root, ".office-jobs"))).toHaveLength(1);
    expect(await readFile(join(foreign, "unrelated.txt"), "utf8")).toBe("keep");
    await rm(profile.path, { recursive: true, force: true }); await rename(moved, profile.path); await profile.close();
    expect((await readdir(join(fixture.root, ".office-jobs"))).filter(name => /^[a-f0-9]{16}\.json$/.test(name))).toHaveLength(0);
  } finally {
    await rm(profile.path, { recursive: true, force: true }); await rm(moved, { recursive: true, force: true });
    await rm(foreign, { recursive: true, force: true }); await fixture.cleanup();
  }
});

test("recovery skips vanished, corrupt, and identity-mismatched receipts while still cleaning valid stale ones", async () => {
  const fixture = await tempFixture("office-isolate-"), journal = join(fixture.root, ".office-jobs");
  await mkdir(journal);
  const tempRoot = await realpath(fixture.root), systemRoot = await realpath(tmpdir());
  const corrupt = "1111111111111111.json";
  const mismatched = "2222222222222222.json";
  const vanished = "3333333333333333.json";
  const validId = "4444444444444444";
  const validPath = join(systemRoot, `mixin-office-${validId}`);
  const validReceipt = { version: 1, id: validId, owner: "b".repeat(32), pid: 2147483647, tempRoot, systemRoot };
  await mkdir(validPath);
  await writeFile(join(validPath, ".mixin-office-owner.json"), JSON.stringify(validReceipt));
  await writeFile(join(journal, corrupt), "{not-json");
  await writeFile(join(journal, mismatched), JSON.stringify({ ...validReceipt, id: "deadbeefdeadbeef" }));
  await writeFile(join(journal, vanished), JSON.stringify({ ...validReceipt, id: "3333333333333333" }));
  await writeFile(join(journal, `${validId}.json`), JSON.stringify(validReceipt));

  const openOrig = fsPromises.open;
  const spy = spyOn(fsPromises, "open").mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
    if (String(args[0]).endsWith(vanished)) {
      await rm(String(args[0]), { force: true });
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return openOrig(...args);
  }) as never);
  try {
    expect(await recoverOfficeProfiles(fixture.root)).toBe(1);
    expect(existsSync(validPath)).toBe(false);
    const remaining = (await readdir(journal)).sort();
    expect(remaining).toEqual([corrupt, mismatched]);
  } finally {
    spy.mockRestore();
    await rm(validPath, { recursive: true, force: true });
    await fixture.cleanup();
  }
});
