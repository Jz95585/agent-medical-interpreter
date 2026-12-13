// 本地双语医学术语实时匹配与离线纠错引擎（零第三方依赖、毫秒级 O(1) 哈希索引 + 全量汉字同音纠错）
// 面向「现场辅助 · Copilot」的实时辅助听模式：
// 1. 原始字幕流 100% 在本地匹配与纠偏，绝不上云；
// 2. 分层融合词库：
//    - Tier 1：data/glossary.json（手工精编临床高频术语，附详尽专业/通俗双解与医生话术）
//    - Tier 2：data/medical-lexicon.json（16,900+ 条人卫核心临床/药学教材原版中英文索引 + WHO ICD-11 MMS 双语标准，带完整出版与编码溯源）
// 3. 基于 data/pinyin-map.json（20,892 常用汉字无声调拼音）实现医学专名同音纠错（如“安绿地平”→“氨氯地平”、“阿莫西林/身较痛/雪尿”等），
//    并仅对 3 字及以上医学专名 + Tier 1 核心 2 字词建同音索引，避免误伤日常口语；
// 4. 英文单词级精确 + 首字母分桶编辑距离模糊纠错；
// 5. 按科室导出热词表，供本机离线 ASR 偏置与后处理纠偏。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const GLOSSARY_PATH = path.join(DATA_DIR, 'glossary.json');
const LEXICON_PATH = path.join(DATA_DIR, 'medical-lexicon.json');
const PINYIN_PATH = path.join(DATA_DIR, 'pinyin-map.json');

const CATEGORY_LABEL = {
  drug: '药物',
  disease: '疾病',
  symptom: '症状',
  exam: '检查',
  procedure: '手术/操作',
  anatomy: '解剖',
  term: '术语',
};

// 兜底拼音表（当 pinyin-map.json 不存在时仍保证核心医学同音纠错可用）
const FALLBACK_PHONETIC = {
  '肾': 'shen', '身': 'shen', '神': 'shen', '深': 'shen', '绞': 'jiao', '较': 'jiao', '角': 'jiao', '脚': 'jiao',
  '痛': 'tong', '通': 'tong', '同': 'tong', '血': 'xue', '雪': 'xue', '学': 'xue', '尿': 'niao', '鸟': 'niao',
  '造': 'zao', '早': 'zao', '燥': 'zao', '影': 'ying', '应': 'ying', '硬': 'ying', '剂': 'ji', '记': 'ji', '忌': 'ji',
  '输': 'shu', '书': 'shu', '管': 'guan', '官': 'guan', '结': 'jie', '节': 'jie', '石': 'shi', '时': 'shi',
  '氨': 'an', '安': 'an', '氯': 'lv', '绿': 'lv', '地': 'di', '低': 'di', '平': 'ping', '评': 'ping',
  '阿': 'a', '啊': 'a', '莫': 'mo', '末': 'mo', '西': 'xi', '希': 'xi', '林': 'lin', '临': 'lin',
};

// 严防常见 3 字日常短语被同音替换成冷门医学词（例如“有没有”“不知道”“没关系”“怎么样”“什么时候”）
const COMMON_PHRASE_PINYIN_BLOCK = new Set([
  'you|mei|you', 'bu|zhi|dao', 'mei|guan|xi', 'zen|me|yang', 'shen|me|shi', 'yi|ge|yue',
  'liang|ge|yue', 'san|ge|yue', 'yi|tian|san', 'mei|you|shi', 'bu|tai|hao', 'hen|duo|ren',
  'ke|yi|ma', 'dui|bu|qi', 'mei|shi|me', 'zhe|yang|zi', 'na|ge|shi', 'yi|xia|zi',
  'duo|chang|shi', 'bu|shu|fu', 'you|yi|dian', 'xiang|wen|yi', 'qing|wen|ni',
]);

let PINYIN_MAP = null;
function loadPinyinMap() {
  if (PINYIN_MAP) return PINYIN_MAP;
  try {
    const raw = JSON.parse(fs.readFileSync(PINYIN_PATH, 'utf8'));
    PINYIN_MAP = {...FALLBACK_PHONETIC, ...raw};
  } catch {
    PINYIN_MAP = {...FALLBACK_PHONETIC};
  }
  return PINYIN_MAP;
}

function zhToPhonetic(str) {
  const map = loadPinyinMap();
  const out = [];
  for (const ch of String(str || '')) {
    const py = map[ch];
    if (!py) return '';
    out.push(py);
  }
  return out.join('|');
}

function isPureCjk(str) {
  return /^[\u4e00-\u9fff]+$/.test(str);
}

// 简单 Levenshtein 编辑距离（用于英文专业长词拼写/ASR 音近模糊匹配）
function editDist(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const dp = Array.from({length: a.length + 1}, (_, i) => i);
  for (let j = 1; j <= b.length; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= a.length; i++) {
      const tmp = dp[i];
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1]);
      prev = tmp;
    }
  }
  return dp[a.length];
}

function formatSourceLabel(srcMeta, item) {
  if (!srcMeta) return item.source || '临床精编术语库';
  if (srcMeta.type === 'book') {
    const ed = srcMeta.edition ? `（${srcMeta.edition}）` : '';
    const pg = item.page ? ` p.${item.page}` : '';
    return `《${srcMeta.bookTitle}》${ed}${pg}`;
  }
  if (srcMeta.type === 'standard') {
    return item.code ? `WHO ICD-11 · ${item.code}` : 'WHO ICD-11 MMS';
  }
  return srcMeta.title || item.source || '';
}

let INDEX = null;

function buildIndex() {
  if (INDEX) return INDEX;
  const list = [];
  const zhMap = new Map();       // zh -> Entry
  const enMap = new Map();       // lower(en) -> Entry
  const aliasMap = new Map();    // lower(alias) -> Entry
  const phoneticMap = new Map(); // pinyinKey -> Entry[]
  const enFuzzyBuckets = new Map(); // `${firstChar}:${len}` -> Entry[]
  let sourcesMeta = {};
  let maxZhLen = 2;
  let maxEnWords = 1;
  const stats = {total: 0, tier1: 0, tier2: 0, byCategory: {}};

  const addPhonetic = (entry) => {
    if (!isPureCjk(entry.zh)) return;
    // Tier 1 精编核心词允许 2 字同音纠错（如“雪尿”→“血尿”）；Tier 2 仅允许 >=3 字医学专名同音纠错，防止 2 字日常口语误报
    const minLen = entry.tier === 1 ? 2 : 3;
    if (entry.zh.length < minLen || entry.zh.length > 10) return;
    const py = zhToPhonetic(entry.zh);
    if (!py || COMMON_PHRASE_PINYIN_BLOCK.has(py)) return;
    entry._zhPhonetic = py;
    if (!phoneticMap.has(py)) phoneticMap.set(py, []);
    phoneticMap.get(py).push(entry);
  };

  const registerEntry = (entry) => {
    list.push(entry);
    stats.total += 1;
    if (entry.tier === 1) stats.tier1 += 1; else stats.tier2 += 1;
    const cat = entry.category || 'term';
    stats.byCategory[cat] = (stats.byCategory[cat] || 0) + 1;

    if (entry.zh) {
      zhMap.set(entry.zh, entry);
      if (entry.zh.length > maxZhLen) maxZhLen = Math.min(16, entry.zh.length);
    }
    if (entry._enLower && entry._enLower.length >= 3 && !enMap.has(entry._enLower)) {
      enMap.set(entry._enLower, entry);
      if (entry._enWords.length > maxEnWords) maxEnWords = Math.min(4, entry._enWords.length);
    }
    for (const al of entry._aliasesLower) {
      if (al.length < 2) continue;
      if (!aliasMap.has(al)) aliasMap.set(al, entry);
      if (isPureCjk(al) && al.length <= 16 && !zhMap.has(al)) {
        zhMap.set(al, entry);
        if (al.length > maxZhLen) maxZhLen = Math.min(16, al.length);
      }
    }
    addPhonetic(entry);
    // 英文单词级模糊索引（仅长度 >= 7 的专业单英文词，如 hematuria / amoxicillin / metformin）
    if (entry._enWords.length === 1 && entry._enWords[0].length >= 7) {
      const w = entry._enWords[0];
      const bKey = `${w[0]}:${w.length}`;
      if (!enFuzzyBuckets.has(bKey)) enFuzzyBuckets.set(bKey, []);
      enFuzzyBuckets.get(bKey).push(entry);
    }
  };

  // 1. 加载 Tier 1 手工精编临床术语库
  try {
    const raw = JSON.parse(fs.readFileSync(GLOSSARY_PATH, 'utf8'));
    for (const item of Array.isArray(raw) ? raw : []) {
      const enLower = String(item.en || '').toLowerCase().trim();
      const enClean = enLower.replace(/\([^)]*\)/g, '').trim();
      const enWords = enClean.replace(/[^a-z0-9\s-]/g, '').split(/\s+/).filter(Boolean);
      registerEntry({
        ...item,
        tier: 1,
        category: item.category || 'term',
        source: item.source || '临床精编双语术语库',
        code: item.code || '',
        url: item.url || '',
        _enLower: enClean || enLower,
        _enWords: enWords,
        _aliasesLower: (item.aliases || []).map(a => String(a || '').toLowerCase().trim()).filter(Boolean),
      });
    }
  } catch { /* ignore */ }

  // 2. 加载 Tier 2 大规模权威医学/药物/ICD-11 词库
  try {
    const lex = JSON.parse(fs.readFileSync(LEXICON_PATH, 'utf8'));
    sourcesMeta = lex.sources || {};
    for (const item of Array.isArray(lex.terms) ? lex.terms : []) {
      const srcMeta = sourcesMeta[item.src] || null;
      const srcLabel = formatSourceLabel(srcMeta, item);
      // 若已在 Tier 1 精编库中存在，补充权威编码/来源/别名，不重复创建
      const existing = zhMap.get(item.zh);
      if (existing && existing.tier === 1 && existing.zh === item.zh) {
        if (item.code && !existing.code) existing.code = item.code;
        if (item.url && !existing.url) existing.url = item.url;
        if (srcLabel && existing.source === '临床精编双语术语库') existing.source = srcLabel;
        if (item.cat && existing.category === 'term') existing.category = item.cat;
        continue;
      }
      if (existing) continue;
      const enLower = String(item.en || '').toLowerCase().trim();
      const enWords = enLower.replace(/[^a-z0-9\s-]/g, '').split(/\s+/).filter(Boolean);
      const catLabel = CATEGORY_LABEL[item.cat] || '医学术语';
      const codeNote = item.code ? `（ICD-11: ${item.code}）` : '';
      registerEntry({
        zh: item.zh,
        en: item.en,
        aliases: item.aliases || [],
        dept: item.dept || ['全科'],
        category: item.cat || 'term',
        source: srcLabel,
        code: item.code || '',
        url: item.url || '',
        proNote: `${catLabel}术语${codeNote}，出处：${srcLabel}`,
        plainZh: '',
        plainEn: '',
        doctorTip: '',
        tier: 2,
        _enLower: enLower,
        _enWords: enWords,
        _aliasesLower: (item.aliases || []).map(a => String(a || '').toLowerCase().trim()).filter(Boolean),
      });
    }
  } catch { /* lexicon optional */ }

  // 同音候选排序：Tier 1 优先 > 药物/常见检查疾病优先 > 词条更短优先
  const catRank = {drug: 4, exam: 3, symptom: 3, disease: 2, procedure: 2, anatomy: 1, term: 1};
  for (const arr of phoneticMap.values()) {
    arr.sort((a, b) => (a.tier - b.tier) || ((catRank[b.category] || 0) - (catRank[a.category] || 0)) || (a.zh.length - b.zh.length));
  }

  INDEX = {list, zhMap, enMap, aliasMap, phoneticMap, enFuzzyBuckets, sourcesMeta, maxZhLen, maxEnWords, stats};
  return INDEX;
}

function pickBestPhoneticCandidate(candidates, dept) {
  if (!candidates || !candidates.length) return null;
  if (!dept || candidates.length === 1) return candidates[0];
  // 优先 Tier 1；同 Tier 内优先当前科室匹配
  const tier1 = candidates.find(c => c.tier === 1);
  if (tier1) return tier1;
  const deptHit = candidates.find(c => Array.isArray(c.dept) && c.dept.some(d => d.includes(dept) || dept.includes(d)));
  return deptHit || candidates[0];
}

// 纯本地对离线 ASR 文本做医学专名同音纠错（仅替换 >=3 字医学专名及 Tier 1 精编词，零误伤日常口语）
export function correctMedicalText(text, {dept = ''} = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return {correctedText: raw, corrections: []};
  const {zhMap, phoneticMap} = buildIndex();
  const corrections = [];

  const correctedText = raw.replace(/[\u4e00-\u9fff]{2,}/g, (run) => {
    let out = '';
    let i = 0;
    while (i < run.length) {
      // 1. 先检查当前位置是否已是精确命中的标准医学词（最长优先），若是则直接保留不纠偏
      let exactLen = 0;
      const maxCheck = Math.min(12, run.length - i);
      for (let len = maxCheck; len >= 2; len--) {
        if (zhMap.has(run.slice(i, i + len))) {
          exactLen = len;
          break;
        }
      }
      if (exactLen > 0) {
        out += run.slice(i, i + exactLen);
        i += exactLen;
        continue;
      }
      // 2. 尝试同音匹配（从最长 10 字到最短 2 字；2 字仅命中 Tier 1 核心术语）
      let matched = null;
      let matchLen = 0;
      const maxPy = Math.min(10, run.length - i);
      for (let len = maxPy; len >= 2; len--) {
        const seg = run.slice(i, i + len);
        const py = zhToPhonetic(seg);
        if (!py) continue;
        const cands = phoneticMap.get(py);
        if (!cands) continue;
        const cand = pickBestPhoneticCandidate(cands, dept);
        if (cand && cand.zh !== seg && (len >= 3 || cand.tier === 1)) {
          matched = cand;
          matchLen = len;
          break;
        }
      }
      if (matched) {
        const seg = run.slice(i, i + matchLen);
        out += matched.zh;
        corrections.push({
          from: seg,
          to: matched.zh,
          en: matched.en,
          category: CATEGORY_LABEL[matched.category] || '医学术语',
          source: matched.source,
        });
        i += matchLen;
      } else {
        out += run[i];
        i += 1;
      }
    }
    return out;
  });

  return {correctedText, corrections};
}

// 在给定字幕/文本中毫秒级匹配双语医学术语（精确 + 别名 + 全汉字同音纠错 + 英文拼写模糊）
export function matchTerms(text, {dept = '', role = 'interpreter', limit = 8} = {}) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const idx = buildIndex();
  const {zhMap, enMap, aliasMap, phoneticMap, enFuzzyBuckets, maxZhLen, maxEnWords} = idx;
  const hitMap = new Map(); // zh -> {item, matchType, matchedText, score}

  const recordHit = (item, matchType, matchedText, baseScore) => {
    let score = baseScore;
    if (item.tier === 1) score += 25;
    if (item.category === 'drug') score += 8;
    if (dept && Array.isArray(item.dept) && item.dept.some(d => d.includes(dept) || dept.includes(d))) {
      score += 15;
    }
    const prev = hitMap.get(item.zh);
    if (!prev || score > prev.score) {
      hitMap.set(item.zh, {item, matchType, matchedText, score});
    }
  };

  // 1. 中文精确滑窗 + 同音纠错滑窗（最长匹配优先，O(N * maxLen) 亚毫秒级）
  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    const covered = new Uint8Array(run.length);
    // 1a. 精确命中（最长优先，避免“急性阑尾炎”又拆出冗余短碎片）
    for (let len = Math.min(maxZhLen, run.length); len >= 2; len--) {
      for (let i = 0; i <= run.length - len; i++) {
        const seg = run.slice(i, i + len);
        const item = zhMap.get(seg);
        if (!item) continue;
        // 若该片段已被更长的精确命中完全覆盖，跳过
        let allCovered = true;
        for (let k = i; k < i + len; k++) if (!covered[k]) { allCovered = false; break; }
        if (allCovered) continue;
        const isAlias = seg !== item.zh;
        recordHit(item, isAlias ? 'alias' : 'exact_zh', seg, isAlias ? 90 : 100);
        for (let k = i; k < i + len; k++) covered[k] = 1;
      }
    }
    // 1b. 未覆盖区段做中文同音纠错
    for (let len = Math.min(10, run.length); len >= 2; len--) {
      for (let i = 0; i <= run.length - len; i++) {
        let anyCovered = false;
        for (let k = i; k < i + len; k++) if (covered[k]) { anyCovered = true; break; }
        if (anyCovered) continue;
        const seg = run.slice(i, i + len);
        const py = zhToPhonetic(seg);
        if (!py) continue;
        const cands = phoneticMap.get(py);
        if (!cands) continue;
        const item = pickBestPhoneticCandidate(cands, dept);
        if (!item || item.zh === seg) continue;
        if (len < 3 && item.tier !== 1) continue;
        recordHit(item, 'phonetic_zh', seg, 80);
        for (let k = i; k < i + len; k++) covered[k] = 1;
      }
    }
  }

  // 2. 英文精确词组（1..maxEnWords gram）与别名/缩写精确命中
  const lower = raw.toLowerCase();
  const enWordSeq = lower.match(/[a-z0-9][a-z0-9./-]*/g) || [];
  const exactMatchedTokens = new Set();
  for (let n = Math.min(maxEnWords, enWordSeq.length); n >= 1; n--) {
    for (let i = 0; i <= enWordSeq.length - n; i++) {
      const phrase = enWordSeq.slice(i, i + n).join(' ');
      if (phrase.length < 2) continue;
      const byEn = enMap.get(phrase);
      if (byEn) {
        recordHit(byEn, 'exact_en', phrase, 100);
        if (n === 1) exactMatchedTokens.add(phrase);
        continue;
      }
      const byAlias = aliasMap.get(phrase);
      if (byAlias) {
        recordHit(byAlias, 'alias', phrase, 90);
        if (n === 1) exactMatchedTokens.add(phrase);
      }
    }
  }

  // 3. 英文专业长词拼写/ASR 音近模糊纠错（仅对未精确命中的长度 >= 7 的词，按首字母+长度分桶快速查）
  for (const tok of enWordSeq) {
    if (tok.length < 7 || !/^[a-z-]+$/.test(tok) || exactMatchedTokens.has(tok)) continue;
    const maxD = tok.length >= 10 ? 2 : 1;
    let best = null;
    let bestD = 99;
    for (let len = tok.length - maxD; len <= tok.length + maxD; len++) {
      const bucket = enFuzzyBuckets.get(`${tok[0]}:${len}`);
      if (!bucket) continue;
      for (const item of bucket) {
        const d = editDist(tok, item._enWords[0]);
        if (d > 0 && d <= maxD && d < bestD) {
          bestD = d;
          best = item;
        }
      }
    }
    if (best) recordHit(best, 'fuzzy_en', tok, 75);
  }

  return [...hitMap.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({item, matchType, matchedText}) => ({
      zh: item.zh,
      en: item.en,
      category: CATEGORY_LABEL[item.category] || '医学术语',
      dept: item.dept || [],
      source: item.source || '',
      code: item.code || '',
      url: item.url || '',
      proNote: item.proNote || '',
      plainZh: item.plainZh || '',
      plainEn: item.plainEn || '',
      doctorTip: item.doctorTip || '',
      matchType,
      matchedText,
      corrected: matchType === 'phonetic_zh' || matchType === 'fuzzy_en',
      role,
    }));
}

// 导出指定科室的热词列表（优先 Tier 1 + 当前科室药物/核心疾病，供离线 ASR 偏置提准）
export function getHotwords(dept = '', {limit = 500} = {}) {
  const {list} = buildIndex();
  const filtered = dept
    ? list.filter(it => it.tier === 1 || (Array.isArray(it.dept) && it.dept.some(d => d.includes(dept) || dept.includes(d))))
    : list;
  const pool = filtered.length ? filtered : list;
  const ordered = [...pool].sort((a, b) => (a.tier - b.tier) || ((b.category === 'drug' ? 1 : 0) - (a.category === 'drug' ? 1 : 0)));
  const set = new Set();
  for (const it of ordered) {
    if (it.zh) set.add(it.zh);
    if (it.en && set.size < limit) set.add(it.en);
    for (const a of it.aliases || []) if (a && set.size < limit) set.add(a);
    if (set.size >= limit) break;
  }
  return [...set].slice(0, limit);
}

export function glossarySize() {
  return buildIndex().stats.total;
}

export function glossaryStats() {
  return {...buildIndex().stats};
}
