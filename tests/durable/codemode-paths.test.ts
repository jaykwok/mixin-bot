// Service-owned `ResultFiles` path guarantees (parallel atomic writes, release barrier, symlink refusal, long paths)
// and Linux `/proc/self/fd` descriptor cleanup on failed close (`src/core/task-runtime/linux-dir.ts`).
import { test } from "bun:test";
import { expectAsync as expect } from "../helpers/async-expect.ts";
import { mkdir, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ResultFiles, resultsRoot } from "../../src/durable/results/files.ts";
import { tempFixture } from "../helpers/temp.ts";

const LINKED = "is a link or not a directory: results are only written inside the caller's artifacts directory";

test("ResultFiles writes atomically under artifactsDir, refuses symlinks along base/root/call, cleans failed .tmp files, and waits on release", async () => {
  const fixture = await tempFixture("codemode-result-files-");
  try {
    const base = join(fixture.root, "artifacts"), bob = join(fixture.root, "bob");
    await mkdir(bob, { recursive: true });
    await writeFile(join(bob, "keep.txt"), "Bob");
    const linkType = process.platform === "win32" ? "junction" : "dir";

    // Symlink at baseDir itself is refused without touching Bob's directory.
    await symlink(bob, base, linkType);
    const linkedBase = new ResultFiles(base, "1-call");
    await expect(linkedBase.saveOutputText("x")).rejects.toThrow(LINKED);
    await linkedBase.release();
    await (process.platform === "win32" ? rm(base, { recursive: true }) : unlink(base));

    // Symlink at codemode/ root is refused.
    await mkdir(base, { recursive: true });
    await symlink(bob, resultsRoot(base), linkType);
    const linkedRoot = new ResultFiles(base, "2-call");
    await expect(linkedRoot.saveOutputText("x")).rejects.toThrow(LINKED);
    await linkedRoot.release();
    await (process.platform === "win32" ? rm(resultsRoot(base), { recursive: true }) : unlink(resultsRoot(base)));

    // Symlink at call directory is refused.
    await mkdir(resultsRoot(base), { recursive: true });
    await symlink(bob, join(resultsRoot(base), "3-call"), linkType);
    const linkedCall = new ResultFiles(base, "3-call");
    await expect(linkedCall.saveOutputText("x")).rejects.toThrow(LINKED);
    await linkedCall.release();
    expect(await readdir(bob)).toEqual(["keep.txt"]);

    // Parallel writes, failed rename cleanup (directory occupying target name), recheck, and post-release refusal.
    let registrations = 0;
    const files = new ResultFiles(base, "4-call", async () => { registrations++; });
    const names = Array.from({ length: 16 }, (_, i) => `item-${i}.txt`);
    await Promise.all(names.map(name => files.saveOutput(name, Buffer.from(name.repeat(500), "utf8"))));
    expect(registrations).toBe(1);
    await mkdir(join(files.dir, "blocked.txt"));
    await expect(files.saveOutput("blocked.txt", Buffer.from("x"))).rejects.toThrow();
    const listed = (await readdir(files.dir)).filter(entry => entry.endsWith(".tmp"));
    expect(listed).toEqual([]);
    expect((await files.recheck()).size).toBe(0);
    await unlink(join(files.dir, "item-0.txt"));
    expect((await files.recheck()).has(join(files.dir, "item-0.txt"))).toBe(true);
    await files.release();
    await expect(files.saveOutputText("after-release")).rejects.toThrow("no longer held");
  } finally {
    await fixture.cleanup();
  }
});

test.skipIf(process.platform !== "linux")("linux-dir: a failed close on the way down leaves no descriptor open (Linux)", async () => {
  const fixture = await tempFixture("held-directory-close-");
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("../helpers/codemode-close-failure-harness.ts", import.meta.url)), fixture.root],
    { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 50_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    const cases = stdout.split("\n").filter((line) => line.startsWith("CASE ")).map((line) => JSON.parse(line.slice(5)));
    for (const each of cases) console.log(`close failure, ${JSON.stringify(each)}`);
    expect(cases).toEqual([
      { name: "nothing fails", failure: "none", open: [] },
      { name: "closing the member's tmp fails", failure: "injected close failure", open: [] },
      { name: "closing codemode/ fails", failure: "injected close failure", open: [] },
    ]);
  } finally { clearTimeout(timer); child.kill(); await child.exited; await fixture.cleanup(); }
}, 60_000);

test("ResultFiles: path longer than Windows MAX_PATH", async () => {
  const fixture = await tempFixture("result-files-long-");
  try {
    let base = fixture.root;
    while (base.length < 280) base = join(base, "长目录名-long-directory-name");
    const files = new ResultFiles(base, "1-call");
    try {
      const saved = await files.saveOutputText("ours");
      expect(await readFile(saved, "utf8")).toBe("ours");
    } finally { await files.release(); }
  } finally { await fixture.cleanup(); }
});
