// 标准剧本后台教学讲解知识库检索模块（零依赖）
// 数据源：data/script-notes-kb.json（由 scripts/clean-standard-scripts.py 从正样本剧本中剥离的案例运用提示、口译原则、反思与参考文献）
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const KB_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'script-notes-kb.json');

const CATEGORY_LABEL = {
  teaching_note: '案例运用提示',
  reflection: '教学反思与拓展',
  reference: '案例参考文献',
};

let CACHE = null;

function loadNotesKB() {
  if (CACHE) return CACHE;
  try {
    const raw = JSON.parse(fs.readFileSync(KB_PATH, 'utf8'));
    const notes = (Array.isArray(raw.notes) ? raw.notes : []).map(it => ({
      ...it,
      categoryLabel: CATEGORY_LABEL[it.category] || '教学讲解',
      _titleLow: String(it.title || '').toLowerCase(),
      _topicLow: String(it.topic || '').toLowerCase(),
      _contentLow: String(it.content || '').toLowerCase(),
      _kwLow: (it.keywords || []).map(k => String(k || '').toLowerCase()).filter(Boolean),
    }));
    CACHE = {version: raw.version || '1.0', stats: raw.stats || {total: notes.length}, notes};
  } catch {
    CACHE = {version: '1.0', stats: {total: 0}, notes: []};
  }
  return CACHE;
}

const GENERIC_TOKENS = new Set([
  '为什么', '怎么', '如何', '什么', '请问', '这个', '那个', '可以', '应该', '问题',
  '翻译', '解释', '说明', '一下', '里面', '时候', '一般', '注意', '患者', '医生', '医院',
]);

function cjkBigrams(s) {
  const runs = String(s || '').match(/[\u4e00-\u9fff]{2,}/g) || [];
  const set = new Set();
  for (const r of runs) {
    for (let i = 0; i < r.length - 1; i++) {
      const bg = r.slice(i, i + 2);
      if (!GENERIC_TOKENS.has(bg)) set.add(bg);
    }
  }
  return [...set];
}

export function searchScriptNotes(query, {dept = '', limit = 2, includeReferences = false} = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const {notes} = loadNotesKB();
  if (!notes.length) return [];

  const lower = q.toLowerCase();
  const tokens = lower
    .split(/[\s,，。？！、；;:：()（）【】「」"'/]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2 && !GENERIC_TOKENS.has(s));
  const bigrams = cjkBigrams(lower);

  const scored = [];
  for (const n of notes) {
    if (!includeReferences && n.category === 'reference') continue;
    let score = 0;
    // 1) 关键词直接命中输入句
    for (const kw of n._kwLow) {
      if (kw.length >= 2 && lower.includes(kw)) {
        score += (n._titleLow.includes(kw) ? 14 : 8);
      }
    }
    // 2) 输入切词命中标题/主题/正文
    for (const tok of tokens) {
      if (n._titleLow.includes(tok)) score += 12;
      else if (n._topicLow.includes(tok)) score += 6;
      else if (n._contentLow.includes(tok)) score += 4;
    }
    // 3) 中文 2 字滑窗匹配（解决无空格中文问句如“怎么恰当祝福晚期患者”→“祝福患者”）
    let bgScore = 0;
    for (const bg of bigrams) {
      if (n._titleLow.includes(bg)) bgScore += 6;
      else if (n._contentLow.includes(bg)) bgScore += 2;
    }
    score += Math.min(14, bgScore);
    if (score < 8) continue;
    if (n.category === 'teaching_note') score += 3;
    if (dept && n.dept && (n.dept.includes(dept) || dept.includes(n.dept))) score += 3;
    scored.push({score, n});
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({score, n}) => ({
    kind: 'script_note',
    id: n.id,
    title: n.title,
    topic: n.topic,
    subTopic: n.categoryLabel,
    dept: n.dept,
    category: n.category,
    content: n.content,
    keywords: n.keywords,
    source: n.source,
    score,
  }));
}

export function listScriptNotes({category = '', dept = ''} = {}) {
  const {notes} = loadNotesKB();
  return notes
    .filter(n => !category || n.category === category)
    .filter(n => !dept || (n.dept && (n.dept.includes(dept) || dept.includes(n.dept))))
    .map(({_titleLow, _topicLow, _contentLow, _kwLow, ...rest}) => rest);
}

export function scriptNotesStats() {
  const {notes, version} = loadNotesKB();
  const byCategory = {};
  for (const n of notes) byCategory[n.category] = (byCategory[n.category] || 0) + 1;
  return {total: notes.length, version, byCategory};
}
