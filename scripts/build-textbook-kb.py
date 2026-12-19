#!/usr/bin/env python3
"""
从 12 本核心临床人卫教材批量提取结构化知识库 + 完整 CIP 文献溯源元数据（阶段 C）

特点：
1. 自动从每本教材前 6 页提取 CIP 版权页元数据（书名、主编、版次、出版地、出版社、年份、ISBN）；
2. 基于 PDF 原生书签目录树（TOC）进行**跨页章节级切分**（彻底解决按页切分截断知识点的问题），
   并自动计算纸书印刷页码（pageStart / pageEnd）与 PDF 页码（pdfPageStart / pdfPageEnd）；
3. 输出到 project_new/data/textbook-kb.json（顶层 sources 存完整出版元数据 + entries 存章节知识条目）。
"""
import argparse
import json
import re
import sys
from pathlib import Path

import pymupdf as fitz

fitz.TOOLS.mupdf_display_errors(False)

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = ROOT.parent / "智能体设计" / "人卫教材（全套）"
OUT_FILE = ROOT / "data" / "textbook-kb.json"

# 12 本核心临床与医学沟通教材：(文件前缀, 科室标签, 缺省CIP元数据兜底)
CORE_BOOKS = [
    ("21内科学", ["内科", "心血管内科", "呼吸内科", "消化内科", "内分泌科", "肾内科", "血液科", "风湿免疫科"],
     {"authors": ["葛均波", "王辰", "王建安"], "edition": "第10版", "year": 2024}),
    ("22外科学", ["外科", "骨科", "泌尿外科", "胸外科", "神经外科"],
     {"authors": ["陈孝平", "汪建平", "赵继宗"], "edition": "第10版", "year": 2024}),
    ("19诊断学", ["全科", "内科", "急诊科"],
     {"authors": ["万学红", "卢雪峰"], "edition": "第10版", "year": 2024}),
    ("16药理学", ["药剂科", "全科"],
     {"authors": ["杨宝峰", "陈建国"], "edition": "第10版", "year": 2024}),
    ("23妇产科学", ["妇产科"],
     {"authors": ["孔北华", "马丁", "段涛"], "edition": "第10版", "year": 2024}),
    ("24儿科学", ["儿科"],
     {"authors": ["王卫平", "孙锟", "常立文"], "edition": "第10版", "year": 2024}),
    ("25神经病学", ["神经内科"],
     {"authors": ["贾建平", "陈生弟"], "edition": "第9版", "year": 2024}),
    ("20医学影像学", ["影像科", "全科"],
     {"authors": ["徐克", "龚启勇", "韩萍"], "edition": "第9版", "year": 2024}),
    ("06系统解剖学", ["外科", "全科"],
     {"authors": ["丁文龙", "刘学政"], "edition": "第10版", "year": 2024}),
    ("50急诊与灾难医学", ["急诊科"],
     {"authors": ["张茂", "吕传柱"], "edition": "第4版", "year": 2024}),
    ("51医患沟通", ["全科"],
     {"authors": ["王锦帆", "尹梅"], "edition": "第3版", "year": 2024}),
    ("27传染病学", ["感染科", "内科"],
     {"authors": ["李兰娟", "王宇明"], "edition": "第10版", "year": 2024}),
    ("26精神病学", ["精神心理科"],
     {"authors": ["郝伟", "陆林"], "edition": "第9版", "year": 2024}),
    ("17医学心理学", ["精神心理科"],
     {"authors": ["姚树桥", "杨艳杰"], "edition": "第8版", "year": 2024}),
    ("28眼科学", ["眼科"],
     {"authors": ["杨培增", "范先群"], "edition": "第10版", "year": 2024}),
    ("29耳鼻咽喉头颈外科学", ["耳鼻喉科"],
     {"authors": ["孙虹", "张罗"], "edition": "第10版", "year": 2024}),
    ("30口腔科学", ["口腔科"],
     {"authors": ["张志愿"], "edition": "第10版", "year": 2024}),
    ("31皮肤性病学", ["皮肤科"],
     {"authors": ["张学军", "郑捷"], "edition": "第10版", "year": 2024}),
    ("32核医学", ["影像科", "肿瘤科"],
     {"authors": ["李思进", "王荣福"], "edition": "第10版", "year": 2024}),
    ("35中医学", ["中医科"],
     {"authors": ["陈金水"], "edition": "第10版", "year": 2024}),
    ("40临床药理学", ["药剂科", "全科"],
     {"authors": ["李俊"], "edition": "第8版", "year": 2024}),
    ("42医学伦理学", ["全科"],
     {"authors": ["王明旭", "赵明杰"], "edition": "第6版", "year": 2024}),
    ("44康复医学", ["康复科", "骨科"],
     {"authors": ["黄晓琳", "燕铁斌"], "edition": "第7版", "year": 2024}),
    ("48全科医学概论", ["全科"],
     {"authors": ["祝墡珠"], "edition": "第6版", "year": 2024}),
    ("49麻醉学", ["麻醉科", "外科"],
     {"authors": ["熊利泽", "姚尚龙"], "edition": "第5版", "year": 2024}),
    ("55临床营养学", ["营养科", "内分泌科"],
     {"authors": ["焦广宇"], "edition": "第2版", "year": 2024}),
]

SKIP_TITLES_RE = re.compile(
    r"^(封面|内封|扉页|版权页|编委名单|编写委员会|编写说明|前言|序|绪言|目录|彩图|插图|"
    r"新形态教材|数字资源|推荐阅读|参考文献|中英文名词对照索引|英中文名词对照索引|索引|后记|致谢|附录)",
    re.I,
)

# 章节标题前缀清洗，用于提取干净知识点标题（如「第一节　尿路结石」→「尿路结石」）
HEADING_PREFIX_RE = re.compile(
    r"^(第[一二三四五六七八九十百千0-9]+[篇章节讲]\s*[|｜]?\s*|附[：:\s]*|[一二三四五六七八九十]+[、.．]\s*|\d+[.、]\s*)"
)

INDD_NOISE_RE = re.compile(r"[^\n]*\.indd[^\n]*", re.I)


def clean_toc_title(s: str) -> str:
    s = str(s or "").replace("\x00", "").replace("\u3000", " ").strip()
    s = re.sub(r"[/\\]+$", "", s).strip()
    s = re.sub(r"\s+", " ", s)
    return s


def strip_heading_prefix(s: str) -> str:
    cur = clean_toc_title(s)
    for _ in range(2):
        nxt = HEADING_PREFIX_RE.sub("", cur).strip()
        if nxt == cur or not nxt:
            break
        cur = nxt
    return cur


def parse_cip(doc, filename: str, fallback: dict) -> dict:
    """自动从教材前 6 页提取标准 CIP 版权页出版信息"""
    text = ""
    for i in range(min(6, len(doc))):
        t = doc[i].get_text() or ""
        if "ISBN" in t or "图书在版编目" in t or "人民卫生出版社" in t:
            text += "\n" + t

    isbn_m = re.search(r"ISBN\s*([0-9Xx\-]{10,20})", text)
    year_m = re.search(r"人民卫生出版社[，,]\s*(\d{4})", text)
    ed_m = re.search(r"--\s*(\d+)\s*版", text) or re.search(r"第\s*(\d+)\s*版", filename)
    # 优先从 CIP 条目「书名/作者主编.」提取主编，避免抓到编委名单
    cip_author_m = re.search(r"图书在版编目[\s\S]{0,160}?/([^\n.。]+?)(?:主编|编著|著)", text)
    chief_m = cip_author_m or re.search(r"主\s*编[：:|]\s*([^\n]+)", text)

    authors = []
    if chief_m:
        raw_a = re.sub(r"[主副审编著|].*$", "", chief_m.group(1)).strip()
        authors = [x.strip() for x in re.split(r"[，,、\s]+", raw_a) if 1 < len(x.strip()) <= 5][:5]
    if not authors:
        authors = fallback.get("authors", [])

    title_base = re.sub(r"^\d+\s*", "", Path(filename).stem)
    title_base = re.sub(r"\s*[（(]?第\d+版[）)]?.*$", "", title_base).strip()
    edition = f"第{ed_m.group(1)}版" if ed_m else fallback.get("edition", "")

    return {
        "type": "book",
        "title": title_base,
        "edition": edition,
        "authors": authors,
        "authorRole": "主编",
        "publisher": "人民卫生出版社",
        "place": "北京",
        "year": int(year_m.group(1)) if year_m else fallback.get("year", 2024),
        "isbn": isbn_m.group(1) if isbn_m else "",
        "sourceFile": filename,
    }


def detect_print_page_offset(doc, first_body_pdf_page: int) -> int:
    """估算 PDF 页码与纸书印刷页码的差值（pdfPage - printPage）"""
    # 在正文前几页页眉/页脚寻找连续递增的阿拉伯页码（如 1, 2, 3）
    for delta in range(0, 6):
        p = first_body_pdf_page + delta
        if p < 1 or p > len(doc):
            continue
        lines = [l.strip() for l in (doc[p - 1].get_text() or "").splitlines() if l.strip()]
        candidates = []
        for l in lines[:3] + lines[-3:]:
            m = re.search(r"^\d{1,3}$", l)
            if m:
                candidates.append(int(m.group(0)))
        for val in candidates:
            if 1 <= val <= 15 and p - val >= 5:
                return p - val
    return max(0, first_body_pdf_page - 1)


def clean_body_text(raw: str, book_title: str) -> str:
    text = INDD_NOISE_RE.sub("", raw or "")
    lines = []
    for l in text.splitlines():
        s = l.strip()
        if not s:
            continue
        # 去掉纯页码、页眉书名/章节号、数字资源提示
        if re.fullmatch(r"\d{1,4}", s):
            continue
        if s == book_title or s == "本章数字资源" or s.startswith("第") and len(s) <= 20 and "篇" in s:
            continue
        lines.append(s)
    joined = "\n".join(lines)
    joined = re.sub(r"\n{3,}", "\n\n", joined)
    return joined.strip()


def select_toc_sections(toc: list, total_pages: int) -> list[dict]:
    """从 PDF 书签目录树筛选临床知识颗粒度适中的章节条目（保留父级篇/章上下文）"""
    cleaned = []
    for lv, title, pg in toc:
        t = clean_toc_title(title)
        if not t or pg < 1 or pg > total_pages:
            continue
        cleaned.append((lv, t, pg))

    # 识别正文的起始与结束页（遇到索引/推荐阅读/参考文献终止）
    body_items = []
    started = False
    end_pdf_page = total_pages
    cur_l1 = ""
    cur_l2 = ""

    for idx, (lv, t, pg) in enumerate(cleaned):
        if SKIP_TITLES_RE.match(t):
            if started and pg > total_pages * 0.88 and re.match(r"^(中英文名词对照索引|英中文名词对照索引|推荐阅读|参考文献|索引|附录)", t):
                end_pdf_page = min(end_pdf_page, pg - 1)
                break
            continue
        started = True
        if lv == 1:
            cur_l1 = t
            cur_l2 = ""
        elif lv == 2:
            cur_l2 = t

        # 决定该书签是否作为独立知识条目：
        # - 优先「第X节」（通常 lv=2 或 lv=3）；
        # - 若某章下没有子书签（或只有「一、二、三」极细子项），则取章级条目（lv=1 或 lv=2）
        next_lv = cleaned[idx + 1][0] if idx + 1 < len(cleaned) else 0
        has_section_child = (next_lv == lv + 1) and (
            idx + 1 < len(cleaned) and not re.match(r"^[一二三四五六七八九十]+[、.]", cleaned[idx + 1][1])
        )
        # 忽略过细的「一、二、三」小标题和「概述/总论/绪论/小结」占位页，保留「章/节」核心临床主题
        if re.match(r"^[一二三四五六七八九十]+[、.．]", t):
            continue
        if re.match(r"^(绪论|总论|概述|引言|小结|思考题)$", strip_heading_prefix(t)):
            continue
        if lv == 1 and has_section_child:
            continue
        if lv == 2 and has_section_child and ("篇" in cur_l1 or "章" in t):
            continue
        if lv > 3:
            continue

        body_items.append({
            "lv": lv,
            "rawTitle": t,
            "title": strip_heading_prefix(t),
            "part": cur_l1 if cur_l1 != t else "",
            "chapter": cur_l2 if cur_l2 and cur_l2 != t else (cur_l1 if cur_l1 != t else ""),
            "pdfPageStart": pg,
        })

    # 计算每条知识的 pdfPageEnd（跨页完整范围，单条最多截 12 页防止异常书签）
    out = []
    for i, it in enumerate(body_items):
        nxt_pg = body_items[i + 1]["pdfPageStart"] if i + 1 < len(body_items) else end_pdf_page + 1
        end_pg = max(it["pdfPageStart"], min(nxt_pg - 1, end_pdf_page, it["pdfPageStart"] + 11))
        if nxt_pg == it["pdfPageStart"]:
            end_pg = it["pdfPageStart"]
        it["pdfPageEnd"] = end_pg
        if len(it["title"]) >= 2:
            out.append(it)
    return out


def extract_book(pdf_path: Path, prefix: str, depts: list[str], fallback: dict) -> tuple[str, dict, list[dict]]:
    src_id = f"pmph_{prefix[:2]}"
    doc = fitz.open(str(pdf_path))
    cip = parse_cip(doc, pdf_path.name, fallback)
    toc = doc.get_toc()
    sections = select_toc_sections(toc, len(doc))
    if not sections:
        doc.close()
        return src_id, cip, []

    offset = detect_print_page_offset(doc, sections[0]["pdfPageStart"])
    entries = []
    for idx, sec in enumerate(sections):
        # 抽取该章节前 4 页正文合并清洗（涵盖定义、病因、临床表现、诊断与治疗核心要点，控制 JSON 体积）
        chunks = []
        p_end_read = min(sec["pdfPageEnd"], sec["pdfPageStart"] + 3)
        for p in range(sec["pdfPageStart"], p_end_read + 1):
            if 1 <= p <= len(doc):
                chunks.append(doc[p - 1].get_text() or "")
        body = clean_body_text("\n".join(chunks), cip["title"])
        if len(body) < 80:
            continue

        # 尽量从本节标题处开始截取（如果同页前有上一节尾巴）
        pos = body.find(sec["title"])
        if 0 < pos < 600:
            body = body[pos:]
        snippet = body[:1000].strip()

        print_start = max(1, sec["pdfPageStart"] - offset)
        print_end = max(print_start, sec["pdfPageEnd"] - offset)
        entries.append({
            "id": f"{src_id}_{idx + 1:04d}",
            "srcId": src_id,
            "bookTitle": cip["title"],
            "part": sec["part"],
            "chapter": sec["chapter"],
            "title": sec["title"],
            "dept": depts,
            "pageStart": print_start,
            "pageEnd": print_end,
            "pdfPageStart": sec["pdfPageStart"],
            "pdfPageEnd": sec["pdfPageEnd"],
            "content": snippet,
        })
    doc.close()
    return src_id, cip, entries


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(DEFAULT_SRC), help="人卫教材目录")
    ap.add_argument("--out", default=str(OUT_FILE), help="输出 JSON 路径")
    args = ap.parse_args()

    src_dir = Path(args.src)
    all_pdfs = sorted(src_dir.glob("*.pdf"))
    sources = {}
    all_entries = []

    for prefix, depts, fb in CORE_BOOKS:
        matches = [p for p in all_pdfs if p.name.startswith(prefix)]
        if not matches:
            print(f"[warn] 未找到教材：{prefix}", file=sys.stderr)
            continue
        pdf_path = matches[0]
        src_id, cip, entries = extract_book(pdf_path, prefix, depts, fb)
        sources[src_id] = cip
        all_entries.extend(entries)
        print(
            f"[book] {cip['title']}（{cip['edition']}，{cip['year']}，ISBN {cip['isbn'] or '无'}）："
            f"提取 {len(entries)} 条章节知识（主编：{'、'.join(cip['authors'])}）",
            file=sys.stderr,
        )

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": "1.0",
        "stats": {
            "books": len(sources),
            "entries": len(all_entries),
        },
        "sources": sources,
        "entries": all_entries,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"\n[done] 教材溯源知识库已生成：{out_path} ({out_path.stat().st_size / 1024 / 1024:.2f} MB, {len(sources)} 本书, {len(all_entries)} 条章节知识)")


if __name__ == "__main__":
    main()
