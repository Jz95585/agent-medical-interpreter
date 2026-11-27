# 正负样本 docx → 剧本库 JSON 一次性转换工具
# 用法：python scripts/import-samples.py "<正负样本目录>" <输出json路径>
# 运行时代码只读 JSON；新语料到位后重跑本脚本即可
import json
import os
import re
import sys
import zipfile
from xml.etree import ElementTree as ET

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

ACT_RE = re.compile(r'^[【\[]?(第[一二三四五六七八九十0-9]+[幕场]|场景[一二三四五六七八九十0-9]+|Scene\s*\d+)[】\]]?')
STAGE_RE = re.compile(r'^[（(\[【]')
# 说话人 + （动作注，全角/半角括号） + 分隔符（全角/半角冒号）
DIALOGUE_RE = re.compile(r'^([^：:（）()]{1,14}?)(?:[（(]([^）)]{1,30})[）)])?\s*[：:]\s*(.*)$')

# 本批语料中译员常以人名自称（无"译员"字样），录入已知译员人名
INTERP_NAMES = {'chrissy', 'max', 'ramy', 'george', 'linda', 'claire', '小王'}

def role_of(speaker, action=''):
    s = speaker.lower().strip()
    act = (action or '').lower()
    if 'interpret' in act or '口译' in act:
        return 'interpreter'  # 如慢阻肺 "护士 (Interpreter/Nurse)"
    if re.search(r'译|口译|interpret|^i$', s) or s in INTERP_NAMES:
        return 'interpreter'
    if re.search(r'患者|patien|^mr\b|mike|john|kellen|smith|emily|brown', s) and '家属' not in speaker:
        return 'patient'
    if '家属' in speaker or re.search(r'carmen|polly|妻子|丈夫|母亲|父亲|儿子|女儿', s):
        return 'family'
    if re.search(r'医(生|师)|^d$|doctor', s) and '导诊' not in speaker:
        return 'doctor'
    if re.search(r'护士|nurse', s):
        return 'nurse'
    if re.search(r'导诊|前台|接待|^s$', s):
        return 'reception'
    if re.search(r'检查|彩超|急救|救护|技师|麻醉', s):
        return 'staff'
    return 'other'

def parse_docx(path):
    z = zipfile.ZipFile(path)
    doc = ET.fromstring(z.read('word/document.xml'))
    lines = []
    for p in doc.iter('{%s}p' % W):
        t = ''.join(n.text or '' for n in p.iter('{%s}t' % W)).strip()
        if t:
            lines.append(t)

    base_name = os.path.basename(path)
    kind = 'negative' if '负样本' in base_name else 'positive'
    base = base_name.replace('.docx', '')
    base = re.sub(r'-(正样本（已改善）|正样本|负样本)$', '', base)
    parts = base.split('-')
    dept = parts[0] if parts else ''
    topic = '-'.join(parts[1:]) if len(parts) > 1 else base

    acts = []
    cur_act = None
    meta = []
    speakers = set()
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        # 分幕标题（心梗式标题另起一行：幕行以 ：/—— 结尾时并入下一行）
        if ACT_RE.match(line):
            title = line
            cur_act = {'title': title, 'lines': []}
            acts.append(cur_act)
            continue
        if cur_act is not None and re.match(r'^第[一二三四五六七八九十0-9]+[幕场][:：—-]$', line) is None:
            pass
        # 幕标题拆两行的心梗式：上一行是"第X幕："，本行是短标题且无分隔符
        if acts and not cur_act['lines'] and not STAGE_RE.match(line) and '：' not in line and ':' not in line and len(line) <= 20 and acts[-1]['title'].endswith(('：', ':', '—', '-')):
            acts[-1]['title'] = acts[-1]['title'].rstrip('：:—-') + '：' + line
            continue
        # 舞台指示
        if STAGE_RE.match(line):
            target = cur_act if cur_act is not None else None
            item = {'type': 'stage', 'text': line}
            if target is not None:
                target['lines'].append(item)
            elif acts:
                acts[-1]['lines'].append(item)
            else:
                meta.append(line)
            continue
        # 台词行
        m = DIALOGUE_RE.match(line)
        if m and cur_act is not None:
            speaker = m.group(1).strip()
            action = (m.group(2) or '').strip()
            text = (m.group(3) or '').strip()
            if speaker and text:
                role = role_of(speaker, action)
                speakers.add(speaker)
                cur_act['lines'].append({
                    'type': 'line', 'speaker': speaker, 'role': role,
                    'action': action, 'text': text,
                })
                continue
        # 其余：首个分幕前的归 meta，之后的归入当前幕的舞台行
        if cur_act is None:
            meta.append(line)
        else:
            cur_act['lines'].append({'type': 'stage', 'text': line})

    interp_count = sum(1 for a in acts for l in a['lines'] if l.get('role') == 'interpreter')
    return {
        'id': f'{base}::{kind}',
        'dept': dept,
        'topic': topic,
        'kind': kind,
        'title': f'{topic}（{"正样本" if kind == "positive" else "负样本"}）',
        'meta': meta[:40],
        'characters': sorted(speakers),
        'actCount': len(acts),
        'lineCount': sum(1 for a in acts for l in a['lines'] if l.get('type') == 'line'),
        'interpreterLines': interp_count,
        'acts': acts,
    }

def main():
    src, out = sys.argv[1], sys.argv[2]
    scripts = []
    for f in sorted(os.listdir(src)):
        if f.endswith('.docx'):
            try:
                scripts.append(parse_docx(os.path.join(src, f)))
            except Exception as e:
                print(f'[skip] {f}: {e}')
    data = {'importedAt': __import__('datetime').datetime.now().isoformat(), 'scripts': scripts}
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'w', encoding='utf-8') as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)
    for s in scripts:
        flag = 'OK ' if s['actCount'] and s['interpreterLines'] else 'WARN'
        print(f"{flag} {s['id'][:44]:<46} 幕:{s['actCount']} 台词:{s['lineCount']:>3} 译员句:{s['interpreterLines']:>2}")
    print(f'\n共 {len(scripts)} 份 → {out}')

if __name__ == '__main__':
    main()
