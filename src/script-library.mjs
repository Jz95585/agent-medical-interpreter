// 标准剧本库（正文本 A 类）+ 用户收藏池（B 类）：与 output 演练存档、内置 SP 库物理隔离
// A 类来自 src/sample-scripts.json（一次性转换，运行时只读）；B 类为用户收藏的演练存档
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {err} from './llm.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLES_FILE = path.join(ROOT, 'src', 'sample-scripts.json');
const FAVORS_FILE = process.env.FAVORITES_FILE || path.join(ROOT, 'output', '.favorites.json');
const QUALITY_FAVORITE_MIN = 3; // 需求方确认：同一剧本收藏数达到 3 次即视为优质

const TITLE_TAG_RE = /[（(\[【]\s*(?:正样本|负样本|附讲解)\s*[）)\]】]/g;

function cleanScriptTitle(title) {
  return String(title || '').replace(TITLE_TAG_RE, '').replace(/\s{2,}/g, ' ').trim();
}

function readSamples() {
  try {
    const raw = JSON.parse(fs.readFileSync(SAMPLES_FILE, 'utf8')).scripts || [];
    // 剧本研练模式只保留正样本，屏蔽负样本并清理标题中的【正样本】/（附讲解）字样
    return raw
      .filter(s => s && s.kind !== 'negative')
      .map(s => ({
        ...s,
        kind: 'positive',
        title: cleanScriptTitle(s.title),
        topic: cleanScriptTitle(s.topic),
      }));
  } catch {
    return [];
  }
}

function readFavorites() {
  try {
    return JSON.parse(fs.readFileSync(FAVORS_FILE, 'utf8')).favorites || [];
  } catch {
    return [];
  }
}

function writeFavorites(list) {
  fs.mkdirSync(path.dirname(FAVORS_FILE), {recursive: true});
  fs.writeFileSync(FAVORS_FILE, JSON.stringify({favorites: list, updatedAt: new Date().toISOString()}, null, 1), 'utf8');
}

// 列表：A 类（标准剧本，轻量字段）+ B 类（收藏池，含收藏计数）
function listScripts({dept, kind, scope} = {}) {
  let list = [];
  if (scope !== 'favorites' && scope !== 'quality') {
    list.push(...readSamples().map(s => ({
      id: s.id, scope: 'standard', dept: s.dept, topic: s.topic, kind: s.kind,
      title: s.title, actCount: s.actCount, lineCount: s.lineCount, interpreterLines: s.interpreterLines,
    })));
  }
  if (scope !== 'standard') {
    list.push(...readFavorites().map(f => ({
      id: f.id, scope: 'favorite', dept: f.dept, topic: f.topic, kind: f.kind || '',
      title: f.title, actCount: f.actCount || 0, lineCount: f.lineCount || 0,
      interpreterLines: f.interpreterLines || 0, favorites: f.favorites || 1,
      quality: (f.favorites || 1) >= QUALITY_FAVORITE_MIN,
    })));
  }
  if (dept) list = list.filter(s => s.dept === dept);
  if (kind === 'negative') return []; // 剧本研练模式不提供负样本
  if (scope === 'quality') list = list.filter(s => s.quality);
  return list;
}

// 详情：标准剧本整篇返回；收藏剧本返回当时存档的对话
function getScript(id) {
  const sample = readSamples().find(s => s.id === id);
  if (sample) return {id, scope: 'standard', ...sample};
  const fav = readFavorites().find(f => f.id === id);
  if (fav) return {id, scope: 'favorite', ...fav, quality: (fav.favorites || 1) >= QUALITY_FAVORITE_MIN};
  throw err('剧本不存在或已过期。', 404);
}

// 收藏入库（B 类池）：来源为演练导出档案；同一 exportId 重复收藏 = 收藏数 +1（需求方"收藏数高=优质"）
function favoriteScript(exportId, archiveStore) {
  const item = archiveStore.get(exportId);
  if (!item) throw err('演练存档不存在或已过期，无法收藏。', 404);
  const {state, extra} = item;
  const dept = (state.settings.params && state.settings.params.department) || '';
  const topic = state.patientInfo?.disease_info?.disease_type || (state.settings.params && state.settings.params.disease) || '';
  const favs = readFavorites();
  const existing = favs.find(f => f.exportId === exportId);
  if (existing) {
    existing.favorites = (existing.favorites || 1) + 1;
    writeFavorites(favs);
    return {id: existing.id, favorites: existing.favorites, quality: existing.favorites >= QUALITY_FAVORITE_MIN, duplicated: true};
  }
  const pairs = extra.pairs || [];
  const id = 'fav' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const record = {
    id, exportId,
    scope: 'favorite',
    dept, topic,
    kind: '',
    title: `${topic || '演练'}（用户收藏 · 来自${state.settings.mode === 'drill' ? '模式3' : state.settings.mode === 'm2' ? '模式2' : '模式1'}演练）`,
    createdAt: new Date().toISOString(),
    favorites: 1,
    settings: state.settings,
    patientInfo: state.patientInfo,
    actCount: 1,
    lineCount: state.log.length,
    interpreterLines: pairs.length,
    // 重放所需：非译员台词序列 + 译员参考译文（pairIdx 与 lines 对齐）
    lines: state.log.map(e => ({speaker: e.role, role: e.role === 'interpreter' ? 'interpreter' : e.role, text: e.content, dir: e.dir || ''})),
    pairs,
    report: extra.report || null,
  };
  favs.unshift(record);
  if (favs.length > 100) favs.length = 100; // 收藏池上限，防止无限增长
  writeFavorites(favs);
  return {id, favorites: 1, quality: false, duplicated: false};
}

// 分发抽取：随机 + 可选条件（范围/科室/正负样本类型），收藏池按收藏数加权（优质剧本更高概率）
function drawScript({scope = 'all', dept, kind} = {}) {
  const list = listScripts({scope, dept, kind});
  const pool = list.filter(s => s.interpreterLines > 0 || s.scope === 'favorite');
  if (!pool.length) throw err('没有符合条件可分发的剧本，请调整筛选条件。', 404);
  // 加权：收藏池按收藏数加权，标准剧本权重 1
  const weighted = [];
  for (const s of pool) {
    const w = s.scope === 'favorite' ? Math.min(5, s.favorites || 1) : 1;
    for (let i = 0; i < w; i++) weighted.push(s);
  }
  const picked = weighted[Math.floor(Math.random() * weighted.length)];
  return getScript(picked.id);
}

export {listScripts, getScript, favoriteScript, drawScript};
