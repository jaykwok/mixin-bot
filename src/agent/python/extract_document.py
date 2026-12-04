"""Bounded text extraction. The optional report file is independent of diagnostic streams."""
from itertools import zip_longest
import json
import re
import sys
import zipfile

source, extension, destination, limit_text = sys.argv[1:5]
report = sys.argv[5] if len(sys.argv) > 5 else None
limit = int(limit_text)
units = 0
truncated = False
written = 0

# Reject oversized OOXML expansions before libraries load the archive.
if extension != ".pdf":
    with zipfile.ZipFile(source) as archive:
        entries = archive.infolist()
        if len(entries) > 20000 or sum(e.file_size for e in entries) > 256 * 1024 * 1024:
            raise ValueError("文档解压大小或条目数超过解析上限")

class LimitReached(Exception):
    pass

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
W_P = f"{{{W_NS}}}p"
W_TBL = f"{{{W_NS}}}tbl"
W_TR = f"{{{W_NS}}}tr"
W_TC = f"{{{W_NS}}}tc"
W_T = f"{{{W_NS}}}t"
W_TAB = f"{{{W_NS}}}tab"
W_BR = {f"{{{W_NS}}}br", f"{{{W_NS}}}cr"}
W_TXBX = f"{{{W_NS}}}txbxContent"
MC_ALT = f"{{{MC_NS}}}AlternateContent"
MC_CHOICE = f"{{{MC_NS}}}Choice"
MC_FALLBACK = f"{{{MC_NS}}}Fallback"
FORMULA_RE = re.compile(rb"<(?:[A-Za-z0-9_.-]+:)?f(?:[\s>/])")


def iter_active_children(node):
    """Yield active OOXML children, preferring mc:Choice over mc:Fallback so dual DrawingML+VML textboxes do not duplicate."""
    for child in node:
        if child.tag == MC_ALT:
            choices = [c for c in child if c.tag == MC_CHOICE]
            for branch in (choices if choices else [c for c in child if c.tag == MC_FALLBACK]):
                yield from iter_active_children(branch)
        elif child.tag == MC_FALLBACK:
            continue
        else:
            yield child


def xml_paragraph_text(p_elem):
    pieces = []
    stack = list(reversed(list(iter_active_children(p_elem))))
    while stack:
        node = stack.pop()
        if node.tag in (W_P, W_TXBX, W_TBL):
            continue
        if node.tag == W_T:
            pieces.append(node.text or "")
        elif node.tag == W_TAB:
            pieces.append("\t")
        elif node.tag in W_BR:
            pieces.append("\n")
        stack.extend(reversed(list(iter_active_children(node))))
    return "".join(pieces)


def find_direct_txbx(root_elem):
    """Yield w:txbxContent elements under root_elem without crossing nested paragraphs, tables or textboxes."""
    stack = list(reversed(list(iter_active_children(root_elem))))
    while stack:
        node = stack.pop()
        if node.tag == W_TXBX:
            yield node
            continue
        if node.tag in (W_P, W_TBL):
            continue
        stack.extend(reversed(list(iter_active_children(node))))


def sheet_has_formula(workbook, sheet):
    archive = getattr(workbook, "_archive", None)
    path = getattr(sheet, "_worksheet_path", None)
    if archive is None or not path:
        return True
    try:
        with archive.open(path) as handle:
            tail = b""
            while chunk := handle.read(65536):
                window = tail + chunk
                if FORMULA_RE.search(window):
                    return True
                tail = window[-16:]
        return False
    except Exception:
        return True


with open(destination, "w", encoding="utf-8", newline="\n") as output:
    def emit(text):
        global written, truncated
        value = str(text).replace("\x00", "") + "\n"
        remaining = limit - written
        output.write(value[:remaining])
        written += min(len(value), remaining)
        if len(value) > remaining:
            truncated = True
            raise LimitReached()

    def emit_xml_table(tbl_elem, depth=0):
        if depth > 8:
            return
        nested = []
        for tr in iter_active_children(tbl_elem):
            if tr.tag != W_TR:
                continue
            cells_text = []
            seen_tc = set()
            for tc in iter_active_children(tr):
                if tc.tag != W_TC:
                    continue
                parts = []
                for child in iter_active_children(tc):
                    if child.tag == W_P:
                        parts.append(xml_paragraph_text(child))
                        if id(tc) not in seen_tc:
                            for txbx in find_direct_txbx(child):
                                nested.append(("txbx", txbx))
                    elif child.tag == W_TBL and id(tc) not in seen_tc:
                        nested.append(("tbl", child))
                seen_tc.add(id(tc))
                cells_text.append("\n".join(parts))
            if cells_text:
                emit(" | ".join(cells_text))
        for kind, elem in nested:
            if kind == "txbx":
                emit_txbx(elem, depth + 1)
            else:
                emit("\n### 嵌套表格")
                emit_xml_table(elem, depth + 1)

    def emit_txbx(txbx_elem, depth=0):
        if depth > 8:
            return
        for child in iter_active_children(txbx_elem):
            if child.tag == W_P:
                text = xml_paragraph_text(child)
                if text.strip():
                    emit(text)
                for nested_txbx in find_direct_txbx(child):
                    emit_txbx(nested_txbx, depth + 1)
            elif child.tag == W_TBL:
                emit_xml_table(child, depth + 1)

    def emit_docx_table(table, depth=0):
        if depth > 8:
            return
        seen_tc = set()
        extra_txbx = []
        nested_tables = []
        for row in table.rows:
            emit(" | ".join(cell.text for cell in row.cells))
            for cell in row.cells:
                if id(cell._tc) in seen_tc:
                    continue
                seen_tc.add(id(cell._tc))
                for p in cell.paragraphs:
                    for txbx in find_direct_txbx(p._p):
                        extra_txbx.append(txbx)
                for nested in cell.tables:
                    nested_tables.append(nested)
        for txbx in extra_txbx:
            emit_txbx(txbx, depth + 1)
        for nested in nested_tables:
            emit("\n### 嵌套表格")
            emit_docx_table(nested, depth + 1)

    def emit_pptx_shapes(shapes, depth=0):
        if depth > 16:
            return
        for shape in shapes:
            if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
                emit(shape.text)
            if getattr(shape, "has_table", False) and shape.has_table:
                for row in shape.table.rows:
                    emit(" | ".join(cell.text for cell in row.cells))
            if hasattr(shape, "shapes"):
                emit_pptx_shapes(shape.shapes, depth + 1)

    try:
        if extension == ".pdf":
            from pypdf import PdfReader
            reader = PdfReader(source)
            if reader.is_encrypted and not reader.decrypt(""):
                raise ValueError("PDF 已加密，无法读取")
            for number, page in enumerate(reader.pages):
                if number >= 1000:
                    truncated = True
                    break
                units += 1
                emit("\n## 页 " + str(number + 1))
                emit(page.extract_text() or "[此页无可提取文本，可能需要 OCR]")
        elif extension == ".docx":
            from docx import Document
            from docx.table import Table
            document = Document(source)
            for number, block in enumerate(document.iter_inner_content()):
                units += 1
                if isinstance(block, Table):
                    emit("\n## 表格（段落位置 " + str(number + 1) + "）")
                    emit_docx_table(block)
                else:
                    emit(block.text)
                    for txbx in find_direct_txbx(block._p):
                        emit_txbx(txbx)
        elif extension == ".pptx":
            from pptx import Presentation
            presentation = Presentation(source)
            for number, slide in enumerate(presentation.slides):
                if number >= 1000:
                    truncated = True
                    break
                units += 1
                emit("\n## 幻灯片 " + str(number + 1))
                emit_pptx_shapes(slide.shapes)
                if slide.has_notes_slide:
                    notes_frame = slide.notes_slide.notes_text_frame
                    notes = notes_frame.text.strip() if notes_frame is not None else ""
                    if notes:
                        emit("[备注] " + notes)
        elif extension == ".xlsx":
            from openpyxl import load_workbook
            # As a stream: given a path, openpyxl refuses any name that does not end in .xlsx, and the caller's snapshot
            # is named without one. Read-only loading reads the sheets lazily, so the stream stays open until the end.
            value_stream = open(source, "rb")
            formula_stream = None
            value_wb = None
            formula_wb = None
            try:
                value_wb = load_workbook(value_stream, read_only=True, data_only=True, keep_links=False)
                emit("[优先读取已保存的公式结果，无缓存值时显示原公式；行号对应原工作表]")
                cells = 0
                for sheet_number, value_sheet in enumerate(value_wb.worksheets):
                    if sheet_number >= 100:
                        truncated = True
                        break
                    units += 1
                    emit("\n## Sheet: " + value_sheet.title)
                    declared_cols = value_sheet.max_column or 0
                    col_cap = min(declared_cols, 256) if declared_cols > 1 else 256
                    trim_trailing = declared_cols <= 1
                    value_rows = value_sheet.iter_rows(max_row=100001, max_col=col_cap, values_only=True)
                    if sheet_has_formula(value_wb, value_sheet):
                        if formula_wb is None:
                            formula_stream = open(source, "rb")
                            formula_wb = load_workbook(formula_stream, read_only=True, data_only=False, keep_links=False)
                        formula_rows = formula_wb.worksheets[sheet_number].iter_rows(max_row=100001, max_col=col_cap, values_only=True)
                        paired_rows = zip_longest(value_rows, formula_rows, fillvalue=())
                    else:
                        paired_rows = ((row, None) for row in value_rows)
                    for row_number, (v_row, f_row) in enumerate(paired_rows, 1):
                        if row_number > 100000:
                            truncated = True
                            break
                        if f_row is None:
                            if not any(v is not None for v in v_row):
                                continue
                            merged = list(v_row)
                        else:
                            if not any(v is not None for v in v_row) and not any(f is not None for f in f_row):
                                continue
                            width = max(len(v_row), len(f_row))
                            merged = []
                            for idx in range(width):
                                val = v_row[idx] if idx < len(v_row) else None
                                if val is None and idx < len(f_row) and f_row[idx] is not None:
                                    raw_formula = f_row[idx]
                                    val = getattr(raw_formula, "text", raw_formula)
                                merged.append(val)
                        if trim_trailing:
                            while len(merged) > max(declared_cols, 1) and merged[-1] is None:
                                merged.pop()
                        non_empty = sum(1 for v in merged if v is not None)
                        if not non_empty:
                            continue
                        cells += non_empty
                        if cells > 100000:
                            truncated = True
                            raise LimitReached()
                        emit(str(row_number) + ": " + " | ".join("" if v is None else str(v) for v in merged))
                    if (value_sheet.max_column or 0) > 256 or (value_sheet.max_row or 0) > 100000:
                        truncated = True
            finally:
                if value_wb is not None:
                    value_wb.close()
                if formula_wb is not None:
                    formula_wb.close()
                value_stream.close()
                if formula_stream is not None:
                    formula_stream.close()
        else:
            raise ValueError("不支持此文档格式")
    except LimitReached:
        truncated = True

metadata = {"units": units, "truncated": truncated, "characters": written}
if report:
    with open(report, "x", encoding="utf-8") as result:
        json.dump(metadata, result, ensure_ascii=False)
else:
    print(json.dumps(metadata, ensure_ascii=False))
