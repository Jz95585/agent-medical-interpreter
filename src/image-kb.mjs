// 医学教材配图结构化知识库检索模块（零依赖，为对话实时唤起与共享视图提供高精度语义召回）
// 数据源：data/image-kb.json（由 scripts/build-image-kb.py 提取人卫核心教材配图并经多模态大模型标注生成）
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const KB_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'image-kb.json');
const MODELS_3D_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'models-3d.json');

const CATEGORY_LABEL = {
  anatomy: '解剖结构图',
  exam: '体格检查/操作图',
  imaging: '医学影像图',
  pathology: '病理/机制示意图',
  procedure: '诊疗原理示意图',
};

// 临床高频口语/症状词 → 配图标准语义词桥接（如患者说「腰疼/肾结石」→ 关联「输尿管/肾/泌尿」）
const QUERY_BRIDGES = [
  {re: /肾结石|尿路结石|肾绞痛|血尿|排尿痛|碎石/, terms: ['肾', '输尿管', '膀胱', '泌尿', '尿路结石']},
  {re: /心梗|心肌梗死|胸痛|心绞痛|冠心病|支架/, terms: ['心脏', '冠状动脉', '心电图', '心肌梗死']},
  {re: /房颤|心律失常|心悸|心跳不齐|早搏/, terms: ['心传导', '心电图', '心脏', '心房颤动']},
  {re: /哮喘|慢阻肺|气喘|喘息|咳嗽|肺气肿|呼吸困难/, terms: ['气管', '支气管', '肺', '哮喘', '胸片']},
  {re: /胃痛|胃炎|胃溃疡|反酸|胃镜|烧心/, terms: ['胃', '十二指肠', '食管', '消化']},
  {re: /胆结石|胆囊炎|右上腹痛|黄疸|肝硬化/, terms: ['肝', '胆囊', '胆管', '胰腺']},
  {re: /阑尾炎|右下腹痛|麦氏点/, terms: ['阑尾', '盲肠', '腹部']},
  {re: /偏头痛|中风|脑卒中|头晕|脑出血|脑梗|核磁|磁共振/, terms: ['脑', '大脑', '脑血管', 'MRI', '颅脑']},
  {re: /腰椎间盘|腰痛|背痛|颈椎病|骨关节炎|膝盖痛|关节痛|骨折/, terms: ['脊柱', '腰椎', '膝关节', '骨骼', '关节']},
  {re: /甲状腺|甲亢|甲减|脖子粗|糖尿病|胰岛素/, terms: ['甲状腺', '胰岛', '内分泌']},
  {re: /听诊|触诊|血压|体格检查|穿刺|心电图|B超|彩超|CT|X光|胸片/i, terms: ['听诊', '触诊', '穿刺', '心电图', '超声', 'CT', 'X线']},
  {re: /视力|眼痛|青光眼|白内障|近视|散光|视网膜|耳鸣|中耳炎|鼻窦炎|咽痛|眩晕/, terms: ['眼球', '视网膜', '角膜', '晶状体', '耳', '鼓膜', '鼻窦', '咽', '喉']},
  {re: /月经|怀孕|妊娠|分娩|产检|子宫|卵巢|宫颈|多囊|乳腺|乳房|脱垂/, terms: ['子宫', '卵巢', '盆腔', '乳腺', '胎盘', '分娩', '宫颈']},
  {re: /皮肤|皮疹|湿疹|荨麻疹|痤疮|痘痘|头癣|真菌|红斑狼疮|瘙痒/, terms: ['皮肤', '表皮', '真皮', '皮疹', '痤疮', '皮肤病']},
  {re: /牙痛|牙齿|龋齿|蛀牙|乳牙|恒牙|智齿|腮腺|下颌|口腔/, terms: ['恒牙', '乳牙', '牙齿', '腮腺', '上颌骨', '下颌骨']},
  {re: /小儿|新生儿|婴儿|儿童|黄疸|佝偻病|先心病|室间隔缺损/, terms: ['新生儿', '婴幼儿', '小儿', '黄疸', '室间隔缺损', '佝偻病']},
  {re: /针灸|经络|穴位|任脉|督脉|膀胱经|舌苔|脉象|中医/, terms: ['经络', '腧穴', '督脉', '任脉', '膀胱经', '脉波', '舌']},
  {re: /心肺复苏|急救|步态|康复|偏瘫|支架|动脉瘤/, terms: ['步态', '康复', '心肺复苏', '支架', '动脉瘤']},
  {re: /前列腺|尿频|尿急|夜尿|排尿困难|排尿不畅|增生/, terms: ['前列腺', '膀胱', '泌尿']},
  {re: /大肠|结肠|直肠|肠镜|息肉|便秘|小肠|肠梗阻|肠炎|脾|脾大|脾破裂/, terms: ['大肠', '结肠', '小肠', '脾', '消化']},
  {re: /声带|声音嘶哑|喉炎|喉镜|气管插管|气切|支气管镜/, terms: ['喉', '气管', '支气管', '呼吸']},
];

let CACHE = null;

function loadImageKB() {
  if (CACHE) return CACHE;
  try {
    const raw = JSON.parse(fs.readFileSync(KB_PATH, 'utf8'));
    const images = (Array.isArray(raw.images) ? raw.images : []).map(it => {
      const m = it.metadata || {};
      const ed = m.edition ? `（${m.edition}）` : '';
      const fig = m.figureNumber ? ` ${m.figureNumber}` : '';
      const pg = m.pageStart ? `，第 ${m.pageStart} 页` : '';
      return {
        ...it,
        categoryLabel: CATEGORY_LABEL[it.category] || '医学教学图',
        sourceLabel: m.title ? `《${m.title}》${ed}${fig}${pg}` : (it.rawCaption || ''),
        _kwLower: (it.keywords || []).map(k => String(k || '').toLowerCase()).filter(Boolean),
        _titleLower: `${it.title || ''} ${it.enTitle || ''}`.toLowerCase(),
        _descLower: `${it.visualDescription || ''} ${it.rawCaption || ''}`.toLowerCase(),
      };
    });
    CACHE = {vlmModel: raw.vlmModel || '', stats: raw.stats || {total: images.length}, images};
  } catch {
    CACHE = {vlmModel: '', stats: {total: 0}, images: []};
  }
  return CACHE;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 泛用非特异性词：避免因「解剖/结构/位置/影像/检查/疼痛」等泛词把无关器官图排到前面
const GENERIC_KWS = new Set([
  '解剖', '解剖结构', '解剖图', '解剖位置', '示意图', '模式图', '位置', '结构', '影像', '影像学',
  '检查', '体格检查', '正常', '正常解剖', '临床', '诊断', '治疗', '疼痛', '症状', '病变', '疾病',
  '医学影像', '断面', '切面', 'anatomy', 'normal', 'structure', 'imaging', 'examination', 'diagram',
]);

function matchKeywordInText(lowerText, kw) {
  if (!kw || GENERIC_KWS.has(kw)) return false;
  if (/^[a-z0-9\s-]+$/i.test(kw)) {
    if (kw.length < 2) return false;
    return new RegExp(`\\b${escapeRe(kw)}\\b`, 'i').test(lowerText);
  }
  return kw.length >= 2 && lowerText.includes(kw);
}

// 语义/关键词混合检索医学配图（默认 minScore=10 防无关寒暄误弹窗）
export function searchImages(query, {dept = '', limit = 3, minScore = 10, excludeIds = []} = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const {images} = loadImageKB();
  if (!images.length) return [];

  const lower = q.toLowerCase();
  const excluded = new Set(excludeIds || []);

  // 扩展桥接词（仅作补充加权，直接特异性关键词命中占主导）
  const bridgeTerms = new Set();
  for (const b of QUERY_BRIDGES) {
    if (b.re.test(q)) {
      for (const t of b.terms) bridgeTerms.add(t.toLowerCase());
    }
  }
  const tokens = q
    .split(/[\s,，。？！、；;:/()（）]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s.length >= 2 && !GENERIC_KWS.has(s));

  const scored = [];
  for (const img of images) {
    if (excluded.has(img.id)) continue;
    let score = 0;
    const matchedKeywords = [];

    // 1. 直接命中配图 VLM 特异性关键词（若该关键词也出现在图题核心中，双倍加权）
    for (const kw of img._kwLower) {
      if (matchKeywordInText(lower, kw)) {
        const inTitle = img._titleLower.includes(kw);
        score += (kw.length >= 4 ? 14 : 10) + (inTitle ? 10 : 0);
        matchedKeywords.push(kw);
      }
    }
    // 2. 输入切分 token 命中标题或描述
    for (const tok of tokens) {
      if (img._titleLower.includes(tok)) {
        score += 10;
        if (!matchedKeywords.includes(tok)) matchedKeywords.push(tok);
      } else if (img._descLower.includes(tok)) {
        score += 3;
      }
    }
    // 3. 临床口语桥接词命中（辅助召回，命中标题核心部位权重更高）
    let bridgeScore = 0;
    for (const bt of bridgeTerms) {
      if (img._titleLower.includes(bt)) bridgeScore += 6;
      else if (img._kwLower.some(k => !GENERIC_KWS.has(k) && k.includes(bt))) bridgeScore += 3;
    }
    score += Math.min(14, bridgeScore);

    if (score < minScore) continue;
    // 4. 科室加权（仅在内容已达标后排序加分，避免空科室乱弹图）
    if (dept && Array.isArray(img.dept) && img.dept.some(d => d.includes(dept) || dept.includes(d))) {
      score += 4;
    }

    scored.push({score, img, matchedKeywords: matchedKeywords.slice(0, 5)});
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({score, img, matchedKeywords}) => ({
    id: img.id,
    imageUrl: img.imageUrl,
    width: img.width,
    height: img.height,
    bucket: img.bucket,
    title: img.title,
    enTitle: img.enTitle,
    category: img.category,
    categoryLabel: img.categoryLabel,
    dept: img.dept,
    visualDescription: img.visualDescription,
    patientExplainZh: img.patientExplainZh,
    patientExplainEn: img.patientExplainEn,
    interpreterTip: img.interpreterTip,
    keywords: img.keywords,
    sourceLabel: img.sourceLabel,
    metadata: img.metadata,
    matchedKeywords,
    score,
  }));
}

export function listImages({category = '', dept = ''} = {}) {
  const {images} = loadImageKB();
  return images
    .filter(it => (!category || it.category === category))
    .filter(it => (!dept || (Array.isArray(it.dept) && it.dept.some(d => d.includes(dept) || dept.includes(d)))))
    .map(({_kwLower, _titleLower, _descLower, ...rest}) => rest);
}

export function getImageById(id) {
  const {images} = loadImageKB();
  const found = images.find(it => it.id === id);
  if (!found) return null;
  const {_kwLower, _titleLower, _descLower, ...rest} = found;
  return rest;
}

export function imageKbStats() {
  const {vlmModel, stats, images} = loadImageKB();
  const byCategory = {};
  const byBucket = {};
  for (const it of images) {
    byCategory[it.category] = (byCategory[it.category] || 0) + 1;
    byBucket[it.bucket] = (byBucket[it.bucket] || 0) + 1;
  }
  return {total: images.length, vlmModel, byCategory, byBucket, rawStats: stats};
}

// ─── 3D 交互式人体器官模型库（NIH HuBMAP Human Reference Atlas, CC-BY 4.0, 本地 GLB）───
let CACHE_3D = null;

function load3dModels() {
  if (CACHE_3D) return CACHE_3D;
  try {
    const raw = JSON.parse(fs.readFileSync(MODELS_3D_PATH, 'utf8'));
    const models = (Array.isArray(raw.models) ? raw.models : []).map(it => ({
      ...it,
      is3d: true,
      categoryLabel: it.categoryLabel || '3D 立体器官模型',
      _kwLower: (it.keywords || []).map(k => String(k || '').toLowerCase()).filter(Boolean),
      _titleLower: `${it.title || ''} ${it.enTitle || ''}`.toLowerCase(),
      _descLower: `${it.visualDescription || ''} ${it.patientExplainZh || ''} ${it.patientExplainEn || ''}`.toLowerCase(),
    }));
    CACHE_3D = {
      version: raw.version || '1.0',
      license: raw.license || 'CC-BY 4.0',
      stats: raw.stats || {total: models.length},
      models,
    };
  } catch {
    CACHE_3D = {version: '1.0', license: '', stats: {total: 0, totalMB: 0}, models: []};
  }
  return CACHE_3D;
}

export function list3dModels({dept = ''} = {}) {
  const {models} = load3dModels();
  return models
    .filter(it => (!dept || (Array.isArray(it.dept) && it.dept.some(d => d.includes(dept) || dept.includes(d)))))
    .map(({_kwLower, _titleLower, _descLower, ...rest}) => rest);
}

export function get3dModelById(id) {
  const {models} = load3dModels();
  const found = models.find(it => it.id === id);
  if (!found) return null;
  const {_kwLower, _titleLower, _descLower, ...rest} = found;
  return rest;
}

export function search3dModels(query, {dept = '', limit = 6, minScore = 8, excludeIds = []} = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const {models} = load3dModels();
  if (!models.length) return [];

  const lower = q.toLowerCase();
  const excluded = new Set(excludeIds || []);
  const bridgeTerms = new Set();
  for (const b of QUERY_BRIDGES) {
    if (b.re.test(q)) {
      for (const t of b.terms) bridgeTerms.add(t.toLowerCase());
    }
  }
  const tokens = q
    .split(/[\s,，。？！、；;:/()（）]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s.length >= 2 && !GENERIC_KWS.has(s));

  const scored = [];
  for (const m of models) {
    if (excluded.has(m.id)) continue;
    let score = 0;
    const matchedKeywords = [];
    for (const kw of m._kwLower) {
      if (matchKeywordInText(lower, kw)) {
        const inTitle = m._titleLower.includes(kw);
        score += (kw.length >= 4 ? 14 : 10) + (inTitle ? 10 : 0);
        matchedKeywords.push(kw);
      }
    }
    for (const tok of tokens) {
      if (m._titleLower.includes(tok)) {
        score += 10;
        if (!matchedKeywords.includes(tok)) matchedKeywords.push(tok);
      } else if (m._descLower.includes(tok)) {
        score += 4;
      }
    }
    let bridgeScore = 0;
    for (const bt of bridgeTerms) {
      if (m._titleLower.includes(bt)) bridgeScore += 8;
      else if (m._kwLower.some(k => !GENERIC_KWS.has(k) && k.includes(bt))) bridgeScore += 4;
    }
    score += Math.min(14, bridgeScore);
    if (score < minScore) continue;
    if (dept && Array.isArray(m.dept) && m.dept.some(d => d.includes(dept) || dept.includes(d))) {
      score += 4;
    }
    scored.push({score, m, matchedKeywords: matchedKeywords.slice(0, 5)});
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({score, m, matchedKeywords}) => {
    const {_kwLower, _titleLower, _descLower, ...rest} = m;
    return {...rest, matchedKeywords, score};
  });
}

export function models3dStats() {
  const {version, license, stats, models} = load3dModels();
  const totalMB = Number(stats.totalMB || models.reduce((s, m) => s + (m.sizeMB || 0), 0).toFixed(2));
  return {total: models.length, totalMB, version, license};
}
