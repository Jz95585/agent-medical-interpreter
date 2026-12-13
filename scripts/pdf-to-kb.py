#!/usr/bin/env python3
"""
PDF → 多模态知识库 JSON 提取脚本（PaddleOCR 版）

用法：
  /tmp/ocr-venv312/bin/python scripts/pdf-to-kb.py input.pdf output_dir [--max-pages 20]

功能：
- 有文本层的 PDF：直接提取文本与图片
- 扫描版 PDF：导出页面图片，用 PaddleOCR 识别中文/英文
- 按主题组织条目：疾病、症状、检查、药物等关键词归类
- 提取局部医学插图：按页面内嵌图片位置裁切，建立「图片 ↔ 主题」对应
- 输出：
  - output_dir/knowledge.json   结构化知识库条目（含文本、图片、来源、页码、主题标签）
  - output_dir/images/           提取的图片文件
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

import pymupdf

# 主题关键词归类：按医学内容而不是页码组织
TOPIC_PATTERNS = [
    ("疾病", re.compile(r"癫痫|结石|肿瘤|癌|炎|病|综合征|障碍|症", re.I)),
    ("症状", re.compile(r"症状|表现|主诉|疼痛|发热|咳嗽|血尿|恶心|呕吐|头晕|头痛", re.I)),
    ("检查", re.compile(r"检查|检验|脑电图|CT|MRI|超声|X线|放射|造影|活检|化验", re.I)),
    ("药物", re.compile(r"药物|用药|剂量|处方|抗癫痫|抗生素|激素|止痛药|退烧药", re.I)),
    ("治疗", re.compile(r"治疗|手术|干预|康复|随访|复查|预后|预防", re.I)),
    ("诊断", re.compile(r"诊断|鉴别|分型|分期|标准|指南", re.I)),
]


def classify_topic(title, content):
    """按标题与正文关键词归类主题标签"""
    text = f"{title} {content}"
    tags = [name for name, pat in TOPIC_PATTERNS if pat.search(text)]
    return tags or ["其他"]


def has_text_layer(page):
    return len(page.get_text().strip()) > 20


def save_page_image(doc, page, out_dir, page_num, dpi=200):
    pix = page.get_pixmap(dpi=dpi)
    path = out_dir / f"page_{page_num:04d}.png"
    pix.save(str(path))
    return path


def crop_image_regions(doc, page, out_dir, page_num, dpi=200):
    """按页面内嵌图片的实际区域裁切，得到局部医学插图而非整页图"""
    crops = []
    for i, img in enumerate(page.get_images(full=True)):
        xref = img[0]
        try:
            rects = page.get_image_rects(xref)
            if not rects:
                continue
            r = rects[0]
            # 只裁切明显是插图的区域（面积足够大，且不是整页）
            if r.width * r.height < 10000:
                continue
            if r.width > page.rect.width * 0.95 and r.height > page.rect.height * 0.95:
                continue
            pix = page.get_pixmap(dpi=dpi, clip=r)
            path = out_dir / f"page_{page_num:04d}_crop_{i:02d}.png"
            pix.save(str(path))
            crops.append({
                "path": str(path.relative_to(out_dir.parent)),
                "caption": "",
                "page": page_num,
                "rect": [r.x0, r.y0, r.x1, r.y1],
                "width": info_width(page, xref),
                "height": info_height(page, xref),
            })
        except Exception as e:
            print(f"  区域裁切失败 第{page_num}页 第{i}张: {e}", file=sys.stderr)
    return crops


def info_width(doc, xref):
    try:
        return doc.extract_image(xref).get("width")
    except Exception:
        return None


def info_height(doc, xref):
    try:
        return doc.extract_image(xref).get("height")
    except Exception:
        return None


def ocr_image(image_path, ocr):
    """用 PaddleOCR 识别图片中的中英文"""
    try:
        import shutil
        tmp_path = Path("/tmp") / f"ocr_input_{os.getpid()}.png"
        shutil.copy(image_path, tmp_path)
        res = ocr.predict(str(tmp_path))
        tmp_path.unlink(missing_ok=True)
        lines = []
        for r in res:
            texts = r.get("rec_texts", [])
            scores = r.get("rec_scores", [])
            for t, s in zip(texts, scores):
                if s >= 0.85:
                    lines.append(t)
        return "\n".join(lines)
    except Exception as e:
        print(f"  OCR 失败 {image_path}: {e}", file=sys.stderr)
    return ""


def extract_images_from_page(doc, page, out_dir, page_num, page_text=""):
    """提取页面内嵌图片，返回相对路径列表；按位置与文本建立对应"""
    images = []
    for i, img in enumerate(page.get_images(full=True)):
        xref = img[0]
        try:
            info = doc.extract_image(xref)
            ext = info.get("ext", "png")
            data = info.get("image")
            if not data:
                continue
            path = out_dir / f"page_{page_num:04d}_img_{i:02d}.{ext}"
            path.write_bytes(data)
            # 用图片在页面中的位置关联最近的文本块作为 caption
            caption = ""
            try:
                rects = page.get_image_rects(xref)
                if rects:
                    r = rects[0]
                    blocks = page.get_text("blocks")
                    best = None
                    best_dist = 1e9
                    for b in blocks:
                        bx0, by0, bx1, by1, btext = b[:5]
                        dist = abs(by0 - r.y1) + abs(bx0 - r.x0)
                        if dist < best_dist:
                            best_dist = dist
                            best = btext.strip()
                    if best:
                        caption = best[:120]
            except Exception:
                pass
            images.append({
                "path": str(path.relative_to(out_dir.parent)),
                "caption": caption,
                "page": page_num,
                "width": info.get("width"),
                "height": info.get("height"),
                "topics": classify_topic(caption, page_text),
            })
        except Exception as e:
            print(f"  图片提取失败 第{page_num}页 第{i}张: {e}", file=sys.stderr)
    return images


def split_sections(text):
    """按常见章节标题切分文本，保留标题与正文"""
    lines = text.split("\n")
    sections = []
    current_title = "前言"
    current = []
    for line in lines:
        s = line.strip()
        if not s:
            continue
        if re.match(r"^(第[一二三四五六七八九十百千0-9]+[章节篇]|[一二三四五六七八九十]+、|\d+[\.、]\s*\S+|[一二三四五六七八九十]+\.\s*\S+)", s):
            if current:
                sections.append({"title": current_title, "content": "\n".join(current)})
                current = []
            current_title = s
        else:
            current.append(s)
    if current:
        sections.append({"title": current_title, "content": "\n".join(current)})
    return sections


# 按主题重组：把整本内容按疾病/症状/检查/药物/治疗/诊断聚合，而不是按页
TOPIC_KEYWORDS = {
    "疾病": ["癫痫", "结石", "肿瘤", "癌", "炎", "病", "综合征", "障碍"],
    "症状": ["症状", "表现", "主诉", "疼痛", "发热", "咳嗽", "血尿", "恶心", "呕吐", "头晕", "头痛"],
    "检查": ["检查", "检验", "脑电图", "CT", "MRI", "超声", "X线", "放射", "造影", "活检", "化验"],
    "药物": ["药物", "用药", "剂量", "处方", "抗癫痫", "抗生素", "激素", "止痛药", "退烧药"],
    "治疗": ["治疗", "手术", "干预", "康复", "随访", "复查", "预后", "预防"],
    "诊断": ["诊断", "鉴别", "分型", "分期", "标准", "指南"],
}


def group_by_topics(entries):
    """把按页条目重组为按主题条目：同主题的内容合并，图片保留来源页"""
    groups = {}
    for e in entries:
        for topic in e.get("topics", ["其他"]):
            if topic not in groups:
                groups[topic] = {
                    "id": f"topic-{topic}",
                    "title": topic,
                    "topic": topic,
                    "subTopic": topic,
                    "content_parts": [],
                    "images": [],
                    "pages": set(),
                    "sources": set(),
                }
            g = groups[topic]
            g["content_parts"].append({
                "title": e["title"],
                "page": e["metadata"]["page"],
                "content": e["content"],
            })
            g["images"].extend(e["images"])
            g["pages"].add(e["metadata"]["page"])
            g["sources"].add(e["metadata"]["source"])
    out = []
    for topic, g in groups.items():
        out.append({
            "id": g["id"],
            "title": g["title"],
            "topic": g["topic"],
            "subTopic": g["subTopic"],
            "content": "\n\n".join(f"[{p['title']}·第{p['page']}页]\n{p['content']}" for p in g["content_parts"]),
            "topics": [topic],
            "images": g["images"],
            "metadata": {
                "pages": sorted(g["pages"]),
                "sources": sorted(g["sources"]),
                "entry_count": len(g["content_parts"]),
            },
        })
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf", help="输入 PDF 路径")
    ap.add_argument("out", help="输出目录")
    ap.add_argument("--max-pages", type=int, default=0, help="最多处理页数，0 为全部")
    ap.add_argument("--dpi", type=int, default=200, help="页面图片导出 DPI")
    args = ap.parse_args()

    pdf_path = Path(args.pdf)
    out_dir = Path(args.out)
    img_dir = out_dir / "images"
    out_dir.mkdir(parents=True, exist_ok=True)
    img_dir.mkdir(parents=True, exist_ok=True)

    from paddleocr import PaddleOCR
    ocr = PaddleOCR(lang="ch", use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=False)

    doc = pymupdf.open(str(pdf_path))
    total = len(doc)
    limit = min(args.max_pages, total) if args.max_pages > 0 else total

    entries = []
    for i in range(limit):
        page = doc[i]
        page_num = i + 1
        print(f"处理第 {page_num}/{limit} 页", file=sys.stderr)

        text = page.get_text().strip()
        page_images = []
        if has_text_layer(page):
            page_images = extract_images_from_page(doc, page, img_dir, page_num, text)
        else:
            img_path = save_page_image(doc, page, img_dir, page_num, dpi=args.dpi)
            text = ocr_image(img_path, ocr)
            # 扫描版先按区域裁切局部插图，再保留整页图作为兜底
            crops = crop_image_regions(doc, page, img_dir, page_num, dpi=args.dpi)
            page_images.extend(crops)
            page_images.append({
                "path": str(img_path.relative_to(out_dir)),
                "caption": f"第 {page_num} 页扫描图",
                "page": page_num,
                "topics": classify_topic("", text),
            })

        if not text:
            continue

        sections = split_sections(text)
        for sec in sections:
            if len(sec["content"].strip()) < 10:
                continue
            topics = classify_topic(sec["title"], sec["content"])
            entries.append({
                "id": f"{pdf_path.stem}-p{page_num:04d}-{len(entries):04d}",
                "title": sec["title"],
                "topic": pdf_path.stem,
                "subTopic": sec["title"],
                "content": sec["content"],
                "topics": topics,
                "images": page_images,
                "metadata": {
                    "source": pdf_path.name,
                    "page": page_num,
                    "has_text_layer": has_text_layer(page),
                },
            })

    kb = {
        "source": pdf_path.name,
        "total_pages": total,
        "processed_pages": limit,
        "entries": entries,
    }
    out_file = out_dir / "knowledge.json"
    out_file.write_text(json.dumps(kb, ensure_ascii=False, indent=2), encoding="utf-8")

    # 按主题重组：疾病/症状/检查/药物/治疗/诊断各自聚合，不再按页
    grouped = group_by_topics(entries)
    topic_file = out_dir / "knowledge-by-topic.json"
    topic_file.write_text(json.dumps({"source": pdf_path.name, "topics": grouped}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n完成：{len(entries)} 条原始知识，{len(grouped)} 个主题条目，输出到 {topic_file}", file=sys.stderr)


if __name__ == "__main__":
    main()
