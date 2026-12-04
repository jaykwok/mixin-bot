import assert from "node:assert/strict";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mock } from "bun:test";
import { application, waitFor } from "../../src/core/lifecycle.ts";
import { runMemberTool, toolNamed } from "./member-tools.ts";

let next = 0, runs = 0, holding = false, release: (() => void) | undefined;
const records = new Map<string, { path: string; sealed: boolean; removed: boolean }>();
const backend = {
  async create(temp: string) {
    const id = String(++next), path = join(temp, ".isolated-work", id, "work");
    await mkdir(path, { recursive: true });
    const record = { path, sealed: false, removed: false }; records.set(id, record);
    return {
      id,
      path,
      async run(options: any, _readOnly: string[], inputs?: { paths: readonly string[] }) {
        assert.deepEqual(inputs?.paths ?? [], []); assert.equal(options.cwd, join(path, ".work"));
        runs++;
        if (holding) await waitFor(new Promise<void>(resolve => { release = resolve; }), options.signal);
        options.signal.throwIfAborted();
        const text = await readFile(options.args[1], "utf8");
        await writeFile(options.args[3], `## 页 1\n${text}\n`);
        const outText = await readFile(options.args[3], "utf8");
        await writeFile(options.args[5], JSON.stringify({ units: 1, characters: outText.length, truncated: false }));
        return { exitCode: 0, output: "UserWarning: recoverable parser warning\n" };
      },
      async seal(options?: { discardScratch: boolean }) {
        record.sealed = true;
        if (options?.discardScratch) await rm(join(path, ".work"), { recursive: true, force: true });
      },
    };
  },
  async reclaim(id: string) {
    const record = records.get(id)!;
    assert.ok(record.sealed);
    await rm(record.path, { recursive: true, force: true });
    record.removed = true;
  },
};

const { finishTask } = await import("../../src/core/task-backend.ts");
mock.module("../../src/core/task-backend.ts", () => ({
  configuredRootlessTasks: () => backend,
  assertTaskPathAllowed: async () => {},
  finishTask,
  ISOLATED_PYTHON: "/fixture/python",
}));
const { extractDocument } = await import("../../src/agent/document-extract.ts");
const { materialsTools } = await import("../../src/agent/materials-search.ts");

const root = process.cwd();
const workspace = join(root, "workspace");
const indexDir = join(root, "index");
const userATmp = join(root, "tmp-user-a");
const userBTmp = join(root, "tmp-user-b");
const userAArtifacts = join(root, "artifacts-user-a");
const userBArtifacts = join(root, "artifacts-user-b");
await Promise.all([workspace, indexDir, userATmp, userBTmp, userAArtifacts, userBArtifacts].map(p => mkdir(p, { recursive: true })));

const indexPath = join(indexDir, "materials.md");
const ignorePath = join(indexDir, "ignore.txt");
const optionsA = { workspaceDir: workspace, tempDir: userATmp, artifactsDir: userAArtifacts, indexPath, venvDir: "unused" };
const optionsB = { workspaceDir: workspace, tempDir: userBTmp, artifactsDir: userBArtifacts, indexPath, venvDir: "unused" };

// Shared workspace extraction writes verified output into service-owned index/parsed/<key> and discards User A's scratch task.
const source = join(workspace, "source.docx");
await writeFile(source, "shared quantum policy");
const first = await extractDocument(optionsA, source);
assert.equal(first.cacheHit, false);
assert.equal(runs, 1);
assert.ok(first.path.startsWith(await realpath(join(indexDir, "parsed"))), `expected shared index/parsed cache, got ${first.path}`);
assert.ok(!first.path.startsWith(await realpath(userATmp)), "shared cache must never point into User A tmp");
assert.ok(records.get("1")!.sealed && records.get("1")!.removed, "isolated scratch task must be discarded immediately");
assert.deepEqual((await readdir(dirname(first.path))).sort(), ["metadata.json", "text.txt"]);
const meta = JSON.parse(await readFile(join(dirname(first.path), "metadata.json"), "utf8"));
assert.equal(meta.sourceRelPath, "source.docx");

// User B (with a completely separate tempDir/artifactsDir, even if User A's tmp is deleted) hits the shared cache and greps it.
await rm(userATmp, { recursive: true, force: true });
await mkdir(userATmp, { recursive: true });
const second = await extractDocument(optionsB, source);
assert.equal(second.cacheHit, true);
assert.equal(second.path, first.path);
assert.equal(runs, 1);

const grep = toolNamed(materialsTools(ignorePath), "materials_grep");
const grepRes = (await runMemberTool(grep, { keywords: ["quantum"] }, { places: optionsB })).details as any;
assert.equal(grepRes.hits.length, 1);
assert.equal(grepRes.hits[0].path, "source.docx");
assert.equal(grepRes.hits[0].unit, "页 1");

// Private documents in tempDir / artifactsDir stay isolated per user under <artifactsDir>/.document-cache/<key>.
const privA = join(userATmp, "draft.docx");
const privB = join(userBArtifacts, "inbound.pdf");
await writeFile(privA, "private alpha");
await writeFile(privB, "private bravo");
const outPrivA = await extractDocument(optionsA, privA);
const outPrivB = await extractDocument(optionsB, privB);
assert.ok(outPrivA.path.startsWith(await realpath(join(userAArtifacts, ".document-cache"))));
assert.ok(outPrivB.path.startsWith(await realpath(join(userBArtifacts, ".document-cache"))));
assert.ok(records.get("2")!.removed && records.get("3")!.removed);

// Cancelled in-flight extraction cleans up its isolated container and does not poison cache.
holding = true;
await writeFile(source, "cancelled source");
const cancel = new AbortController();
const pending = extractDocument(optionsA, source, undefined, cancel.signal).then(() => false, () => true);
while ((runs as number) !== 4) await Bun.sleep(5);
cancel.abort();
assert.ok(await pending);
await application.drain();
assert.ok(records.get("4")!.removed);
holding = false;
release?.();
assert.equal((await extractDocument(optionsA, source)).cacheHit, false);
await application.drain();
console.log("ISOLATED_CACHE_PASSED");
