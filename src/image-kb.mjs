// 医学教材配图结构化知识库检索模块（零依赖，为对话实时唤起与共享视图提供高精度语义召回）
// 数据源：data/image-kb.json（由 scripts/build-image-kb.py 提取人卫核心教材配图并经多模态大模型标注生成）
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {callModel, parseJSON} from './llm.mjs';

const KB_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'image-kb.json');
const MODELS_3D_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'models-3d.json');

const CATEGORY_LABEL = {
  anatomy: '解剖结构图',
  exam: '体格检查/操作图',
  imaging: '医学影像图',
  pathology: '病理/机制示意图',
  procedure: '诊疗原理示意图',
  medication: '临床用药与给药图示',
};

// 临床高频口语/症状词 → 配图标准语义词桥接（按疾病/器官精准映射，避免泛化拉出同科异病图如膀胱癌/前列腺癌）
const QUERY_BRIDGES = [
  {re: /肾结石|尿路结石|肾绞痛|碎石|输尿管|kidney\s*stone|renal\s*calcul|ureter/i, terms: ['肾', '输尿管', '尿路结石', '肾脏']},
  {re: /前列腺|prostate/i, terms: ['前列腺']},
  {re: /心梗|心肌梗死|心绞痛|冠心病|冠状动脉|心脏支架|coronary|myocardial|angina/i, terms: ['心脏', '冠状动脉', '心电图', '心肌梗死']},
  {re: /房颤|心律失常|心电图|atrial\s*fibrillation|arrhythmia|ecg|ekg/i, terms: ['心传导', '心电图', '心脏', '心房颤动']},
  {re: /哮喘|慢阻肺|肺气肿|支气管扩张|支气管哮喘|asthma|copd|bronch/i, terms: ['气管', '支气管', '肺', '哮喘']},
  {re: /胃痛|胃炎|胃溃疡|反酸|胃镜|十二指肠|gastritis|gastric\s*ulcer|endoscop/i, terms: ['胃', '十二指肠', '食管']},
  {re: /胆结石|胆囊炎|胆管|肝硬化|肝炎|脂肪肝|gallstone|cholecystitis|cirrhosis/i, terms: ['肝', '胆囊', '胆管']},
  {re: /阑尾炎|麦氏点|appendicitis/i, terms: ['阑尾', '盲肠']},
  {re: /结肠|直肠|肠镜|息肉|肠梗阻|脾破裂|colon|rectum|colonoscop/i, terms: ['大肠', '结肠', '小肠', '脾']},
  {re: /中风|脑卒中|脑出血|脑梗|颅脑|stroke|cerebral/i, terms: ['脑', '大脑', '脑血管', '颅脑']},
  {re: /膝关节|半月板|前交叉韧带|膝关节骨关节炎|全膝关节置换|knee|meniscus|osteoarthritis/i, terms: ['膝关节', '半月板', '骨关节炎']},
  {re: /腰椎间盘|椎间盘突出|坐骨神经痛|颈椎病|脊柱侧弯|disc\s*herniation|sciatica|spine/i, terms: ['脊柱', '腰椎', '颈椎']},
  {re: /髋关节|股骨头|骨折|关节脱位|hip\s*joint|fracture/i, terms: ['髋关节', '骨折', '骨骼']},
  {re: /甲状腺|甲亢|甲减|thyroid/i, terms: ['甲状腺']},
  {re: /糖尿病|胰岛素|高血糖|低血糖|胰腺炎|diabetes|insulin|pancreas/i, terms: ['胰岛', '胰腺']},
  {re: /青光眼|白内障|视网膜|角膜|眼底|glaucoma|cataract|retina|cornea/i, terms: ['眼球', '视网膜', '角膜', '晶状体']},
  {re: /中耳炎|鼓膜|鼻窦炎|扁桃体|声带|喉炎|喉镜|otitis|tympanic|sinusitis|tonsil|vocal/i, terms: ['耳', '鼓膜', '鼻窦', '咽', '喉']},
  {re: /气管插管|气切|支气管镜|intubation|bronchoscop/i, terms: ['气管', '支气管', '喉']},
  {re: /怀孕|妊娠|分娩|产检|子宫|卵巢|宫颈|多囊|乳腺|乳房|脱垂|pregnan|uterus|ovary|cervix|breast/i, terms: ['子宫', '卵巢', '盆腔', '乳腺', '胎盘', '分娩', '宫颈']},
  {re: /湿疹|荨麻疹|痤疮|头癣|红斑狼疮|eczema|urticaria|acne/i, terms: ['皮肤', '表皮', '真皮', '皮疹', '痤疮']},
  {re: /牙痛|牙齿|龋齿|乳牙|恒牙|智齿|腮腺|下颌|tooth|dental|parotid|mandible/i, terms: ['恒牙', '乳牙', '牙齿', '腮腺', '上颌骨', '下颌骨']},
  {re: /新生儿|佝偻病|先心病|室间隔缺损|neonat|rickets|vsd/i, terms: ['新生儿', '婴幼儿', '室间隔缺损', '佝偻病']},
  {re: /针灸|经络|穴位|任脉|督脉|膀胱经|舌苔|脉象|中医|acupuncture|meridian/i, terms: ['经络', '腧穴', '督脉', '任脉', '膀胱经', '脉波', '舌']},
  {re: /心肺复苏|步态|康复训练|偏瘫康复|动脉瘤|cpr|rehab|aneurysm/i, terms: ['步态', '康复', '心肺复苏', '动脉瘤']},
];

// 专科归属簇：用于对话/Copilot 自动唤起时的科室相关性硬门控，杜绝泌尿外科误弹骨科/眼科/妇科/口腔科配图
const DEPT_GROUPS = [
  ['泌尿外科', '肾内科'],
  ['骨科', '关节外科', '运动医学科', '康复医学科', '脊柱外科'],
  ['心血管内科', '心脏外科', '心内科', '心外科', '血管外科'],
  ['呼吸内科', '呼吸与危重症医学科', '胸外科'],
  ['消化内科', '普外科', '肝胆外科', '胃肠外科', '肛肠科'],
  ['神经内科', '神经外科'],
  ['内分泌科', '内分泌代谢科'],
  ['妇产科', '妇科', '产科', '乳腺外科'],
  ['眼科'],
  ['耳鼻咽喉头颈外科', '耳鼻喉科'],
  ['口腔科', '口腔颌面外科'],
  ['皮肤科', '皮肤性病科'],
  ['儿科', '新生儿科', '小儿外科'],
  ['中医科', '针灸科'],
  ['传染病科', '感染科'],
];
const CROSS_CUTTING_DEPTS = new Set(['急诊科', '全科', '全科医学科', '内科', '外科', '影像科', '放射科', '超声科', '核医学科', '麻醉科', '检验科', '国际门诊前台']);

function deptFamilyIndex(deptName) {
  const d = String(deptName || '').trim();
  if (!d) return -1;
  for (let i = 0; i < DEPT_GROUPS.length; i++) {
    if (DEPT_GROUPS[i].some(x => x === d || d.includes(x) || x.includes(d))) return i;
  }
  return -1;
}

// 判定配图/模型所属科室列表与当前问诊科室的兼容性：'exact' | 'family' | 'neutral' | 'mismatch'
function evaluateDeptCompat(itemDepts, sessionDept) {
  const sd = String(sessionDept || '').trim();
  if (!sd || CROSS_CUTTING_DEPTS.has(sd)) return 'neutral';
  const list = Array.isArray(itemDepts) ? itemDepts.map(x => String(x || '').trim()).filter(Boolean) : [];
  if (!list.length) return 'neutral';
  if (list.some(d => d === sd || d.includes(sd) || sd.includes(d))) return 'exact';
  const sFam = deptFamilyIndex(sd);
  if (sFam >= 0) {
    if (list.some(d => deptFamilyIndex(d) === sFam)) return 'family';
    // 若配图明确归属于某个其他专科（非纯通用检查科），则判为跨科不兼容
    const hasSpecificOtherFam = list.some(d => {
      const f = deptFamilyIndex(d);
      return f >= 0 && f !== sFam;
    });
    if (hasSpecificOtherFam) return 'mismatch';
  }
  return 'neutral';
}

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
  '医学影像', '断面', '切面', '诊断学', '影像学检查', '物理检查', '体征',
  'anatomy', 'normal', 'structure', 'imaging', 'examination', 'diagram', 'physical examination',
]);

// 纯检查模态/操作修饰词：绝不能单独触发某张无关器官的图（如只提“CT/超声/X光”就弹出腮腺瘤CT或妇科超声），
// 只能在该图已经命中具体器官/疾病特异性词后作为排序加分项
const MODALITY_KWS = new Set([
  'ct', 'mri', '磁共振', '核磁', '核磁共振', 'x线', 'x光', 'x-ray', 'xray', '平片', '胸片', '造影',
  '超声', 'b超', '彩超', 'ultrasound', '超声引导', 'ultrasound-guided',
  'spect', 'spect/ct', 'pet', 'pet/ct', '核医学', 'nuclear medicine', '放射性浓聚',
  '穿刺', '穿刺针', '听诊', '触诊', '叩诊', '视诊', '麻醉', 'anesthesia', '手术', '术后', '术前',
  '术后x线', 'postoperative radiograph', 'radiograph', '儿科', '内科', '外科', '骨科',
]);

// 跨科泛发非特异性症状：单提“腰痛/头晕/咳嗽/胸痛/腹痛”等不应跨科强行唤起某专科特异疾病图（如泌尿外科提腰痛不弹腰椎间盘/膝关节）
const BROAD_SYMPTOM_KWS = new Set([
  '腰痛', '背痛', '腰背痛', '下背痛', '腹痛', '胸痛', '头晕', '头痛', '发热', '发烧', '乏力',
  '恶心', '呕吐', '水肿', '咳嗽', '呼吸困难', '瘙痒', '出血', '肿胀', '麻木', '炎症', '感染',
  'pain', 'fever', 'cough', 'dizziness', 'dyspnea', 'nausea', 'vomiting', 'fatigue', 'edema',
]);

function matchKeywordInText(lowerText, kw) {
  if (!kw || GENERIC_KWS.has(kw)) return false;
  if (/^[a-z0-9\s/-]+$/i.test(kw)) {
    if (kw.length < 2) return false;
    return new RegExp(`\\b${escapeRe(kw)}\\b`, 'i').test(lowerText);
  }
  return kw.length >= 2 && lowerText.includes(kw);
}

// 统一检索引擎（2D 配图与 3D 器官模型共用）：
// - strictDept=true（对话自动唤起 & Copilot 实时监听）：启用检查模态防单独触发 + 跨科硬门控，杜绝图文不符
// - strictDept=false（手动共享图鉴搜索）：允许跨全库自由查图，但依然防止纯模态词把无关器官顶到首位
function rankVisualItems(items, query, {dept = '', limit = 3, minScore = 10, excludeIds = [], strictDept = false, is3d = false, categories = null} = {}) {
  const q = String(query || '').trim();
  if (!q || !items.length) return [];

  const lower = q.toLowerCase();
  const excluded = new Set(excludeIds || []);
  const catSet = Array.isArray(categories) && categories.length ? new Set(categories) : null;

  // 扩展桥接词（仅作补充加权，且在 strictDept 模式下不得突破跨科门控）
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
  for (const item of items) {
    if (excluded.has(item.id)) continue;
    if (catSet && !catSet.has(item.category)) continue;
    const deptCompat = evaluateDeptCompat(item.dept, dept);

    let specificScore = 0;      // 具体器官/疾病/解剖词得分（核心依据）
    let directTitleSpec = 0;    // 标题直接命中具体器官/疾病词得分（跨科例外判断用）
    let symptomScore = 0;       // 泛发症状词得分
    let modalityScore = 0;      // 检查模态修饰词得分（仅在 specificScore > 0 时生效）
    const matchedKeywords = [];

    // 1. 直接命中条目关键词（区分：特异性器官/疾病词 vs 检查模态词 vs 泛发症状词）
    for (const kw of item._kwLower) {
      if (!matchKeywordInText(lower, kw)) continue;
      const inTitle = item._titleLower.includes(kw);
      if (MODALITY_KWS.has(kw)) {
        modalityScore += inTitle ? 4 : 2;
        if (!strictDept) matchedKeywords.push(kw);
      } else if (BROAD_SYMPTOM_KWS.has(kw)) {
        symptomScore += inTitle ? 6 : 4;
        matchedKeywords.push(kw);
      } else {
        const pts = (kw.length >= 4 ? 14 : 10) + (inTitle ? 10 : 0);
        specificScore += pts;
        if (inTitle) directTitleSpec += pts;
        matchedKeywords.push(kw);
      }
    }

    // 2. 输入切分 token 命中标题或描述（同样跳过纯模态词与泛词）
    for (const tok of tokens) {
      if (MODALITY_KWS.has(tok)) {
        if (item._titleLower.includes(tok)) modalityScore += 3;
        continue;
      }
      if (BROAD_SYMPTOM_KWS.has(tok)) {
        if (item._titleLower.includes(tok)) symptomScore += 5;
        continue;
      }
      if (item._titleLower.includes(tok)) {
        specificScore += 10;
        directTitleSpec += 10;
        if (!matchedKeywords.includes(tok)) matchedKeywords.push(tok);
      } else if (item._descLower.includes(tok)) {
        specificScore += (is3d ? 4 : 3);
      }
    }

    // 3. 临床口语桥接词命中（辅助召回，命中标题核心部位权重更高）
    let bridgeScore = 0;
    for (const bt of bridgeTerms) {
      if (MODALITY_KWS.has(bt)) continue;
      if (item._titleLower.includes(bt)) bridgeScore += (is3d ? 8 : 6);
      else if (item._kwLower.some(k => !GENERIC_KWS.has(k) && !MODALITY_KWS.has(k) && k.includes(bt))) bridgeScore += (is3d ? 4 : 3);
    }
    bridgeScore = Math.min(14, bridgeScore);

    // 模态词硬约束：如果既没有命中特异性器官/疾病词，也没有命中桥接词，纯靠“CT/超声/X光”绝不唤起无关器官图
    // （手动搜索模式下允许搜“心电图/CT/超声”看相关图，但自动唤起 strictDept 必须有器官/疾病特异性支撑）
    const hasCoreEvidence = (specificScore + bridgeScore) > 0;
    if (strictDept && !hasCoreEvidence) continue;

    // 跨科门控（strictDept=true 且当前会话已知专科）：
    // 若配图属于冲突专科（如泌尿外科时碰到骨科膝关节/眼科视网膜/妇科卵巢/口腔腮腺），
    // 除非对话中非常明确地直呼了该图标题核心器官/病名（directTitleSpec >= 20，如直说“膝关节骨关节炎”），否则直接拦截！
    if (strictDept && deptCompat === 'mismatch') {
      if (directTitleSpec < 20) continue;
    }

    let score = specificScore + bridgeScore + Math.min(8, symptomScore);
    if (hasCoreEvidence) {
      score += Math.min(6, modalityScore);
    } else if (!strictDept) {
      // 手动搜纯检查模态词（如在图鉴里直接搜“CT”或“超声”）：给予基础召回分
      score += Math.min(12, modalityScore * 2);
    }

    if (strictDept && deptCompat === 'mismatch') {
      score -= 10;
    }

    if (score < minScore) continue;

    // 4. 科室亲和度加权（同科优先排在最前）
    if (deptCompat === 'exact') score += 8;
    else if (deptCompat === 'family') score += 4;

    scored.push({score, item, matchedKeywords: [...new Set(matchedKeywords)].slice(0, 5)});
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// 语义/关键词混合检索医学配图（默认 minScore=10 防无关寒暄误弹窗；自动唤起请传 strictDept: true）
export function searchImages(query, {dept = '', limit = 3, minScore = 10, excludeIds = [], strictDept = false, categories = null} = {}) {
  const {images} = loadImageKB();
  return rankVisualItems(images, query, {dept, limit, minScore, excludeIds, strictDept, is3d: false, categories})
    .map(({score, item: img, matchedKeywords}) => ({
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

export function search3dModels(query, {dept = '', limit = 6, minScore = 8, excludeIds = [], strictDept = false} = {}) {
  const {models} = load3dModels();
  return rankVisualItems(models, query, {dept, limit, minScore, excludeIds, strictDept, is3d: true})
    .map(({score, item: m, matchedKeywords}) => {
      const {_kwLower, _titleLower, _descLower, ...rest} = m;
      return {...rest, matchedKeywords, score};
    });
}

export function models3dStats() {
  const {version, license, stats, models} = load3dModels();
  const totalMB = Number(stats.totalMB || models.reduce((s, m) => s + (m.sizeMB || 0), 0).toFixed(2));
  return {total: models.length, totalMB, version, license};
}

// ─── 角色门控 + 两阶段（粗排 Top5 + 轻量 LLM 上下文语义裁判）精准唤起 ───
const MEDICATION_RE = /吃.{0,4}药|服药|服用|口服|外用|含服|滴眼|滴鼻|吸入器?|雾化|胰岛素|注射笔?|贴剂|胶囊|片剂|颗粒|药片|药水|药膏|处方|止痛药|消炎药|抗生素|降压药|降糖药|退烧药|布洛芬|阿司匹林|对乙酰氨基酚|阿莫西林|头孢|二甲双胍|硝苯地平|塞来昔布|硝酸甘油|激素|medication|medicine|drug|pill|tablet|capsule|inhaler|nebuliz|insulin|injection|eyedrop|ointment|prescri|dosage|\b\d+\s*mg\b|ibuprofen|aspirin|acetaminophen|paracetamol|metformin|amoxicillin|antibiotic|steroid/i;

const DOCTOR_VISUAL_INTENT_RE = /解剖|位置|结构|器官|血管|神经|骨骼|关节|结石|梗阻|机制|原理|示意图|模型|看看|检查|造影|彩超|超声|b超|ct|mri|核磁|x线|x光|心电图|胃镜|肠镜|触诊|听诊|穿刺|手术|置换|支架|插管|康复|步态|怀疑|考虑|诊断|治疗|方案|用药|服药|注射|吸入|anatomy|organ|structure|stone|blockage|scan|ultrasound|x-?ray|mri|\bct\b|ecg|ekg|endoscop|exam|diagnos|suspect|treat|surgery|stent|inhaler|insulin|medicat/i;

export function hasMedicationMention(text) {
  return MEDICATION_RE.test(String(text || ''));
}

export function hasDoctorVisualIntent(text) {
  return DOCTOR_VISUAL_INTENT_RE.test(String(text || ''));
}

/**
 * 问诊对话中的精准视觉辅助唤起（四层漏斗）：
 * 1. 角色严格隔离：原则上仅在医生话轮唤起；译员/前台永不触发；患者仅在明确提及用药信息时走专属 medication 通道（绝不硬凑解剖/影像图）
 * 2. 话轮意图门控：医生纯寒暄/例行问病史直接跳过
 * 3. 本地专科粗排 Top 5（含 2D 配图与 3D 器官模型）
 * 4. 轻量 LLM 上下文语义裁判：结合科室、核心疾病、近期上下文与候选图描述做严格筛选，宁缺毋滥（无高度相关图必须返回 null）
 */
export async function selectVisualAidWithContext(env, {
  speaker = 'doctor',
  text = '',
  dept = '',
  disease = '',
  recentLog = [],
  excludeIds = [],
  signal = undefined,
} = {}) {
  const utterance = String(text || '').trim();
  if (!utterance) return [];

  // 1. 角色门控：译员与前台绝不主动弹图；患者仅限用药信息专属通道（方案 B：严格只查 medication 分类）
  if (speaker !== 'doctor' && speaker !== 'patient') return [];

  let candidates = [];
  if (speaker === 'patient') {
    if (!hasMedicationMention(utterance)) return [];
    candidates = searchImages(utterance, {
      dept,
      limit: 5,
      minScore: 12,
      excludeIds,
      strictDept: true,
      categories: ['medication'],
    });
  } else {
    if (!hasDoctorVisualIntent(utterance)) return [];
    const imgHits = searchImages(utterance, {
      dept,
      limit: 4,
      minScore: 16,
      excludeIds,
      strictDept: true,
    });
    const shown3dCount = (excludeIds || []).filter(id => String(id).startsWith('3d_')).length;
    const m3dHits = shown3dCount < 1
      ? search3dModels(utterance, {dept, limit: 1, minScore: 18, excludeIds, strictDept: true})
      : [];
    const seen = new Set();
    for (const item of [...imgHits, ...m3dHits]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        candidates.push(item);
      }
    }
    candidates = candidates.slice(0, 5);
  }

  if (!candidates.length) return [];

  // 干跑模式：无需调用外部模型，仅在高置信度时返回首条
  if (!env || env.DRY_RUN === '1') {
    const top = candidates[0];
    return top && top.score >= 20 ? [top] : [];
  }

  // 2. 轻量 LLM 上下文语义裁判（宁缺毋滥，严禁同科异病/脱离上下文强行弹图）
  const contextLines = (Array.isArray(recentLog) ? recentLog : [])
    .filter(e => e && e.content && e.stage !== 'intake')
    .slice(-4)
    .map(e => `${e.role === 'doctor' ? '医生' : e.role === 'patient' ? '患者' : '译员'}：${String(e.content).slice(0, 120)}`)
    .join('\n');

  const candSummary = candidates.map((c, idx) => (
    `${idx + 1}. id="${c.id}" | 类型=${c.is3d ? '3D器官模型' : c.categoryLabel} | 标题=${c.title} | 科室=${(c.dept || []).join('/')} | 内容=${String(c.visualDescription || c.patientExplainZh || '').slice(0, 120)}`
  )).join('\n');

  const roleLabel = speaker === 'patient' ? '患者（提及用药信息）' : '医生';
  try {
    const r = await callModel(env, [
      {
        role: 'system',
        content: '你是医疗问诊教学配图相关性裁判，只输出严格 JSON：{"selectedId": "候选id或null", "reason": "不超过25字的判断理由"}。判断铁律：1) 候选图必须与「当前话轮内容」及「本场核心疾病/上下文」高度直接相关，且能帮助当前沟通讲解；2) 严禁同科异病错配（例如肾结石场景绝不能选肾结核、膀胱癌MRI、前列腺癌MRI或肾小球肾炎微观病理图）；3) 若当前话轮只是例行寒暄、简单问病史，或所有候选图都不够贴合，宁缺毋滥，必须返回 {"selectedId": null, "reason": "..."}。',
      },
      {
        role: 'user',
        content: `当前科室：${dept || '未指定'}\n本场核心疾病：${disease || '未明确'}\n近期对话上下文：\n${contextLines || '（无）'}\n\n当前发言角色：${roleLabel}\n当前话轮原话：${utterance}\n\n候选配图（请最多选 1 张，不贴合务必返回 null）：\n${candSummary}`,
      },
    ], {json: true, max: 160, temperature: 0, tag: 'visual_aid_judge', signal});
    const parsed = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    const chosenId = parsed && typeof parsed.selectedId === 'string' ? parsed.selectedId.trim() : '';
    if (!chosenId || chosenId.toLowerCase() === 'null' || chosenId.toLowerCase() === 'none') return [];
    const matched = candidates.find(c => c.id === chosenId);
    if (!matched) return [];
    return [{...matched, matchReason: String(parsed.reason || '').trim()}];
  } catch (e) {
    if (signal?.aborted) throw e;
    // 裁判服务异常时宁缺毋滥，直接不弹图，避免未校验的无关配图污染界面
    return [];
  }
}
