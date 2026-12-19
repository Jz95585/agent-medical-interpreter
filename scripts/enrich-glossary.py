#!/usr/bin/env python3
"""
批量拓展医学术语通俗化解释与多维度临床解读（一次性离线构建，运行期 0 延迟、零隐私外泄）
为以下高频临床术语补全：
  - phonetic      : 英文标准 IPA 音标
  - plainZh       : 中文通俗解释（患者听得懂）
  - plainEn       : 英文通俗解释（1 句简明英文）
  - proNote       : 简洁专业释义
  - causes        : 起病原因 / 常见诱因（药物/检查则说明主要适应证或检查目的）
  - complications : 常见并发症 / 风险警示（药物/检查则说明常见不良反应或注意事项）
  - relatedTerms  : 3–5 个同类关联术语（中文标准名数组，前端点击可直接跳转查看）
  - doctorTip     : 医生视角英文问诊/告知参考句

覆盖范围：
  1) 全部 100 条 Tier 1 精编高频临床词条（data/glossary.json）
  2) 从 data/medical-lexicon.json 按科室均衡精选的 400 条高频门诊常见疾病、症状、检查、药物、手术与中医词条
总计 ~500 条核心临床术语离线毫秒级直出完整维度；结果存入 data/glossary-rich.json（支持断点续传）。
"""
import argparse
import concurrent.futures
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
GLOSSARY_PATH = DATA_DIR / "glossary.json"
LEXICON_PATH = DATA_DIR / "medical-lexicon.json"
OUT_PATH = DATA_DIR / "glossary-rich.json"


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


def select_target_terms(extra_limit: int = 400) -> list[dict]:
    """选取 100 条 Tier 1 + 按分类/科室均衡挑选的 400 条高频 Tier 2 临床术语"""
    targets = []
    seen = set()

    # 1. 全部 Tier 1 词条
    for it in json.loads(GLOSSARY_PATH.read_text(encoding="utf-8")):
        zh = str(it.get("zh") or "").strip()
        if not zh or zh in seen:
            continue
        seen.add(zh)
        targets.append({
            "zh": zh,
            "en": str(it.get("en") or "").strip(),
            "cat": it.get("category") or "term",
            "dept": it.get("dept") or ["全科"],
            "tier": 1,
            "existingPlainZh": it.get("plainZh") or "",
            "existingPlainEn": it.get("plainEn") or "",
            "existingProNote": it.get("proNote") or "",
            "existingDoctorTip": it.get("doctorTip") or "",
        })

    # 2. 从 Tier 2 挑选门诊最高频、简明易遇的临床词条（优先人卫核心临床教材、2-6字短词、均衡覆盖各分类）
    lex = json.loads(LEXICON_PATH.read_text(encoding="utf-8"))
    terms = lex.get("terms") or []
    # 临床优先级打分
    CORE_SRC_BONUS = {
        "pmph_21": 10, "pmph_22": 9, "pmph_16": 9, "pmph_19": 9, "pmph_23": 8,
        "pmph_24": 8, "pmph_25": 8, "pmph_28": 7, "pmph_29": 7, "pmph_30": 7,
        "pmph_31": 7, "pmph_26": 7, "pmph_50": 8, "pmph_20": 7, "pmph_49": 6,
    }
    CAT_QUOTA = {
        "disease": 150,
        "drug": 90,
        "symptom": 55,
        "exam": 55,
        "procedure": 30,
        "anatomy": 20,
    }
    pools: dict[str, list[tuple[float, dict]]] = {k: [] for k in CAT_QUOTA}
    for it in terms:
        zh = str(it.get("zh") or "").strip()
        en = str(it.get("en") or "").strip()
        cat = it.get("cat") or "term"
        if not zh or not en or zh in seen or cat not in CAT_QUOTA:
            continue
        if not re.match(r"^[\u4e00-\u9fff]{2,7}$", zh):
            continue
        if len(en) < 3 or len(en) > 48:
            continue
        # 剔除过于冷门的修饰/未特指/复合分类词
        if re.search(r"未特指|其他|综合征伴|伴其他|型别|分期|待查|疑似", zh):
            continue
        score = CORE_SRC_BONUS.get(it.get("src") or "", 2)
        if it.get("code"):
            score += 3
        if 2 <= len(zh) <= 5:
            score += 3
        if " " not in en:
            score += 2
        pools[cat].append((score, it))

    picked_extra = 0
    for cat, quota in CAT_QUOTA.items():
        pool = sorted(pools[cat], key=lambda x: (-x[0], len(x[1]["zh"])))
        # 科室轮转避免某个大科室独占
        dept_cnt: dict[str, int] = {}
        got = 0
        for _, it in pool:
            if picked_extra >= extra_limit or got >= quota:
                break
            zh = it["zh"]
            if zh in seen:
                continue
            d0 = (it.get("dept") or ["全科"])[0]
            if dept_cnt.get(d0, 0) >= max(12, quota // 4):
                continue
            dept_cnt[d0] = dept_cnt.get(d0, 0) + 1
            seen.add(zh)
            targets.append({
                "zh": zh,
                "en": it["en"],
                "cat": cat,
                "dept": it.get("dept") or ["全科"],
                "tier": 2,
            })
            got += 1
            picked_extra += 1

    return targets


def enrich_batch(env: dict, batch: list[dict]) -> dict[str, dict]:
    base_url = env.get("AMI_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/")
    api_key = env.get("AMI_API_KEY", "")
    model = env.get("AMI_MODEL") or "deepseek/deepseek-v4.1-flash"
    if not api_key:
        raise RuntimeError("缺少 AMI_API_KEY")

    brief_items = [
        {"zh": b["zh"], "en": b["en"], "cat": b["cat"], "dept": (b.get("dept") or [])[:2]}
        for b in batch
    ]
    prompt = f"""你是资深临床医学专家与医疗口译术语编审。请为以下 {len(brief_items)} 个医学术语生成面向医患沟通与医疗口译员的简明多维解释，严格输出 JSON 对象（键名为原中文词 zh，不要 markdown 代码块）：

术语清单：
{json.dumps(brief_items, ensure_ascii=False)}

每个词条对应的值必须为 JSON 对象，包含以下字段（语言精炼、医学准确、不编造罕见偏门说法）：
- "phonetic": 字符串，英文术语标准国际音标 IPA，带斜杠如 "/ˌhiːməˈtjʊəriə/"（尽量标出核心主词重音）。
- "plainZh": 字符串（15-42字），用通俗易懂的大白话向患者解释这是什么。
- "plainEn": 字符串（8-22词），简明通俗英文解释，便于译员或医生向英语患者解释。
- "proNote": 字符串（20-55字），简洁严谨的临床专业释义。
- "causes": 字符串（15-50字），起病原因或常见诱因（若是药物则写主要适应证/用途；若是检查/操作则写检查目的/适用情况；若是解剖部位则写主要生理功能）。
- "complications": 字符串（15-50字），常见并发症或高风险警示（若是药物则写常见不良反应与禁忌提醒；若是检查/操作则写常见风险与术前注意事项；若是解剖部位则写该部位常见高发疾病）。
- "relatedTerms": 字符串数组（3-5个），临床高度相关的同类关联术语（仅写简明中文标准术语名，如 ["肾结石","输尿管结石","血尿"]）。
- "doctorTip": 字符串（1句实用中英双语提示，如 "问诊常用：Have you noticed any blood in your urine?"）。"""

    payload = {
        "model": model,
        "temperature": 0.2,
        "max_tokens": 4200,
        "reasoning": {"enabled": False},
        "response_format": {"type": "json_object"},
        "messages": [{"role": "user", "content": prompt}],
    }
    req = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://agent-medical-interpreter.local",
            "X-Title": "AMI Glossary Enricher",
        },
        method="POST",
    )

    last_err = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            content = body["choices"][0]["message"].get("content") or ""
            content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip())
            parsed = json.loads(content)
            if isinstance(parsed, dict):
                return parsed
        except Exception as e:
            last_err = e
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"批次增强失败: {last_err}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--extra", type=int, default=400, help="除 100 条 Tier 1 外额外扩充的 Tier 2 高频词条数")
    ap.add_argument("--batch-size", type=int, default=16, help="每批并发词条数")
    ap.add_argument("--workers", type=int, default=8, help="并发请求数")
    args = ap.parse_args()

    env = load_env(ROOT / ".env")
    existing: dict[str, dict] = {}
    if OUT_PATH.exists():
        try:
            existing = json.loads(OUT_PATH.read_text(encoding="utf-8"))
        except Exception:
            existing = {}

    targets = select_target_terms(args.extra)
    todo = [t for t in targets if t["zh"] not in existing or not existing[t["zh"]].get("causes")]
    print(f"[enrich] 目标核心临床词条 {len(targets)} 条，已有缓存 {len(targets) - len(todo)} 条，待生成 {len(todo)} 条。", file=sys.stderr)

    if todo:
        batches = [todo[i : i + args.batch_size] for i in range(0, len(todo), args.batch_size)]
        done_cnt = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = {ex.submit(enrich_batch, env, b): (idx, b) for idx, b in enumerate(batches, 1)}
            for fut in concurrent.futures.as_completed(futs):
                idx, b = futs[fut]
                try:
                    res = fut.result()
                    added = 0
                    for item in b:
                        zh = item["zh"]
                        rec = res.get(zh)
                        if not isinstance(rec, dict):
                            continue
                        rel = rec.get("relatedTerms")
                        if not isinstance(rel, list):
                            rel = []
                        existing[zh] = {
                            "phonetic": str(rec.get("phonetic") or "").strip(),
                            "plainZh": str(rec.get("plainZh") or item.get("existingPlainZh") or "").strip(),
                            "plainEn": str(rec.get("plainEn") or item.get("existingPlainEn") or "").strip(),
                            "proNote": str(rec.get("proNote") or item.get("existingProNote") or "").strip(),
                            "causes": str(rec.get("causes") or "").strip(),
                            "complications": str(rec.get("complications") or "").strip(),
                            "relatedTerms": [str(x).strip() for x in rel if str(x).strip() and str(x).strip() != zh][:5],
                            "doctorTip": str(rec.get("doctorTip") or item.get("existingDoctorTip") or "").strip(),
                        }
                        added += 1
                    done_cnt += 1
                    print(f"  [{done_cnt}/{len(batches)}] 批次 #{idx} 完成：+{added}/{len(b)} 条", file=sys.stderr, flush=True)
                    # 边跑边落盘，支持中断续传
                    OUT_PATH.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
                except Exception as e:
                    print(f"  [warn] 批次 #{idx} 失败：{e}", file=sys.stderr, flush=True)

    OUT_PATH.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[done] 术语通俗与多维扩展库已保存：{OUT_PATH}（共 {len(existing)} 条完整多维词条，{OUT_PATH.stat().st_size / 1024:.1f} KB）")


if __name__ == "__main__":
    main()
