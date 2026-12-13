// 人卫核心临床教材结构化知识库检索模块（带完整 CIP 出版元数据与精确章节/页码溯源）
// 数据源：data/textbook-kb.json（由 scripts/build-textbook-kb.py 从 12 本核心人卫教材按书签目录跨页提取）
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const KB_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'textbook-kb.json');

// 临床常见口语/简称 → 教材标准章节名扩展
const ALIASES = {
  '肾结石': ['尿石症', '泌尿系结石', '上尿路结石', '输尿管结石'],
  '输尿管结石': ['尿石症', '上尿路结石'],
  '慢阻肺': ['慢性阻塞性肺疾病'],
  '急性心梗': ['心肌梗死', '急性ST段抬高型心肌梗死', '冠状动脉粥样硬化性心脏病'],
  '心梗': ['心肌梗死', '急性ST段抬高型心肌梗死'],
  '房颤': ['心房颤动', '房性心律失常'],
  '心房颤动': ['房性心律失常', '心律失常'],
  '心衰': ['心力衰竭', '慢性心力衰竭', '急性心力衰竭'],
  '心力衰竭': ['慢性心力衰竭', '急性心力衰竭', '心力衰竭总论'],
  '哮喘': ['支气管哮喘'],
  '高血压': ['原发性高血压', '高血压'],
  '糖尿病': ['糖尿病', '糖尿病酮症酸中毒', '高渗性高血糖状态'],
  '2型糖尿病': ['糖尿病'],
  '1型糖尿病': ['糖尿病'],
  '痛风': ['痛风'],
  '阑尾炎': ['急性阑尾炎', '阑尾炎'],
  '膀胱癌': ['膀胱肿瘤', '泌尿、男生殖系统肿瘤'],
  '偏头痛': ['偏头痛'],
  '感冒': ['急性上呼吸道感染'],
  '流感': ['流行性感冒'],
  '骨关节炎': ['骨关节炎'],
  '膝关节骨关节炎': ['骨关节炎'],
  '慢性胃炎': ['胃炎', '慢性胃炎'],
  '肺炎': ['细菌性肺炎', '病毒性肺炎', '肺炎'],
  '冠心病': ['冠状动脉粥样硬化性心脏病'],
  '中风': ['缺血性脑卒中', '脑出血', '脑血管疾病'],
  '脑卒中': ['缺血性脑卒中', '脑出血'],
};

let CACHE = null;

function loadKB() {
  if (CACHE) return CACHE;
  try {
    const raw = JSON.parse(fs.readFileSync(KB_FILE, 'utf8'));
    CACHE = {
      sources: raw.sources || {},
      entries: Array.isArray(raw.entries) ? raw.entries : [],
    };
  } catch {
    CACHE = {sources: {}, entries: []};
  }
  return CACHE;
}

function hitField(field, kw) {
  if (!field || !kw) return false;
  if (field.includes(kw)) return true;
  return field.length >= 3 && kw.includes(field);
}

export function searchTextbooks(query, {dept = '', topN = 3} = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const {sources, entries} = loadKB();
  if (!entries.length) return [];

  const rawWords = q.split(/[\s,，、。？！；;:/()（）]+/).map(s => s.trim()).filter(s => s.length >= 2);
  if (!rawWords.length) return [];

  const kws = new Set();
  for (const w of rawWords) {
    kws.add(w);
    for (const al of ALIASES[w] || []) kws.add(al);
    // 也检查整词里是否包含已知简称（如「早期膀胱癌」含「膀胱癌」）
    for (const [k, vals] of Object.entries(ALIASES)) {
      if (w.includes(k)) {
        kws.add(k);
        for (const al of vals) kws.add(al);
      }
    }
  }

  const scored = [];
  for (const e of entries) {
    let score = 0;
    for (const kw of kws) {
      if (e.title === kw) score += 12;
      else if (hitField(e.title, kw)) score += 7;
      if (e.chapter && e.chapter.includes(kw)) score += 4;
      if (e.part && e.part.includes(kw)) score += 2;
      if (e.content && e.content.includes(kw)) score += 1;
    }
    if (score < 6) continue;
    if (dept && Array.isArray(e.dept) && e.dept.some(d => d.includes(dept) || dept.includes(d))) {
      score += 2;
    }
    const bookMeta = sources[e.srcId] || null;
    const pageRange = e.pageEnd && e.pageEnd > e.pageStart ? `${e.pageStart}–${e.pageEnd}` : `${e.pageStart}`;
    scored.push({
      score,
      item: {
        id: e.id,
        kind: 'book',
        title: e.title,
        bookTitle: e.bookTitle,
        part: e.part || '',
        chapter: e.chapter || '',
        pageStart: e.pageStart,
        pageEnd: e.pageEnd,
        pageRange,
        topic: `《${e.bookTitle}》`,
        subTopic: `${e.chapter || e.part || '正文'}（第 ${pageRange} 页）`,
        content: e.content.slice(0, 600),
        metadata: bookMeta ? {
          ...bookMeta,
          chapter: e.chapter || e.title,
          sectionTitle: e.title,
          pageStart: e.pageStart,
          pageEnd: e.pageEnd,
          pageRange,
        } : null,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  // 同一本书的相邻/重复章节按 bookTitle+title 去重
  const out = [];
  const seen = new Set();
  for (const {item} of scored) {
    const key = `${item.bookTitle}::${item.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= topN) break;
  }
  return out;
}

export function textbookStats() {
  const {sources, entries} = loadKB();
  return {
    books: Object.keys(sources).length,
    entries: entries.length,
    bookList: Object.values(sources).map(s => ({
      title: s.title,
      edition: s.edition,
      authors: s.authors,
      publisher: s.publisher,
      year: s.year,
      isbn: s.isbn,
    })),
  };
}
