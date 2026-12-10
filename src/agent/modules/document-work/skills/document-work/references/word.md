# Word

## 看大纲选章节

`document_inspect` 加 `outline: true` 返回 `outline.headings`（标题层级、文字与正文块位置）、表格数、图片数（`images` 含内嵌与浮动锚定图）、可用样式和页面尺寸。用它决定复用哪些正文块、哪份文件适合做模板。清单文件中的 `blocks` 是正文顶层段落和表格的位置（从 1 开始），`paragraphs` 含正文、表格内段落及页眉页脚。

## 局部改稿

用 `document_patch` 传入原文件摘要及 `part`、`paragraph`、`before`、`after`。工具只改实际变化的字符（“客户A”→“客户B”只改 A），其余文字保留原样式，其他文件部件不变；新旧等长时每个新字沿用对应原字的样式。新文字的样式无法确定时报错：长度不同的修改跨越不同样式、链接或书签，或插入点两侧样式不同，这时按样式片段拆成多项编辑，或缩小 `before` 到要沿用样式的那一侧。工具拒绝不唯一或已过期的匹配，也拒绝含域、修订记录的段落，这类修改需要专门脚本处理副本。不要把 `paragraph.text = ...` 用于需要保留混合样式、超链接或图片的段落。

## 章节组装与新增

`document_compose` 的每个 Word 来源可指定 `start`、`end`（含边界）；省略表示全文。`{content}` 项按第一份来源的样式生成新章节（约定见 [build.md](build.md)）。段落中的图片随所在块复用，表格整表为一个块。第一份来源提供页眉页脚和主样式；其他来源的页眉页脚不会带入。选章节时包含相关标题、图注、编号和说明，合并后检查列表编号与分页。

整份新写时用 `document_build`，`template` 指向同类正式文档，标题、列表、表格和图注都会套用它的样式。

## 需要脚本的情况

目录、交叉引用、复杂表格合并单元格、多节不同页眉等，直接在 `bash` 中用 `"$PI_PYTHON" "$PI_USER_TMP/adjust.py" "<上一步返回的 output 路径>"` 处理成稿副本（成稿位于上一步返回的精确 `output` 路径，不在 `$PI_USER_TMP` 根目录；隔离任务模式下每条命令的 `$PI_USER_TMP` 独立，不能依赖 `tmp.rglob` 扫描前序产物，须将脚本和 `output` 路径显式列入 `input_paths`）。起点：

```python
import os
import sys
from pathlib import Path
from docx import Document
from docx.shared import Cm, Pt
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

tmp = Path(os.environ['PI_USER_TMP'])
source = Path(sys.argv[1]) if len(sys.argv) > 1 else next(p for p in tmp.rglob('*.docx') if not p.stem.endswith('-调整'))
doc = Document(source)
# 在第一个标题后插入目录域，打开文件后按 F9 更新
heading = next(p for p in doc.paragraphs if p.style.name.startswith('Heading'))
toc = heading.insert_paragraph_before()
field = OxmlElement('w:fldSimple')
field.set(qn('w:instr'), 'TOC \\o "1-3" \\h \\z \\u')
toc._p.append(field)
# 合并表格首行单元格
table = doc.tables[0]
table.cell(0, 0).merge(table.cell(0, len(table.columns) - 1))
doc.save(tmp / '成稿-调整.docx')
```

生成后调用 `document_render`（传入新文件的精确输出路径）查看实际分页，修正后重新渲染。预览依赖服务器 LibreOffice，客户 Office 的字体和分页可能不同。

## 带分支的流程图

问题处理、审批、验收等带判断和回退的流程，用 Mermaid 子集描述（写法见 [slides.md](slides.md#带分支的流程图)），有两种进入 Word 的方式：

- 新文档或新章节：在 `content` 的 Markdown 里写 ```` ```mermaid ```` 代码块，生成时自动转成插图并居中。
- 现有文档：把 Mermaid 写到 `$PI_USER_TMP/flow.mmd`，把上一步返回的精确 `output` 路径传给本 skill 的 `scripts/flowchart.py`（隔离任务模式下须通过 `input_paths` 显式声明 `flow.mmd` 和该 `output` 路径），生成插图并插到指定段落之后（中间临时 PNG 会自动清理）：

```sh
"$PI_PYTHON" "<skill目录>/scripts/flowchart.py" "$PI_USER_TMP/flow.mmd" \
  --docx "<上一步返回的 output 路径>" --after "处理流程" --caption "图 1 问题处理流程" --out "$PI_USER_TMP/成稿-调整.docx"
```

`--after` 匹配第一个包含该文字的段落，省略则放在文末；`--width-cm` 控制图宽；`--png 路径` 只输出图片。Word 里的流程图是位图，需要服务器有中文字体（Docker 镜像自带 Noto CJK，Windows 用微软雅黑）；没有字体时脚本报错、生成时保留源码并在 `warnings` 中说明。
