#!/usr/bin/env python3
"""
构建医学与药物双语专业术语白名单词库 + 全量汉字拼音映射表（阶段 A）

数据源（默认读取上级目录 ../智能体设计/）：
1. WHO ICD-11 MMS 中英对照表（icd11/SimpleTabulation-ICD-11-MMS-zh.xlsx）
2. 人民卫生出版社核心临床与药学教材原版《中英文名词对照索引》（零 OCR 错字，附 CIP 版权与页码溯源）

输出到 project_new/data/：
- data/medical-lexicon.json   大规模中英双语医学/药物/检查/解剖术语库（顶层 sources 完整溯源 + 紧凑条目）
- data/pinyin-map.json        常用汉字无声调拼音映射表（供 Node src/glossary.mjs 与 Python scripts/local-asr.py 零依赖共用）
"""
import argparse
import json
import re
import sys
from pathlib import Path

import openpyxl
import pymupdf as fitz
from pypinyin import Style, lazy_pinyin

fitz.TOOLS.mupdf_display_errors(False)

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = ROOT.parent / "智能体设计"
DATA_DIR = ROOT / "data"

# ICD-11 章节号 → 项目科室映射
ICD_CHAPTER_DEPT = {
    "01": ["感染科", "内科"],
    "02": ["肿瘤科", "外科"],
    "03": ["血液科", "内科"],
    "04": ["风湿免疫科", "内科"],
    "05": ["内分泌科", "内科"],
    "06": ["精神心理科"],
    "07": ["神经内科", "精神心理科"],
    "08": ["神经内科"],
    "09": ["眼科"],
    "10": ["耳鼻喉科"],
    "11": ["心血管内科"],
    "12": ["呼吸内科"],
    "13": ["消化内科"],
    "14": ["皮肤科"],
    "15": ["骨科", "风湿免疫科"],
    "16": ["泌尿外科", "肾内科", "妇产科"],
    "17": ["泌尿外科", "妇产科"],
    "18": ["妇产科"],
    "19": ["儿科", "妇产科"],
    "20": ["儿科"],
    "21": ["全科", "急诊科"],
    "22": ["急诊科", "骨科", "外科"],
    "26": ["中医科"],
}

# 临床核心与专科人卫教材列表（按优先顺序排列：临床核心 → 药理学 → 诊断影像 → 专科 → 医学基础/解剖）
CORE_TEXTBOOKS = [
    ("21内科学", "disease", ["内科", "心血管内科", "呼吸内科", "消化内科", "内分泌科", "肾内科"]),
    ("22外科学", "disease", ["外科", "骨科", "泌尿外科"]),
    ("16药理学", "drug", ["药剂科", "全科"]),
    ("40临床药理学", "term", ["药剂科", "全科"]),
    ("19诊断学", "exam", ["全科", "急诊科", "内科"]),
    ("20医学影像学", "exam", ["影像科", "全科"]),
    ("32核医学", "exam", ["影像科", "肿瘤科"]),
    ("23妇产科学", "disease", ["妇产科"]),
    ("24儿科学", "disease", ["儿科"]),
    ("25神经病学", "disease", ["神经内科"]),
    ("50急诊与灾难医学", "disease", ["急诊科"]),
    ("28眼科学", "disease", ["眼科"]),
    ("29耳鼻咽喉头颈外科学", "disease", ["耳鼻喉科"]),
    ("31皮肤性病学", "disease", ["皮肤科"]),
    ("27传染病学", "disease", ["感染科"]),
    ("26精神病学", "disease", ["精神心理科"]),
    ("17医学心理学", "disease", ["精神心理科"]),
    ("30口腔科学", "disease", ["口腔科"]),
    ("49麻醉学", "procedure", ["麻醉科", "外科"]),
    ("44康复医学", "procedure", ["康复科", "骨科"]),
    ("48全科医学概论", "disease", ["全科"]),
    ("55临床营养学", "term", ["营养科", "内分泌科"]),
    ("14病理学", "disease", ["病理科", "肿瘤科"]),
    ("15病理生理学", "disease", ["内科", "急诊科"]),
    ("13医学免疫学", "term", ["风湿免疫科", "感染科"]),
    ("11医学微生物学", "disease", ["感染科"]),
    ("06系统解剖学", "anatomy", ["外科", "全科"]),
    ("07局部解剖学", "anatomy", ["外科", "骨科"]),
    ("35中医学", "term", ["中医科"]),
    ("10生理学", "term", ["内科", "全科"]),
    ("08组织学与胚胎学", "anatomy", ["病理科", "妇产科"]),
    ("09生物化学与分子生物学", "term", ["检验科", "内分泌科"]),
    ("12人体寄生虫学", "disease", ["感染科"]),
    ("39医学遗传学", "disease", ["产前诊断", "儿科"]),
    ("34预防医学", "term", ["预防保健", "全科"]),
    ("42医学伦理学", "term", ["全科"]),
    ("51医患沟通", "term", ["全科"]),
]

# 严防通用日常词/统计分类残余词污染实时弹词与同音纠错
STOPWORDS_ZH = {
    "其他", "未特指", "疾病", "症状", "体征", "表现", "检查", "治疗", "诊断", "原因",
    "状态", "因素", "系统", "部分", "障碍", "异常", "损伤", "问题", "情况", "反应",
    "手术", "药物", "用药", "临床", "患者", "医生", "医院", "健康", "正常", "功能",
    "作用", "机制", "结构", "组织", "细胞", "器官", "部位", "区域", "水平", "程度",
    "方法", "技术", "过程", "时期", "阶段", "类型", "分类", "标准", "指标", "参数",
    "影响", "变化", "增加", "减少", "升高", "降低", "急性", "慢性", "原发性", "继发性",
    "单侧", "双侧", "左侧", "右侧", "上部", "下部", "前部", "后部", "内部", "外部",
    "发热", "疼痛", "出血", "感染", "炎症", "肿瘤", "水肿", "休克", "昏迷", "中毒",
}

NOISE_PATTERNS = re.compile(
    r"(其他特指|未特指|不可归类|在他处|所致的其他|引起的其他|相关的其他|待分类|特指的|"
    r"另见|排除|不包括|合并|并发|伴发|后遗症|个人史|家族史|接触史|筛查|随访|"
    r"NOS|NEC|unspecified|other specified|not elsewhere classified)",
    re.I,
)

DRUG_ZH_RE = re.compile(
    r"(西林|头孢|沙星|霉素|环素|替尼|单抗|普利|沙坦|洛尔|地平|他汀|拉唑|替丁|"
    r"西泮|唑仑|巴比妥|米松|松龙|奈德|芬酸|布洛芬|昔布|双胍|列净|格列|胰岛素|"
    r"肝素|法林|吡格雷|司琼|利嗪|氯雷|卡因|太尼|吗啡|曲马多|硝唑|康唑|洛韦|"
    r"氨酯|溴铵|茶碱|麻黄碱|肾上腺素|多巴胺|硝酸甘油|胺碘酮|地高辛|呋塞米|螺内酯|"
    r"噻嗪|别嘌醇|秋水仙碱|羟氯喹|甲氨蝶呤|环磷酰胺|顺铂|紫杉醇|氟尿嘧啶|多柔比星|"
    r"阿司匹林|对乙酰氨基酚|氯苯那敏|苯妥英钠|丙戊酸|卡马西平|左旋多巴|多奈哌齐|"
    r"胶囊|片剂|注射液|混悬液|软膏|滴眼液|吸入剂|疫苗|免疫球蛋白)$"
)
DRUG_EN_RE = re.compile(
    r"\b[a-z]+(cillin|mycin|floxacin|cycline|tinib|mab|pril|sartan|olol|dipine|statin|"
    r"prazole|tidine|zepam|zolam|sone|solone|profen|coxib|formin|gliflozin|gliptin|"
    r"parin|setron|caine|fentanyl|conazole|vir|barbital|thiazide|fibrate|triptan)\b",
    re.I,
)
EXAM_ZH_RE = re.compile(r"(检查|测定|试验|造影|成像|超声|电图|内镜|活检|穿刺|扫描|显像|镜检|定量|常规|荧光|染色)$")
PROC_ZH_RE = re.compile(r"(切除术|成形术|修复术|吻合术|移植术|置换术|引流术|插管术|造口术|术|疗法|透析|灌注|清创|复苏)$")
DISEASE_ZH_RE = re.compile(r"(病|炎|癌|瘤|症|综合征|结石|溃疡|梗死|梗阻|狭窄|扩张|衰竭|破裂|穿孔|脱位|骨折|疝|瘘|癣|疹|痉挛|麻痹|贫血|出血症|白血病|硬化|栓塞|血栓|颤动|心动过速|心动过缓)$")


def clean_zh(s: str) -> str:
    s = re.sub(r"^[-\s·•]+", "", str(s or "")).strip()
    s = re.sub(r"\s+", "", s)
    return s


def clean_en(s: str) -> str:
    s = re.sub(r"^[-\s·•]+", "", str(s or "")).strip()
    s = re.sub(r"\s+", " ", s)
    return s


def is_valid_term(zh: str, en: str) -> bool:
    if not zh or not en:
        return False
    cjk_cnt = len(re.findall(r"[\u4e00-\u9fff]", zh))
    if cjk_cnt < 2 or len(zh) > 16:
        return False
    if zh in STOPWORDS_ZH:
        return False
    if re.search(r"[，。；：、！？（）()《》【】/]", zh):
        return False
    if NOISE_PATTERNS.search(zh) or NOISE_PATTERNS.search(en):
        return False
    if len(en) < 3 or len(en) > 90:
        return False
    return True


def infer_category(zh: str, en: str, default_cat: str) -> str:
    if DRUG_ZH_RE.search(zh) or DRUG_EN_RE.search(en):
        return "drug"
    if default_cat == "drug":
        # 药理学教材本身条目中，非明显疾病/检查的默认归为 drug
        if DISEASE_ZH_RE.search(zh):
            return "disease"
        if EXAM_ZH_RE.search(zh):
            return "exam"
        return "drug"
    if EXAM_ZH_RE.search(zh):
        return "exam"
    if PROC_ZH_RE.search(zh):
        return "procedure"
    if DISEASE_ZH_RE.search(zh):
        return "disease"
    return "disease" if default_cat == "term" else default_cat


def parse_cip_metadata(doc, filename: str) -> dict:
    """从人卫教材前 5 页提取 CIP 版权页标准元数据"""
    text = ""
    for i in range(min(5, len(doc))):
        t = doc[i].get_text() or ""
        if "CIP" in t or "ISBN" in t or "人民卫生出版社" in t:
            text += "\n" + t
    isbn_m = re.search(r"ISBN\s*([0-9Xx\-]{10,20})", text)
    year_m = re.search(r"人民卫生出版社[，,]\s*(\d{4})", text)
    ed_m = re.search(r"--\s*(\d+)\s*版", text) or re.search(r"第\s*(\d+)\s*版", filename) or re.search(r"第\s*(\d+)\s*版", text)
    chief_m = re.search(r"主\s*编[：:|]\s*([^\n]+)", text)
    title_base = re.sub(r"^\d+\s*", "", Path(filename).stem)
    title_base = re.sub(r"\s*[（(]?第\d+版[）)]?.*$", "", title_base).strip()
    edition = ed_m.group(1) if ed_m else ""
    authors = []
    if chief_m:
        raw_a = re.sub(r"[主副审编].*$", "", chief_m.group(1)).strip()
        authors = [x.strip() for x in re.split(r"[，,、\s]+", raw_a) if 1 < len(x.strip()) <= 5][:5]
    return {
        "type": "book",
        "bookTitle": title_base,
        "edition": f"第{edition}版" if edition else "",
        "authors": authors,
        "publisher": "人民卫生出版社",
        "year": int(year_m.group(1)) if year_m else 2024,
        "isbn": isbn_m.group(1) if isbn_m else "",
    }


INDEX_ENTRY_RE = re.compile(
    r"^([\u4e00-\u9fff0-9A-Za-zαβγδμ\-]+)[\s\u3000]+([A-Za-z0-9αβγδμ][^0-9\n]*?)[\s\u3000]+(\d+(?:[\s,，\-–]+\d+)*)$"
)


def parse_column_lines(lines: list[str]) -> list[tuple[str, str, list[str], str]]:
    """解析人卫双栏《中英文名词对照索引》单栏文本，自动拼接英文折行"""
    entries = []
    buf = ""
    for raw_line in lines:
        line = raw_line.strip()
        if not line:
            continue
        compact = re.sub(r"\s+", "", line)
        if (
            "名词对照索引" in compact
            or re.fullmatch(r"[A-Z]", compact)
            or re.fullmatch(r"\d+", compact)
            or ".indd" in compact
            or "索引（" in compact
        ):
            buf = ""
            continue
        starts_new = bool(re.match(r"^[\u4e00-\u9fff]|^\d+[型期度级类]|^[αβγδ]-?[\u4e00-\u9fff]", line))
        if starts_new:
            if buf:
                _flush_entry(buf, entries)
            buf = line
        else:
            if buf.endswith("-"):
                buf = buf[:-1] + line
            elif buf:
                buf = buf + " " + line
    if buf:
        _flush_entry(buf, entries)
    return entries


def _flush_entry(line: str, out: list):
    m = INDEX_ENTRY_RE.match(line.strip())
    if not m:
        return
    zh_raw, en_raw, page_raw = m.group(1), m.group(2), m.group(3)
    zh = clean_zh(zh_raw)
    en_raw = clean_en(en_raw)
    aliases = []
    parts = re.split(r"[，,]\s*", en_raw)
    en_main = parts[0].strip()
    for p in parts[1:]:
        p = p.strip()
        if 2 <= len(p) <= 16 and re.match(r"^[A-Za-z0-9\-/]+$", p):
            aliases.append(p)
    page_first = re.search(r"\d+", page_raw)
    page = page_first.group(0) if page_first else ""
    if is_valid_term(zh, en_main):
        out.append((zh, en_main, aliases, page))


def extract_textbooks(src_root: Path) -> tuple[dict, list[dict]]:
    book_dir = src_root / "人卫教材（全套）"
    if not book_dir.exists():
        print(f"[warn] 未找到人卫教材目录：{book_dir}", file=sys.stderr)
        return {}, []

    sources_meta: dict[str, dict] = {}
    results: list[dict] = []
    all_pdfs = sorted(book_dir.glob("*.pdf"))

    for prefix, default_cat, depts in CORE_TEXTBOOKS:
        matches = [p for p in all_pdfs if p.name.startswith(prefix)]
        if not matches:
            continue
        pdf_path = matches[0]
        src_id = f"pmph_{prefix[:2]}"
        print(f"[book] 解析索引：{pdf_path.name}", file=sys.stderr)
        try:
            doc = fitz.open(str(pdf_path))
            cip = parse_cip_metadata(doc, pdf_path.name)
            sources_meta[src_id] = cip
            n = len(doc)
            # 去除空格匹配，确保捕获每本书第 1 页（标题常带字间空格，如「中 英 文 名 词 对 照 索 引」）
            idx_pages = []
            for i in range(max(0, n - 65), n):
                head = re.sub(r"\s+", "", (doc[i].get_text() or "")[:160])
                if "中英文名词对照索引" in head:
                    idx_pages.append(i)
            cnt = 0
            for pi in idx_pages:
                pg = doc[pi]
                r = pg.rect
                for clip in (fitz.Rect(0, 0, r.width / 2, r.height), fitz.Rect(r.width / 2, 0, r.width, r.height)):
                    col_txt = pg.get_text("text", clip=clip) or ""
                    for zh, en, aliases, ref_page in parse_column_lines(col_txt.splitlines()):
                        cat = infer_category(zh, en, default_cat)
                        results.append({
                            "zh": zh,
                            "en": en,
                            "aliases": aliases,
                            "category": cat,
                            "dept": depts,
                            "src": src_id,
                            "page": ref_page or str(pi + 1),
                        })
                        cnt += 1
            doc.close()
            print(f"       提取 {cnt} 条（索引页 {len(idx_pages)} 页，CIP: {cip['bookTitle']} {cip['edition']} {cip['year']}）", file=sys.stderr)
        except Exception as e:
            print(f"[warn] 解析失败 {pdf_path.name}: {e}", file=sys.stderr)
    return sources_meta, results


def extract_icd11(src_root: Path) -> tuple[dict, list[dict]]:
    xlsx_path = src_root / "icd11" / "SimpleTabulation-ICD-11-MMS-zh.xlsx"
    if not xlsx_path.exists():
        print(f"[warn] 未找到 ICD-11 表格：{xlsx_path}", file=sys.stderr)
        return {}, []

    print(f"[icd11] 解析：{xlsx_path.name}", file=sys.stderr)
    src_meta = {
        "icd11_mms_2026": {
            "type": "standard",
            "title": "International Classification of Diseases 11th Revision (ICD-11 MMS)",
            "publisher": "World Health Organization",
            "year": 2026,
            "version": "2026-01",
            "url": "https://icd.who.int/browse/2025-01/mms/en",
        }
    }
    wb = openpyxl.load_workbook(str(xlsx_path), read_only=True)
    ws = wb.active
    results = []
    for idx, row in enumerate(ws.iter_rows(values_only=True)):
        if idx == 0:
            continue
        lin_uri, code, title_en, title_zh, kind, is_res, chap = (
            row[1], row[2], row[4], row[5], row[6], row[8], row[9]
        )
        if kind not in ("category", "block"):
            continue
        if is_res in (True, "True", "true"):
            continue
        chap_s = str(chap or "").strip()
        if chap_s in ("X", "V", "23", "24", "25", ""):
            continue
        zh = clean_zh(title_zh)
        en = clean_en(title_en)
        if not is_valid_term(zh, en):
            continue
        cat = "symptom" if chap_s == "21" else "disease"
        code_s = str(code).strip() if code else ""
        results.append({
            "zh": zh,
            "en": en,
            "aliases": [code_s] if code_s else [],
            "category": cat,
            "dept": ICD_CHAPTER_DEPT.get(chap_s, ["全科"]),
            "src": "icd11_mms_2026",
            "code": code_s,
            "url": str(lin_uri or "").strip(),
        })
    print(f"        提取有效 ICD-11 词条 {len(results)} 条", file=sys.stderr)
    return src_meta, results


def build_pinyin_map() -> dict[str, str]:
    """生成覆盖全部 20,992 个 CJK 基本区汉字的无声调单字拼音表"""
    pmap = {}
    for cp in range(0x4E00, 0x9FA6):
        ch = chr(cp)
        py = lazy_pinyin(ch, style=Style.NORMAL, errors="ignore")
        if py and py[0] and py[0].isascii() and py[0].isalpha():
            pmap[ch] = py[0].lower()
    return pmap


def merge_lexicon(textbook_items: list[dict], icd_items: list[dict]) -> list[dict]:
    """合并去重：人卫教材索引优先，ICD-11 补充编码/链接与海量标准疾病名"""
    by_zh: dict[str, dict] = {}
    for item in textbook_items:
        zh = item["zh"]
        if zh not in by_zh:
            by_zh[zh] = item
        else:
            cur = by_zh[zh]
            cur["aliases"] = sorted(set(cur["aliases"]) | set(item["aliases"]))
            cur["dept"] = sorted(set(cur["dept"]) | set(item["dept"]))
            if item["category"] == "drug" and cur["category"] not in ("disease",):
                cur["category"] = "drug"

    for item in icd_items:
        zh = item["zh"]
        if zh not in by_zh:
            by_zh[zh] = item
        else:
            cur = by_zh[zh]
            if item.get("code") and not cur.get("code"):
                cur["code"] = item["code"]
            if item.get("url") and not cur.get("url"):
                cur["url"] = item["url"]
            cur["dept"] = sorted(set(cur["dept"]) | set(item["dept"]))
            # 若原先出自非专科书被归为 exam/procedure，但命中 ICD-11 疾病编码，以 disease 为准
            if cur["category"] in ("exam", "procedure") and item["category"] == "disease" and not EXAM_ZH_RE.search(zh) and not PROC_ZH_RE.search(zh):
                cur["category"] = "disease"

    merged = []
    for zh in sorted(by_zh.keys()):
        it = by_zh[zh]
        rec = {
            "zh": it["zh"],
            "en": it["en"],
            "cat": it["category"],
            "dept": it["dept"],
            "src": it["src"],
        }
        if it.get("aliases"):
            rec["aliases"] = it["aliases"]
        if it.get("page"):
            rec["page"] = it["page"]
        if it.get("code"):
            rec["code"] = it["code"]
        if it.get("url"):
            rec["url"] = it["url"]
        merged.append(rec)
    return merged


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(DEFAULT_SRC), help="智能体设计资料根目录")
    ap.add_argument("--out-dir", default=str(DATA_DIR), help="输出目录（默认 project_new/data）")
    args = ap.parse_args()

    src_root = Path(args.src)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    tb_sources, tb_items = extract_textbooks(src_root)
    icd_sources, icd_items = extract_icd11(src_root)
    all_sources = {**tb_sources, **icd_sources}
    merged = merge_lexicon(tb_items, icd_items)

    cat_counts = {}
    for x in merged:
        cat_counts[x["cat"]] = cat_counts.get(x["cat"], 0) + 1

    lexicon_payload = {
        "version": "1.1",
        "stats": {
            "total": len(merged),
            "byCategory": cat_counts,
            "sourceCount": len(all_sources),
        },
        "sources": all_sources,
        "terms": merged,
    }
    lex_file = out_dir / "medical-lexicon.json"
    lex_file.write_text(json.dumps(lexicon_payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    pmap = build_pinyin_map()
    py_file = out_dir / "pinyin-map.json"
    py_file.write_text(json.dumps(pmap, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    print(f"\n[done] 词库已生成：{lex_file} ({lex_file.stat().st_size / 1024 / 1024:.2f} MB, 共 {len(merged)} 条)")
    print(f"       分类统计：{cat_counts}")
    print(f"[done] 拼音映射表已生成：{py_file} ({py_file.stat().st_size / 1024:.1f} KB, 覆盖 {len(pmap)} 汉字)")


if __name__ == "__main__":
    main()
