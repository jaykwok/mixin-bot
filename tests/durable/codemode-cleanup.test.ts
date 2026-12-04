import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeResultDirectories } from "../../src/durable/results/files.ts";
import { tempFixture } from "../helpers/temp.ts";

const name = "42-synthetic";
const link = (target: string, path: string) => symlink(target, path, process.platform === "win32" ? "junction" : "dir");

test("cleanup removes nested owned files and links directly on all platforms, while preserving unregistered/protected calls and linked roots", async () => {
  const fixture = await tempFixture("cleanup-policy-");
  try {
    const member = join(fixture.root, "member"), root = join(member, "codemode"), outside = join(fixture.root, "unrelated");
    const call = join(root, name), sentinel = join(outside, "keep.txt");
    expect(await removeResultDirectories(member, Infinity)).toEqual([]);
    expect(existsSync(member)).toBe(false);
    for (const path of [join(call, "nested", "deeper"), join(root, "43-protected"), join(root, "44-unknown"), outside]) {
      await mkdir(path, { recursive: true });
    }
    await writeFile(sentinel, "keep");
    await writeFile(join(call, "nested", "deeper", "owned.txt"), "owned");
    await link(outside, join(call, "nested", "link"));
    await link(outside, join(root, "45-link"));
    const expired: string[] = [];
    const records: { name: string; status: string; reason?: string }[] = [];
    expect(await removeResultDirectories(member, Infinity, {
      registered: new Set([name, "43-protected", "45-link"]),
      protected: new Set(["43-protected"]),
      expire: async (names) => { expired.push(...names); },
      record: async (rows) => { records.push(...rows); },
    })).toEqual([name]);
    expect(expired).toEqual([name]);
    expect(existsSync(call)).toBe(false);
    expect(records.find(row => row.name === "45-link")?.status).toBe("refused");
    for (const remaining of ["43-protected", "44-unknown", "45-link"]) expect(existsSync(join(root, remaining))).toBe(true);
    expect(await readFile(sentinel, "utf8")).toBe("keep");
    await rename(root, join(member, "old"));
    await link(outside, root);
    expect(await removeResultDirectories(member, Infinity)).toEqual([]);
    expect(await readFile(sentinel, "utf8")).toBe("keep");
  } finally { await fixture.cleanup(); }
});

for (const level of ["parent", "call"] as const) for (const replacement of ["link", "directory"] as const) {
  test(`cleanup refuses to delete a replacement ${replacement} swapped in at ${level} during expiry`, async () => {
    const fixture = await tempFixture("cleanup-swap-");
    try {
      const member = join(fixture.root, "member"), root = join(member, "codemode"), call = join(root, name);
      const outside = join(fixture.root, "unrelated"), moved = join(fixture.root, "moved");
      const attacked = level === "parent" ? root : call;
      const sentinel = join(outside, ...(level === "parent" ? [name] : []), "keep.txt");
      await mkdir(call, { recursive: true });
      await mkdir(join(sentinel, ".."), { recursive: true });
      await writeFile(join(call, "index.txt"), "owned result");
      await writeFile(sentinel, "keep");
      const records: { name: string; status: string; reason?: string }[] = [];
      const removed = await removeResultDirectories(member, Infinity, {
        registered: new Set([name]),
        protected: new Set(),
        record: async (rows) => { records.push(...rows); },
        expire: async () => {
          await rename(attacked, moved);
          if (replacement === "link") {
            await link(outside, attacked);
          } else {
            const other = join(attacked, ...(level === "parent" ? [name] : []));
            await mkdir(other, { recursive: true });
            await writeFile(join(other, "keep.txt"), "replacement");
          }
        },
      });
      expect(removed).toEqual([]);
      expect(records[0]?.status).toBe("refused");
      expect(await readFile(sentinel, "utf8")).toBe("keep");
      if (replacement === "directory") {
        expect(await readFile(join(attacked, ...(level === "parent" ? [name] : []), "keep.txt"), "utf8")).toBe("replacement");
      }
    } finally { await fixture.cleanup(); }
  });
}

test("failed expiry leaves all bytes intact for a retry, and age threshold keeps newer results", async () => {
  const fixture = await tempFixture("cleanup-retry-");
  try {
    const oldDir = join(fixture.root, "codemode", name);
    const freshDir = join(fixture.root, "codemode", "43-fresh");
    await mkdir(oldDir, { recursive: true });
    await mkdir(freshDir, { recursive: true });
    await writeFile(join(oldDir, "index.txt"), "owned");
    await writeFile(join(freshDir, "output.txt"), "fresh");
    const past = new Date(Date.now() - 120_000);
    await utimes(join(oldDir, "index.txt"), past, past);
    await utimes(oldDir, past, past);
    await expect(removeResultDirectories(fixture.root, Date.now() - 60_000, {
      registered: new Set([name, "43-fresh"]),
      protected: new Set(),
      expire: async () => { throw new Error("receipt failed"); },
    })).rejects.toThrow("receipt failed");
    expect(await readFile(join(oldDir, "index.txt"), "utf8")).toBe("owned");
    expect(await removeResultDirectories(fixture.root, Date.now() - 60_000)).toEqual([name]);
    expect(existsSync(oldDir)).toBe(false);
    expect(await readFile(join(freshDir, "output.txt"), "utf8")).toBe("fresh");
  } finally { await fixture.cleanup(); }
});
