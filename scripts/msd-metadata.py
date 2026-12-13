#!/usr/bin/env python3
"""
MSD 元数据补全脚本：抓取 MSD Manual Professional Edition 英文页面，
提取作者、审稿人、页面标题、发布日期、更新日期与原始链接，生成 APA 引用所需元数据。

用法：
  python3 scripts/msd-metadata.py                    # 输出 data/msd-metadata.json
  python3 scripts/msd-metadata.py -o other.json      # 指定输出

说明：
- 只处理 TITLE_MAP 中逐条人工核验过的中文标题 → MSD 英文路径映射，不做模糊匹配，
  避免「高血压性视网膜病变」被错配到高血压条目这类错误引用。
- MSD 页面没有 DOI，APA 第 7 版按网页/参考条目格式（作者. (年份, 月 日). 标题. 站点. URL）。
- 新增条目时，先在浏览器确认英文路径返回 200，再加入 TITLE_MAP。
"""
import argparse
import json
import re
import time
import urllib.error
import urllib.request
from datetime import date
from pathlib import Path

BASE = 'https://www.msdmanuals.com/professional/'
UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124.0 Safari/537.36'

# 中文标题（知识库精确标题）→ MSD 英文路径（已逐条验证 200）
TITLE_MAP = {
    '高血压': 'cardiovascular-disorders/hypertension/hypertension',
    '流感': 'infectious-diseases/respiratory-viruses/influenza',
    '哮喘': 'pulmonary-disorders/asthma-and-related-disorders/asthma',
    '膀胱癌': 'genitourinary-disorders/genitourinary-cancer/bladder-cancer',
    '骨关节炎（OA）': 'musculoskeletal-and-connective-tissue-disorders/joint-disorders/osteoarthritis-oa',
    '糖尿病（DM）': 'endocrine-and-metabolic-disorders/diabetes-mellitus-and-hypoglycemia/overview-of-diabetes-mellitus',
    '偏头痛': 'neurologic-disorders/headache/migraine',
    '心房颤动': 'cardiovascular-disorders/arrhythmias-and-conduction-disorders/atrial-fibrillation',
    '心力衰竭': 'cardiovascular-disorders/heart-failure/overview-of-heart-failure',
    '阑尾炎': 'gastrointestinal-disorders/acute-abdomen-and-surgical-gastroenterology/appendicitis',
    '痛风': 'musculoskeletal-and-connective-tissue-disorders/crystal-induced-arthritides/gout',
}


def fetch(url):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=25) as r:
        return r.read().decode('utf-8', errors='ignore')


def _names(value):
    """author/reviewedBy 可能是对象或数组，统一成姓名列表"""
    if isinstance(value, dict):
        value = [value]
    if not isinstance(value, list):
        return []
    return [x.get('name', '').strip() for x in value if isinstance(x, dict) and x.get('name')]


def extract_metadata(html, url):
    meta = {
        'source': 'MSD Manual Professional Edition',
        'url': url,
        'retrieved': date.today().isoformat(),
    }
    m = re.search(r'<script type="application/ld\+json">(.*?)</script>', html, re.S)
    if m:
        try:
            data = json.loads(m.group(1))
        except Exception:
            data = None
        if isinstance(data, dict) and data.get('@type') == 'MedicalWebPage':
            meta['title_en'] = (data.get('headline') or '').strip()
            meta['authors'] = _names(data.get('author'))
            meta['reviewers'] = _names(data.get('reviewedBy'))
            meta['published'] = data.get('datePublished')
            meta['modified'] = data.get('dateModified')
    # 单 script 多对象时逐段解析
    if not meta.get('title_en'):
        for m in re.finditer(r'<script type="application/ld\+json">(.*?)</script>', html, re.S):
            try:
                data = json.loads(m.group(1))
            except Exception:
                continue
            if isinstance(data, dict) and data.get('@type') == 'MedicalWebPage':
                meta['title_en'] = (data.get('headline') or '').strip()
                meta['authors'] = _names(data.get('author'))
                meta['reviewers'] = _names(data.get('reviewedBy'))
                meta['published'] = data.get('datePublished')
                meta['modified'] = data.get('dateModified')
                break
    return meta


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('-o', '--output', default='data/msd-metadata.json')
    ap.add_argument('--only', help='只处理指定中文标题，逗号分隔')
    args = ap.parse_args()

    only = {s.strip() for s in args.only.split(',')} if args.only else None
    result = {}
    for title, path in TITLE_MAP.items():
        if only and title not in only:
            continue
        url = BASE + path
        print(f'抓取 {title} -> {url}')
        try:
            html = fetch(url)
        except urllib.error.HTTPError as e:
            print(f'  跳过：HTTP {e.code}')
            continue
        except Exception as e:
            print(f'  跳过：{e}')
            continue
        meta = extract_metadata(html, url)
        if not meta.get('title_en'):
            print('  跳过：页面未解析到 MedicalWebPage 元数据')
            continue
        if not meta.get('authors'):
            print('  警告：未解析到作者')
        result[title] = meta
        print(f'  {meta["title_en"]} | 作者 {", ".join(meta.get("authors") or [])}'
              f' | 审阅 {", ".join(meta.get("reviewers") or [])}'
              f' | 发布 {meta.get("published")} | 更新 {meta.get("modified")}')
        time.sleep(1)

    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    # --only 局部刷新时保留其余条目，避免覆盖已抓取结果
    if only and out.exists():
        try:
            merged = json.loads(out.read_text(encoding='utf-8'))
            merged.update(result)
            result = merged
        except Exception:
            pass
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'完成：{len(result)} 条写入 {out}')


if __name__ == '__main__':
    main()
