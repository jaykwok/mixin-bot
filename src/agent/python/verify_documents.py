"""Offline parser smoke test. Outputs remain under tmp/ for inspection."""
from pathlib import Path
from tempfile import mkdtemp
import json
import subprocess
import sys
import zipfile
from lxml import etree
import pandas as pd
from docx import Document
from openpyxl import Workbook, load_workbook
from PIL import Image
from pptx import Presentation
from pptx.util import Inches
from pypdf import PdfReader, PdfWriter

temporary = Path("tmp")
temporary.mkdir(parents=True, exist_ok=True)
root = Path(mkdtemp(prefix="document-check-", dir=temporary))
text = "量子产品资料回归"

# DOCX: paragraphs, outer + nested tables, and dual-encoded (mc:Choice + mc:Fallback) Word textbox.
document = Document()
document.add_paragraph(text)
outer_table = document.add_table(rows=1, cols=2)
outer_table.cell(0, 0).text = "中间表格"
nested_table = outer_table.cell(0, 1).add_table(rows=1, cols=2)
nested_table.cell(0, 0).text = "嵌套表左"
nested_table.cell(0, 1).text = "嵌套表右"
textbox_host = document.add_paragraph("主段落文字")
textbox_host._p.append(etree.fromstring(
    '<w:r xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
    '<mc:AlternateContent>'
    '<mc:Choice Requires="wps"><w:drawing><w:txbxContent><w:p><w:r><w:t>双编码文本框内容</w:t></w:r></w:p></w:txbxContent></w:drawing></mc:Choice>'
    '<mc:Fallback><w:pict><w:txbxContent><w:p><w:r><w:t>双编码文本框内容</w:t></w:r></w:p></w:txbxContent></w:pict></mc:Fallback>'
    '</mc:AlternateContent></w:r>'
))
document.add_paragraph("段落末尾")
document.save(root / "sample.docx")
assert Document(root / "sample.docx").paragraphs[0].text == text

# PPTX: title, nested GroupShapes (as flowchart.py produces) and speaker notes.
presentation = Presentation()
slide = presentation.slides.add_slide(presentation.slide_layouts[0])
slide.shapes.title.text = text
box_a = slide.shapes.add_textbox(Inches(1), Inches(2), Inches(2), Inches(1))
box_a.text_frame.text = "分组流程图节点"
box_b = slide.shapes.add_textbox(Inches(4), Inches(2), Inches(2), Inches(1))
box_b.text_frame.text = "嵌套分组节点"
inner_group = slide.shapes.add_group_shape([box_b])
slide.shapes.add_group_shape([box_a, inner_group])
slide.notes_slide.notes_text_frame.text = "演示讲稿备注"
presentation.save(root / "sample.pptx")
assert Presentation(root / "sample.pptx").slides[0].shapes.title.text == text

# XLSX: cached formula value, uncalculated formula fallback, and sparse multi-sheet layout (>100k grid cells).
book = Workbook()
sheet1 = book.active
sheet1.title = "概览"
sheet1["A1"] = text
sheet1["A3"] = "=1+2"
sheet1["B4"] = "=1995*2"
sheet1["Z5000"] = "稀疏表末尾"
sheet2 = book.create_sheet("报价单")
sheet2["A1"] = "量子网关"
sheet2["B1"] = 9800
raw_xlsx = root / "raw.xlsx"
book.save(raw_xlsx)
# Inject a cached <v>3990</v> onto B4 while leaving A3 uncalculated, mirroring Excel-saved + uncalculated cells.
with zipfile.ZipFile(raw_xlsx) as zin, zipfile.ZipFile(root / "sample.xlsx", "w", zipfile.ZIP_DEFLATED) as zout:
    for info in zin.infolist():
        payload = zin.read(info)
        if info.filename == "xl/worksheets/sheet1.xml":
            xml_root = etree.fromstring(payload)
            ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
            cell_b4 = xml_root.xpath('//s:c[@r="B4"]', namespaces=ns)[0]
            v_tag = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v"
            cached = cell_b4.find(v_tag)
            if cached is None:
                cached = etree.SubElement(cell_b4, v_tag)
            cached.text = "3990"
            payload = etree.tostring(xml_root, encoding="UTF-8", xml_declaration=True)
        zout.writestr(info, payload)
assert load_workbook(root / "sample.xlsx", data_only=True)["概览"]["B4"].value == 3990
assert load_workbook(root / "sample.xlsx", data_only=True)["概览"]["A3"].value is None

pd.DataFrame({"资料": [text]}).to_excel(root / "dataframe.xlsx", engine="xlsxwriter", index=False)
assert pd.read_excel(root / "dataframe.xlsx").iloc[0, 0] == text
pdf = PdfWriter()
pdf.add_blank_page(width=72, height=72)
with (root / "sample.pdf").open("wb") as handle:
    pdf.write(handle)
assert len(PdfReader(root / "sample.pdf").pages) == 1
Image.new("RGB", (16, 16), "white").save(root / "sample.png")
with Image.open(root / "sample.png") as image:
    assert image.size == (16, 16)

# Exercise the production extractor, including ordering, source locations and bounds.
extractor = Path(__file__).with_name("extract_document.py").resolve()
def extract(extension, limit=250000):
    target = root / (extension + "-" + str(limit) + ".txt")
    report = target.with_suffix(".json")
    # The service hands the extractor a snapshot whose name has no extension; the format comes only from the argument.
    snapshot = root / (".document-" + extension + "-" + str(limit))
    snapshot.write_bytes((root / ("sample." + extension)).read_bytes())
    subprocess.run([sys.executable, str(extractor), str(snapshot),
                   "." + extension, str(target), str(limit), str(report)], check=True, capture_output=True, text=True, encoding="utf-8")
    metadata = json.loads(report.read_text(encoding="utf-8"))
    content = target.read_text(encoding="utf-8")
    assert metadata["characters"] == len(content)
    assert metadata["units"] > 0
    return content, metadata

doc_text, _ = extract("docx")
assert doc_text.index(text) < doc_text.index("中间表格") < doc_text.index("嵌套表左 | 嵌套表右") < doc_text.index("双编码文本框内容") < doc_text.index("段落末尾")
assert doc_text.count("双编码文本框内容") == 1, "mc:Fallback textbox must not duplicate mc:Choice"
slide_text, _ = extract("pptx")
assert "## 幻灯片 1" in slide_text and text in slide_text
assert "分组流程图节点" in slide_text and "嵌套分组节点" in slide_text and "[备注] 演示讲稿备注" in slide_text
sheet_text, sheet_meta = extract("xlsx")
assert sheet_meta["units"] == 2 and sheet_meta["truncated"] is False
assert "## Sheet: 概览" in sheet_text and text in sheet_text
assert "3: =1+2" in sheet_text, "uncalculated formula must fall back to formula text"
assert "3990" in sheet_text and "=1995*2" not in sheet_text, "cached formula value must be preferred"
assert "稀疏表末尾" in sheet_text and "## Sheet: 报价单" in sheet_text and "量子网关 | 9800" in sheet_text
pdf_text, _ = extract("pdf")
assert "## 页 1" in pdf_text and "OCR" in pdf_text
document.add_paragraph("有界提取" * 1000)
document.save(root / "sample.docx")
bounded, metadata = extract("docx", 1000)
assert len(bounded) == 1000 and metadata["truncated"] is True
result = {"formats": ["docx", "pptx", "xlsx", "pdf", "png"], "production_extractor": "passed", "status": "passed"}
(root / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps({**result, "directory": str(root)}, ensure_ascii=False))
