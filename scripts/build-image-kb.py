#!/usr/bin/env python3
"""
教材配图多模态结构化入库脚本（阶段 D）
1. 从 5 本核心人卫临床教材（系统解剖学 / 诊断学 / 医学影像学 / 内科学 / 外科学）
   按高频临床问诊/检查/解剖主题精选高清教学示意图，连同矢量标注文字渲染裁切为压缩 JPEG；
2. 复用 data/textbook-kb.json 中的 CIP 出版元数据，精确记录书名、主编、版次、出版社、年份、ISBN、图号与纸书页码；
3. 调用 OpenRouter 多模态模型（deepseek/deepseek-v4.1-flash）读取真实图片与原书图注，
   生成面向医患译三方的结构化语义索引 JSON（含视觉描述、医患通俗中英解说、口译术语提示、触发关键词与患者适宜性审查）；
4. 输出：
   - project_new/public/kb-images/*.jpg    高清压缩医学配图（供前端三方共享视图直接加载）
   - project_new/data/image-kb.json        带完整语义索引与文献溯源的医学配图知识库
"""
import argparse
import base64
import concurrent.futures
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import pymupdf as fitz
from PIL import Image

fitz.TOOLS.mupdf_display_errors(False)

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = ROOT.parent / "智能体设计" / "人卫教材（全套）"
TEXTBOOK_KB_PATH = ROOT / "data" / "textbook-kb.json"
OUT_JSON = ROOT / "data" / "image-kb.json"
OUT_IMG_DIR = ROOT / "public" / "kb-images"

BOOKS = [
    ("pmph_06", "06系统解剖学 第10版.pdf", 27),
    ("pmph_19", "19诊断学 第10版.pdf", 23),
    ("pmph_20", "20医学影像学 第9版.pdf", 24),
    ("pmph_21", "21内科学 第10版 .pdf", 31),
    ("pmph_22", "22外科学 第10版.pdf", 39),
    ("pmph_23", "23妇产科学 第10版.pdf", 24),
    ("pmph_24", "24儿科学 第10版.pdf", 22),
    ("pmph_25", "25神经病学 第9版.pdf", 22),
    ("pmph_27", "27传染病学 第10版.pdf", 22),
    ("pmph_28", "28眼科学 第10版.pdf", 20),
    ("pmph_29", "29耳鼻咽喉头颈外科学 第10版.pdf", 22),
    ("pmph_30", "30口腔科学 第10版.pdf", 18),
    ("pmph_31", "31皮肤性病学 第10版.pdf", 18),
    ("pmph_32", "32核医学 第10版.pdf", 18),
    ("pmph_35", "35中医学 第10版.pdf", 18),
    ("pmph_44", "44康复医学 第7版.pdf", 18),
    ("pmph_49", "49麻醉学 第5版.pdf", 18),
    ("pmph_50", "50急诊与灾难医学 第4版.pdf", 18),
]

# 16 个高频临床主题桶：(桶名, 匹配正则, 最大入选配额)
TOPIC_BUCKETS = [
    ("泌尿与结石", re.compile(r"肾|输尿管|膀胱|尿路|泌尿|结石|前列腺|尿道", re.I), 18),
    ("心血管与心电图", re.compile(r"心脏|心腔|冠状动脉|心传导|心电图|心房|心室|瓣膜|主动脉|血压|心肌梗死|房颤|心衰|静脉曲张|心律", re.I), 22),
    ("呼吸系统", re.compile(r"气管|支气管|肺|哮喘|慢阻肺|肺气肿|胸膜|胸片|胸部.*X|胸部.*CT|纵隔|气胸|呼吸", re.I), 18),
    ("消化系统", re.compile(r"胃|十二指肠|肝|胆囊|胆管|胰腺|食管|结肠|直肠|阑尾|胃镜|肠镜|消化|疝|痔", re.I), 22),
    ("神经与脑影像", re.compile(r"脑|大脑|小脑|脑干|脊髓|脑血管|脑神经|神经传导|脑.*MRI|脑.*CT|颅脑|卒中|帕金森|癫痫|面神经|坐骨神经", re.I), 20),
    ("骨骼关节与脊柱", re.compile(r"全身骨骼|脊柱|椎间盘|腰椎|颈椎|膝关节|髋关节|肩关节|关节|骨折|骨关节|半月板|韧带|脊柱侧弯", re.I), 18),
    ("体格检查与穿刺操作", re.compile(r"听诊|触诊|叩诊|体格检查|腹部.*分区|血压测量|穿刺|导尿|清创|反射|肌力|注射|雾化", re.I), 18),
    ("内分泌与代谢", re.compile(r"甲状腺|甲状旁腺|胰岛|肾上腺|垂体|糖尿病|痛风|库欣|骨质疏松", re.I), 14),
    ("医学影像原理", re.compile(r"X\s*线|CT|MRI|磁共振|超声|造影|核医学|PET|内镜", re.I), 14),
    ("眼科视觉", re.compile(r"眼球|视网膜|晶状体|角膜|青光眼|白内障|眼底|视神经|屈光|近视|远视|散光|结膜|泪器|眼外肌", re.I), 16),
    ("耳鼻喉与头颈", re.compile(r"外耳|中耳|内耳|鼓膜|耳蜗|鼻腔|鼻窦|鼻中隔|扁桃体|咽|喉|声带|前庭|听力|眩晕", re.I), 16),
    ("妇产与孕产", re.compile(r"子宫|卵巢|输卵管|盆腔|乳房|乳腺|胎盘|胎儿|分娩|产道|妊娠|宫颈|骨盆|脐带|羊水", re.I), 18),
    ("儿科与发育", re.compile(r"小儿|儿童|新生儿|婴儿|生长发育|囟门|先心病|法洛|动脉导管|室间隔|房间隔|佝偻病|母乳", re.I), 14),
    ("口腔与牙齿", re.compile(r"牙体|牙齿|恒牙|乳牙|牙周|牙龈|龋|牙髓|智齿|阻生|咬合|颞下颌|口腔|腮腺|颌骨|颜面", re.I), 18),
    ("皮肤与感染", re.compile(r"皮肤|表皮|真皮|皮疹|湿疹|荨麻疹|带状疱疹|银屑病|痤疮|癣|淋巴结|肝炎|结核|艾滋|免疫|病毒|麻疹|水痘|皮损", re.I), 18),
    ("麻醉核医学与急诊", re.compile(r"麻醉|气道|上呼吸道|喉镜|气管插管|硬膜外|蛛网膜|神经阻滞|PET|SPECT|核医学|显像|心肺复苏|CPR|除颤|海姆立克|止血|包扎|固定|搬运|出血", re.I), 24),
    ("急诊急救与康复中医", re.compile(r"康复|步态|牵引|经络|穴位|腧穴|针灸|舌|脉|脏腑|拔罐|推拿", re.I), 18),
]

# 屏蔽明显不适合向患者直接展示的图注关键词（血腥术野/大体标本/电镜切片/纯曲线表）
EXCLUDE_CAPTION_RE = re.compile(
    r"(大体标本|尸|尸体|切除标本|显微镜|光镜|电镜|HE\s*染色|免疫组化|病理切片|"
    r"手术切口|术中所见|脓肿切开|缝合打结|热型|稽留热|弛张热|波状热|回归热|曲线|直方图|流程图|决策树)",
    re.I,
)

FIG_CAP_RE = re.compile(r"^(图\s*\d+\s*[\-－—]\s*\d+(?:\s*[\-－—]\s*\d+)?)\s+(.{2,80})$")


def load_env(env_path: Path) -> dict:
    env = dict(os.environ)
    if env_path.exists():
        for line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    return env


def detect_offset(doc, default_offset: int) -> int:
    toc = doc.get_toc()
    for _, title, pg in toc:
        t = (title or "").replace("\x00", "").strip()
        if t and not re.match(r"^(封面|目录|前言|序|版权|编委)", t) and pg >= 15:
            return max(0, pg - 1)
    return default_offset


def find_page_chapter(toc: list, pdf_page: int) -> str:
    best = ""
    for lv, title, pg in toc:
        if pg <= pdf_page and lv <= 2:
            t = re.sub(r"[\x00\u3000]+", " ", str(title or "")).strip().rstrip("/")
            if t and not re.match(r"^(封面|目录|前言|序)", t):
                best = t
    return best


def parse_book_cip(doc, filename: str) -> dict:
    """对未在 textbook-kb.json 中的教材，自动从前 6 页解析 CIP 版权元数据"""
    text = ""
    for i in range(min(6, len(doc))):
        t = doc[i].get_text() or ""
        if "ISBN" in t or "图书在版编目" in t or "人民卫生出版社" in t:
            text += "\n" + t
    clean_title = re.sub(r"^\d+\s*", "", Path(filename).stem)
    clean_title = re.sub(r"\s*第\d+版\s*$", "", clean_title).strip()
    isbn_m = re.search(r"ISBN\s*([0-9Xx\-]{10,20})", text)
    year_m = re.search(r"人民卫生出版社[，,]\s*(\d{4})", text)
    ed_m = re.search(r"--\s*(\d+)\s*版", text) or re.search(r"第\s*(\d+)\s*版", filename)
    auth_m = re.search(r"/\s*([^\n/]{2,30}?)主编", text)
    authors = []
    if auth_m:
        raw_a = re.sub(r"[，,、\s]+", ",", auth_m.group(1).strip())
        authors = [a for a in raw_a.split(",") if 2 <= len(a) <= 4][:4]
    return {
        "type": "book",
        "title": clean_title,
        "edition": f"第{ed_m.group(1)}版" if ed_m else "",
        "authors": authors,
        "authorRole": "主编",
        "publisher": "人民卫生出版社",
        "place": "北京",
        "year": int(year_m.group(1)) if year_m else 2024,
        "isbn": isbn_m.group(1).strip() if isbn_m else "",
    }


def collect_candidates(src_dir: Path, tb_sources: dict) -> list[dict]:
    """从 16 本临床人卫教材扫描并按主题桶均衡精选高清教学配图候选"""
    bucket_pools: dict[str, list[dict]] = {name: [] for name, _, _ in TOPIC_BUCKETS}

    for src_id, filename, def_off in BOOKS:
        pdf_path = src_dir / filename
        if not pdf_path.exists():
            print(f"[warn] 缺少教材：{pdf_path}", file=sys.stderr)
            continue
        doc = fitz.open(str(pdf_path))
        toc = doc.get_toc()
        offset = detect_offset(doc, def_off)
        book_meta = tb_sources.get(src_id) or parse_book_cip(doc, filename)

        # 扫描正文区域（跳过前 20 页目录和末尾 15 页索引）
        for pi in range(20, max(20, len(doc) - 15)):
            pg = doc[pi]
            blocks = pg.get_text("blocks")
            # 找本页的图注块
            cap_blocks = []
            for b in blocks:
                x0, y0, x1, y1, btxt = b[:5]
                if not isinstance(btxt, str):
                    continue
                first_line = btxt.strip().splitlines()[0].strip() if btxt.strip() else ""
                # 兼容人卫排版中使用的细空格/全角空格（\u2009 / \u200a / \u2003 / \u3000）
                first_line = re.sub(r"[\u2000-\u200b\u3000\xa0]+", " ", first_line).strip()
                m = FIG_CAP_RE.match(first_line)
                if m:
                    fig_no = re.sub(r"\s+", "", m.group(1)).replace("－", "-").replace("—", "-")
                    fig_title = re.sub(r"\s+", " ", m.group(2)).strip()
                    if EXCLUDE_CAPTION_RE.search(fig_title):
                        continue
                    cap_blocks.append((fitz.Rect(x0, y0, x1, y1), fig_no, fig_title))
            if not cap_blocks:
                continue

            # 找本页有效大图区域（排除小图标/细长分割线/整页扫描底图）
            img_rects = []
            for im in pg.get_images(full=True):
                xref, px_w, px_h = im[0], im[2], im[3]
                if px_w < 240 or px_h < 180:
                    continue
                for r in pg.get_image_rects(xref):
                    if r.width < 110 or r.height < 90:
                        continue
                    if r.width > pg.rect.width * 0.94 and r.height > pg.rect.height * 0.92:
                        continue
                    ratio = r.width / max(r.height, 1)
                    if ratio > 4.2 or ratio < 0.22:
                        continue
                    img_rects.append((r, px_w, px_h))
            if not img_rects:
                continue

            # 为每个图注匹配最邻近（优先正上方）的配图矩形
            for cap_rect, fig_no, fig_title in cap_blocks:
                matched_bucket = None
                for b_name, b_re, _ in TOPIC_BUCKETS:
                    if b_re.search(fig_title):
                        matched_bucket = b_name
                        break
                if not matched_bucket:
                    continue

                best_img = None
                best_score = 1e9
                for r, px_w, px_h in img_rects:
                    # 优先选择在图注上方且水平重叠的图片
                    dy = cap_rect.y0 - r.y1
                    if -25 <= dy <= 95:
                        horiz_overlap = max(0.0, min(cap_rect.x1, r.x1) - max(cap_rect.x0, r.x0))
                        dist = abs(dy) + (0 if horiz_overlap > 20 else abs((r.x0 + r.x1) / 2 - (cap_rect.x0 + cap_rect.x1) / 2))
                        if dist < best_score:
                            best_score = dist
                            best_img = (r, px_w, px_h)
                if not best_img:
                    continue

                r, px_w, px_h = best_img
                # 偏好示意图/解剖图/常见影像图，同时给予专科教材适度加权避免被系统解剖学独占
                quality = min(8.0, (px_w * px_h) / 100000.0)
                if re.search(r"示意|结构|解剖|模式|位置|听诊|触诊|分区|正常|X\s*线|CT|MRI|超声|心电图|经络|穴位|复苏|急救|分娩|牙齿|眼球|鼓膜", fig_title, re.I):
                    quality += 5.0
                if src_id in ("pmph_27", "pmph_30", "pmph_32", "pmph_49", "pmph_50"):
                    quality += 4.5
                elif src_id in ("pmph_23", "pmph_24", "pmph_25", "pmph_28", "pmph_29", "pmph_31", "pmph_35", "pmph_44"):
                    quality += 3.0
                elif src_id in ("pmph_06", "pmph_19", "pmph_21"):
                    quality += 1.5

                bucket_pools[matched_bucket].append({
                    "bucket": matched_bucket,
                    "srcId": src_id,
                    "pdfPath": str(pdf_path),
                    "pdfPage": pi + 1,
                    "printPage": max(1, (pi + 1) - offset),
                    "chapter": find_page_chapter(toc, pi + 1),
                    "figNo": fig_no,
                    "rawCaption": fig_title,
                    "rect": [r.x0, r.y0, r.x1, r.y1],
                    "capRect": [cap_rect.x0, cap_rect.y0, cap_rect.x1, cap_rect.y1],
                    "px": [px_w, px_h],
                    "quality": quality,
                    "bookMeta": book_meta,
                })
        doc.close()

    selected = []
    seen_title = set()
    for b_name, _, quota in TOPIC_BUCKETS:
        pool = sorted(bucket_pools[b_name], key=lambda x: -x["quality"])
        picked = 0
        for item in pool:
            # 同一书同页同图号或相同图题去重
            key = re.sub(r"[\s（()）]", "", item["rawCaption"])[:12]
            if key in seen_title:
                continue
            seen_title.add(key)
            selected.append(item)
            picked += 1
            if picked >= quota:
                break
        print(f"[pick] 主题「{b_name}」：候选 {len(pool)} → 精选 {picked}", file=sys.stderr)
    return selected


def render_figure_jpeg(cand: dict, out_path: Path) -> tuple[int, int]:
    """连同 PDF 矢量标注文字一起渲染配图区域为紧凑清晰 JPEG（不把图注本身裁进去）"""
    doc = fitz.open(cand["pdfPath"])
    pg = doc[cand["pdfPage"] - 1]
    x0, y0, x1, y1 = cand["rect"]
    cx0, cy0, cx1, cy1 = cand["capRect"]
    # 上左右适度外扩以保留 PDF 矢量标注文字，下边界严格止于图注顶部之上 2pt
    pad_x = 18
    pad_top = 12
    pad_bot = 6
    clip_y1 = min(pg.rect.height, y1 + pad_bot)
    if cy0 > y0 and cy0 - 2 < clip_y1:
        clip_y1 = max(y0 + 40, cy0 - 2)
    clip = fitz.Rect(
        max(0, x0 - pad_x),
        max(0, y0 - pad_top),
        min(pg.rect.width, x1 + pad_x),
        clip_y1,
    )
    pix = pg.get_pixmap(dpi=180, clip=clip, alpha=False)
    doc.close()

    img = Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB")
    max_side = 920
    if max(img.width, img.height) > max_side:
        img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(str(out_path), format="JPEG", quality=84, optimize=True)
    return img.width, img.height


def call_vlm_describe(env: dict, img_path: Path, cand: dict) -> dict:
    """调用 OpenRouter 多模态模型（deepseek/deepseek-v4.1-flash）读取图片并生成结构化语义 JSON"""
    base_url = env.get("AMI_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/")
    api_key = env.get("AMI_API_KEY", "")
    model = env.get("VLM_MODEL") or env.get("AMI_MODEL") or "deepseek/deepseek-v4.1-flash"
    if not api_key:
        raise RuntimeError("缺少 AMI_API_KEY，无法调用多模态视觉模型。")

    b64 = base64.b64encode(img_path.read_bytes()).decode("ascii")
    data_url = f"data:image/jpeg;base64,{b64}"

    prompt = f"""你是医疗教学与临床医患沟通配图编目专家。请观察这张来自医学教材的插图，并结合教材出处信息，输出严格 JSON（不要 markdown 代码块或额外文字）：

教材来源：《{cand['bookMeta'].get('title', '')}》（{cand['bookMeta'].get('edition', '')}）
所在章节：{cand['chapter'] or '正文'}
原书图号与图注：{cand['figNo']} {cand['rawCaption']}

请输出严格 JSON 对象，包含以下字段：
- "patientFriendly": 布尔值。若图片清晰完整、适合医生在诊室向患者展示解释病情/解剖/检查，为 true；若图片明显残缺、极度模糊、仅为纯表格/文字截图、二维码或过于血腥恐怖的术中真实照片，为 false。
- "title": 字符串。简洁准确的中文图题（10-28字，不含图号）。
- "enTitle": 字符串。规范医学英文图题。
- "category": 枚举之一："anatomy"（解剖结构图）|"exam"（体格检查/操作图）|"imaging"（X线/CT/MRI/超声/心电图影像）|"pathology"（病理/发病机制示意图）|"procedure"（手术/治疗原理示意图）。
- "dept": 字符串数组，1-3个最相关临床科室（如 ["泌尿外科","肾内科"]）。
- "visualDescription": 字符串（50-110字）。客观描述画面中呈现的关键解剖结构、病变或检查要点，便于语义检索。
- "patientExplainZh": 字符串（45-90字）。用温暖通俗的中文，写一段医生/译员指着这张图向患者解释时可直接说的话。
- "patientExplainEn": 字符串（1-2句）。对应的通俗英文医患解说词。
- "interpreterTip": 字符串（25-60字）。提醒医疗口译员在面对此图解说时需注意的关键双语术语或通俗转化技巧。
- "keywords": 字符串数组（8-14个）。中英文混合的精准触发关键词（含对应疾病、常见症状、解剖部位、检查名称，供医患对话时自动检索唤起此图）。"""

    payload = {
        "model": model,
        "temperature": 0.2,
        "max_tokens": 1000,
        "reasoning": {"enabled": False},
        "response_format": {"type": "json_object"},
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            }
        ],
    }

    req = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://agent-medical-interpreter.local",
            "X-Title": "AMI Image KB Builder",
        },
        method="POST",
    )

    last_err = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=45) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            content = body["choices"][0]["message"].get("content")
            if not content:
                raise ValueError("empty content (finish_reason=" + str(body["choices"][0].get("finish_reason")) + ")")
            content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip())
            return json.loads(content)
        except Exception as e:
            last_err = e
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"VLM 标注失败: {last_err}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(DEFAULT_SRC), help="人卫教材目录")
    ap.add_argument("--limit", type=int, default=360, help="最多处理张数（默认 360）")
    ap.add_argument("--workers", type=int, default=8, help="并发调用数（默认 8）")
    ap.add_argument("--dry-run", action="store_true", help="只提取图片不调用 VLM")
    args = ap.parse_args()

    env = load_env(ROOT / ".env")
    tb_data = json.loads(TEXTBOOK_KB_PATH.read_text(encoding="utf-8")) if TEXTBOOK_KB_PATH.exists() else {}
    tb_sources = tb_data.get("sources") or {}

    # 断点续传：读取已有 image-kb.json
    existing_by_id = {}
    if OUT_JSON.exists():
        try:
            old = json.loads(OUT_JSON.read_text(encoding="utf-8"))
            for it in old.get("images") or []:
                existing_by_id[it["id"]] = it
        except Exception:
            pass

    candidates = collect_candidates(Path(args.src), tb_sources)[: args.limit]
    print(f"\n[extract] 共精选 {len(candidates)} 张高清配图，开始渲染 JPEG...", file=sys.stderr)

    tasks = []
    for idx, cand in enumerate(candidates, 1):
        fig_slug = re.sub(r"[^0-9a-zA-Z]+", "_", cand["figNo"]).strip("_")
        img_id = f"{cand['srcId']}_p{cand['printPage']:03d}_{fig_slug or idx}"
        img_file = OUT_IMG_DIR / f"{img_id}.jpg"
        w, h = render_figure_jpeg(cand, img_file)
        cand["id"] = img_id
        cand["imgPath"] = img_file
        cand["relUrl"] = f"/kb-images/{img_id}.jpg"
        cand["width"] = w
        cand["height"] = h
        tasks.append(cand)

    if args.dry_run:
        print(f"[dry-run] 已提取 {len(tasks)} 张 JPEG 至 {OUT_IMG_DIR}", file=sys.stderr)
        return

    model_name = env.get("VLM_MODEL") or env.get("AMI_MODEL") or "deepseek/deepseek-v4.1-flash"
    print(f"[vlm] 使用多模态模型 {model_name} 并发（{args.workers}）结构化标注 {len(tasks)} 张配图...", file=sys.stderr)

    results = []
    rejected = 0
    failed = 0

    def process_one(cand):
        if cand["id"] in existing_by_id:
            return ("cached", existing_by_id[cand["id"]], cand)
        vlm = call_vlm_describe(env, cand["imgPath"], cand)
        if not vlm.get("patientFriendly", True):
            return ("rejected", vlm, cand)
        bm = cand["bookMeta"]
        entry = {
            "id": cand["id"],
            "imageUrl": cand["relUrl"],
            "width": cand["width"],
            "height": cand["height"],
            "bucket": cand["bucket"],
            "title": str(vlm.get("title") or cand["rawCaption"]).strip(),
            "enTitle": str(vlm.get("enTitle") or "").strip(),
            "category": str(vlm.get("category") or "anatomy").strip(),
            "dept": vlm.get("dept") if isinstance(vlm.get("dept"), list) and vlm.get("dept") else ["全科"],
            "visualDescription": str(vlm.get("visualDescription") or "").strip(),
            "patientExplainZh": str(vlm.get("patientExplainZh") or "").strip(),
            "patientExplainEn": str(vlm.get("patientExplainEn") or "").strip(),
            "interpreterTip": str(vlm.get("interpreterTip") or "").strip(),
            "keywords": [str(k).strip() for k in (vlm.get("keywords") or []) if str(k).strip()],
            "rawCaption": f"{cand['figNo']} {cand['rawCaption']}",
            "srcId": cand["srcId"],
            "metadata": {
                "type": "book",
                "title": bm.get("title", ""),
                "edition": bm.get("edition", ""),
                "authors": bm.get("authors", []),
                "authorRole": bm.get("authorRole", "主编"),
                "publisher": bm.get("publisher", "人民卫生出版社"),
                "place": bm.get("place", "北京"),
                "year": bm.get("year", 2024),
                "isbn": bm.get("isbn", ""),
                "chapter": cand["chapter"],
                "figureNumber": cand["figNo"],
                "pageStart": cand["printPage"],
                "pageEnd": cand["printPage"],
                "pageRange": str(cand["printPage"]),
                "pdfPage": cand["pdfPage"],
            },
        }
        return ("ok", entry, cand)

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = [ex.submit(process_one, c) for c in tasks]
        for i, fut in enumerate(concurrent.futures.as_completed(futs), 1):
            try:
                status, data, cand = fut.result()
                if status in ("ok", "cached"):
                    results.append(data)
                    print(f"  [{i}/{len(tasks)}] {status:6s} {data['id']} | {data['title']} ({len(data['keywords'])} kws)", file=sys.stderr)
                else:
                    rejected += 1
                    cand["imgPath"].unlink(missing_ok=True)
                    print(f"  [{i}/{len(tasks)}] reject {cand['id']} | {cand['rawCaption'][:30]}", file=sys.stderr)
            except Exception as e:
                failed += 1
                print(f"  [{i}/{len(tasks)}] FAIL: {e}", file=sys.stderr)

    # 保留所有历史已入库且本地图片存在的条目（不丢失已有 79 张，增量扩充零重复消耗）
    result_by_id = {}
    for eid, eitem in existing_by_id.items():
        img_name = Path(eitem.get("imageUrl") or "").name
        if img_name and (OUT_IMG_DIR / img_name).exists():
            result_by_id[eid] = eitem

    for r in results:
        result_by_id[r["id"]] = r
    results = list(result_by_id.values())

    # 清理不在最终结果中的残留图片文件
    keep_files = {Path(r["imageUrl"]).name for r in results}
    if OUT_IMG_DIR.exists():
        for f in OUT_IMG_DIR.glob("*.jpg"):
            if f.name not in keep_files:
                f.unlink(missing_ok=True)

    results.sort(key=lambda x: x["id"])
    cat_counts = {}
    for r in results:
        cat_counts[r["category"]] = cat_counts.get(r["category"], 0) + 1

    payload = {
        "version": "1.0",
        "vlmModel": model_name,
        "stats": {
            "total": len(results),
            "rejected": rejected,
            "failed": failed,
            "byCategory": cat_counts,
        },
        "images": results,
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    total_kb = sum(f.stat().st_size for f in OUT_IMG_DIR.glob("*.jpg")) / 1024 if OUT_IMG_DIR.exists() else 0
    print(f"\n[done] 医学配图知识库已生成：{OUT_JSON}（共 {len(results)} 张有效配图，过滤 {rejected} 张，失败 {failed} 张）")
    print(f"       分类统计：{cat_counts}；图片总大小：{total_kb / 1024:.2f} MB")


if __name__ == "__main__":
    main()
