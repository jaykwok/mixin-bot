import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as streams from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@earendil-works/pi-schema";
import { materialsTools } from "../../src/agent/materials-search.ts";
import { hasMaterialsDbSynced, lookupExtractionInDb, parseTextUnits, rankMaterialsGrep, tokenizeForFts } from "../../src/agent/materials-db.ts";
import { readNormalizedUvLockHash } from "../../src/agent/document-manifest.ts";
import { runMemberTool, toolNamed } from "../helpers/member-tools.ts";
import { currentParserIdentity, extractDocument } from "../../src/agent/document-extract.ts";
import { tempFixture } from "../helpers/temp.ts";

const fixture = await tempFixture("materials-search-");
afterAll(() => fixture.cleanup());
let seq = 0;

async function setup() {
  const root = join(fixture.root, String(++seq));
  const options = {
    workspaceDir: join(root, "workspace"),
    tempDir: join(root, "tmp"),
    indexPath: join(root, "index/materials.md"),
    ignorePath: join(root, "index/ignore.txt"),
    venvDir: join(root, "absent-venv"),
  };
  await Promise.all([options.workspaceDir, options.tempDir, join(root, "index")].map(dir => mkdir(dir, { recursive: true })));
  const tools = materialsTools(options.ignorePath);
  async function call(name: string, args: object) {
    const spec = toolNamed(tools, name);
    const res = await runMemberTool(spec, args, { places: options });
    expect(res.structuredOutput).toEqual(res.details);
    expect(compile(spec.structuredOutputSchema!).errors(res.structuredOutput)).toEqual([]);
    return res.details as any;
  }
  return { options, root, tools, call };
}

test("prepareArguments normalizes string/JSON-array keywords, paths, mode and numeric-string limit purely", () => {
  const tools = materialsTools("ignore.txt");
  const find = toolNamed(tools, "materials_find");
  const grep = toolNamed(tools, "materials_grep");

  const rawFind = Object.freeze({ keywords: "  QKD-100  ", mode: " all ", limit: "15" });
  expect(find.prepareArguments!(rawFind)).toEqual({ keywords: ["QKD-100"], mode: "all", limit: 15 });
  expect(rawFind).toEqual({ keywords: "  QKD-100  ", mode: " all ", limit: "15" });

  expect(find.prepareArguments!({ keywords: '[" 量子 ", "密钥"]' })).toEqual({ keywords: ["量子", "密钥"] });

  const rawGrep = Object.freeze({ keywords: "QKD", paths: "  产品/彩页.pdf  ", limit: "10" });
  expect(grep.prepareArguments!(rawGrep)).toEqual({ keywords: ["QKD"], paths: ["产品/彩页.pdf"], limit: 10 });
  expect(rawGrep).toEqual({ keywords: "QKD", paths: "  产品/彩页.pdf  ", limit: "10" });
});

test("filename/body searches respect ignore, hidden paths and group boundaries; binary misses never spawn parsers", async () => {
  const f = await setup();
  await Promise.all(
    ["public.txt", "hidden.txt", ".private.txt", "manual.docx"].map(x =>
      writeFile(join(f.options.workspaceDir, x), "before\n安全网关 策略\nafter"),
    ),
  );
  await writeFile(f.options.ignorePath, "hidden.txt\n");
  const found = await f.call("materials_find", {});
  expect(found.files.map((x: any) => x.path)).toEqual(["manual.docx", "public.txt"]);
  const grep = await f.call("materials_grep", { keywords: ["安全网关", "策略"], mode: "all" });
  expect(grep.hits).toHaveLength(1);
  expect(grep.hits[0].line).toBe(2);
  expect(grep.hits[0].unit).toBeUndefined();
  expect(grep.hits[0].snippet).toContain("before");
  expect(grep.notIndexed[0].path).toBe("manual.docx");
  expect(grep.incomplete).toBe(true);
  expect(await stat(f.options.venvDir).then(() => true, () => false)).toBe(false);
  await expect(f.call("materials_grep", { keywords: ["策略"], paths: ["../other/secret.txt"] })).rejects.toThrow("只能检索共享资料索引中的路径");
});

test("FTS5 BM25 + filename boost + mtime recency ranks newer/relevant files above alphabetical archive/2021 starvation and labels units", async () => {
  const f = await setup();
  const archiveDir = join(f.options.workspaceDir, "archive", "2021");
  const currentDir = join(f.options.workspaceDir, "产品资料", "2026");
  await mkdir(archiveDir, { recursive: true });
  await mkdir(currentDir, { recursive: true });

  const oldDate = new Date("2021-03-15T00:00:00Z");
  const midDate = new Date("2025-08-01T00:00:00Z");
  const newDate = new Date("2026-11-20T00:00:00Z");

  // 25 alphabetically-first old archive files that each casually mention QKD once.
  for (let i = 1; i <= 25; i++) {
    const name = `a-old-${String(i).padStart(2, "0")}.md`;
    const p = join(archiveDir, name);
    await writeFile(p, `历史周报备份 ${i}\n顺带提到一次 QKD 设备巡检记录。\n`);
    await utimes(p, oldDate, oldDate);
  }

  // Newer high-relevance plain markdown file (2025).
  const schemePath = join(f.options.workspaceDir, "z-量子城域网方案.md");
  await writeFile(schemePath, "# QKD-100 城域网组网方案\nQKD-100 支持高并发密钥协商，QKD-100 典型功耗低，适用于核心节点 QKD 部署。\n");
  await utimes(schemePath, midDate, midDate);

  // Newest extracted PDF (2026) + PPTX + XLSX with unit headers (`## 页 N`, `## 幻灯片 N`, `## Sheet: ...`).
  const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
  const parser = createHash("sha256")
    .update(await readFile(fileURLToPath(new URL("../../src/agent/python/extract_document.py", import.meta.url))))
    .update(await readNormalizedUvLockHash(fileURLToPath(new URL("../../uv.lock", import.meta.url))))
    .digest("hex");

  const seedExtracted = async (relPath: string, ext: string, rawBytes: string, extractedText: string, mtime: Date) => {
    const fullPath = join(f.options.workspaceDir, relPath);
    await writeFile(fullPath, rawBytes);
    await utimes(fullPath, mtime, mtime);
    const key = digest(JSON.stringify([digest(rawBytes), ext, parser, 250000]));
    const cache = join(f.root, "index/parsed", key);
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "text.txt"), extractedText);
    await writeFile(
      join(cache, "metadata.json"),
      JSON.stringify({
        digest: digest(rawBytes),
        textHash: digest(extractedText),
        units: 3,
        characters: extractedText.length,
        truncated: false,
      }),
    );
    const res = await extractDocument(f.options, fullPath);
    expect(res.cacheHit).toBe(true);
  };

  await seedExtracted(
    "产品资料/2026/z-QKD-100产品彩页.pdf",
    ".pdf",
    "pdf-bytes-2026",
    "## 页 1\n封面简介\n\n## 页 2\n目录概览\n\n## 页 3\n### QKD-100 核心指标\nQKD-100 量子密钥分发终端：成码率 100 kbps，QKD-100 双纤/单纤自适应，QKD 链路监控。\n",
    newDate,
  );
  await seedExtracted(
    "产品资料/2026/z-汇报演示.pptx",
    ".pptx",
    "pptx-bytes-2026",
    "## 幻灯片 1\n封面\n\n## 幻灯片 2\n架构总览：政务云密码服务平台\n",
    newDate,
  );
  await seedExtracted(
    "产品资料/2026/z-标准报价单.xlsx",
    ".xlsx",
    "xlsx-bytes-2026",
    "[优先读取已保存的公式结果]\n\n## Sheet: 报价\n1: 型号 | 单价\n2: QKD-100 | 198000\n",
    newDate,
  );

  // Tokenization & FTS5 query check: QKD-100 matches QKD, 100, and QKD100.
  const ftsTokens = tokenizeForFts("QKD-100 量子密钥分发");
  expect(ftsTokens).toContain("qkd100");
  expect(ftsTokens).toContain("qkd");
  expect(ftsTokens).toContain("100");

  // Filename search: newest basename match wins over archive/2021 despite 'z-' > 'a-'.
  const foundAll = await f.call("materials_find", { keywords: ["z-"], limit: 5 });
  expect(foundAll.files[0].path).toStartWith("产品资料/2026/");
  const foundQkd = await f.call("materials_find", { keywords: ["QKD"], limit: 5 });
  expect(foundQkd.files[0].path).toBe("产品资料/2026/z-QKD-100产品彩页.pdf");

  // Content search with limit=5 (>27 files match "QKD"!): 2026 PDF, XLSX, and 2025 scheme beat all 25 archive/2021 files!
  const grepQkd = await f.call("materials_grep", { keywords: ["QKD"], limit: 5 });
  expect(grepQkd.hits).toHaveLength(5);
  expect(grepQkd.hits[0]).toMatchObject({
    path: "产品资料/2026/z-QKD-100产品彩页.pdf",
    line: 8,
    unit: "页 3",
    extracted: true,
  });
  const topPaths = new Set(grepQkd.hits.map((h: any) => h.path));
  expect(topPaths.has("产品资料/2026/z-QKD-100产品彩页.pdf")).toBe(true);
  expect(topPaths.has("产品资料/2026/z-标准报价单.xlsx")).toBe(true);
  expect(topPaths.has("z-量子城域网方案.md")).toBe(true);

  // Verify hyphen-split FTS ranking for "QKD100", "QKD", and "100".
  const entries = (await f.call("materials_find", { limit: 100 })).files;
  for (const queryTerm of ["QKD", "100", "QKD100", "QKD-100"]) {
    const ranked = rankMaterialsGrep(f.options.indexPath, entries, [queryTerm]);
    expect(ranked[0]!.path).toBe("产品资料/2026/z-QKD-100产品彩页.pdf");
  }

  // Verify PPTX slide unit and XLSX Sheet unit labels.
  const grepPpt = await f.call("materials_grep", { keywords: ["政务云密码服务平台"] });
  expect(grepPpt.hits[0]).toMatchObject({
    path: "产品资料/2026/z-汇报演示.pptx",
    unit: "幻灯片 2",
    extracted: true,
  });
  const grepXlsx = await f.call("materials_grep", { keywords: ["198000"] });
  expect(grepXlsx.hits[0]).toMatchObject({
    path: "产品资料/2026/z-标准报价单.xlsx",
    unit: "Sheet: 报价",
    extracted: true,
  });

  const parsedUnits = parseTextUnits("## 页 1\n第一页\n## 表格（段落位置 4）\nA | B\n");
  expect(parsedUnits.unitAtLine(2)).toBe("页 1");
  expect(parsedUnits.unitAtLine(4)).toBe("表格（段落位置 4）");
});

test("materials_grep inline-extracts <= 3 explicit paths when Python exists, and reports notIndexed for > 3 uncached files", async () => {
  const subFixture = await tempFixture("inline-extract-");
  try {
    const script = [
      'import assert from "node:assert/strict";',
      'import { mkdir, readFile, writeFile } from "node:fs/promises";',
      'import { join } from "node:path";',
      'import { mock } from "bun:test";',
      "let runs = 0;",
      "const fakePython = join(process.cwd(), 'fake-python');",
      "await writeFile(fakePython, 'stub');",
      "mock.module(" + JSON.stringify(fileURLToPath(new URL("../../src/agent/python-toolchain.ts", import.meta.url))) + ", () => ({",
      "  ensureDocumentToolchain: async () => true,",
      "  documentToolchainReady: async () => true,",
      "  venvPythonPath: () => fakePython,",
      "}));",
      "const realProcess = await import(" + JSON.stringify(fileURLToPath(new URL("../../src/core/process.ts", import.meta.url))) + ");",
      "mock.module(" + JSON.stringify(fileURLToPath(new URL("../../src/core/process.ts", import.meta.url))) + ", () => ({",
      "  ...realProcess,",
      "  timedCommand: (work) => work(),",
      "  runProcess: async (opts) => {",
      "    runs++;",
      "    const src = await readFile(opts.args[1], 'utf8');",
      "    const out = '## 页 2\\n' + src + '\\n';",
      "    await writeFile(opts.args[3], out);",
      "    await writeFile(opts.args[5], JSON.stringify({ units: 2, characters: out.length, truncated: false }));",
      "    return { exitCode: 0, output: '' };",
      "  },",
      "}));",
      "const { materialsTools } = await import(" + JSON.stringify(fileURLToPath(new URL("../../src/agent/materials-search.ts", import.meta.url))) + ");",
      "const { runMemberTool, toolNamed } = await import(" + JSON.stringify(fileURLToPath(new URL("../helpers/member-tools.ts", import.meta.url))) + ");",
      "const workspace = join(process.cwd(), 'workspace'), tmp = join(process.cwd(), 'tmp'), indexDir = join(process.cwd(), 'index');",
      "await mkdir(join(workspace, 'many'), { recursive: true }); await mkdir(tmp); await mkdir(indexDir);",
      "for (let i = 1; i <= 4; i++) await writeFile(join(workspace, 'many', `d${i}.pdf`), `目标词 ${i}`);",
      "await writeFile(join(workspace, 'single.pdf'), '内联提取命中 QKD-100');",
      "const places = { workspaceDir: workspace, tempDir: tmp, indexPath: join(indexDir, 'materials.md'), venvDir: join(process.cwd(), 'venv') };",
      "const grep = toolNamed(materialsTools(join(indexDir, 'ignore.txt')), 'materials_grep');",
      // Broad search (no paths): never triggers inline extraction.
      "const broad = (await runMemberTool(grep, { keywords: ['内联提取命中'] }, { places })).details;",
      "assert.equal(runs, 0);",
      "assert.equal(broad.notIndexedCount, 5);",
      // > 3 uncached binary files under paths: never triggers inline extraction.
      "const tooMany = (await runMemberTool(grep, { keywords: ['目标词'], paths: ['many'] }, { places })).details;",
      "assert.equal(runs, 0);",
      "assert.equal(tooMany.notIndexedCount, 4);",
      // <= 3 uncached binary files in paths: automatically extracts inline and returns unit-aware hits!
      "const inlineRes = (await runMemberTool(grep, { keywords: ['QKD-100'], paths: ['single.pdf'] }, { places })).details;",
      "assert.equal(runs, 1);",
      "assert.equal(inlineRes.notIndexedCount, 0);",
      "assert.equal(inlineRes.hits.length, 1);",
      "assert.equal(inlineRes.hits[0].path, 'single.pdf');",
      "assert.equal(inlineRes.hits[0].unit, '页 2');",
      "console.log('INLINE_EXTRACT_PASSED');",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: subFixture.root, env: process.env, stdout: "pipe", stderr: "pipe", windowsHide: true,
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, out + err).toBe(0);
    expect(out).toContain("INLINE_EXTRACT_PASSED");
  } finally {
    await subFixture.cleanup();
  }
});

test("paths name documents or directories; a path that matches nothing is reported instead of reading as nothing found", async () => {
  const f = await setup();
  const inside = join(f.options.workspaceDir, "产品-安全", "安全大脑（网关型）");
  await mkdir(inside, { recursive: true });
  await mkdir(join(f.options.workspaceDir, "产品-安全大脑"));
  await Promise.all(
    [
      join(inside, "参数.txt"),
      join(f.options.workspaceDir, "产品-安全", "概述.md"),
      join(f.options.workspaceDir, "产品-安全大脑", "别的.txt"),
      join(f.options.workspaceDir, "根.txt"),
    ].map(path => writeFile(path, "认证方式")),
  );
  await f.call("materials_find", {});
  const search = async (paths: string[]) => {
    const r = await f.call("materials_grep", { keywords: ["认证"], paths });
    return [r.hits.map((hit: any) => hit.path).sort(), r.scanned, r.unmatchedPaths, r.incomplete];
  };
  expect(await search(["产品-安全"])).toEqual([["产品-安全/安全大脑（网关型）/参数.txt", "产品-安全/概述.md"].sort(), 2, undefined, false]);
  expect(await search(["产品-安全/安全大脑（网关型）/", "根.txt"])).toEqual([["产品-安全/安全大脑（网关型）/参数.txt", "根.txt"].sort(), 2, undefined, false]);
  expect(await search([join(inside, "参数.txt")])).toEqual([["产品-安全/安全大脑（网关型）/参数.txt"], 1, undefined, false]);
  expect(await search(["产品-安全/不存在的目录"])).toEqual([[], 0, ["产品-安全/不存在的目录"], true]);
  expect(await search(["根.txt", "没有.txt"])).toEqual([["根.txt"], 1, ["没有.txt"], true]);
});

test("formats no extraction can make searchable are counted, not listed among the documents to extract", async () => {
  const f = await setup();
  await Promise.all(["public.txt", "manual.docx", "a-sync.py", "a-logo.png"].map(x => writeFile(join(f.options.workspaceDir, x), "安全网关 策略")));
  await f.call("materials_find", {});
  const mixed = await f.call("materials_grep", { keywords: ["安全网关"] });
  expect([mixed.unsupported, mixed.notIndexedCount, mixed.notIndexed.map((x: any) => x.path), mixed.scanned]).toEqual([2, 1, ["manual.docx"], 4]);
  const plainOnly = await f.call("materials_grep", { keywords: ["安全网关"], paths: ["public.txt", "a-sync.py"] });
  expect([plainOnly.hits.length, plainOnly.unsupported, plainOnly.notIndexed, plainOnly.incomplete]).toEqual([1, 1, [], false]);
});

test("a cache entry without source fields needs one explicit extraction; a cache hit registers a pointer without parsing and source edits invalidate it", async () => {
  const f = await setup();
  const source = join(f.options.workspaceDir, "manual.docx");
  const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
  const parser = createHash("sha256")
    .update(await readFile(fileURLToPath(new URL("../../src/agent/python/extract_document.py", import.meta.url))))
    .update(await readNormalizedUvLockHash(fileURLToPath(new URL("../../uv.lock", import.meta.url))))
    .digest("hex");
  const key = digest(JSON.stringify([digest("original"), ".docx", parser, 250000]));
  const cache = join(f.root, "index/parsed", key);
  await writeFile(source, "original");
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, "text.txt"), "[段落 17]\n安全网关功能\n");
  await writeFile(
    join(cache, "metadata.json"),
    JSON.stringify({
      digest: digest("original"),
      textHash: digest(await readFile(join(cache, "text.txt"))),
      units: 1,
      characters: 20,
      truncated: false,
    }),
  );
  const old = await f.call("materials_grep", { keywords: ["安全网关"] });
  expect(old.hits).toEqual([]);
  expect(old.notIndexed[0].reason).toContain("缺少有效解析缓存");
  expect(old.notIndexed[0].reason).toContain("document_extract");
  const extracted = await extractDocument(f.options, source);
  expect(extracted.cacheHit).toBe(true);
  expect(await stat(f.options.venvDir).then(() => true, () => false)).toBe(false);
  expect((await f.call("materials_grep", { keywords: ["安全网关"] })).hits).toHaveLength(1);
  await writeFile(source, "modified");
  const result = await f.call("materials_grep", { keywords: ["安全网关"] });
  expect(result.hits).toEqual([]);
  expect(result.notIndexed).toHaveLength(1);
});

test.each([false, true])("300 large unpointed documents read the cache catalogue once without hashing originals (no source fields=%s)", async legacy => {
  const f = await setup();
  const cache = join(f.root, "index/parsed");
  const block = Buffer.alloc(64);
  await mkdir(cache);
  for (let n = 0; n < 300; n++) {
    block.writeUInt32LE(n);
    const source = join(f.options.workspaceDir, `doc-${n}.docx`);
    await writeFile(source, block);
    await fs.truncate(source, 4 * 1024 * 1024);
  }
  for (let n = 0; n < 128; n++) {
    const directory = join(cache, createHash("sha256").update(String(n)).digest("hex"));
    await mkdir(directory);
    await writeFile(
      join(directory, "metadata.json"),
      JSON.stringify({
        digest: "no match",
        textHash: "none",
        truncated: false,
        ...(!legacy ? { sourcePath: join(f.options.workspaceDir, `missing-${n}.docx`), sourceStamp: "different" } : {}),
      }),
    );
  }
  await writeFile(join(f.options.workspaceDir, "notes.txt"), "search target");
  await f.call("materials_find", {});
  const listing = spyOn(fs, "readdir");
  const reading = spyOn(fs, "readFile");
  const hashing = spyOn(streams, "createReadStream");
  try {
    for (const round of [1, 2]) {
      listing.mockClear();
      reading.mockClear();
      hashing.mockClear();
      const started = performance.now();
      const result = await f.call("materials_grep", { keywords: ["search target"] });
      expect(result.scanned).toBe(301);
      expect(result.unscanned).toBe(0);
      expect(result.hits).toHaveLength(1);
      expect(result.notIndexedCount).toBe(300);
      expect(listing.mock.calls.filter(args => String(args[0]) === cache)).toHaveLength(1);
      expect(reading.mock.calls.filter(args => String(args[0]).endsWith("metadata.json"))).toHaveLength(128);
      expect(hashing).not.toHaveBeenCalled();
      expect(performance.now() - started).toBeLessThan(15000);
      console.log(JSON.stringify({ unpointedLargeFiles: 300, cacheDirs: 128, legacy, round, ms: performance.now() - started }));
    }
  } finally {
    listing.mockRestore();
    reading.mockRestore();
    hashing.mockRestore();
  }
});

test("the text path document_extract returned stands for its document in paths; other paths outside the materials are refused with what to pass", async () => {
  const f = await setup();
  const parserIdentity = await currentParserIdentity();
  const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
  const source = join(f.options.workspaceDir, "产品", "手册.docx");
  const other = join(f.options.workspaceDir, "其他.docx");
  await mkdir(join(f.options.workspaceDir, "产品"));
  await writeFile(source, "original");
  await writeFile(other, "another");
  const cacheOf = async (name: string, document: string | undefined, body: string, useRelative = false) => {
    const cache = join(f.root, "index/parsed", digest(name));
    await mkdir(cache, { recursive: true });
    const s = await stat(document ?? source);
    await writeFile(join(cache, "text.txt"), body);
    await writeFile(
      join(cache, "metadata.json"),
      JSON.stringify({
        textHash: digest(body),
        truncated: false,
        parserIdentity,
        ...(document
          ? {
              sourcePath: useRelative ? "其他.docx" : document,
              ...(useRelative ? { sourceRelPath: "其他.docx" } : {}),
              sourceStamp: JSON.stringify([s.size, s.mtimeMs, s.ctimeMs, s.ino, s.birthtimeMs]),
            }
          : {}),
      }),
    );
    return join(cache, "text.txt");
  };
  const text = await cacheOf("a", source, "第一行\n认证方式：账号\n");
  await cacheOf("b", other, "认证：其他文档\n", true);
  await f.call("materials_find", {});
  expect((await f.call("materials_grep", { keywords: ["认证"] })).hits.map((hit: any) => hit.path).sort()).toEqual(
    ["产品/手册.docx", "其他.docx"].sort(),
  );
  for (const path of [text, text.replaceAll("\\", "/")]) {
    const result = await f.call("materials_grep", { keywords: ["认证"], paths: [path] });
    expect([result.scanned, result.notIndexed, result.hits.map((hit: any) => [hit.path, hit.line, hit.extracted])]).toEqual([
      1,
      [],
      [["产品/手册.docx", 2, true]],
    ]);
  }
  const orphan = await cacheOf("c", undefined, "认证\n");
  await writeFile(join(f.options.tempDir, "notes.txt"), "认证");
  for (const path of [orphan, join(f.root, "index/materials.md"), join(f.options.tempDir, "notes.txt")]) {
    await expect(f.call("materials_grep", { keywords: ["认证"], paths: [path] })).rejects.toThrow(
      /只能检索共享资料索引中的路径：paths 传资料原件的路径.*read 读取/,
    );
  }
});

test("current source metadata without a pointer uses stat identity, and a later source edit or parser change is not reused", async () => {
  const f = await setup();
  const parserIdentity = await currentParserIdentity();
  const source = resolve(f.options.workspaceDir, "manual.docx");
  const cache = join(f.root, "index/parsed", "b".repeat(64));
  await writeFile(source, "large original");
  await mkdir(cache, { recursive: true });
  const data = "keyword in cache";
  const s = await stat(source);
  await writeFile(join(cache, "text.txt"), data);
  const meta = {
    sourcePath: source,
    sourceStamp: JSON.stringify([s.size, s.mtimeMs, s.ctimeMs, s.ino, s.birthtimeMs]),
    truncated: false,
    textHash: createHash("sha256").update(data).digest("hex"),
  };
  await writeFile(join(cache, "metadata.json"), JSON.stringify({ ...meta, parserIdentity: "stale-parser" }));
  expect((await f.call("materials_grep", { keywords: ["keyword"] })).hits).toEqual([]);
  await writeFile(join(cache, "metadata.json"), JSON.stringify({ ...meta, parserIdentity }));
  expect((await f.call("materials_grep", { keywords: ["keyword"] })).hits).toHaveLength(1);
  await writeFile(source, "changed");
  expect((await f.call("materials_grep", { keywords: ["keyword"] })).hits).toEqual([]);
});

test("new cache stat hints are verified against text bytes and never cross into another user's tmp", async () => {
  const f = await setup();
  const parserIdentity = await currentParserIdentity();
  const source = join(f.options.workspaceDir, "manual.docx");
  const index = join(f.root, "index");
  await writeFile(source, "source");
  await mkdir(join(index, "parsed-sources"));
  const foreign = join(f.root, "foreign.txt");
  await writeFile(foreign, "secret keyword");
  const s = await stat(source);
  const stamp = JSON.stringify([s.size, s.mtimeMs, s.ctimeMs, s.ino, s.birthtimeMs]);
  await writeFile(
    join(index, "parsed-sources", createHash("sha256").update("manual.docx").digest("hex") + ".json"),
    JSON.stringify({
      sourceRelPath: "manual.docx",
      stamp,
      parserIdentity,
      path: foreign,
      textHash: createHash("sha256").update("secret keyword").digest("hex"),
      truncated: false,
    }),
  );
  expect((await f.call("materials_grep", { keywords: ["secret"] })).hits).toEqual([]);
});

test("bounded hits, literal matching and a changed ignore file cannot expose excluded data", async () => {
  const f = await setup();
  await writeFile(join(f.options.workspaceDir, "data.txt"), ("literal [x] keyword\n").repeat(10000));
  const output = await f.call("materials_grep", { keywords: ["[x]"], limit: 50 });
  expect(output.hits).toHaveLength(5);
  expect(output.incomplete).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(16 * 1024);
  await writeFile(f.options.ignorePath, "data.txt\n");
  expect((await f.call("materials_grep", { keywords: ["keyword"] })).hits).toEqual([]);
});

test("an exhausted search budget returns partial progress, while caller cancellation is not swallowed", async () => {
  const f = await setup();
  await writeFile(join(f.options.workspaceDir, "data.txt"), "keyword\n");
  await f.call("materials_find", {});
  const controller = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  try {
    const pending = f.call("materials_grep", { keywords: ["keyword"] });
    controller.abort(new DOMException("search budget exhausted", "TimeoutError"));
    const result = await pending;
    expect(timeout).toHaveBeenCalledWith(15000);
    expect(result.incomplete).toBe(true);
    expect(result.unscanned).toBe(1);
    expect(result.hits).toEqual([]);
  } finally {
    timeout.mockRestore();
  }
  const caller = new AbortController();
  caller.abort(new Error("caller stopped"));
  const grep = toolNamed(materialsTools(f.options.ignorePath), "materials_grep");
  await expect(runMemberTool(grep, { keywords: ["keyword"] }, { places: f.options, signal: caller.signal })).rejects.toThrow("caller stopped");
});

test.skipIf(process.platform === "win32")("directory symlinks cannot escape into another group's files", async () => {
  const f = await setup();
  const other = join(f.root, "other");
  await mkdir(other);
  await writeFile(join(other, "secret.txt"), "secret");
  await symlink(other, join(f.options.workspaceDir, "linked"), "dir");
  expect((await f.call("materials_find", {})).files).toEqual([]);
});

test.each([false, true])("2000 indexed files stay in process and yield to the event loop (extracted cache=%s)", async extracted => {
  const f = await setup();
  const parserIdentity = extracted ? await currentParserIdentity() : "";
  const cache = join(f.root, "index/parsed-sources");
  const text = join(f.root, "index/text.txt");
  const textData = "normal material\n";
  if (extracted) {
    await mkdir(cache);
    await writeFile(text, textData);
  }
  for (let start = 0; start < 2000; start += 50) {
    await Promise.all(
      Array.from({ length: 50 }, async (_, n) => {
        const relPath = `manual-${start + n}.${extracted ? "docx" : "txt"}`;
        const source = resolve(f.options.workspaceDir, relPath);
        await writeFile(source, textData);
        if (extracted) {
          const s = await stat(source);
          await writeFile(
            join(cache, createHash("sha256").update(relPath).digest("hex") + ".json"),
            JSON.stringify({
              sourceRelPath: relPath,
              stamp: JSON.stringify([s.size, s.mtimeMs, s.ctimeMs, s.ino, s.birthtimeMs]),
              parserIdentity,
              path: text,
              truncated: false,
              textHash: createHash("sha256").update(textData).digest("hex"),
            }),
          );
        }
      }),
    );
  }
  await f.call("materials_find", {});
  let beats = 0, ticking = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    if (!ticking) return;
    beats++;
    timer = setTimeout(tick, 0);
  };
  timer = setTimeout(tick, 0);
  try {
    const start = performance.now();
    const find = await f.call("materials_find", { keywords: ["manual"] });
    const findMs = performance.now() - start;
    const grepStart = performance.now();
    const result = await f.call("materials_grep", { keywords: ["absent phrase"] });
    const grepMs = performance.now() - grepStart;
    expect(find.totalMatched).toBe(2000);
    expect(result.scanned).toBe(2000);
    expect(result.unscanned).toBe(0);
    expect(beats).toBeGreaterThan(0);
    console.log(JSON.stringify({ materialsFindMs: findMs, materialsGrepMs: grepMs, files: result.scanned, extracted }));
  } finally {
    ticking = false;
    clearTimeout(timer);
  }
});

test("read-only materials-db queries never create or delete missing or corrupt databases", async () => {
  const f = await setup();
  const dbPath = join(f.root, "index/materials.sqlite");
  expect(hasMaterialsDbSynced(f.options.indexPath, 1)).toBe(false);
  expect(lookupExtractionInDb(f.options.indexPath, "a.pdf")).toBeNull();
  expect(await stat(dbPath).then(() => true, () => false)).toBe(false);

  await writeFile(dbPath, "not-a-sqlite-database");
  expect(hasMaterialsDbSynced(f.options.indexPath, 1)).toBe(false);
  expect(lookupExtractionInDb(f.options.indexPath, "a.pdf")).toBeNull();
  expect(await readFile(dbPath, "utf8")).toBe("not-a-sqlite-database");
});
