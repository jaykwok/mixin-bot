import { fileURLToPath } from "node:url";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import type { AgentModuleDefinition, DocumentTemplates } from "../../modules.ts";
import { DOCUMENT_WORK_NAMESPACE, documentWorkTools } from "./tools.ts";

/** Application-owned resources only; group material never participates in discovery. */
export function documentWorkModule(templates: DocumentTemplates = {}): AgentModuleDefinition {
  const skillRoot = fileURLToPath(new URL("./skills/document-work/", import.meta.url));
  const skills = loadSkills({ cwd: skillRoot, agentDir: skillRoot, skillPaths: [skillRoot], includeDefaults: false });
  if (skills.skills.length !== 1 || skills.diagnostics.length) {
    throw new Error("项目文档 skill 加载失败：" + JSON.stringify(skills.diagnostics));
  }
  const configured = [templates.pptx ? "PPT" : "", templates.docx ? "Word" : ""].filter(Boolean);
  return {
    name: "document-work", namespace: DOCUMENT_WORK_NAMESPACE, tools: documentWorkTools(templates), skills, readOnlyDirs: [skillRoot],
    prompt: [
      "## 文档加工",
      "编辑、选编或按模板生成 Word/PPT 前，先用 read 读取 document-work skill 的 SKILL.md。六个 document_* 工具按需加载：单文件操作先调 tool_search（query 填 \"document\"）后直接调用，多步或批量并行在 codemode 中用 await searchTools(\"document\") 与 tools.document_* 执行；未经 document_render 看图不声称版式已检查。" +
        (configured.length ? `已配置默认${configured.join("、")}模板，document_build 省略 template 时自动套用。` : ""),
    ].join("\n"),
  };
}
