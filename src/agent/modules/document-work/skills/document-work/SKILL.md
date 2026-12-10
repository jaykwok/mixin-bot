---
name: document-work
description: 基于共享资料修改 Word、选编和修改 PPT，或在产品资料和模板的版式上生成新的客户方案、交付文档和问题处理报告。查询资料或发送原件时无需使用。
---

# 文档加工

四类任务，各有一条主路径；先判断属于哪类，再读对应指南。

| 任务 | 主路径 | 指南 |
| --- | --- | --- |
| 改几处文字，保留原版式 | `document_inspect` 定位 → `document_patch` 改副本 | [word.md](references/word.md) · [slides.md](references/slides.md) |
| 从已有资料选页 / 选章节 | `document_inspect(outline)` 选 → `document_compose` 组装 | 同上 |
| 在资料和模板基础上写新内容 | 用 Markdown 写内容 → `document_build` 或 `document_compose` 的 `content` 项；需要原图时先 `document_images` 取素材 | [build.md](references/build.md) |
| 规划方案、交付文档、问题报告的内容 | 按读者要回答的问题组织，再走上面三条路径 | [content.md](references/content.md) |

底稿提供结构，当前正式资料提供事实，模板提供样式；三者可来自不同文件，都从共享 `workspace` 检索。旧客户方案中的参数、客户名和承诺必须重新核对。

## 调用方式

六个 `document_*` 工具（`document_inspect`、`document_patch`、`document_compose`、`document_build`、`document_render`、`document_images`）采用按需加载（`deferred: true`），既可加载后直接调用，也可在 `codemode` 脚本里编排调用：

- **简单单文件任务直接调用**：先调 `tool_search({ query: "document" })` 加载工具声明，随后直接调用 `document_build`、`document_patch`、`document_render` 等，再用 `read` 看图。
- **多步串联或批量并行用 `codemode`**：多份资料并行取大纲、改稿后立即渲染看图等流程放进 `codemode` 脚本；首次调用前先 `return await api("document_work")` 查看声明，再调用 `await tools.document_*({...})`。互不依赖的读取用 `Promise.all` 并发，工具自己限制并发数；有先后依赖的步骤逐个 `await`（`patch` 用 `inspect` 返回的 `digest`，`render` 用上一步返回的精确 `output` 路径），前一步失败就停下。
- **看图用 `read`，登记与发送在脚本外**：直接调用 `read({ path })` 查看联系表或单页，或在 `codemode` 脚本里用 `image(await tools.read({ path }))` 显示。成品在脚本外发送：检查完成后直接调 `send_file({ deliverable, checked })`（可附 `unchecked` / `issues`）一步完成 checked 登记并发送，或先 `deliverable_register` 登记再用 `send_file({ deliverable })` 发送（这两个工具脚本里没有）。
- 内容清单、来源记录等大文件留在各自作业目录，只按返回路径用 `read` 按需读取，不要假定文件在 `$PI_USER_TMP` 根目录。

```js
// 多文件对比：在 codemode 中并行取大纲，只返回每页标题（首次使用前先 `return await api("document_work")` 查签名）
const sources = ["方案/甲方案.pptx", "方案/乙方案.pptx"];
const outlines = await Promise.all(sources.map((source) => tools.document_inspect({ source, outline: true })));
return outlines.map((r) => ({ source: r.source, slides: r.outline.slides.map((s) => s.page + " " + (s.title ?? "（无标题）")) }));
```

```js
// 多步串联：改稿、渲染再看图；render 传入 patch 返回的精确 output 路径，联系表用 image() 显示
const doc = await tools.document_inspect({ source: "交付/实施方案.docx" });
const patched = await tools.document_patch({ source: doc.source, digest: doc.digest,
  edits: [{ part: "word/document.xml", paragraph: 12, before: "客户A", after: "客户B" }] });
const preview = await tools.document_render({ source: patched.output });
for (const path of preview.contacts) image(await tools.read({ path }));
return { output: patched.output, contacts: preview.contacts, unrenderedPages: preview.unrenderedPages, warnings: patched.warnings };
```

## 工作原则

- **先保住交付**。默认一次生成、一次渲染看图、一次必要修正，然后核对并发送。生成的文件系统已自动保存为未检查的草稿，超时或失败时会带着“未经检查”的说明交付；检查后直接用 `send_file({ deliverable, checked })`（可附 `unchecked` / `issues`）一步完成 checked 登记并发送，或先 `deliverable_register` 登记再用 `send_file({ deliverable })` 发送；图片、参数或事实错误用 `deliverable_register` 登记 rejected。第二轮修改只用于修正事实错误。看到收尾计时就停止美化，生成文件不等于完成检查，不能反复重建直到超时。
- **按上下文找图**。DOCX 的 `document_images` 返回图片序号、段落、标题、图注及前后文。先用 `extract:false, match:["关键词"]` 定位，再用 `orders` 提取；返回 `next` 时传给 `after` 继续。不要编写逐张图片重复扫描前面全部段落的脚本。

- **先看大纲再选材**。`document_inspect` 加 `outline: true` 返回 PPT 每页标题、文字量、图片与表格数，以及 Word 标题层级、图片数和可用样式；用它决定复用哪几页、以哪份文件为模板，不要通读全部段落。
- **复用优先于重写**。原页、原图、原表能直接用就用 `slides` / `start,end` 选进来；只有资料里没有的内容才用 Markdown 新写。新写内容放在 `content` 项里，工具会按第一份来源的母版和样式排版。打算把某页做成卡片、时间轴、指标、分层、流程、循环或金字塔时，在该页 `##` 标题后写对应注释（`<!-- timeline -->` 或 `<!-- layout: timeline -->` 等），自动识别只是没写注释时的兜底；带判断和回退的流程图写 ```` ```mermaid ```` 代码块。资料里的架构图、流程图用 `document_images` 提取或按区域截取后在 Markdown 中引用。
- **只报告实际生成的版式**。`build.layouts` 列出本次新生成的页（`generatedPages`）中真正排成图示的页和类型，`build.attention` 说明退回普通版式的原因。向用户描述某个新页是“时间轴”“数字指标”前先核对 `layouts`；新页没有列出就是普通版式，要么补注释重新生成，要么如实说明。`keepSlides` 保留的模板页不在 `layouts` 里，它们的版式以大纲和渲染图为准。含 `content` 项的 PPT `document_compose` 也返回这三项，页码是组装后文件的页码，`slides` 选入的来源页不在其中；Word 不返回。
- **一次组装成稿**。`document_compose` 的 `items` 可以混合 `{source, slides}`、`{source, start, end}` 和 `{content}`，输出一个文件和完整来源记录。不要先生成补充文件再二次组装。
- **成品要看图**。生成或修改后调用 `document_render`，用 `read` 看联系表和需要放大的单页，检查溢出、遮挡、断表、占位文字、旧客户名和图片缺失。`build.attention` 列出的页优先检查。渲染失败或不能看图时如实说明未完成视觉检查。
- **只用精确返回路径**。所有工具只读资料、在当前用户 tmp 的独立作业子目录生成新文件；后续脚本或二次改稿必须传入上一步返回的精确 `output` 路径，操作前重新 `document_inspect` 取新摘要。

## 工具速查

| 工具 | 用途 | 关键参数 |
| --- | --- | --- |
| `document_inspect` | 结构清单、摘要、大纲 | `outline: true` |
| `document_patch` | 副本内精确替换文字 | `digest`、`part`、`paragraph`、`before`、`after` |
| `document_compose` | 选编 + 新增内容组装 | `items[]`：`source`+`slides` / `start`,`end` / `content` |
| `document_build` | 按模板整份生成 | `format`、`template`、`content`、`title`、`keepSlides`、`sequence` |
| `document_images` | 从 PDF/PPT/Word 提取图片素材或按区域截图 | `source`、`pages`、`crops` |
| `document_render` | 渲染逐页图片与联系表 | `pages` |

对现有页面加流程图，或需要和原页对齐的定制图示，直接在 `bash` 中用 `"$PI_PYTHON"` 运行本 skill 目录下的 `scripts/flowchart.py`（传入上一步返回的 `output` 路径），或用 python-docx / python-pptx 写针对性脚本处理副本；指南里有起点示例。

交付可编辑文件，简要说明发的是什么、改了什么以及待确认项；不要主动罗列来源文件或检查清单，仅在用户问出处、要原文或资料说法不一致需确认时提供来源。文件用 `send_file` 发送；来源记录和预览用于核对，按需提供。
