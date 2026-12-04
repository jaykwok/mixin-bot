import { createHash } from "node:crypto";
import * as streams from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, spyOn, test } from "bun:test";
import { currentParserIdentity, documentTools, extractDocument } from "../../src/agent/document-extract.ts";
import { normalizedUvLockHash, readNormalizedUvLockHash } from "../../src/agent/document-manifest.ts";
import { tempFixture } from "../helpers/temp.ts";

const cases = [
  { kind: "document", script: new URL("../helpers/document-cache-harness.ts", import.meta.url) },
  { kind: "readiness", script: new URL("../helpers/readiness-cache-harness.ts", import.meta.url) },
  { kind: "isolated", script: new URL("../helpers/document-isolated-cache.ts", import.meta.url) },
];

test.each(cases)("$kind cache invalidates changed inputs and coalesces cancellable work", async ({ kind, script }) => {
  const fixture = await tempFixture(kind + "-cache-");
  const child = Bun.spawn([process.execPath, fileURLToPath(script)], {
    cwd: fixture.root, env: process.env, stdout: "pipe", stderr: "pipe", windowsHide: true,
  });
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, out + err).toBe(0);
    expect(out).toContain(kind.toUpperCase() + "_CACHE_PASSED");
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
    await fixture.cleanup();
  }
}, 20000);

test("documentTools removes document_environment and provides pure prepareArguments on document_extract", () => {
  const tools = documentTools();
  expect(tools.map(t => t.name)).toEqual(["document_extract"]);
  const extract = tools[0]!;
  const raw = Object.freeze({ source: "  方案/白皮书.pdf  ", maxChars: "120000", extra: true });
  const prepared = extract.prepareArguments!(raw);
  expect(prepared).toEqual({ source: "方案/白皮书.pdf", maxChars: 120000, extra: true });
  expect(raw.source).toBe("  方案/白皮书.pdf  ");
  expect(raw.maxChars).toBe("120000");
});

test("normalizedUvLockHash and currentParserIdentity ignore project self-version bumps", async () => {
  const lockPath = fileURLToPath(new URL("../../uv.lock", import.meta.url));
  const rawLock = await readFile(lockPath, "utf8");
  const bumped = rawLock.replace(
    /(\[\[package\]\]\r?\nname = "mixin-bot-documents"\r?\n)version = "[^"\r\n]*"/,
    '$1version = "99.88.77"',
  );
  expect(normalizedUvLockHash(bumped)).toBe(await readNormalizedUvLockHash(lockPath));

  const scriptBytes = await readFile(fileURLToPath(new URL("../../src/agent/python/extract_document.py", import.meta.url)));
  const expectedId = createHash("sha256")
    .update(scriptBytes)
    .update(await readNormalizedUvLockHash(lockPath))
    .digest("hex");
  expect(await currentParserIdentity()).toBe(expectedId);
});

test("extractDocument fast-path reuses verified cache without re-reading unchanged binary source and supports artifactsDir", async () => {
  const fixture = await tempFixture("fast-path-cache-");
  try {
    const workspace = join(fixture.root, "workspace");
    const tempDir = join(fixture.root, "tmp");
    const artifactsDir = join(fixture.root, "artifacts");
    const otherArtifacts = join(fixture.root, "other-artifacts");
    const indexDir = join(fixture.root, "index");
    await Promise.all([workspace, tempDir, artifactsDir, otherArtifacts, indexDir].map(d => mkdir(d, { recursive: true })));

    const options = {
      workspaceDir: workspace,
      tempDir,
      artifactsDir,
      indexPath: join(indexDir, "materials.md"),
      venvDir: join(fixture.root, "absent-venv"),
    };

    const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
    const parserId = await currentParserIdentity();

    // Seed content-addressed cache for both a shared workspace file and an artifactsDir file.
    const wsSource = join(workspace, "large-spec.pdf");
    const artSource = join(artifactsDir, "attachment.docx");
    const otherSource = join(otherArtifacts, "foreign.docx");
    await writeFile(wsSource, "binary-pdf-payload");
    await writeFile(artSource, "binary-docx-payload");
    await writeFile(otherSource, "foreign-payload");

    const wsKey = digest(JSON.stringify([digest("binary-pdf-payload"), ".pdf", parserId, 250000]));
    const wsCache = join(indexDir, "parsed", wsKey);
    await mkdir(wsCache, { recursive: true });
    const wsText = "## 页 1\nQKD-100 参数说明\n";
    await writeFile(join(wsCache, "text.txt"), wsText);
    await writeFile(
      join(wsCache, "metadata.json"),
      JSON.stringify({
        digest: digest("binary-pdf-payload"),
        textHash: digest(wsText),
        units: 1,
        characters: wsText.length,
        truncated: false,
      }),
    );

    const artKey = digest(JSON.stringify([digest("binary-docx-payload"), ".docx", parserId, 250000]));
    const artCache = join(artifactsDir, ".document-cache", artKey);
    await mkdir(artCache, { recursive: true });
    const artText = "入站附件正文\n";
    await writeFile(join(artCache, "text.txt"), artText);
    await writeFile(
      join(artCache, "metadata.json"),
      JSON.stringify({
        digest: digest("binary-docx-payload"),
        textHash: digest(artText),
        units: 1,
        characters: artText.length,
        truncated: false,
      }),
    );

    // First call hits content-addressed validCache and writes fast-path pointers + SQLite extraction record.
    const firstWs = await extractDocument(options, wsSource);
    expect(firstWs.cacheHit).toBe(true);
    const firstArt = await extractDocument(options, artSource);
    expect(firstArt.cacheHit).toBe(true);
    expect(firstArt.path.startsWith(await realpath(join(artifactsDir, ".document-cache")))).toBe(true);
    expect(await stat(options.venvDir).then(() => true, () => false)).toBe(false);

    // Second call hits fast-path WITHOUT opening createReadStream on either binary source!
    const realWs = await realpath(wsSource);
    const realArt = await realpath(artSource);
    const readSpy = spyOn(streams, "createReadStream");
    try {
      const secondWs = await extractDocument(options, wsSource);
      const secondArt = await extractDocument(options, artSource);
      expect(secondWs).toMatchObject({ cacheHit: true, path: firstWs.path, units: 1 });
      expect(secondArt).toMatchObject({ cacheHit: true, path: firstArt.path, units: 1 });
      const streamedSources = readSpy.mock.calls
        .map(call => String(call[0]))
        .filter(target => target === realWs || target === realArt);
      expect(streamedSources).toEqual([]);
    } finally {
      readSpy.mockRestore();
    }

    // Another user's artifactsDir remains off-limits.
    await expect(extractDocument(options, otherSource)).rejects.toThrow("只能解析共享资料 workspace 或当前用户 tmp 中的文档");
  } finally {
    await fixture.cleanup();
  }
});
