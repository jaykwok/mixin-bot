import { archiveFixture as rm, testTempDir as tmpdir } from "../helpers/temp.ts";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { application } from "../../src/core/lifecycle.ts";
import {
  ensureMaterialsIndex,
  IGNORE_TEMPLATE,
  loadIgnorePrefixes,
  materialsRecords,
  scanWorkspace,
} from "../../src/agent/materials-index.ts";
import { hasMaterialsDbSynced, materialsDbPath, rankMaterialsGrep, syncMaterialsIndexDb } from "../../src/agent/materials-db.ts";
import { MATERIALS_INDEX_MAX_DEPTH } from "../../src/core/config.ts";

test("a deep branch cannot hide a shallow sibling", async () => {
  const { root, workspace } = await makeWorkspace();
  try {
    const deep = join(workspace, "a-deep", ...Array(MATERIALS_INDEX_MAX_DEPTH + 1).fill("nested"));
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "hidden.txt"), "deep");
    await writeFile(join(workspace, "z-visible.txt"), "shallow");
    const scan = await scanWorkspace(workspace);
    expect(scan.truncated).toBe(true);
    expect(scan.entries.some(entry => entry.path === "z-visible.txt")).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeWorkspace(): Promise<{ root: string; workspace: string }> {
  const root = await mkdtemp(join(tmpdir(), "mixin-bot-index-"));
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, "产品资料", "安全大脑"), { recursive: true });
  await mkdir(join(workspace, "案例"), { recursive: true });
  await mkdir(join(workspace, ".venv", "Scripts"), { recursive: true });
  await mkdir(join(workspace, "sync-tools", "rm"), { recursive: true });
  await mkdir(join(root, "index"), { recursive: true });
  await Promise.all([
    writeFile(join(workspace, "产品资料", "安全大脑", "产品介绍.pptx"), "a".repeat(2048)),
    writeFile(join(workspace, "产品资料", "价格清单.xlsx"), "b".repeat(1024)),
    writeFile(join(workspace, "案例", "某项目.docx"), "c".repeat(512)),
    writeFile(join(workspace, ".venv", "Scripts", "python.exe"), "binary"),
    writeFile(join(workspace, "sync-tools", "rm", "已删除.pptx"), "old"),
  ]);
  return { root, workspace };
}

describe("materials index", () => {
  test("persists manifest + SQLite without writing materials.md, leaves unchanged indexes alone and invalidates ignore changes", async () => {
    const { root, workspace } = await makeWorkspace();
    const options = { workspaceDir: workspace, indexPath: join(root, "index", "materials.md"), ignorePath: join(root, "index", "ignore.txt") };
    const manifestPath = options.indexPath + ".manifest.json";
    const dbPath = materialsDbPath(options.indexPath);
    try {
      const first = await ensureMaterialsIndex(options);
      expect(first?.totalFiles).toBe(4);
      // No flat materials.md file is written.
      await expect(stat(options.indexPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(manifestPath)).isFile()).toBe(true);
      expect((await stat(dbPath)).isFile()).toBe(true);

      await ensureMaterialsIndex(options, Date.now() + 3600000);
      await application.drain();
      expect((await ensureMaterialsIndex(options))?.generatedAt).toBe(first!.generatedAt);

      await writeFile(join(workspace, "new.docx"), "new");
      const child = Bun.spawn(
        [process.execPath, fileURLToPath(new URL("../helpers/index-cache-harness.ts", import.meta.url)), JSON.stringify(options)],
        { stdout: "pipe", stderr: "pipe", windowsHide: true },
      );
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, err).toBe(0);
      const persisted = JSON.parse(out.split("\n").find(line => line.startsWith("INDEX_RESULT="))!.slice(13));
      expect(persisted.totalFiles).toBe(4);

      await writeFile(options.ignorePath, "案例\n");
      const refreshed = await ensureMaterialsIndex(options);
      expect(refreshed?.totalFiles).toBe(4);
      const paths = (await materialsRecords(options)).entries.map(e => e.path);
      expect(paths).not.toContain("案例/某项目.docx");
      expect(paths).toContain("new.docx");
      await expect(stat(options.indexPath)).rejects.toMatchObject({ code: "ENOENT" });

      await mkdir(join(root, "bad-ignore"));
      expect(await ensureMaterialsIndex({ ...options, ignorePath: join(root, "bad-ignore") })).toBeNull();
    } finally {
      await application.drain();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("collects material files and skips dot directories", async () => {
    const { root, workspace } = await makeWorkspace();
    try {
      const scan = await scanWorkspace(workspace);
      const paths = scan.entries.map((entry) => entry.path);

      expect(paths).toContain("产品资料/安全大脑/产品介绍.pptx");
      expect(paths).toContain("产品资料/价格清单.xlsx");
      expect(paths).toContain("案例/某项目.docx");
      expect(paths.some((path) => path.startsWith(".venv"))).toBe(false);
      expect([...paths].sort()).toEqual(paths);
      expect(scan.truncated).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("honours hand-maintained ignore prefixes", async () => {
    const { root, workspace } = await makeWorkspace();
    const ignorePath = join(root, "index", "ignore.txt");
    await writeFile(
      ignorePath,
      "# 同步盘的回收区，全是已删除文件\r\nsync-tools/rm\r\n\r\n",
      "utf8",
    );

    try {
      const prefixes = await loadIgnorePrefixes(ignorePath);
      expect(prefixes).toEqual(["sync-tools/rm"]);

      const scan = await scanWorkspace(workspace, prefixes);
      const paths = scan.entries.map((entry) => entry.path);
      expect(paths.some((path) => path.startsWith("sync-tools/"))).toBe(false);
      expect(paths).toContain("案例/某项目.docx");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("anywhere rules match a name at any depth while plain rules stay anchored at the root", async () => {
    const { root, workspace } = await makeWorkspace();
    const ignorePath = join(root, "index", "ignore.txt");
    await mkdir(join(workspace, "产品资料", "#Recycle"), { recursive: true });
    await mkdir(join(workspace, "#recycle"), { recursive: true });
    await mkdir(join(workspace, "项目", "归档"), { recursive: true });
    await mkdir(join(workspace, "归档"), { recursive: true });
    await Promise.all([
      writeFile(join(workspace, "产品资料", "#Recycle", "旧.pptx"), "old"),
      writeFile(join(workspace, "#recycle", "旧.docx"), "old"),
      writeFile(join(workspace, "项目", "归档", "保留.docx"), "keep"),
      writeFile(join(workspace, "归档", "排除.docx"), "drop"),
      writeFile(join(workspace, "产品资料", "Thumbs.db"), "cache"),
    ]);
    await writeFile(ignorePath, "**/#recycle/\n**/thumbs.db\n归档\n**\n**/\n", "utf8");
    try {
      const prefixes = await loadIgnorePrefixes(ignorePath);
      expect(prefixes).toEqual(["**/#recycle", "**/thumbs.db", "归档"]);
      const paths = (await scanWorkspace(workspace, prefixes)).entries.map((entry) => entry.path);
      expect(paths.some((path) => path.toLowerCase().includes("#recycle"))).toBe(false);
      expect(paths).not.toContain("产品资料/Thumbs.db");
      expect(paths).not.toContain("归档/排除.docx");
      expect(paths).toContain("项目/归档/保留.docx");
      expect(paths).toContain("产品资料/价格清单.xlsx");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("creates a comment-only ignore template once without referencing materials.md and never overwrites an existing list", async () => {
    const { root, workspace } = await makeWorkspace();
    const options = { workspaceDir: workspace, indexPath: join(root, "index", "materials.md"), ignorePath: join(root, "index", "ignore.txt") };
    try {
      expect(IGNORE_TEMPLATE).toContain("资料索引");
      expect(IGNORE_TEMPLATE).not.toContain("materials.md");
      expect((await ensureMaterialsIndex(options))?.totalFiles).toBe(4);
      const template = await readFile(options.ignorePath, "utf8");
      expect(template).toContain("**/");
      expect(template).toContain("node_modules");
      expect(template).not.toContain("materials.md");
      expect(await loadIgnorePrefixes(options.ignorePath)).toEqual([]);
      await writeFile(options.ignorePath, "sync-tools/rm\n", "utf8");
      expect((await ensureMaterialsIndex(options))?.totalFiles).toBe(3);
      expect(await readFile(options.ignorePath, "utf8")).toBe("sync-tools/rm\n");
    } finally {
      await application.drain();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("self-heals a corrupted materials.sqlite without blocking indexing or search", async () => {
    const { root, workspace } = await makeWorkspace();
    const options = { workspaceDir: workspace, indexPath: join(root, "index", "materials.md"), ignorePath: join(root, "index", "ignore.txt") };
    try {
      await writeFile(join(workspace, "产品资料", "规格.md"), "# QKD-100 核心规格\n量子密钥分发速率 100 kbps\n");
      await ensureMaterialsIndex(options);
      const dbPath = materialsDbPath(options.indexPath);
      await writeFile(dbPath, "corrupted-sqlite-header-garbage-bytes");

      const records = await materialsRecords(options);
      expect(records.entries.some(e => e.path === "产品资料/规格.md")).toBe(true);
      const ranked = rankMaterialsGrep(options.indexPath, records.entries, ["QKD-100"]);
      expect(ranked[0]?.path).toBe("产品资料/规格.md");
    } finally {
      await application.drain();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("writes manifest + SQLite outside workspace and reuses summary within TTL", async () => {
    const { root, workspace } = await makeWorkspace();
    const indexPath = join(root, "index", "materials.md");
    const options = {
      workspaceDir: workspace,
      indexPath,
      ignorePath: join(root, "index", "ignore.txt"),
    };

    try {
      const first = await ensureMaterialsIndex(options);
      expect(first?.totalFiles).toBe(4);
      expect(first?.path).toBe(indexPath);
      await expect(stat(indexPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await materialsRecords(options)).entries.map(e => e.path)).toContain("案例/某项目.docx");

      // 新资料同步进来，但仍在 TTL 内：返回缓存摘要，不再阻塞扫描。
      await writeFile(join(workspace, "案例", "新项目.docx"), "d");
      const second = await ensureMaterialsIndex(options);
      expect(second?.totalFiles).toBe(4);
      expect(second?.generatedAt).toBe(first!.generatedAt);

      // TTL 到期后后台刷新，摘要在下一次调用时更新。
      const snapshots = await Promise.all(
        Array.from({ length: 16 }, () => ensureMaterialsIndex(options, Date.now() + 3600_000)),
      );
      expect(snapshots.every(snapshot => snapshot === first)).toBe(true);
      await application.drain();
      const refreshed = await ensureMaterialsIndex(options);
      expect(refreshed?.totalFiles).toBe(5);
      expect((await materialsRecords(options)).entries.map(e => e.path)).toContain("案例/新项目.docx");
    } finally {
      await application.drain();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refreshMaterialsIndex schedules bounded 1-concurrency background pre-extraction while ensureMaterialsIndex does not", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-preextract-"));
    try {
      const script = [
        'import assert from "node:assert/strict";',
        'import { mkdir, readFile, writeFile } from "node:fs/promises";',
        'import { join } from "node:path";',
        'import { mock } from "bun:test";',
        'import { application } from ' + JSON.stringify(fileURLToPath(new URL("../../src/core/lifecycle.ts", import.meta.url))) + ";",
        "let runs = 0, active = 0, peak = 0;",
        "const fakePython = join(process.cwd(), 'fake-python');",
        "await writeFile(fakePython, 'stub');",
        "mock.module(" + JSON.stringify(fileURLToPath(new URL("../../src/agent/python-toolchain.ts", import.meta.url))) + ", () => ({",
        "  ensureDocumentToolchain: async () => true,",
        "  documentToolchainReady: async () => true,",
        "  venvPythonPath: () => fakePython,",
        "}));",
        "mock.module(" + JSON.stringify(fileURLToPath(new URL("../../src/core/process.ts", import.meta.url))) + ", () => ({",
        "  timedCommand: (work) => work(),",
        "  runProcess: async (opts) => {",
        "    runs++; active++; peak = Math.max(peak, active);",
        "    await Bun.sleep(10);",
        "    const src = await readFile(opts.args[1], 'utf8');",
        "    const out = '## 页 1\\n' + src + '\\n';",
        "    await writeFile(opts.args[3], out);",
        "    await writeFile(opts.args[5], JSON.stringify({ units: 1, characters: out.length, truncated: false }));",
        "    active--;",
        "    return { exitCode: 0, output: '' };",
        "  },",
        "}));",
        "const { ensureMaterialsIndex, refreshMaterialsIndex } = await import(" + JSON.stringify(fileURLToPath(new URL("../../src/agent/materials-index.ts", import.meta.url))) + ");",
        "const { loadExtractionsMap } = await import(" + JSON.stringify(fileURLToPath(new URL("../../src/agent/materials-db.ts", import.meta.url))) + ");",
        "const workspace = join(process.cwd(), 'workspace'), indexDir = join(process.cwd(), 'index');",
        "await mkdir(workspace, { recursive: true }); await mkdir(indexDir, { recursive: true });",
        "await writeFile(join(workspace, 'a.pdf'), 'alpha pdf');",
        "await writeFile(join(workspace, 'b.docx'), 'bravo docx');",
        "const options = { workspaceDir: workspace, indexPath: join(indexDir, 'materials.md'), ignorePath: join(indexDir, 'ignore.txt') };",
        "await ensureMaterialsIndex(options);",
        "await application.drain();",
        "assert.equal(runs, 0, 'ensureMaterialsIndex must never trigger background Python extraction');",
        "await Promise.all([",
        "  refreshMaterialsIndex(options, false, { venvDir: join(process.cwd(), 'venv') }),",
        "  refreshMaterialsIndex(options, false, { venvDir: join(process.cwd(), 'venv') }),",
        "]);",
        "await application.drain();",
        "assert.equal(runs, 2);",
        "assert.equal(peak, 1, 'background pre-extraction must run at concurrency 1');",
        "assert.equal(loadExtractionsMap(options.indexPath).size, 2);",
        "await refreshMaterialsIndex(options, false, { venvDir: join(process.cwd(), 'venv') });",
        "await application.drain();",
        "assert.equal(runs, 2, 'already-indexed documents are skipped on subsequent refreshes');",
        "console.log('PREEXTRACT_PASSED');",
      ].join("\n");
      const child = Bun.spawn([process.execPath, "-e", script], {
        cwd: root, env: process.env, stdout: "pipe", stderr: "pipe", windowsHide: true,
      });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, out + err).toBe(0);
      expect(out).toContain("PREEXTRACT_PASSED");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("survives a missing workspace instead of blocking session creation", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-index-missing-"));
    try {
      const summary = await ensureMaterialsIndex({
        workspaceDir: join(root, "workspace"),
        indexPath: join(root, "nowhere", "materials.md"),
        ignorePath: join(root, "nowhere", "ignore.txt"),
      });
      expect(summary).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an unreadable workspace is not advertised as a complete empty index", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-index-incomplete-"));
    try {
      const indexPath = join(root, "materials.md");
      const summary = await ensureMaterialsIndex({
        workspaceDir: join(root, "missing"),
        indexPath,
        ignorePath: join(root, "ignore.txt"),
      });
      expect(summary?.truncated).toBe(true);
      await expect(stat(indexPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await application.drain();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("syncMaterialsIndexDb yields cooperatively so loopback /health probes stay responsive while indexing and purging batches", async () => {
    const { root, workspace } = await makeWorkspace();
    const indexPath = join(root, "materials.md");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true }) });
    try {
      const sample = "2026-12-15 量子密信开放平台接口与预算核算 QKD-100 审批流程明细表\n".repeat(400);
      const entries = [];
      for (let i = 0; i < 40; i++) {
        const rel = `doc-${i}.txt`;
        await writeFile(join(workspace, rel), `${sample}文档编号-${i}\n`);
        entries.push({ path: rel, size: Buffer.byteLength(`${sample}文档编号-${i}\n`), mtime: 1_700_000_000_000 + i });
      }
      let probeTicks = 0;
      let maxProbeMs = 0;
      let running = true;
      const probing = (async () => {
        while (running) {
          const started = performance.now();
          const res = await fetch(`http://127.0.0.1:${server.port}/health`);
          expect(res.ok).toBe(true);
          maxProbeMs = Math.max(maxProbeMs, performance.now() - started);
          probeTicks++;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      })();
      await syncMaterialsIndexDb(workspace, indexPath, entries);
      // Also exercise batched purge + upsert when a large subset is removed.
      const kept = entries.slice(0, 5);
      await syncMaterialsIndexDb(workspace, indexPath, kept);
      running = false;
      await probing;
      expect(probeTicks).toBeGreaterThanOrEqual(2);
      expect(maxProbeMs).toBeLessThan(1000);
      expect(hasMaterialsDbSynced(indexPath, kept.length)).toBe(true);
      const ranked = rankMaterialsGrep(indexPath, kept, ["文档编号-3"]);
      expect(ranked[0]?.path).toBe("doc-3.txt");
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("syncMaterialsIndexDb uses short busy_timeout with async backoff so SQLite write-lock contention does not stall /health", async () => {
    const { root, workspace } = await makeWorkspace();
    const indexPath = join(root, "materials.md");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true }) });
    let holder: Database | undefined;
    try {
      await writeFile(join(workspace, "a.txt"), "initial");
      await syncMaterialsIndexDb(workspace, indexPath, [{ path: "a.txt", size: 7, mtime: 1000 }]);

      holder = new Database(materialsDbPath(indexPath));
      holder.exec("BEGIN IMMEDIATE;");
      setTimeout(() => { try { holder?.exec("COMMIT;"); holder?.close(); holder = undefined; } catch {} }, 450);

      let maxProbeMs = 0;
      let running = true;
      const probing = (async () => {
        while (running) {
          const started = performance.now();
          const res = await fetch(`http://127.0.0.1:${server.port}/health`);
          expect(res.ok).toBe(true);
          maxProbeMs = Math.max(maxProbeMs, performance.now() - started);
          await new Promise(resolve => setTimeout(resolve, 15));
        }
      })();

      await writeFile(join(workspace, "b.txt"), "after-lock");
      await syncMaterialsIndexDb(workspace, indexPath, [
        { path: "a.txt", size: 7, mtime: 1000 },
        { path: "b.txt", size: 10, mtime: 2000 },
      ]);
      running = false;
      await probing;
      expect(maxProbeMs).toBeLessThan(1000);
      expect(hasMaterialsDbSynced(indexPath, 2)).toBe(true);
    } finally {
      try { holder?.exec("ROLLBACK;"); holder?.close(); } catch {}
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});
