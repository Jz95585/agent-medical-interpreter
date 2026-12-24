#!/usr/bin/env python3
"""
本机离线语音识别边车服务（Local Offline ASR Sidecar）
- 仅监听 127.0.0.1（默认端口 8791），音频 0 字节离开本机，满足医疗现场伦理合规；
- 基于 sherpa-onnx，支持三套纯 CPU 离线引擎（通过环境变量 ASR_ENGINE 选择，默认 auto 优先 qwen3-asr）：
  1) qwen3-asr   : Qwen3-ASR-0.6B (INT8, ~941MB) —— 52 语种 + 强中英医学词汇 + 原生大小写与标点（推荐）
  2) funasr-nano : Fun-ASR-Nano (INT8, ~963MB)  —— 31 语种/方言 + 动态热词偏置（纯 CPU 备选）
  3) sense-voice : SenseVoiceSmall (INT8, ~226MB) —— 低内存兜底（2核2G 服务器可用）
- 内置离线医学/药物白名单同音纠错后处理（加载 data/glossary.json + data/medical-lexicon.json + data/pinyin-map.json），
  针对 3+ 字专业医学/药物术语与核心 2 字临床词做毫秒级纠偏，不误伤常规对话；
- 直接接收 16kHz 单声道 16-bit WAV（由前端 Web Audio API 录制），零 ffmpeg 依赖；
- 提供 GET /health 与 POST /asr 接口。
"""
import io
import json
import os
import re
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import sherpa_onnx

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "data")
MODELS_DIR = os.path.join(ROOT, "models")
PORT = int(os.environ.get("LOCAL_ASR_PORT") or 8791)
NUM_THREADS = int(os.environ.get("ASR_THREADS") or max(2, min(4, os.cpu_count() or 2)))
ASR_ENGINE_ENV = (os.environ.get("ASR_ENGINE") or "auto").strip().lower()
ASR_HOTWORDS = (os.environ.get("ASR_HOTWORDS") or "").strip()

ENGINE_SPECS = {
    "qwen3-asr": {
        "dir": os.path.join(MODELS_DIR, "qwen3-asr-0.6b-int8"),
        "required": ["conv_frontend.onnx", "encoder.int8.onnx", "decoder.int8.onnx", os.path.join("tokenizer", "vocab.json")],
        "tag": "sherpa-onnx-qwen3-asr-0.6b-int8",
        "label": "Qwen3-ASR-0.6B (INT8)",
    },
    "funasr-nano": {
        "dir": os.path.join(MODELS_DIR, "funasr-nano-int8"),
        "required": ["encoder_adaptor.int8.onnx", "llm.int8.onnx", "embedding.int8.onnx", os.path.join("Qwen3-0.6B", "vocab.json")],
        "tag": "sherpa-onnx-funasr-nano-int8",
        "label": "Fun-ASR-Nano (INT8)",
    },
    "sense-voice": {
        "dir": os.path.join(MODELS_DIR, "sense-voice-int8"),
        "required": ["model.int8.onnx", "tokens.txt"],
        "tag": "sherpa-onnx-sense-voice-int8",
        "label": "SenseVoiceSmall (INT8)",
    },
}

ACTIVE_ENGINE = "qwen3-asr"
ACTIVE_ENGINE_TAG = ENGINE_SPECS["qwen3-asr"]["tag"]
MODEL_DIR = os.environ.get("ASR_MODEL_DIR") or ENGINE_SPECS["qwen3-asr"]["dir"]
# 默认关闭自动改写纠偏（Qwen3-ASR 原生准确度高，避免把日常词误改为医学词）；旧版小模型可设 ASR_AUTO_CORRECT=1 开启
ASR_AUTO_CORRECT = os.environ.get("ASR_AUTO_CORRECT", "0").strip() == "1"

CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]{2,}")
PURE_CJK_RE = re.compile(r"^[\u4e00-\u9fff]+$")

COMMON_PHRASE_PY_BLOCK = {
    "you|mei|you", "bu|zhi|dao", "mei|guan|xi", "zen|me|yang", "shen|me|shi", "yi|ge|yue",
    "liang|ge|yue", "san|ge|yue", "yi|tian|san", "mei|you|shi", "bu|tai|hao", "hen|duo|ren",
    "ke|yi|ma", "dui|bu|qi", "mei|shi|me", "zhe|yang|zi", "na|ge|shi", "yi|xia|zi",
    "duo|chang|shi", "bu|shu|fu", "you|yi|dian", "xiang|wen|yi", "qing|wen|ni",
}

ZH_FUNC_START_CHARS = set("是会的了在就都也很太不没把被给让向对从到与和或但而却再又更最并且请要能可应该得着过吗呢吧啊呀这那我你他她它其某每各些谁哪怎真好大小多少长短")
ZH_FUNC_END_CHARS = set("的了吗呢吧啊呀着过是在有没不也都就很太真会能要请")
COMMON_ZH_WORDS = {
    "通风", "通气", "是真", "失真", "真的", "攻击", "会攻击", "未经", "未进", "围巾",
    "水中", "真就", "真久", "迈向", "火箭", "心急", "新机", "心迹", "树叶", "废言",
    "危言", "批准", "品学", "古者", "设台", "常见", "平常", "非常", "正常", "经常",
    "日常", "小心", "开心", "放心", "关心", "真心", "安心", "耐心", "信心", "决心",
}
ZH_MEDICAL_ANCHOR_CHARS = set("尿痛炎癌瘤疹喘梗栓肿烧咳痰血压糖肝肾肺胃肠胆胰脾脑骨脉镜超药剂针液菌毒病症晕吐泻痒麻痉挛疸厥悸颤瘘疝痔结石膜腺囊瓣腔管")


def _accept_zh_homophone(seg: str, cand: dict | None, dept: str = "") -> bool:
    if not seg or not cand:
        return False
    zh = cand.get("zh") or ""
    if not zh or zh == seg or len(zh) != len(seg):
        return False
    if seg in COMMON_ZH_WORDS:
        return False
    ln = len(seg)
    if seg[0] != zh[0] and seg[0] in ZH_FUNC_START_CHARS:
        return False
    if seg[-1] != zh[-1] and seg[-1] in ZH_FUNC_END_CHARS:
        return False
    shared = 0
    shared_anchor = False
    for a, b in zip(seg, zh):
        if a == b:
            shared += 1
            if a in ZH_MEDICAL_ANCHOR_CHARS:
                shared_anchor = True
    tier = cand.get("tier", 2)
    if ln == 2:
        return tier == 1 and shared >= 1 and shared_anchor
    if ln == 3:
        if shared == 0:
            return False
        if tier == 1 or shared >= 2:
            return True
        dept_hit = bool(dept and any(dept in d or d in dept for d in (cand.get("dept") or [])))
        return dept_hit and cand.get("cat") in {"drug", "disease", "exam", "symptom"}
    return shared >= (1 if tier == 1 else 2)


class MedicalCorrector:
    """零依赖本地离线医学术语同音纠错器（与 Node src/glossary.mjs 共享同一份词库与拼音表）"""

    def __init__(self, data_dir: str):
        self.pinyin_map: dict[str, str] = {}
        self.zh_set: set[str] = set()
        self.phonetic_map: dict[str, list[dict]] = {}
        self.lexicon_size = 0
        self._load(data_dir)

    def _to_py(self, text: str) -> str:
        parts = []
        for ch in text:
            py = self.pinyin_map.get(ch)
            if not py:
                return ""
            parts.append(py)
        return "|".join(parts)

    def _register(self, zh: str, en: str, tier: int, cat: str, dept: list[str], source: str):
        if not zh:
            return
        self.zh_set.add(zh)
        if not PURE_CJK_RE.match(zh):
            return
        min_len = 2 if tier == 1 else 3
        if len(zh) < min_len or len(zh) > 10:
            return
        py = self._to_py(zh)
        if not py or py in COMMON_PHRASE_PY_BLOCK:
            return
        self.phonetic_map.setdefault(py, []).append({
            "zh": zh, "en": en, "tier": tier, "cat": cat, "dept": dept, "source": source,
        })

    def _load(self, data_dir: str):
        py_path = os.path.join(data_dir, "pinyin-map.json")
        if os.path.exists(py_path):
            try:
                with open(py_path, "r", encoding="utf-8") as f:
                    self.pinyin_map = json.load(f)
            except Exception as e:
                print(f"[asr] 警告：加载拼音表失败：{e}", file=sys.stderr)

        seen = set()
        # Tier 1: 手工精编核心术语
        g_path = os.path.join(data_dir, "glossary.json")
        if os.path.exists(g_path):
            try:
                with open(g_path, "r", encoding="utf-8") as f:
                    for it in json.load(f):
                        zh = str(it.get("zh") or "").strip()
                        if not zh or zh in seen:
                            continue
                        seen.add(zh)
                        self._register(zh, it.get("en", ""), 1, it.get("category", "term"), it.get("dept") or [], it.get("source", "临床精编术语库"))
                        for al in it.get("aliases") or []:
                            if PURE_CJK_RE.match(str(al)):
                                self.zh_set.add(str(al))
            except Exception as e:
                print(f"[asr] 警告：加载 glossary.json 失败：{e}", file=sys.stderr)

        # Tier 2: 16,900+ 条人卫教材 + WHO ICD-11 权威词库
        l_path = os.path.join(data_dir, "medical-lexicon.json")
        if os.path.exists(l_path):
            try:
                with open(l_path, "r", encoding="utf-8") as f:
                    payload = json.load(f)
                sources = payload.get("sources") or {}
                for it in payload.get("terms") or []:
                    zh = str(it.get("zh") or "").strip()
                    if not zh or zh in seen:
                        continue
                    seen.add(zh)
                    sm = sources.get(it.get("src") or "") or {}
                    src_label = f"《{sm.get('bookTitle')}》" if sm.get("type") == "book" else (f"WHO ICD-11 · {it.get('code')}" if it.get("code") else "WHO ICD-11")
                    self._register(zh, it.get("en", ""), 2, it.get("cat", "term"), it.get("dept") or [], src_label)
            except Exception as e:
                print(f"[asr] 警告：加载 medical-lexicon.json 失败：{e}", file=sys.stderr)

        cat_rank = {"drug": 4, "exam": 3, "symptom": 3, "disease": 2, "procedure": 2, "anatomy": 1, "term": 1}
        for cands in self.phonetic_map.values():
            cands.sort(key=lambda x: (x["tier"], -cat_rank.get(x["cat"], 0), len(x["zh"])))
        self.lexicon_size = len(seen)
        print(f"[asr] 离线医学词库已加载：{self.lexicon_size} 条术语，{len(self.phonetic_map)} 条同音索引，{len(self.pinyin_map)} 汉字拼音。", flush=True)

    def _pick(self, cands: list[dict], dept: str):
        if not cands:
            return None
        if not dept or len(cands) == 1:
            return cands[0]
        for c in cands:
            if c["tier"] == 1:
                return c
        for c in cands:
            if any(dept in d or d in dept for d in c["dept"]):
                return c
        return cands[0]

    def correct(self, text: str, dept: str = "") -> tuple[str, list[dict]]:
        if not text or not self.phonetic_map:
            return text, []
        corrections = []

        def repl(m):
            run = m.group(0)
            out = []
            i = 0
            n = len(run)
            while i < n:
                exact_len = 0
                for ln in range(min(12, n - i), 1, -1):
                    if run[i:i + ln] in self.zh_set:
                        exact_len = ln
                        break
                if exact_len > 0:
                    out.append(run[i:i + exact_len])
                    i += exact_len
                    continue

                matched = None
                match_len = 0
                for ln in range(min(10, n - i), 1, -1):
                    seg = run[i:i + ln]
                    py = self._to_py(seg)
                    if not py:
                        continue
                    cands = self.phonetic_map.get(py)
                    if not cands:
                        continue
                    cand = self._pick(cands, dept)
                    if _accept_zh_homophone(seg, cand, dept):
                        matched = cand
                        match_len = ln
                        break
                if matched:
                    seg = run[i:i + match_len]
                    out.append(matched["zh"])
                    corrections.append({
                        "from": seg,
                        "to": matched["zh"],
                        "en": matched["en"],
                        "source": matched["source"],
                    })
                    i += match_len
                else:
                    out.append(run[i])
                    i += 1
            return "".join(out)

        fixed = CJK_RUN_RE.sub(repl, text)
        return fixed, corrections


def is_engine_ready(engine_name: str, model_dir: str = "") -> bool:
    spec = ENGINE_SPECS.get(engine_name)
    if not spec:
        return False
    d = model_dir or spec["dir"]
    return all(os.path.exists(os.path.join(d, rel)) for rel in spec["required"])


def resolve_engine(requested: str = "") -> tuple[str, str]:
    raw = (requested or ASR_ENGINE_ENV or "auto").strip().lower()
    aliases = {
        "qwen3": "qwen3-asr",
        "qwen3-asr-0.6b": "qwen3-asr",
        "funasr": "funasr-nano",
        "sensevoice": "sense-voice",
    }
    eng = aliases.get(raw, raw)
    custom_dir = (os.environ.get("ASR_MODEL_DIR") or "").strip()
    if eng == "auto":
        if custom_dir:
            for cand in ("qwen3-asr", "funasr-nano", "sense-voice"):
                if is_engine_ready(cand, custom_dir):
                    return cand, custom_dir
        for cand in ("qwen3-asr", "funasr-nano", "sense-voice"):
            if is_engine_ready(cand):
                return cand, ENGINE_SPECS[cand]["dir"]
        return "qwen3-asr", custom_dir or ENGINE_SPECS["qwen3-asr"]["dir"]
    if eng not in ENGINE_SPECS:
        print(f"[error] 不支持的 ASR_ENGINE：{raw}（可选：auto, qwen3-asr, funasr-nano, sense-voice）", file=sys.stderr)
        sys.exit(1)
    return eng, custom_dir or ENGINE_SPECS[eng]["dir"]


def load_recognizer():
    global ACTIVE_ENGINE, ACTIVE_ENGINE_TAG, MODEL_DIR
    eng, mdir = resolve_engine()
    spec = ENGINE_SPECS[eng]
    ACTIVE_ENGINE = eng
    ACTIVE_ENGINE_TAG = spec["tag"]
    MODEL_DIR = mdir

    if not is_engine_ready(eng, mdir):
        print(f"[error] 未找到离线 ASR 模型文件（engine={eng}）：{mdir}", file=sys.stderr)
        print(f"请先运行：python scripts/download-asr-model.py --engine {eng}", file=sys.stderr)
        sys.exit(1)

    print(f"[asr] 正在加载离线 {spec['label']} 模型（threads={NUM_THREADS}）：{mdir}", flush=True)
    if eng == "qwen3-asr":
        if not hasattr(sherpa_onnx.OfflineRecognizer, "from_qwen3_asr"):
            print("[error] 当前 sherpa-onnx 版本不支持 Qwen3-ASR，请升级：pip install -U sherpa-onnx", file=sys.stderr)
            sys.exit(1)
        rec = sherpa_onnx.OfflineRecognizer.from_qwen3_asr(
            conv_frontend=os.path.join(mdir, "conv_frontend.onnx"),
            encoder=os.path.join(mdir, "encoder.int8.onnx"),
            decoder=os.path.join(mdir, "decoder.int8.onnx"),
            tokenizer=os.path.join(mdir, "tokenizer"),
            num_threads=NUM_THREADS,
            provider="cpu",
            max_new_tokens=int(os.environ.get("ASR_MAX_NEW_TOKENS") or 96),
            hotwords=ASR_HOTWORDS,
            debug=False,
        )
    elif eng == "funasr-nano":
        if not hasattr(sherpa_onnx.OfflineRecognizer, "from_funasr_nano"):
            print("[error] 当前 sherpa-onnx 版本不支持 Fun-ASR-Nano，请升级：pip install -U sherpa-onnx", file=sys.stderr)
            sys.exit(1)
        rec = sherpa_onnx.OfflineRecognizer.from_funasr_nano(
            encoder_adaptor=os.path.join(mdir, "encoder_adaptor.int8.onnx"),
            llm=os.path.join(mdir, "llm.int8.onnx"),
            embedding=os.path.join(mdir, "embedding.int8.onnx"),
            tokenizer=os.path.join(mdir, "Qwen3-0.6B"),
            num_threads=NUM_THREADS,
            provider="cpu",
            max_new_tokens=int(os.environ.get("ASR_MAX_NEW_TOKENS") or 128),
            hotwords=ASR_HOTWORDS,
            itn=True,
            debug=False,
        )
    else:
        rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=os.path.join(mdir, "model.int8.onnx"),
            tokens=os.path.join(mdir, "tokens.txt"),
            num_threads=NUM_THREADS,
            use_itn=True,
            debug=False,
        )
    print(f"[asr] 模型加载完成（{ACTIVE_ENGINE_TAG}），就绪。", flush=True)
    return rec


def decode_wav_bytes(data: bytes):
    """解码标准 WAV（支持 16-bit PCM，自动转单声道 float32）"""
    with wave.open(io.BytesIO(data), "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if sw != 2:
        raise ValueError(f"仅支持 16-bit PCM WAV（收到 sampwidth={sw}）")
    samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        samples = samples.reshape(-1, nch).mean(axis=1)
    return samples, sr


# SenseVoice 输出可能带情感/语种元标签（如 <|zh|><|NEUTRAL|><|Speech|>），清洗为纯文本
TAG_RE = re.compile(r"<\|[^|]+\|>")
LATIN_LETTER_RE = re.compile(r"[A-Za-z]")
LATIN_WORD_RE = re.compile(r"\b[A-Za-z][A-Za-z0-9'-]*\b")
KEEP_ACRONYMS = {
    "CT", "MRI", "MRA", "MRV", "ECG", "EKG", "EEG", "EMG", "CBC", "CMP", "BMP", "LFT", "RFT",
    "ICU", "NICU", "ER", "ED", "BP", "HR", "RR", "SPO2", "HIV", "AIDS", "HPV", "HBV", "HCV",
    "TB", "COPD", "GERD", "PCOS", "IBS", "IBD", "CKD", "AKI", "CHF", "AFIB", "DVT", "PE",
    "UTI", "DNA", "RNA", "PCR", "ELISA", "AST", "ALT", "ALP", "BUN", "EGFR", "TSH", "FT3", "FT4",
    "LDL", "HDL", "CRP", "ESR", "INR", "PT", "APTT", "PET", "SPECT", "US", "IV", "IM", "PO",
    "NSAID", "NSAIDS", "PPI", "ACEI", "ARB", "SABA", "LABA", "DM", "T1DM", "T2DM", "OA", "RA",
    "ESWL", "CPR", "WHO", "ICD", "BMI", "GI", "ENT", "OB", "GYN", "OTC", "PRN", "BID", "TID", "QD",
    "MG", "ML", "MMHG", "MMOL",
}


def normalize_english_case(text: str) -> str:
    """将 SenseVoice 默认全大写英文输出转为自然小写，同时保留 CT/MRI/ECG 等常用医学缩写"""
    if not text:
        return text
    letters = LATIN_LETTER_RE.findall(text)
    if len(letters) < 2:
        return text
    upper_cnt = sum(1 for ch in letters if "A" <= ch <= "Z")
    if upper_cnt / len(letters) < 0.65:
        return text

    def _repl(m):
        tok = m.group(0)
        up = tok.upper()
        if up in KEEP_ACRONYMS:
            return up
        if up == "HBA1C":
            return "HbA1c"
        return tok.lower()

    return LATIN_WORD_RE.sub(_repl, text)


def clean_text(raw: str) -> str:
    s = raw or ""
    # Qwen3-ASR 偶发输出语种前缀与 <asr_text> 分隔符，截断仅保留转写正文
    if "<asr_text>" in s:
        s = s.split("<asr_text>")[-1]
    s = TAG_RE.sub("", s).strip()
    return normalize_english_case(s)


RECOGNIZER = None
CORRECTOR = None
KOKORO_DIR = os.environ.get("TTS_MODEL_DIR") or os.path.join(MODELS_DIR, "kokoro-int8-multi-lang-v1_0")
KOKORO_ENGINES: dict[str, object] = {}
KOKORO_LOCK = threading.Lock()


def is_kokoro_ready() -> bool:
    req = ["model.int8.onnx", "voices.bin", "tokens.txt", "lexicon-us-en.txt", "lexicon-gb-en.txt", "lexicon-zh.txt"]
    return all(os.path.exists(os.path.join(KOKORO_DIR, f)) for f in req) and os.path.isdir(os.path.join(KOKORO_DIR, "espeak-ng-data"))


def get_kokoro_engine(lang_key: str):
    key = "en-gb" if lang_key == "en-gb" else "en-us"
    if key in KOKORO_ENGINES:
        return KOKORO_ENGINES[key]
    with KOKORO_LOCK:
        if key in KOKORO_ENGINES:
            return KOKORO_ENGINES[key]
        if not is_kokoro_ready():
            return None
        lex = (
            f"{KOKORO_DIR}/lexicon-gb-en.txt,{KOKORO_DIR}/lexicon-us-en.txt,{KOKORO_DIR}/lexicon-zh.txt"
            if key == "en-gb"
            else f"{KOKORO_DIR}/lexicon-us-en.txt,{KOKORO_DIR}/lexicon-gb-en.txt,{KOKORO_DIR}/lexicon-zh.txt"
        )
        cfg = sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                    model=os.path.join(KOKORO_DIR, "model.int8.onnx"),
                    voices=os.path.join(KOKORO_DIR, "voices.bin"),
                    tokens=os.path.join(KOKORO_DIR, "tokens.txt"),
                    data_dir=os.path.join(KOKORO_DIR, "espeak-ng-data"),
                    dict_dir=os.path.join(KOKORO_DIR, "dict"),
                    lexicon=lex,
                    lang=key,
                ),
                num_threads=NUM_THREADS,
                provider="cpu",
            ),
            rule_fsts=f"{KOKORO_DIR}/phone-zh.fst,{KOKORO_DIR}/date-zh.fst,{KOKORO_DIR}/number-zh.fst",
            max_num_sentences=1,
        )
        print(f"[tts] 正在按需加载本地离线 Kokoro-82M 模型（{key}）…", flush=True)
        eng = sherpa_onnx.OfflineTts(cfg)
        KOKORO_ENGINES[key] = eng
        print(f"[tts] Kokoro-82M（{key}）就绪，speakers={eng.num_speakers}", flush=True)
        return eng


def encode_wav_pcm16(samples, sr: int) -> bytes:
    arr = np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0)
    pcm = (arr * 32767.0).astype(np.int16).tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sr))
        wf.writeframes(pcm)
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write(f"[local-asr] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            return self._send_json({
                "ok": True,
                "engine": ACTIVE_ENGINE_TAG,
                "engineName": ACTIVE_ENGINE,
                "modelDir": MODEL_DIR,
                "ttsReady": is_kokoro_ready(),
                "lexiconSize": CORRECTOR.lexicon_size if CORRECTOR else 0,
                "pinyinSize": len(CORRECTOR.pinyin_map) if CORRECTOR else 0,
            })
        return self._send_json({"error": "Not found"}, 404)

    def _handle_tts(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 256 * 1024:
            return self._send_json({"error": "请求体无效"}, 400)
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            return self._send_json({"error": "JSON 解析失败"}, 400)
        text = str(body.get("text") or "").strip()
        if not text:
            return self._send_json({"error": "朗读内容为空"}, 400)
        sid = int(body.get("sid") or 0)
        lang_key = str(body.get("lang") or "en-us").strip().lower()
        speed = float(body.get("speed") or 1.0)
        speed = max(0.6, min(1.5, speed))
        tts = get_kokoro_engine(lang_key)
        if tts is None:
            return self._send_json({"error": "本机 Kokoro TTS 模型尚未下载"}, 503)
        try:
            with KOKORO_LOCK:
                aud = tts.generate(text[:1000], sid=sid, speed=speed)
            if not aud.samples:
                return self._send_json({"error": "Kokoro 合成返回空音频"}, 500)
            wav_bytes = encode_wav_pcm16(aud.samples, aud.sample_rate)
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(wav_bytes)))
            self.end_headers()
            self.wfile.write(wav_bytes)
        except Exception as e:
            return self._send_json({"error": f"本地神经语音合成失败：{e}"}, 500)

    def do_POST(self):
        path_only = self.path.split("?")[0]
        if path_only == "/tts":
            return self._handle_tts()
        if path_only != "/asr":
            return self._send_json({"error": "Not found"}, 404)
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 44 or length > 10 * 1024 * 1024:
            return self._send_json({"error": "音频数据为空或超过 10MB 上限"}, 400)
        raw = self.rfile.read(length)
        dept = ""
        try:
            from urllib.parse import unquote
            dept = unquote(self.headers.get("X-Copilot-Dept") or "").strip()
        except Exception:
            dept = ""
        try:
            samples, sr = decode_wav_bytes(raw)
            if len(samples) < sr * 0.15:
                return self._send_json({"text": "", "rawText": "", "corrections": [], "duration": round(len(samples) / sr, 2)})
            stream = RECOGNIZER.create_stream()
            stream.accept_waveform(sr, samples)
            RECOGNIZER.decode_stream(stream)
            raw_text = clean_text(stream.result.text)
            if ASR_AUTO_CORRECT and CORRECTOR:
                text, corrections = CORRECTOR.correct(raw_text, dept)
            else:
                text, corrections = raw_text, []
            return self._send_json({
                "text": text,
                "rawText": raw_text,
                "corrections": corrections,
                "duration": round(len(samples) / sr, 2),
                "engine": ACTIVE_ENGINE_TAG,
            })
        except Exception as e:
            return self._send_json({"error": f"本地语音识别失败：{e}"}, 500)


def main():
    global RECOGNIZER, CORRECTOR
    CORRECTOR = MedicalCorrector(DATA_DIR)
    RECOGNIZER = load_recognizer()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[asr] 本机离线语音服务已启动：http://127.0.0.1:{PORT}/asr （仅限本机访问）", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
