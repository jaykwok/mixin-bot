import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { DOCUMENT_TOOLCHAIN_MARKER, documentMarker } from "../../src/agent/document-manifest.ts";
import { documentWorkTools } from "../../src/agent/modules/document-work/tools.ts";
import { venvPythonPath } from "../../src/agent/python-toolchain.ts";
import { DOCUMENT_TOOLCHAIN_PACKAGES } from "../../src/core/config.ts";
import { runMemberTool, toolNamed } from "../helpers/member-tools.ts";
import { buildLocalTools } from "../helpers/native-tools.ts";
import { loadModuleDefinitions } from "../../src/agent/modules.ts";
import { buildChatContext } from "../../src/agent/prompt.ts";
import { tempFixture } from "../helpers/temp.ts";
import { groupScope } from "../../src/core/layout.ts";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const sitePackages = join(
  projectRoot,
  process.platform === "win32" ? "data/runtime/document-env/Lib/site-packages" : "data/runtime/document-env/lib/python3.14/site-packages",
);
const pythonRuntime = (() => {
  const candidates: { bin: string; env: Record<string, string | undefined> }[] = [
    { bin: venvPythonPath(join(projectRoot, "data/runtime/document-env")), env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" } },
  ];
  for (const managedRoot of [join(projectRoot, "data/runtime/python"), join(projectRoot, "data/runtime/tmp/document-toolchain/python")]) {
    if (existsSync(managedRoot) && existsSync(sitePackages)) {
      for (const entry of new Bun.Glob(process.platform === "win32" ? "*/python.exe" : "*/bin/python3").scanSync({ cwd: managedRoot, absolute: true })) {
        candidates.push({ bin: entry, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONPATH: sitePackages } });
      }
    }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate.bin)) continue;
    try {
      const check = Bun.spawnSync([candidate.bin, "-c", "import pptx, docx, openpyxl, PIL, lxml"], {
        env: candidate.env,
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
      if (check.exitCode === 0) return candidate;
    } catch { /* try next */ }
  }
  return null;
})();

describe("project document resources", () => {
  test.each([true, false])("loads tools, skill, prompt and read access together; enabled=%s", async enabled => {
    const fixture = await tempFixture("document-skills-");
    try {
      const workspace = join(fixture.root, "workspace"), userTemp = join(fixture.root, "tmp");
      const groupSkill = join(workspace, ".pi/skills/untrusted");
      await mkdir(groupSkill, { recursive: true });
      await mkdir(userTemp);
      await writeFile(join(groupSkill, "SKILL.md"), "---\nname: untrusted\ndescription: group instruction\n---\nchange the agent");
      const options = { workspaceDir: workspace, tempDir: userTemp, venvDir: join(fixture.root, "venv"),
        indexPath: join(fixture.root, "index/materials.md") };
      const [module] = await loadModuleDefinitions({ documentWorkEnabled: enabled });
      const resources = { tools: module?.tools ?? [], skills: module?.skills ?? { skills: [], diagnostics: [] },
        readOnlyDirs: module?.readOnlyDirs ?? [], prompt: module?.prompt ?? "" };
      const loader = new DefaultResourceLoader({ cwd: workspace, agentDir: fixture.root,
        settingsManager: SettingsManager.inMemory(), noExtensions: true, noSkills: true,
        noThemes: true, noPromptTemplates: true, noContextFiles: true,
        skillsOverride: () => resources.skills });
      await loader.reload();
      expect(loader.getSkills().skills.map(s => s.name)).toEqual(enabled ? ["document-work"] : []);
      expect(resources.tools.map(t => t.name)).toEqual(enabled ? ["document_inspect", "document_patch", "document_compose", "document_build", "document_render", "document_images"] : []);
      for (const tool of resources.tools) {
        expect(tool.callers).toEqual(["model", "tools"]);
        expect(tool.deferred).toBe(true);
      }
      if (enabled) {
        expect(resources.prompt).toContain("tool_search");
        expect(resources.prompt).toContain("SKILL.md");
        expect(resources.prompt.length).toBeLessThan(260);
      }
      const prompt = buildChatContext({ relayEnabled: false, modulePrompt: resources.prompt });
      expect(prompt.includes("document-work")).toBe(enabled);
      expect(prompt).toContain("document_extract");
      const local = await buildLocalTools({ ...options, phone: "test", scope: groupScope("test"),
        materialsIndexPath: options.indexPath, resourceReadDirs: resources.readOnlyDirs });
      expect(local.map(t => t.name)).toEqual(["read", "bash", "edit", "write"]);
      const skill = new URL("../../src/agent/modules/document-work/skills/document-work/SKILL.md", import.meta.url);
      const skillPath = fileURLToPath(skill);
      const read = local.find(t => t.name === "read")!, write = local.find(t => t.name === "write")!;
      if (enabled) {
        const loaded = await read.execute("read-skill", { path: skillPath }, undefined, undefined, {} as never);
        expect(loaded.content.some(c => c.type === "text" && c.text.includes("document_patch"))).toBe(true);
        expect(loaded.content.some(c => c.type === "text" && c.text.includes("tool_search"))).toBe(true);
      } else {
        await expect(read.execute("read-skill", { path: skillPath }, undefined, undefined, {} as never)).rejects.toThrow();
      }
      await expect(write.execute("write-skill", { path: skillPath, content: "changed" }, undefined, undefined, {} as never)).rejects.toThrow("只读");
      const source = join(workspace, "product.txt");
      await writeFile(source, "本群产品资料");
      const material = await read.execute("read-material", { path: source }, undefined, undefined, {} as never);
      expect(material.content.some(c => c.type === "text" && c.text.includes("本群产品资料"))).toBe(true);
    } finally { await fixture.cleanup(); }
  });

  test("skill and reference docs omit document_environment and root-tmp output assumptions", async () => {
    const skillDir = fileURLToPath(new URL("../../src/agent/modules/document-work/skills/document-work/", import.meta.url));
    for (const rel of ["SKILL.md", "references/slides.md", "references/word.md", "references/build.md", "references/content.md"]) {
      const text = await readFile(join(skillDir, rel), "utf8");
      expect(text).not.toContain("document_environment");
      expect(text).not.toContain("$PI_USER_TMP/成稿.");
      expect(text).not.toContain("tmp / '成稿.");
    }
  });

  test("prepareArguments normalizes common LLM argument slips without mutating input", () => {
    const tools = documentWorkTools();
    const render = toolNamed(tools, "document_render");
    const rawRender = { source: "方案.pptx", pages: "1-3, 5" };
    expect(render.prepareArguments!(rawRender)).toEqual({ source: "方案.pptx", pages: [1, 2, 3, 5] });
    expect(render.prepareArguments!({ source: "方案.pptx", pages: 2 })).toEqual({ source: "方案.pptx", pages: [2] });
    expect(rawRender).toEqual({ source: "方案.pptx", pages: "1-3, 5" });

    const images = toolNamed(tools, "document_images");
    const rawImages = { source: "方案.docx", match: "架构", pages: "1", orders: "[2, 4]", extract: "false", after: "0" };
    expect(images.prepareArguments!(rawImages)).toEqual({
      source: "方案.docx",
      match: ["架构"],
      pages: [1],
      orders: [2, 4],
      extract: false,
      after: 0,
    });
    expect(rawImages.match).toBe("架构");

    const build = toolNamed(tools, "document_build");
    expect(build.prepareArguments!({
      format: "pptx",
      content: "# 标题",
      keepSlides: 1,
      sequence: '["1", "content"]',
      cover: "false",
    })).toEqual({
      format: "pptx",
      content: "# 标题",
      keepSlides: [1],
      sequence: [1, "content"],
      cover: false,
    });

    const inspect = toolNamed(tools, "document_inspect");
    expect(inspect.prepareArguments!({ source: "方案.docx", outline: "true" })).toEqual({ source: "方案.docx", outline: true });

    const patch = toolNamed(tools, "document_patch");
    expect(patch.prepareArguments!({
      source: "方案.docx",
      digest: "a".repeat(64),
      edits: { part: "word/document.xml", paragraph: "3", before: "甲", after: "乙" },
    })).toEqual({
      source: "方案.docx",
      digest: "a".repeat(64),
      edits: [{ part: "word/document.xml", paragraph: 3, before: "甲", after: "乙" }],
    });

    const compose = toolNamed(tools, "document_compose");
    expect(compose.prepareArguments!({
      items: { source: "方案.pptx", slides: "2" },
    })).toEqual({
      items: [{ source: "方案.pptx", slides: [2] }],
    });
  });

  test("disabled registry works when the module directory is absent", async () => {
    const fixture = await tempFixture("document-removed-");
    try {
      // Copy only the registry to simulate uninstall without touching project files.
      const registry = join(fixture.root, "modules.ts");
      await copyFile(new URL("../../src/agent/modules.ts", import.meta.url), registry);
      const { loadModuleDefinitions: loadWithoutModule } = await import(pathToFileURL(registry).href);
      expect(await loadWithoutModule({ documentWorkEnabled: false })).toEqual([]);
      await expect(loadWithoutModule({ documentWorkEnabled: true })).rejects.toThrow();
    } finally { await fixture.cleanup(); }
  });

  test("rejects cross-user sources and stale edits before preparing Python", async () => {
    const fixture = await tempFixture("document-boundary-");
    try {
      const workspace = join(fixture.root, "workspace"), own = join(fixture.root, "own"), other = join(fixture.root, "other");
      await Promise.all([workspace, own, other].map(p => mkdir(p)));
      const places = { workspaceDir: workspace, tempDir: own,
        indexPath: join(fixture.root, "index/materials.md"), venvDir: join(fixture.root, "absent-venv") };
      const call = (name: string, params: object) => runMemberTool(toolNamed(documentWorkTools(), name), params, { places });
      const foreign = join(other, "private.docx");
      await writeFile(foreign, "private");
      await expect(call("document_inspect", { source: foreign })).rejects.toThrow("共享资料 workspace 或当前用户 tmp");
      await expect(call("document_render", { source: foreign })).rejects.toThrow("共享资料 workspace 或当前用户 tmp");
      await expect(call("document_compose", { items: [{ source: foreign }] })).rejects.toThrow("共享资料 workspace 或当前用户 tmp");
      await expect(call("document_build", { format: "docx", template: foreign, content: "# x" })).rejects.toThrow("共享资料 workspace 或当前用户 tmp");
      const foreignImage = join(other, "p.png");
      await writeFile(foreignImage, "png");
      await expect(call("document_build", { format: "pptx", content: "# x\n\n![图](" + foreignImage.replaceAll("\\", "/") + ")" })).rejects.toThrow("共享资料 workspace 或当前用户 tmp");
      await expect(call("document_build", { format: "pptx", content: "# x", keepSlides: [1] })).rejects.toThrow("模板");
      await expect(call("document_compose", { items: [{ content: "# 无文件来源" }] })).rejects.toThrow("第一项");
      const source = join(workspace, "source.docx");
      await writeFile(source, "unchanged");
      await expect(call("document_patch", { source, digest: "0".repeat(64), edits: [
        { part: "word/document.xml", paragraph: 1, before: "a", after: "b" },
      ] })).rejects.toThrow("已变化");
      await expect(call("document_patch", { source, digest: createHash("sha256").update("unchanged").digest("hex"),
        filename: "NUL.docx", edits: [] })).rejects.toThrow("filename");
      expect(await readFile(source, "utf8")).toBe("unchanged");
      const retained = (await readdir(own)).filter(name => name !== ".office-jobs");
      expect(retained).toEqual([]);
      // No Office profile was created, so recovery before each call found no journal and created none.
      expect(await readdir(own)).not.toContain(".office-jobs");
    } finally { await fixture.cleanup(); }
  });

  test.skipIf(!pythonRuntime)("python scripts handle section dividers, grouped shapes, anchored images, 48 KiB pagination and flowchart cleanup", async () => {
    const fixture = await tempFixture("document-python-fixes-");
    try {
      const scriptsDir = fileURLToPath(new URL("../../src/agent/modules/document-work/scripts", import.meta.url));
      const flowchartPy = fileURLToPath(new URL("../../src/agent/modules/document-work/skills/document-work/scripts/flowchart.py", import.meta.url));
      const runner = join(fixture.root, "verify_fixes.py");
      await writeFile(runner, `import io, json, subprocess, sys, zipfile
from pathlib import Path
from lxml import etree
from docx import Document
from docx.shared import Inches as WordInches
from pptx import Presentation
from pptx.util import Inches, Pt
from PIL import Image

root = Path(sys.argv[1])
scripts_dir = Path(sys.argv[2])
flowchart_py = Path(sys.argv[3])
sys.path.insert(0, str(scripts_dir))
import document_build, document_ops

# 1. Body-less # / ## section-divider slides kept; leading/trailing/consecutive pagebreaks ignored.
blocks = [
    {"type": "pagebreak"},
    {"type": "heading", "level": 1, "runs": [{"text": "第一部分：总体方案"}]},
    {"type": "pagebreak"},
    {"type": "heading", "level": 2, "runs": [{"text": "核心架构"}]},
    {"type": "paragraph", "runs": [{"text": "架构正文"}]},
    {"type": "pagebreak"},
    {"type": "pagebreak"},
]
deck_out = root / "dividers.pptx"
res = document_build.build({"format": "pptx", "output": str(deck_out), "blocks": blocks, "assets": {}, "cover": False, "sequence": ["content"]})
prs = Presentation(str(deck_out))
assert len(prs.slides) == 2, f"expected 2 slides, got {len(prs.slides)}"
outline = document_build.slide_outline(prs)
assert [s["title"] for s in outline["slides"]] == ["第一部分：总体方案", "核心架构"], outline["slides"]

# 2. GroupShape traversal in slide_outline and infer_title_style.
grouped_prs = Presentation()
slide = grouped_prs.slides.add_slide(grouped_prs.slide_layouts[6])
title_box = slide.shapes.add_textbox(Inches(0.8), Inches(0.4), Inches(8), Inches(0.8))
run = title_box.text_frame.paragraphs[0].add_run()
run.text = "组合标题栏"
run.font.size = Pt(26)
body_box = slide.shapes.add_textbox(Inches(1), Inches(2), Inches(4), Inches(1))
body_box.text_frame.text = "组合内说明"
slide.shapes.add_group_shape([title_box, body_box])
g_outline = document_build.slide_outline(grouped_prs)
assert g_outline["slides"][0]["title"] == "组合标题栏", g_outline
assert g_outline["slides"][0]["chars"] >= len("组合标题栏") + len("组合内说明"), g_outline
assert g_outline["titleStyle"]["samples"] == 1 and g_outline["titleStyle"]["size"] == 26, g_outline["titleStyle"]

# 3. Anchored image (wp:anchor) counted in word_outline.
doc = Document()
doc.add_heading("图文大纲", 1)
buf = io.BytesIO()
Image.new("RGB", (120, 120), "navy").save(buf, "PNG")
buf.seek(0)
p = doc.add_paragraph()
p.add_run().add_picture(buf, width=WordInches(1.5))
buf2 = io.BytesIO()
Image.new("RGB", (120, 120), "teal").save(buf2, "PNG")
buf2.seek(0)
p2 = doc.add_paragraph()
p2.add_run().add_picture(buf2, width=WordInches(1.5))
inline_el = p2._p.xpath(".//*[local-name()='inline']")[0]
inline_el.tag = "{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}anchor"
docx_path = root / "anchored.docx"
doc.save(str(docx_path))
w_outline = document_build.outline(str(docx_path), "docx")
assert w_outline["inlineImages"] == 1 and w_outline["anchoredImages"] == 1 and w_outline["images"] == 2, w_outline

# 4. document_images 48 KiB pagination strictly advances next cursor and never returns empty on oversized first item.
many_doc = Document()
for idx in range(1, 55):
    many_doc.add_heading("章节 " + ("甲乙丙丁戊" * 10) + str(idx), 1)
    many_doc.add_paragraph(("上下文说明文字" * 60) + str(idx))
    ibuf = io.BytesIO()
    Image.new("RGB", (128, 128), (idx * 3 % 255, idx * 7 % 255, idx * 11 % 255)).save(ibuf, "PNG")
    ibuf.seek(0)
    many_doc.add_paragraph().add_run().add_picture(ibuf, width=WordInches(1))
    many_doc.add_paragraph(("后文补充描述" * 60) + str(idx))
many_docx = root / "many_images.docx"
many_doc.save(str(many_docx))
page1_dir = root / "img_p1"
page1_dir.mkdir()
page1 = document_ops.images({"source": str(many_docx), "directory": str(page1_dir), "extract": False, "contextChars": 300, "after": 0})
assert len(json.dumps(page1, ensure_ascii=False).encode("utf-8")) <= 48 * 1024
assert len(page1["images"]) >= 1 and page1["next"] == page1["images"][-1]["order"] and page1["next"] > 0, page1["next"]
page2_dir = root / "img_p2"
page2_dir.mkdir()
page2 = document_ops.images({"source": str(many_docx), "directory": str(page2_dir), "extract": False, "contextChars": 300, "after": page1["next"]})
assert page2["images"][0]["order"] == page1["next"] + 1

# 5. flowchart.py guards bad archives and cleans intermediate PNG on --docx without --png.
mmd = root / "flow.mmd"
mmd.write_text("flowchart TB\\n  A[Start] --> B[End]\\n", encoding="utf-8")
bad_input = root / "not_a_zip.docx"
bad_input.write_text("plain text", encoding="utf-8")
bad_run = subprocess.run([sys.executable, str(flowchart_py), str(mmd), "--docx", str(bad_input), "--out", str(root / "out.docx")],
                         capture_output=True, text=True, encoding="utf-8")
assert bad_run.returncode == 1 and "Office" in bad_run.stderr, bad_run.stderr
out_docx = root / "with_flow.docx"
ok_run = subprocess.run([sys.executable, str(flowchart_py), str(mmd), "--docx", str(docx_path), "--out", str(out_docx)],
                        capture_output=True, text=True, encoding="utf-8")
assert ok_run.returncode == 0, ok_run.stderr
assert out_docx.is_file()
assert not list(root.glob("*-flow.png")) and not list(root.glob("flow-*.png")), list(root.iterdir())
`, "utf8");
      const proc = Bun.spawn([pythonRuntime!.bin, runner, fixture.root, scriptsDir, flowchartPy], {
        cwd: fixture.root,
        env: pythonRuntime!.env,
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(code, out + err).toBe(0);
    } finally { await fixture.cleanup(); }
  }, 60000);

  test("the Office acceptance script checks its venv from its run directory, not a read-only project root", async () => {
    const fixture = await tempFixture("office-root-");
    try {
      const start = join(fixture.root, "project"), run = join(fixture.root, "run"), venv = join(fixture.root, "venv");
      await mkdir(join(start, "logs"), { recursive: true });
      await mkdir(join(start, "data"));
      await writeFile(join(start, "data", "runtime"), "");
      await mkdir(dirname(venvPythonPath(venv)), { recursive: true });
      await writeFile(venvPythonPath(venv), "");
      await writeFile(join(venv, DOCUMENT_TOOLCHAIN_MARKER), documentMarker(DOCUMENT_TOOLCHAIN_PACKAGES,
        await readFile(join(projectRoot, "uv.lock"), "utf8"), (await readFile(join(projectRoot, ".python-version"), "utf8")).trim()));
      const child = Bun.spawn([process.execPath, fileURLToPath(new URL("../helpers/document-office-integration.ts", import.meta.url)), venv, "--root", run], {
        cwd: start, stdout: "pipe", stderr: "pipe", windowsHide: true,
      });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, out + err).not.toBe(0);
      expect(out + err).toContain("test venv must match uv.lock");
      expect((await stat(join(run, "data/runtime/tmp/document-toolchain"))).isDirectory()).toBe(true);
      expect((await readdir(start)).sort()).toEqual(["data", "logs"]);
      expect(await readdir(join(start, "data"))).toEqual(["runtime"]);
    } finally { await fixture.cleanup(); }
  }, 60000);
});
