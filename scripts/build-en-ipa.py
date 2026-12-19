#!/usr/bin/env python3
"""
从本机 Kokoro 英文发音词典（lexicon-us-en.txt / lexicon-gb-en.txt）提取医学术语库所需的标准 IPA 音标映射表
输出：project_new/data/en-ipa-map.json（仅保留词库中实际出现的英文词，体积紧凑、运行期纯离线零依赖）
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
KOKORO_DIR = ROOT / "models" / "kokoro-int8-multi-lang-v1_0"
OUT_PATH = DATA_DIR / "en-ipa-map.json"

# Misaki (Kokoro) 简写音标 → 标准可读国际音标 (IPA)
MISAKI_TO_IPA = {
    "A": "eɪ",
    "I": "aɪ",
    "O": "oʊ",
    "W": "aʊ",
    "Y": "ɔɪ",
    "Q": "əʊ",
    "T": "t",
    "ɾ": "t",
    "ᵊ": "ə",
    "ᵻ": "ɪ",
    "ɹ": "r",
    "ʤ": "dʒ",
    "ʧ": "tʃ",
    "ʥ": "dʒ",
    "ʨ": "tʃ",
    "ɡ": "ɡ",
}


def misaki_to_ipa(raw_phones: str) -> str:
    tokens = raw_phones.strip().split()
    out = []
    for tok in tokens:
        out.append("".join(MISAKI_TO_IPA.get(ch, ch) for ch in tok))
    s = "".join(out)
    # 整理重音符位置前的细微杂字符
    s = re.sub(r"\s+", "", s)
    return s


def main():
    lex_map: dict[str, str] = {}
    for fn in ("lexicon-us-en.txt", "lexicon-gb-en.txt"):
        fp = KOKORO_DIR / fn
        if not fp.exists():
            continue
        with fp.open("r", encoding="utf-8") as f:
            for line in f:
                parts = line.strip().split(None, 1)
                if len(parts) != 2:
                    continue
                w = parts[0].lower()
                if w not in lex_map and re.match(r"^[a-z][a-z'-]*$", w):
                    ipa = misaki_to_ipa(parts[1])
                    if ipa:
                        lex_map[w] = ipa

    # 收集词库（Tier 1 + Tier 2）中出现的全部英文单词
    needed_words: set[str] = set()
    g_path = DATA_DIR / "glossary.json"
    if g_path.exists():
        for it in json.loads(g_path.read_text(encoding="utf-8")):
            for w in re.findall(r"[a-z]+", str(it.get("en") or "").lower()):
                needed_words.add(w)
            for al in it.get("aliases") or []:
                for w in re.findall(r"[a-z]+", str(al).lower()):
                    needed_words.add(w)

    l_path = DATA_DIR / "medical-lexicon.json"
    if l_path.exists():
        for it in json.loads(l_path.read_text(encoding="utf-8")).get("terms") or []:
            for w in re.findall(r"[a-z]+", str(it.get("en") or "").lower()):
                needed_words.add(w)

    out = {w: lex_map[w] for w in sorted(needed_words) if w in lex_map}
    # 补充少量高频医学词典缺失的高频药名/检查词标准 IPA
    extras = {
        "metformin": "mɛtˈfɔːrmɪn",
        "amlodipine": "æmˈloʊdɪpiːn",
        "omeprazole": "oʊˈmɛprəzoʊl",
        "atorvastatin": "əˌtɔːrvəˈstætɪn",
        "ceftriaxone": "ˌsɛftraɪˈæksoʊn",
        "azithromycin": "əˌzɪθroʊˈmaɪsɪn",
        "hydronephrosis": "ˌhaɪdroʊnəˈfroʊsɪs",
        "ureterolithiasis": "jʊˌriːtəroʊlɪˈθaɪəsɪs",
        "nephrolithiasis": "ˌnɛfroʊlɪˈθaɪəsɪs",
        "gastroesophageal": "ˌɡæstroʊɪˌsɒfəˈdʒiːəl",
        "cholecystitis": "ˌkoʊlɪsɪsˈtaɪtɪs",
        "osteoarthritis": "ˌɒstioʊɑːrˈθraɪtɪs",
        "proteinuria": "ˌproʊtiːnˈjʊəriə",
        "hematuria": "ˌhiːməˈtjʊəriə",
        "creatinine": "kriˈætɪniːn",
        "cephalosporins": "ˌsɛfəloʊˈspɔːrɪnz",
        "cephalosporin": "ˌsɛfəloʊˈspɔːrɪn",
        "diclofenac": "daɪˈkloʊfənæk",
        "nitroglycerin": "ˌnaɪtroʊˈɡlɪsərɪn",
        "salbutamol": "sælˈbjuːtəmɒl",
        "albuterol": "ælˈbjuːtərɒl",
        "paracetamol": "ˌpærəˈsiːtəmɒl",
        "acetaminophen": "əˌsiːtəˈmɪnəfən",
        "eswl": "ˌiː ɛs ˈdʌbəljuː ɛl",
        "hba1c": "ˌeɪtʃ biː eɪ wʌn ˈsiː",
    }
    for k, v in extras.items():
        if k in needed_words or k not in out:
            out[k] = v

    OUT_PATH.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[done] 医学英文 IPA 音标表已生成：{OUT_PATH}")
    print(f"       词库英文去重词数：{len(needed_words)}，已覆盖 IPA：{len(out)} ({len(out) * 100 / max(1, len(needed_words)):.1f}%)，体积：{OUT_PATH.stat().st_size / 1024:.1f} KB")


if __name__ == "__main__":
    main()
