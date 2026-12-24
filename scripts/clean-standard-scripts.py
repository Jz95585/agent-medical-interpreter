#!/usr/bin/env python3
"""
清洗标准剧本库（src/sample-scripts.json）：
1. 剧本研练模式仅保留正样本，移除全部负样本；
2. 清理标题与主题中的「（正样本）」「【正样本】」「（附讲解）」字样；
3. 移除正样本中附带的显性讲解文本（案例运用提示、模拟教学/教学建议、案例反思、
   幕间教学原则说明、剧本撰写反思总结、任务分工表、致谢、参考文献与附录检查单），
   将其中有价值的教学讲解与反思结构化沉淀至后台知识库 data/script-notes-kb.json，
   供 AI 答疑（/api/ask）等后台模块按需检索调用。
"""
import json
import os
import re
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_PATH = os.path.join(ROOT, "src", "sample-scripts.json")
NOTES_KB_PATH = os.path.join(ROOT, "data", "script-notes-kb.json")

TITLE_TAG_RE = re.compile(r"[（(\[【]\s*(?:正样本|负样本|附讲解)\s*[）)\]】]")
TAIL_SECTION_RE = re.compile(
    r"^(?:参考文献(?:及网站)?[:：]?|参考资料[:：]?|致谢[:：]?|附录[:：]?|剧本撰写反思总结[:：]?|模拟教学|课程介绍|教学建议|案例拓展|6\.\s*案例反思)$"
)
INLINE_COMMENTARY_RE = re.compile(
    r"此处删除了负样本|根据美国多家医疗口译员协会规定|在我们的教学中，应采取以下核心原则"
)

# 脾阳虚等正样本「案例运用提示」小标题识别（用于切分为细粒度知识条）
NOTE_HEADINGS = {
    "国际医疗与普通医疗的不同之处",
    "接待与报到",
    "身份确认",
    "医疗口译的人称",
    "与患者建立信任关系",
    "中医术语标准",
    "跨文化协调介入时机",
    "脾阳虚证",
    "理中汤",
    "感激与回馈",
    "祝福患者",
    "模拟教学",
    "课程介绍",
    "教学建议",
    "案例拓展",
    "6. 案例反思",
    "6.1 译员话轮控制",
    "6.2 外籍标准化病人",
    "剧本撰写反思总结：",
    "剧本撰写反思总结",
    "参考文献",
    "参考文献及网站：",
    "参考资料：",
}


def clean_title(s: str) -> str:
    s = TITLE_TAG_RE.sub("", str(s or "")).strip()
    return re.sub(r"\s{2,}", " ", s)


def extract_keywords(title: str, content: str, dept: str, script_title: str) -> list[str]:
    kws = []
    for raw in [title, dept, script_title]:
        if raw:
            kws.append(raw.strip())
    # 提取核心医学/口译概念词
    domain_terms = [
        "第一人称", "口译员", "医疗口译", "跨文化", "身份确认", "国际医疗", "直付",
        "患者权益", "职业伦理", "同理心", "信任关系", "话轮控制", "标准化病人",
        "肢体接触", "祝福患者", "礼貌拒绝", "礼物", "中医", "脾阳虚", "理中汤",
        "君臣佐使", "叙事医学", "叙事医疗", "替代性创伤", "知情同意", "听诊",
        "肺功能", "慢阻肺", "COPD", "急性心梗", "扩张型心肌病", "肾结石", "膀胱癌",
    ]
    joined = f"{title} {content}"
    for term in domain_terms:
        if term in joined and term not in kws:
            kws.append(term)
    return kws[:12]


def flush_note_chunks(raw_lines: list[dict], script_title: str, dept: str, act_title: str, notes: list[dict]):
    """将剥离出来的讲解/反思/参考文本切分为结构化后台知识库条目"""
    if not raw_lines:
        return
    # 把每行转成可读文本
    texts = []
    for ln in raw_lines:
        if ln.get("type") == "stage":
            t = str(ln.get("text") or "").strip()
        else:
            spk = str(ln.get("speaker") or "").strip()
            t = f"{spk}：{str(ln.get('text') or '').strip()}" if spk else str(ln.get("text") or "").strip()
        if t and t not in {"案例运用提示", "致谢", "【完】"}:
            texts.append(t)
    if not texts:
        return

    # 按已知小标题分段，产出高质量细粒度条目
    sections: list[tuple[str, list[str]]] = []
    cur_head = ""
    cur_body: list[str] = []

    def push_cur():
        nonlocal cur_head, cur_body
        body_text = "\n".join(cur_body).strip()
        if not body_text or len(body_text) < 18:
            cur_head, cur_body = "", []
            return
        # 跳过纯致谢人名或纯空表格头
        if cur_head.startswith("致谢") or (cur_head.startswith("参考文献") and len(body_text) < 40):
            cur_head, cur_body = "", []
            return
        sections.append((cur_head or f"{script_title} · 教学要点", cur_body[:]))
        cur_head, cur_body = "", []

    for t in texts:
        t_norm = t.rstrip("：:")
        if t in NOTE_HEADINGS or t_norm in NOTE_HEADINGS:
            push_cur()
            cur_head = t_norm
        elif INLINE_COMMENTARY_RE.search(t):
            push_cur()
            sections.append(("医疗口译肢体接触与角色边界原则", [t.strip("（）()")]))
        else:
            cur_body.append(t)
    push_cur()

    for heading, body_lines in sections:
        # 跳过纯致谢与纯学生分工名单
        joined = "\n".join(body_lines).strip()
        if "感谢" in joined[:40] and "老师" in joined[:80] and "原则" not in joined:
            continue
        category = "reference" if ("参考" in heading or "文献" in heading) else (
            "reflection" if ("反思" in heading or "教学" in heading or "拓展" in heading) else "teaching_note"
        )
        idx = len(notes) + 1
        notes.append({
            "id": f"sn_{idx:03d}",
            "title": heading,
            "topic": script_title,
            "dept": dept,
            "actTitle": act_title,
            "category": category,
            "content": joined[:2400],
            "keywords": extract_keywords(heading, joined, dept, script_title),
            "source": f"标准教学剧本后台讲解库 · 《{script_title}》（{dept}）",
        })


def clean_script(sc: dict, notes: list[dict]) -> dict:
    new_title = clean_title(sc.get("title", ""))
    new_topic = clean_title(sc.get("topic", ""))
    dept = str(sc.get("dept") or "").strip()
    new_id = TITLE_TAG_RE.sub("", str(sc.get("id") or "")).strip()

    cleaned_acts = []
    for act in sc.get("acts") or []:
        lines = act.get("lines") or []
        if not lines:
            continue
        # 过滤纯学生「任务分工表」幕（不含真实对话或仅含分工表字段）
        all_stage_text = "\n".join(str(l.get("text") or "") for l in lines if l.get("type") == "stage")
        if "任务分工表" in all_stage_text:
            continue

        kept = []
        i = 0
        n = len(lines)
        while i < n:
            ln = lines[i]
            ltype = ln.get("type")
            ltext = str(ln.get("text") or "").strip()

            # 1) 遇到「案例运用提示」块：直到「[续前节]」或本幕末尾全部抽离进后台知识库
            if ltype == "stage" and ltext == "案例运用提示":
                j = i + 1
                while j < n:
                    nt = str(lines[j].get("text") or "").strip()
                    if lines[j].get("type") == "stage" and nt == "[续前节]":
                        break
                    j += 1
                flush_note_chunks(lines[i:j], new_title, dept, act.get("title", ""), notes)
                i = j + 1 if (j < n and str(lines[j].get("text") or "").strip() == "[续前节]") else j
                continue

            # 2) 遇到幕末「参考文献 / 参考资料 / 致谢 / 附录 / 剧本撰写反思总结」等非台词尾部：整段抽离
            if ltype == "stage" and TAIL_SECTION_RE.match(ltext):
                flush_note_chunks(lines[i:], new_title, dept, act.get("title", ""), notes)
                break

            # 3) 单条行内显性教学原则注释（如“此处删除了负样本中译员与患者或家属产生肢体接触的情节……”）
            if ltype == "stage" and INLINE_COMMENTARY_RE.search(ltext):
                flush_note_chunks([ln], new_title, dept, act.get("title", ""), notes)
                i += 1
                continue

            # 4) 清理与讲解块伴生的无意义转场标记
            if ltype == "stage" and ltext in {"（本幕未完待续）", "[续前节]", "【完】"}:
                i += 1
                continue

            kept.append(ln)
            i += 1

        if kept and any(l.get("type") == "line" for l in kept):
            cleaned_acts.append({
                "title": act.get("title", ""),
                "lines": kept,
            })

    total_lines = sum(sum(1 for l in a["lines"] if l.get("type") == "line") for a in cleaned_acts)
    interp_lines = sum(
        sum(1 for l in a["lines"] if l.get("type") == "line" and l.get("role") == "interpreter")
        for a in cleaned_acts
    )

    return {
        "id": new_id,
        "dept": dept,
        "topic": new_topic,
        "kind": "positive",
        "title": new_title,
        "actCount": len(cleaned_acts),
        "lineCount": total_lines,
        "interpreterLines": interp_lines,
        "acts": cleaned_acts,
    }


def main():
    raw = json.load(open(SCRIPTS_PATH, "r", encoding="utf-8"))
    scripts = raw.get("scripts") or []
    pos_only = [s for s in scripts if s.get("kind") == "positive"]

    notes: list[dict] = []
    cleaned = [clean_script(s, notes) for s in pos_only]

    out_scripts = {
        "version": "2.0",
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "note": "仅保留标准教学正样本，已剥离显性讲解/反思/参考资料并沉淀至 data/script-notes-kb.json",
        "scripts": cleaned,
    }
    with open(SCRIPTS_PATH, "w", encoding="utf-8") as f:
        json.dump(out_scripts, f, ensure_ascii=False, indent=2)

    out_notes = {
        "version": "1.0",
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "description": "从标准教学剧本中剥离的显性案例运用提示、口译伦理与跨文化教学要点、案例反思及参考文献（供后台知识库检索调用）",
        "stats": {
            "total": len(notes),
            "byCategory": {
                cat: sum(1 for n in notes if n["category"] == cat)
                for cat in sorted({n["category"] for n in notes})
            },
        },
        "notes": notes,
    }
    os.makedirs(os.path.dirname(NOTES_KB_PATH), exist_ok=True)
    with open(NOTES_KB_PATH, "w", encoding="utf-8") as f:
        json.dump(out_notes, f, ensure_ascii=False, indent=2)

    print(f"[done] 清洗完成：保留 {len(cleaned)} 份标准正样本，移除 {len(scripts) - len(pos_only)} 份负样本")
    for s in cleaned:
        print(f"  - {s['title']} ({s['dept']}) | {s['actCount']} 幕 {s['lineCount']} 句 | 译员句 {s['interpreterLines']}")
    print(f"[done] 已剥离并结构化沉淀 {len(notes)} 条教学讲解至 data/script-notes-kb.json：")
    for n in notes:
        print(f"  - [{n['category']}] {n['id']} {n['title']} ({n['topic']}, {len(n['content'])} 字)")


if __name__ == "__main__":
    main()
