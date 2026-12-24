// 本地双语医学术语实时匹配、英文大小写规范化、中英离线纠错与快速手动检索引擎
// （零第三方依赖、亚毫秒级哈希/倒排索引 + 全量汉字同音纠错 + 英文语音拼写/音近/拆词/短语纠错）
// 面向「现场辅助 · Copilot」的实时辅助听模式：
// 1. 原始字幕流 100% 在本地匹配、规范化与纠偏，绝不上云；
// 2. 分层融合词库：
//    - Tier 1：data/glossary.json（手工精编高频多专科术语，附专业/通俗双解与医生话术）
//    - Tier 2：data/medical-lexicon.json（19,800+ 条人卫 28 本核心/专科教材原版中英文索引 + WHO ICD-11 MMS 双语标准，带完整出版与编码溯源）
// 3. 英文 ASR 专项修复：
//    - 默认全大写 → 自然小写（保留 CT/MRI/ECG/CBC/HIV 等常用医学缩写）；
//    - 英美拼写自动互通（WHO ICD-11 521 条英式拼写 haem/anaem/oedem/oesoph/leukaem... ↔ 美式）；
//    - 单词级 + 拆词拼接（he materia→hematuria, iv profen→ibuprofen）+ 医学音近骨架（cyroid→thyroid, nuonia→pneumonia）
//      + 多词短语模糊匹配（moardial infarcction→myocardial infarction, atriol fibrilation→atrial fibrillation）；
// 4. 手动查词/修正术语 searchGlossary：支持中/英前缀、子串、拼音、ICD-11 编码、中文同音与英文错拼模糊检索；
// 5. 按科室导出热词表，供本机离线 ASR 偏置与后处理纠偏。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {callModel, parseJSON, err} from './llm.mjs';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const GLOSSARY_PATH = path.join(DATA_DIR, 'glossary.json');
const LEXICON_PATH = path.join(DATA_DIR, 'medical-lexicon.json');
const PINYIN_PATH = path.join(DATA_DIR, 'pinyin-map.json');
const RICH_PATH = path.join(DATA_DIR, 'glossary-rich.json');
const IPA_PATH = path.join(DATA_DIR, 'en-ipa-map.json');
const TERM_CACHE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '.term_detail_cache.json');

const CATEGORY_LABEL = {
  drug: '药物',
  disease: '疾病',
  symptom: '症状',
  exam: '检查',
  procedure: '手术/操作',
  anatomy: '解剖',
  term: '术语',
};

// 常用医学缩写：将全大写英文 ASR 转为小写时保留规范大写，提升阅读体验
const KEEP_ACRONYMS = new Set([
  'CT', 'MRI', 'MRA', 'MRV', 'ECG', 'EKG', 'EEG', 'EMG', 'CBC', 'CMP', 'BMP', 'LFT', 'RFT',
  'ICU', 'NICU', 'ER', 'ED', 'BP', 'HR', 'RR', 'SPO2', 'HIV', 'AIDS', 'HPV', 'HBV', 'HCV',
  'TB', 'COPD', 'GERD', 'PCOS', 'IBS', 'IBD', 'CKD', 'AKI', 'CHF', 'AFIB', 'DVT', 'PE',
  'UTI', 'DNA', 'RNA', 'PCR', 'ELISA', 'AST', 'ALT', 'ALP', 'BUN', 'EGFR', 'TSH', 'FT3', 'FT4',
  'LDL', 'HDL', 'CRP', 'ESR', 'INR', 'PT', 'APTT', 'PET', 'SPECT', 'US', 'IV', 'IM', 'PO',
  'NSAID', 'NSAIDS', 'PPI', 'ACEI', 'ARB', 'SABA', 'LABA', 'DM', 'T1DM', 'T2DM', 'OA', 'RA',
  'ESWL', 'CPR', 'WHO', 'ICD', 'BMI', 'GI', 'ENT', 'OB', 'GYN', 'OTC', 'PRN', 'BID', 'TID', 'QD',
  'MG', 'ML', 'MMHG', 'MMOL',
]);

// 严防常见英文单词被模糊纠错误伤为冷门医学词
const EN_COMMON_STOPWORDS = new Set([
  'the', 'and', 'that', 'with', 'from', 'have', 'this', 'will', 'what', 'when', 'where', 'which',
  'your', 'you', 'they', 'their', 'them', 'there', 'here', 'been', 'were', 'was', 'are', 'for',
  'not', 'but', 'can', 'could', 'would', 'should', 'shall', 'may', 'might', 'must', 'about',
  'after', 'before', 'since', 'until', 'while', 'during', 'between', 'under', 'over', 'into',
  'onto', 'upon', 'also', 'just', 'very', 'more', 'most', 'less', 'some', 'many', 'much', 'such',
  'only', 'other', 'both', 'each', 'every', 'still', 'even', 'back', 'then', 'than', 'well',
  'good', 'better', 'best', 'feel', 'feeling', 'feels', 'need', 'needs', 'take', 'taking', 'took',
  'give', 'given', 'make', 'made', 'know', 'think', 'want', 'come', 'came', 'goes', 'went', 'done',
  'does', 'did', 'said', 'says', 'tell', 'told', 'show', 'shown', 'look', 'looks', 'help', 'keep',
  'pain', 'test', 'tests', 'scan', 'scans', 'time', 'times', 'week', 'weeks', 'days', 'day', 'hour',
  'hours', 'year', 'years', 'month', 'months', 'meal', 'meals', 'food', 'water', 'sleep', 'work',
  'home', 'body', 'head', 'hand', 'hands', 'foot', 'feet', 'legs', 'arms', 'back', 'skin', 'eyes',
  'ears', 'nose', 'cold', 'warm', 'hard', 'soft', 'high', 'low', 'fast', 'slow', 'long', 'short',
  'mild', 'bad', 'fine', 'okay', 'sure', 'hello', 'thank', 'thanks', 'please', 'sorry', 'yes', 'no',
  'she', 'her', 'his', 'him', 'our', 'out', 'off', 'one', 'two', 'three', 'four', 'five', 'six',
  'today', 'yesterday', 'tomorrow', 'morning', 'night', 'doctor', 'patient', 'nurse', 'hospital',
  'clinic', 'visit', 'start', 'stop', 'check', 'watch', 'drink', 'eat', 'eating', 'walk', 'rest',
  'really', 'actually', 'usually', 'always', 'never', 'often', 'sometimes', 'maybe', 'possibly',
  'likely', 'because', 'however', 'without', 'within', 'normal', 'abnormal', 'common', 'serious',
  'severe', 'chronic', 'acute', 'right', 'left', 'side', 'upper', 'lower', 'part', 'area', 'form',
  'type', 'kind', 'case', 'risk', 'sign', 'signs', 'rate', 'level', 'dose', 'pill', 'pills', 'drug',
  'drugs', 'blood', 'heart', 'lung', 'lungs', 'stomach', 'knee', 'chest', 'neck', 'throat', 'fever',
  'cough', 'rash', 'dizzy', 'tired', 'sore', 'ache', 'hurt', 'hurts', 'bleed', 'bloody', 'swell',
  'count', 'function', 'disease', 'syndrome', 'disorder', 'problem', 'issue', 'condition', 'symptom',
  'symptoms', 'breath', 'breathing', 'shortness', 'allergic', 'allergy', 'elevated', 'diagnosed',
  'diagnose', 'diagnosis', 'schedule', 'recommend', 'consider', 'rule', 'experience', 'complete',
  'possibly', 'regular', 'pressure', 'sugar', 'stone', 'stones', 'medicine', 'medication', 'treatment',
  'surgery', 'history', 'family', 'result', 'results', 'report', 'sample', 'urine', 'stool', 'voice',
  'name', 'age', 'born', 'need', 'needs', 'reflex', 'dizziness', 'dizzy', 'matrix', 'patient',
  'doctor', 'nurse', 'feeling', 'actually', 'usually', 'already', 'always', 'sometimes', 'maybe',
]);

// 严禁在拆词合并（split_en）中与旁边医学词强行拼接的英文虚词/介词/冠词
const EN_SPLIT_BLOCK = new Set([
  'the', 'and', 'or', 'an', 'a', 'to', 'in', 'on', 'at', 'of', 'for', 'by', 'as', 'is', 'am', 'are',
  'was', 'were', 'be', 'been', 'with', 'from', 'that', 'this', 'have', 'has', 'had', 'not', 'but',
  'can', 'may', 'will', 'would', 'could', 'should', 'you', 'your', 'she', 'her', 'his', 'him',
  'we', 'our', 'they', 'their', 'them', 'do', 'did', 'does', 'if', 'so', 'no', 'yes', 'all', 'any',
  'one', 'two', 'out', 'off', 'now', 'its', 'me', 'my', 'who', 'why', 'how', 'has', 'was',
]);

// 极短英文缩写（2-3 字母）仅在原文以大写出现时才允许匹配，彻底杜绝 "or"→odds ratio / "we"→Wernicke / "to"→transverse outlet
const AMBIGUOUS_LOWER_SHORT_ALIAS = new Set([
  'or', 'we', 'to', 'in', 'on', 'at', 'of', 'as', 'is', 'it', 'an', 'he', 'me', 'my', 'us', 'up',
  'no', 'so', 'do', 'go', 'if', 'by', 'be', 'am', 'ha', 'hi', 'id', 'vs', 'iv', 'im', 'po', 'pr',
  'ad', 'ah', 'al', 'ar', 'ca', 'cd', 'ce', 'ch', 'cm', 'co', 'de', 'dr', 'ea', 'ed', 'eg', 'en',
  'er', 'et', 'ex', 'fa', 'fe', 'ga', 'gi', 'gp', 'hg', 'hr', 'ie', 'la', 'le', 'ma', 'mg', 'ml',
  'mm', 'mr', 'ms', 'na', 'ne', 'oh', 'ok', 'op', 'os', 'pa', 'pd', 'ph', 'pi', 'pm', 'pt', 'qa',
  're', 'sa', 'sc', 'se', 'si', 'st', 'th', 'ti', 'tx', 'un', 'va', 'vd', 'vi', 'vp', 'vt', 'wt',
  'and', 'are', 'but', 'can', 'day', 'did', 'eat', 'end', 'far', 'few', 'for', 'get', 'had', 'has',
  'her', 'him', 'his', 'how', 'let', 'low', 'man', 'may', 'new', 'not', 'now', 'off', 'old', 'one',
  'our', 'out', 'own', 'per', 'put', 'ran', 'red', 'run', 'saw', 'say', 'see', 'set', 'she', 'sit',
  'six', 'ten', 'the', 'too', 'top', 'try', 'two', 'use', 'was', 'way', 'who', 'why', 'yet', 'you',
]);

// 泛用短词：不能单独作为多词短语模糊召回的锚点词
const EN_GENERIC_ANCHORS = new Set([
  ...EN_COMMON_STOPWORDS,
  'cell', 'cells', 'bone', 'node', 'tube', 'duct', 'vein', 'wall', 'acid', 'salt', 'base',
  'type', 'stage', 'grade', 'class', 'group', 'line', 'zone', 'band', 'ring', 'fold', 'head',
  'tail', 'body', 'root', 'neck', 'limb', 'skin', 'hair', 'nail', 'flap', 'cast', 'wire',
  'test', 'exam', 'scan', 'view', 'unit', 'care', 'plan', 'step', 'size', 'mass', 'spot',
  'pain', 'ache', 'burn', 'cold', 'heat', 'loss', 'lack', 'rise', 'drop', 'flow', 'rate',
  'acute', 'chronic', 'primary', 'secondary', 'mild', 'severe', 'simple', 'complex', 'total',
  'local', 'upper', 'lower', 'inner', 'outer', 'major', 'minor', 'large', 'small', 'early',
  'late', 'high', 'low', 'left', 'right', 'both', 'bilateral', 'unilateral', 'right', 'left',
  'disease', 'syndrome', 'disorder', 'injury', 'lesion', 'failure', 'infection', 'inflammation',
  'therapy', 'surgery', 'repair', 'removal', 'replacement', 'deficiency', 'insufficiency',
  'function', 'complete', 'system', 'tract', 'canal', 'space', 'cavity', 'valve', 'muscle',
]);

// 兜底拼音表（当 pinyin-map.json 不存在时仍保证核心医学同音纠错可用）
const FALLBACK_PHONETIC = {
  '肾': 'shen', '身': 'shen', '神': 'shen', '深': 'shen', '绞': 'jiao', '较': 'jiao', '角': 'jiao', '脚': 'jiao',
  '痛': 'tong', '通': 'tong', '同': 'tong', '血': 'xue', '雪': 'xue', '学': 'xue', '尿': 'niao', '鸟': 'niao',
  '造': 'zao', '早': 'zao', '燥': 'zao', '影': 'ying', '应': 'ying', '硬': 'ying', '剂': 'ji', '记': 'ji', '忌': 'ji',
  '输': 'shu', '书': 'shu', '管': 'guan', '官': 'guan', '结': 'jie', '节': 'jie', '石': 'shi', '时': 'shi',
  '氨': 'an', '安': 'an', '氯': 'lv', '绿': 'lv', '地': 'di', '低': 'di', '平': 'ping', '评': 'ping',
  '阿': 'a', '啊': 'a', '莫': 'mo', '末': 'mo', '西': 'xi', '希': 'xi', '林': 'lin', '临': 'lin',
};

// 严防常见日常短语被同音替换成医学词（跨词边界虚词、日常高频词与字面零重合校验）
const COMMON_PHRASE_PINYIN_BLOCK = new Set([
  'you|mei|you', 'bu|zhi|dao', 'mei|guan|xi', 'zen|me|yang', 'shen|me|shi', 'yi|ge|yue',
  'liang|ge|yue', 'san|ge|yue', 'yi|tian|san', 'mei|you|shi', 'bu|tai|hao', 'hen|duo|ren',
  'ke|yi|ma', 'dui|bu|qi', 'mei|shi|me', 'zhe|yang|zi', 'na|ge|shi', 'yi|xia|zi',
  'duo|chang|shi', 'bu|shu|fu', 'you|yi|dian', 'xiang|wen|yi', 'qing|wen|ni',
]);

// 中文虚词/助词/代词边界：若候选医学词的首尾字与原句不同，且原句首尾落在这些常见虚词上，
// 说明发生了跨语法词边界错切（如“是真的”里的“是真”→湿疹、“会攻击”→喙肱肌），一律拦截
const ZH_FUNC_START_CHARS = new Set([
  ...'是会的了在就都也很太不没把被给让向对从到与和或但而却再又更最并且请要能可应该得着过吗呢吧啊呀这那我你他她它其某每各些谁哪怎真好大小多少长短',
]);
const ZH_FUNC_END_CHARS = new Set([
  ...'的了吗呢吧啊呀着过是在有没不也都就很太真会能要请',
]);

// 高频日常双/三字非医学词黑名单：绝不允许被同音替换成医学专名
const COMMON_ZH_WORDS = new Set([
  '通风', '通气', '是真', '失真', '真的', '攻击', '会攻击', '未经', '未进', '围巾',
  '水中', '真就', '真久', '迈向', '火箭', '心急', '新机', '心迹', '树叶', '废言',
  '危言', '批准', '品学', '古者', '设台', '常见', '平常', '非常', '正常', '经常',
  '日常', '小心', '开心', '放心', '关心', '真心', '安心', '耐心', '信心', '决心',
]);

// 强医学语素字（用于 2 字同音纠偏硬门控：如“雪尿”→“血尿”共享“尿”；“通风”→“痛风”共享“风”不属于纯医学语素，拦截）
const ZH_MEDICAL_ANCHOR_CHARS = new Set([
  ...'尿痛炎癌瘤疹喘梗栓肿烧咳痰血压糖肝肾肺胃肠胆胰脾脑骨脉镜超药剂针液菌毒病症晕吐泻痒麻痉挛疸厥悸颤瘘疝痔结石膜腺囊瓣腔管',
]);

// 高精度中文同音纠偏门控（同时服务于 correctMedicalText 与 matchTerms）
function shouldAcceptZhHomophone(seg, cand, dept = '') {
  if (!seg || !cand || !cand.zh || cand.zh === seg) return false;
  const len = seg.length;
  if (cand.zh.length !== len) return false;
  if (COMMON_ZH_WORDS.has(seg)) return false;

  // 1) 虚词边界防护：避免跨短语把“是真”“会攻击”“真就”等日常语法片段误改写
  if (seg[0] !== cand.zh[0] && ZH_FUNC_START_CHARS.has(seg[0])) return false;
  if (seg[len - 1] !== cand.zh[len - 1] && ZH_FUNC_END_CHARS.has(seg[len - 1])) return false;

  // 2) 字面同位重合度统计
  let shared = 0;
  let sharedMedicalAnchor = false;
  for (let k = 0; k < len; k++) {
    if (seg[k] === cand.zh[k]) {
      shared += 1;
      if (ZH_MEDICAL_ANCHOR_CHARS.has(seg[k])) sharedMedicalAnchor = true;
    }
  }

  // 3) 按词长与分级严控：
  // - 2 字词：仅放行 Tier 1 且至少共享 1 个强医学语素字（如 雪尿→血尿），彻底杜绝 通风→痛风 / 是真→湿疹 / 水中→水肿
  if (len === 2) {
    return cand.tier === 1 && shared >= 1 && sharedMedicalAnchor;
  }
  // - 3 字词：严禁 0 字重合（彻底拦截 会攻击→喙肱肌）；Tier 2 冷门解剖/术语须共享 ≥2 字（或同科室药/病/检/症共享 ≥1 字）
  if (len === 3) {
    if (shared === 0) return false;
    if (cand.tier === 1) return true;
    if (shared >= 2) return true;
    const deptHit = Boolean(dept && Array.isArray(cand.dept) && cand.dept.some(d => d.includes(dept) || dept.includes(d)));
    return deptHit && ['drug', 'disease', 'exam', 'symptom'].includes(cand.category);
  }
  // - 4+ 字词：至少共享 2 字（Tier 1 允许共享 ≥1 字），覆盖 氨氯地平/二甲双胍/头孢曲松/阿莫西林/急性阑尾炎/心房颤动/超声心动图 等真实错听
  return shared >= (cand.tier === 1 ? 1 : 2);
}

function isMostlyUppercase(str) {
  const letters = String(str || '').match(/[A-Za-z]/g) || [];
  if (letters.length < 2) return false;
  const upperCount = letters.filter(ch => ch >= 'A' && ch <= 'Z').length;
  return upperCount / letters.length >= 0.65;
}

// ─── 英文大小写规范化（解决离线 SenseVoice 默认全大写输出的视觉体验问题）───
export function normalizeEnglishCase(text) {
  const raw = String(text || '');
  if (!raw || !isMostlyUppercase(raw)) return raw;
  return raw.replace(/\b[A-Za-z][A-Za-z0-9'-]*\b/g, (tok) => {
    const up = tok.toUpperCase();
    if (KEEP_ACRONYMS.has(up)) return up;
    if (up === 'HBA1C') return 'HbA1c';
    return tok.toLowerCase();
  });
}

// ─── 英美拼写归一（修复 WHO ICD-11 英式拼写与美式语音/输入不匹配问题）───
export function normalizeEnSpelling(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/paracetamol/g, 'acetaminophen')
    .replace(/adrenaline/g, 'epinephrine')
    .replace(/noradrenaline/g, 'norepinephrine')
    .replace(/salbutamol/g, 'albuterol')
    .replace(/haemorrh/g, 'hemorrh')
    .replace(/haem/g, 'hem')
    .replace(/anaem/g, 'anem')
    .replace(/oedem/g, 'edem')
    .replace(/oesoph/g, 'esoph')
    .replace(/diarrho/g, 'diarrh')
    .replace(/tumour/g, 'tumor')
    .replace(/leukaem/g, 'leukem')
    .replace(/paediatr/g, 'pediatr')
    .replace(/gynaecol/g, 'gynecol')
    .replace(/dyspno/g, 'dyspn')
    .replace(/ischaem/g, 'ischem')
    .replace(/apno/g, 'apn')
    .replace(/oestro/g, 'estr')
    .replace(/foet/g, 'fet')
    .replace(/anaesth/g, 'anesth')
    .replace(/orthopaed/g, 'orthoped')
    .replace(/colour/g, 'color')
    .replace(/centre/g, 'center')
    .replace(/fibre/g, 'fiber')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 轻度复数词干归一（stones→stone, allergies→allergy, cephalosporins→cephalosporin）
function stemEnWord(w) {
  if (w.length <= 4) return w;
  if (w.endsWith('ies') && w.length > 5) return w.slice(0, -3) + 'y';
  if (w.endsWith('es') && /(ch|sh|x|z|s)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !/(ss|us|is|os)$/.test(w)) return w.slice(0, -1);
  return w;
}

// 零依赖医学英文音近骨架（针对 SenseVoice 典型英文医学误拼：
// cyroid→thyroid, nuonia→pneumonia, aoxcilin→amoxicillin, pulinary→pulmonary, atriol→atrial, echcoartdiogram→echocardiogram）
export function enPhoneticKey(word) {
  let w = normalizeEnSpelling(word).replace(/[^a-z]/g, '');
  if (!w) return '';
  w = w
    .replace(/^pn/, 'n')
    .replace(/^ps/, 's')
    .replace(/^kn/, 'n')
    .replace(/^gn/, 'n')
    .replace(/^wr/, 'r')
    .replace(/^pt/, 't')
    .replace(/^rh/, 'r')
    .replace(/^cy/, 't')
    .replace(/^eu/, 'u')
    .replace(/^ae/, 'e')
    .replace(/^oe/, 'e')
    .replace(/ph/g, 'f')
    .replace(/th/g, 't')
    .replace(/ch/g, 'k')
    .replace(/sh/g, 's')
    .replace(/wh/g, 'w')
    .replace(/ck/g, 'k')
    .replace(/qu/g, 'k')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/dg/g, 'j')
    .replace(/c([eiy])/g, 's$1')
    .replace(/c/g, 'k')
    .replace(/y/g, 'i')
    .replace(/z/g, 's')
    .replace(/v/g, 'f')
    .replace(/d/g, 't')
    .replace(/b/g, 'p')
    .replace(/g/g, 'k')
    .replace(/h/g, '')
    .replace(/[aeiou]/g, 'a')
    .replace(/(.)\1+/g, '$1');
  if (w.length > 3 && w.endsWith('a')) w = w.slice(0, -1);
  return w;
}

// Damerau-Levenshtein 距离（支持相邻换位、增、删、替，带阈值早停）
function damerauDist(a, b, maxD = 4) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxD) return maxD + 1;
  if (a === b) return 0;
  const dp = new Array(la + 1);
  for (let i = 0; i <= la; i++) dp[i] = new Array(lb + 1).fill(0);
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;
  for (let i = 1; i <= la; i++) {
    let rowMin = maxD + 1;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxD) return maxD + 1;
  }
  return dp[la][lb];
}

// 字符二元组 Dice 相似度（快速粗筛长词与拆词）
function bigramDice(a, b) {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const map = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const c = map.get(bg) || 0;
    if (c > 0) { inter += 1; map.set(bg, c - 1); }
  }
  return (2 * inter) / (a.length + b.length - 2);
}

// 综合英文单词相似度（结合字符编辑距离 + 医学音近骨架编辑距离）
function enWordSim(inputRaw, targetRaw) {
  const a = stemEnWord(inputRaw);
  const b = stemEnWord(targetRaw);
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen < 4) return 0;
  const maxD = maxLen >= 10 ? 4 : maxLen >= 7 ? 3 : maxLen >= 5 ? 2 : 1;
  const ed = damerauDist(a, b, maxD);
  const edSim = ed <= maxD ? 1 - ed / maxLen : 0;
  const pa = enPhoneticKey(a);
  const pb = enPhoneticKey(b);
  let phSim = 0;
  if (pa && pb) {
    if (pa === pb) {
      phSim = 0.92;
    } else {
      const pMax = Math.max(pa.length, pb.length);
      if (pMax >= 3) {
        const pd = damerauDist(pa, pb, Math.min(3, Math.floor(pMax * 0.4) + 1));
        phSim = pd <= 3 ? Math.max(0, 1 - pd / pMax) * 0.9 : 0;
      }
    }
  }
  const dice = maxLen >= 7 ? bigramDice(a, b) * 0.95 : 0;
  return Math.max(edSim, phSim, dice);
}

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
let IPA_MAP = null;
let TERM_RUNTIME_CACHE = null;

function loadIpaMap() {
  if (IPA_MAP) return IPA_MAP;
  try {
    IPA_MAP = JSON.parse(fs.readFileSync(IPA_PATH, 'utf8'));
  } catch {
    IPA_MAP = {};
  }
  return IPA_MAP;
}

function loadRuntimeTermCache() {
  if (TERM_RUNTIME_CACHE) return TERM_RUNTIME_CACHE;
  try {
    TERM_RUNTIME_CACHE = JSON.parse(fs.readFileSync(TERM_CACHE_PATH, 'utf8'));
  } catch {
    TERM_RUNTIME_CACHE = {};
  }
  return TERM_RUNTIME_CACHE;
}

function saveRuntimeTermCache() {
  try {
    fs.writeFileSync(TERM_CACHE_PATH, JSON.stringify(loadRuntimeTermCache(), null, 2), 'utf8');
  } catch { /* ignore read-only fs */ }
}

// 基于 7,600+ 医学英文 IPA 词表离线拼装标准音标（如 "renal colic" -> "/ˈriːnəl ˈkɒlɪk/"）
export function composeEnPhonetic(enText) {
  const clean = String(enText || '').replace(/\([^)]*\)/g, ' ').trim();
  if (!clean) return '';
  const words = clean.toLowerCase().match(/[a-z]+/g) || [];
  if (!words.length || words.length > 6) return '';
  const map = loadIpaMap();
  const out = [];
  let hit = 0;
  for (const w of words) {
    const ipa = map[w]
      || (w.endsWith('s') && map[w.slice(0, -1)] ? map[w.slice(0, -1)] + 'z' : '')
      || (w.endsWith('es') && map[w.slice(0, -2)] ? map[w.slice(0, -2)] + 'ɪz' : '');
    if (ipa) {
      out.push(ipa);
      hit += 1;
    } else if (w.length <= 3) {
      out.push(w);
    } else {
      return '';
    }
  }
  if (!hit || hit < Math.ceil(words.length * 0.6)) return '';
  return `/${out.join(' ')}/`;
}

function buildFallbackPlainZh(entry) {
  const catLabel = CATEGORY_LABEL[entry.category] || '医学术语';
  const d0 = (Array.isArray(entry.dept) && entry.dept[0]) ? entry.dept[0] : '临床';
  const map = {
    disease: `${d0}常见相关疾病（英文：${entry.en}），临床沟通中建议结合发病部位与典型症状向患者通俗说明。`,
    drug: `${d0}常用临床药物（英文：${entry.en}），沟通时需核对过敏史、用法用量及常见不良反应。`,
    exam: `${d0}常用临床检查项目（英文：${entry.en}），可用于辅助明确诊断与评估病情进展。`,
    symptom: `${d0}常见临床症状表现（英文：${entry.en}），建议追问发作时间、持续时长及诱发因素。`,
    procedure: `${d0}常见诊疗或手术操作（英文：${entry.en}），术前需向患者说明目的、步骤与注意事项。`,
    anatomy: `人体解剖结构名称（英文：${entry.en}），可结合共享图鉴向患者直观指认位置。`,
  };
  return map[entry.category] || `${d0}${catLabel}（英文：${entry.en}），点击下方可展开或补充详细解读。`;
}

function applyRichRecord(entry, rec) {
  if (!rec || typeof rec !== 'object') return false;
  let enriched = false;
  if (rec.phonetic) entry.phonetic = rec.phonetic;
  if (rec.plainZh) entry.plainZh = rec.plainZh;
  if (rec.plainEn) entry.plainEn = rec.plainEn;
  if (rec.proNote) entry.proNote = rec.proNote;
  if (rec.causes) { entry.causes = rec.causes; enriched = true; }
  if (rec.complications) { entry.complications = rec.complications; enriched = true; }
  if (Array.isArray(rec.relatedTerms) && rec.relatedTerms.length) {
    entry.relatedTerms = rec.relatedTerms.filter(x => x && x !== entry.zh).slice(0, 5);
  }
  if (rec.doctorTip && !entry.doctorTip) entry.doctorTip = rec.doctorTip;
  if (enriched) entry.hasRichDetail = true;
  return enriched;
}

function buildIndex() {
  if (INDEX) return INDEX;
  const list = [];
  const zhMap = new Map();            // zh -> Entry
  const enMap = new Map();            // normalized(en) -> Entry
  const aliasMap = new Map();         // normalized(alias) -> Entry
  const phoneticMap = new Map();      // zhPinyinKey -> Entry[]
  const enSingleEntries = [];         // 单英文词医学词表（供模糊+拆词纠偏）
  const enSingleByLen = new Map();    // len -> Entry[]
  const enSingleByPh = new Map();     // phoneticPrefix(2) -> Entry[]
  const enSingleExact = new Map();    // stemmed word -> Entry
  const enKnownWords = new Set();     // 全部词库中出现过的合法英文医学词（避免被误纠偏成别的词）
  const enPhraseByPh = new Map();     // 关键锚点词的音近前缀 -> PhraseEntry[]
  const byIcdPrefix = new Map();      // ICD-11 前4位 -> Entry[]（用于离线同类关联术语推荐）
  const byDeptCat = new Map();        // dept|category -> Entry[]
  let sourcesMeta = {};
  let maxZhLen = 2;
  let maxEnWords = 1;
  const stats = {total: 0, tier1: 0, tier2: 0, richCount: 0, byCategory: {}};

  const addPhonetic = (entry) => {
    if (!isPureCjk(entry.zh)) return;
    const minLen = entry.tier === 1 ? 2 : 3;
    if (entry.zh.length < minLen || entry.zh.length > 12) return;
    const py = zhToPhonetic(entry.zh);
    if (!py || COMMON_PHRASE_PINYIN_BLOCK.has(py)) return;
    entry._zhPhonetic = py;
    if (!phoneticMap.has(py)) phoneticMap.set(py, []);
    phoneticMap.get(py).push(entry);
  };

  const addEnSingle = (entry, word) => {
    const clean = stemEnWord(word.replace(/[^a-z0-9]/g, ''));
    if (clean.length < 4 || !/^[a-z]+$/.test(clean) || EN_COMMON_STOPWORDS.has(clean)) return;
    const minForTier = entry.tier === 1 ? 4 : 6;
    if (clean.length < minForTier) return;
    if (!enSingleExact.has(clean)) enSingleExact.set(clean, entry);
    const ph = enPhoneticKey(clean);
    const rec = {entry, word: clean, rawWord: word, ph};
    enSingleEntries.push(rec);
    if (!enSingleByLen.has(clean.length)) enSingleByLen.set(clean.length, []);
    enSingleByLen.get(clean.length).push(rec);
    if (ph.length >= 2) {
      const pk = ph.slice(0, 2);
      if (!enSingleByPh.has(pk)) enSingleByPh.set(pk, []);
      enSingleByPh.get(pk).push(rec);
    }
  };

  const addEnPhrase = (entry, words) => {
    if (words.length < 2 || words.length > 4) return;
    // 为全部 Tier 1 多词术语，以及 Tier 2 中常见药/检/症/短病名建立短语模糊索引
    const allow = entry.tier === 1
      || ((entry.category === 'drug' || entry.category === 'exam' || entry.category === 'symptom' || entry.category === 'procedure') && words.length <= 3)
      || (entry.category === 'disease' && words.length === 2);
    if (!allow) return;
    const stemmed = words.map(stemEnWord);
    const phs = stemmed.map(enPhoneticKey);
    const rec = {entry, words, stemmed, phs};
    for (let i = 0; i < stemmed.length; i++) {
      const w = stemmed[i];
      if (w.length < 5 || EN_GENERIC_ANCHORS.has(w)) continue;
      const pk = phs[i].slice(0, 2);
      if (!pk) continue;
      if (!enPhraseByPh.has(pk)) enPhraseByPh.set(pk, []);
      enPhraseByPh.get(pk).push(rec);
    }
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
      entry._zhPinyinFlat = zhToPhonetic(entry.zh).replace(/\|/g, '');
      entry._zhPinyinSpaced = zhToPhonetic(entry.zh).replace(/\|/g, ' ');
    }
    if (entry._enNorm && entry._enNorm.length >= 2) {
      if (!enMap.has(entry._enNorm)) enMap.set(entry._enNorm, entry);
      const stemmedKey = entry._enWords.map(stemEnWord).join(' ');
      if (stemmedKey && !enMap.has(stemmedKey)) enMap.set(stemmedKey, entry);
      for (const w of entry._enWords) {
        const sw = stemEnWord(w.replace(/[^a-z]/g, ''));
        if (sw.length >= 4) enKnownWords.add(sw);
      }
      if (entry._enWords.length > maxEnWords) maxEnWords = Math.min(6, entry._enWords.length);
      if (entry._enWords.length === 1) {
        addEnSingle(entry, entry._enWords[0]);
      } else {
        addEnPhrase(entry, entry._enWords);
      }
    }
    for (const al of entry._aliasesNorm) {
      if (al.length < 2) continue;
      if (!aliasMap.has(al)) aliasMap.set(al, entry);
      if (isPureCjk(al) && al.length <= 16 && !zhMap.has(al)) {
        zhMap.set(al, entry);
        if (al.length > maxZhLen) maxZhLen = Math.min(16, al.length);
      } else if (/^[a-z\s-]+$/.test(al)) {
        const aw = al.split(/\s+/).filter(Boolean);
        if (aw.length === 1) {
          addEnSingle(entry, aw[0]);
          const sw = stemEnWord(aw[0]);
          if (sw && !aliasMap.has(sw)) aliasMap.set(sw, entry);
        } else if (aw.length >= 2 && aw.length <= 4) {
          if (aw.length > maxEnWords) maxEnWords = Math.min(6, aw.length);
          if (!enMap.has(al)) enMap.set(al, entry);
          addEnPhrase(entry, aw);
        }
      }
    }
    addPhonetic(entry);
  };

  // 1. 加载 Tier 1 手工精编多专科术语库
  try {
    const raw = JSON.parse(fs.readFileSync(GLOSSARY_PATH, 'utf8'));
    for (const item of Array.isArray(raw) ? raw : []) {
      const enRaw = String(item.en || '').trim();
      const enNoParen = enRaw.replace(/\([^)]*\)/g, '').trim();
      const enNorm = normalizeEnSpelling(enNoParen || enRaw);
      const enWords = enNorm.split(/\s+/).filter(Boolean);
      const aliasesRaw = (item.aliases || []).map(a => String(a || '').trim()).filter(Boolean);
      // 自动把括号里的缩写/同义词也收进别名（如 "COPD (chronic obstructive pulmonary disease)"）
      for (const m of enRaw.matchAll(/\(([^)]+)\)/g)) {
        for (const p of m[1].split(/[/,;]+/)) {
          const clean = p.trim();
          if (clean.length >= 2) aliasesRaw.push(clean);
        }
      }
      registerEntry({
        ...item,
        tier: 1,
        category: item.category || 'term',
        source: item.source || '临床精编双语术语库',
        code: item.code || '',
        url: item.url || '',
        _enNorm: enNorm,
        _enWords: enWords,
        _enLowerRaw: enRaw.toLowerCase(),
        _aliasesNorm: aliasesRaw.map(a => (isPureCjk(a) ? a : normalizeEnSpelling(a))).filter(Boolean),
      });
    }
  } catch { /* ignore */ }

  // 2. 加载 Tier 2 大规模权威医学/药物/ICD-11 词库（19,800+ 条）
  try {
    const lex = JSON.parse(fs.readFileSync(LEXICON_PATH, 'utf8'));
    sourcesMeta = lex.sources || {};
    for (const item of Array.isArray(lex.terms) ? lex.terms : []) {
      const srcMeta = sourcesMeta[item.src] || null;
      const srcLabel = formatSourceLabel(srcMeta, item);
      const existing = zhMap.get(item.zh);
      if (existing && existing.tier === 1 && existing.zh === item.zh) {
        if (item.code && !existing.code) existing.code = item.code;
        if (item.url && !existing.url) existing.url = item.url;
        if (srcLabel && existing.source === '临床精编双语术语库') existing.source = srcLabel;
        if (item.cat && existing.category === 'term') existing.category = item.cat;
        if (item.code) {
          const cNorm = normalizeEnSpelling(item.code);
          if (cNorm && !aliasMap.has(cNorm)) aliasMap.set(cNorm, existing);
        }
        continue;
      }
      if (existing) continue;
      const enRaw = String(item.en || '').trim();
      const enNorm = normalizeEnSpelling(enRaw);
      const enWords = enNorm.split(/\s+/).filter(Boolean);
      const catLabel = CATEGORY_LABEL[item.cat] || '医学术语';
      const codeNote = item.code ? `（ICD-11: ${item.code}）` : '';
      registerEntry({
        zh: item.zh,
        en: enRaw,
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
        _enNorm: enNorm,
        _enWords: enWords,
        _enLowerRaw: enRaw.toLowerCase(),
        _aliasesNorm: (item.aliases || []).map(a => String(a || '').trim()).filter(Boolean).map(a => (isPureCjk(a) ? a : normalizeEnSpelling(a))),
      });
    }
  } catch { /* lexicon optional */ }

  const catRank = {drug: 4, exam: 3, symptom: 3, disease: 2, procedure: 2, anatomy: 1, term: 1};
  for (const arr of phoneticMap.values()) {
    arr.sort((a, b) => (a.tier - b.tier) || ((catRank[b.category] || 0) - (catRank[a.category] || 0)) || (a.zh.length - b.zh.length));
  }
  const sortEnRecs = (arr) => arr.sort((a, b) => (a.entry.tier - b.entry.tier) || ((catRank[b.entry.category] || 0) - (catRank[a.entry.category] || 0)));
  for (const arr of enSingleByLen.values()) sortEnRecs(arr);
  for (const arr of enSingleByPh.values()) sortEnRecs(arr);

  // 3. 融合离线多维扩展库（data/glossary-rich.json）与运行期词条详情缓存，并建立同类关联索引
  let richStatic = {};
  try {
    richStatic = JSON.parse(fs.readFileSync(RICH_PATH, 'utf8'));
  } catch { /* optional */ }
  const richRuntime = loadRuntimeTermCache();

  for (const entry of list) {
    const rec = richRuntime[entry.zh] || richStatic[entry.zh];
    if (rec && applyRichRecord(entry, rec)) {
      stats.richCount += 1;
    }
    if (entry.code && entry.code.length >= 4) {
      const pfx = entry.code.slice(0, 4).toUpperCase();
      if (!byIcdPrefix.has(pfx)) byIcdPrefix.set(pfx, []);
      if (byIcdPrefix.get(pfx).length < 24) byIcdPrefix.get(pfx).push(entry);
    }
    const d0 = (Array.isArray(entry.dept) && entry.dept[0]) ? entry.dept[0] : '全科';
    const dcKey = `${d0}|${entry.category || 'term'}`;
    if (!byDeptCat.has(dcKey)) byDeptCat.set(dcKey, []);
    if (byDeptCat.get(dcKey).length < 40) byDeptCat.get(dcKey).push(entry);
  }

  INDEX = {
    list, zhMap, enMap, aliasMap, phoneticMap,
    enSingleEntries, enSingleByLen, enSingleByPh, enSingleExact, enKnownWords, enPhraseByPh,
    byIcdPrefix, byDeptCat,
    sourcesMeta, maxZhLen, maxEnWords, stats,
  };
  return INDEX;
}

function pickBestPhoneticCandidate(candidates, dept) {
  if (!candidates || !candidates.length) return null;
  if (!dept || candidates.length === 1) return candidates[0];
  const tier1 = candidates.find(c => c.tier === 1);
  if (tier1) return tier1;
  const deptHit = candidates.find(c => Array.isArray(c.dept) && c.dept.some(d => d.includes(dept) || dept.includes(d)));
  return deptHit || candidates[0];
}

// 为单个可能拼错或被拆开的英文词查找最佳医学词条（先查长度桶，再查音近骨架桶）
// 常用英文易错医学词直通映射（专治 SenseVoice 严重音节吞并/误拼导致编辑距离过大的高频临床词）
const EN_ASR_DIRECT_FIX = {
  'nuonia': 'pneumonia',
  'newmonia': 'pneumonia',
  'aoxcilin': 'amoxicillin',
  'aoxcillin': 'amoxicillin',
  'aoxicillin': 'amoxicillin',
  'aoxicilin': 'amoxicillin',
  'metrxeate': 'methotrexate',
  'metrxate': 'methotrexate',
  'echcoartdiogram': 'echocardiogram',
  'ecoardiogra': 'echocardiogram',
  'diabete melodisuse': 'diabetes mellitus',
  'diabete melodisus': 'diabetes mellitus',
  'diabete melitus': 'diabetes mellitus',
  'hypeotension': 'hypertension',
  'hypeorttension': 'hypertension',
  'osctioarthritus': 'osteoarthritis',
  'osctioarthritis': 'osteoarthritis',
  'metrx eate': 'methotrexate',
  'compled': 'complete',
  'dianosed': 'diagnosed',
  'cephlus sporns': 'cephalosporins',
  'crrattnine': 'creatinine',
  'colon ososccopy': 'colonoscopy',
  'cyroid': 'thyroid',
  'proten area': 'proteinuria',
  'he materia': 'hematuria',
  'iv profen': 'ibuprofen',
  'ibu profhen': 'ibuprofen',
  'ama': 'asthma',
};

function findBestSingleEnMatch(rawTok, idx, dept = '', minSim = 0.68) {
  const norm = stemEnWord(String(rawTok || '').toLowerCase().replace(/[^a-z]/g, ''));
  if (norm.length < 4 || EN_COMMON_STOPWORDS.has(norm)) return null;
  if (idx.enSingleExact.has(norm) || idx.enKnownWords.has(norm)) return null; // 已是词库中合法医学词，无需纠偏

  // 0. 直通纠偏表（零开销，解决严重吞音词）
  const direct = EN_ASR_DIRECT_FIX[norm] || EN_ASR_DIRECT_FIX[String(rawTok || '').toLowerCase()];
  if (direct) {
    const directEntry = idx.enSingleExact.get(stemEnWord(direct)) || idx.enMap.get(normalizeEnSpelling(direct));
    if (directEntry) return {entry: directEntry, targetWord: direct, sim: 0.99, score: 120};
  }

  const ph = enPhoneticKey(norm);
  const candSet = new Set();
  const lenRange = norm.length >= 9 ? 3 : 2;
  for (let len = norm.length - lenRange; len <= norm.length + lenRange; len++) {
    const b = idx.enSingleByLen.get(len);
    if (!b) continue;
    for (const r of b) {
      if (r.entry.tier === 1 || r.word[0] === norm[0] || (ph && r.ph && ph.slice(0, 2) === r.ph.slice(0, 2))) {
        candSet.add(r);
      }
    }
  }
  if (ph.length >= 2) {
    const pb = idx.enSingleByPh.get(ph.slice(0, 2));
    if (pb) for (const r of pb) candSet.add(r);
  }
  if (norm.length >= 5) {
    for (const r of idx.enSingleEntries) {
      if (r.entry.tier === 1 && Math.abs(r.word.length - norm.length) <= 4) candSet.add(r);
    }
  }

  let best = null;
  let bestScore = 0;
  for (const r of candSet) {
    const sim = enWordSim(norm, r.word);
    // Tier 1 精编词允许更宽容错（专治 SenseVoice 吞音）；Tier 2 海量冷门词严格 >= 0.84 杜绝误纠正
    const reqSim = r.entry.tier === 1
      ? (r.word.length >= 8 ? Math.min(minSim, 0.62) : Math.max(minSim, 0.72))
      : Math.max(0.84, minSim + 0.12);
    if (sim < reqSim) continue;
    if (r.entry.tier !== 1 && norm[0] !== r.word[0] && ph.slice(0, 2) !== r.ph.slice(0, 2)) continue;
    let score = sim * 100 + (r.entry.tier === 1 ? 10 : 0);
    if (r.entry.category === 'drug') score += 3;
    if (dept && Array.isArray(r.entry.dept) && r.entry.dept.some(d => d.includes(dept) || dept.includes(d))) score += 4;
    if (score > bestScore) {
      bestScore = score;
      best = {entry: r.entry, targetWord: r.rawWord, sim, score};
    }
  }
  return best;
}

// 查找英文多词医学短语模糊命中（覆盖 83% 词库：如 "moardial infarcction" → "myocardial infarction"）
function findFuzzyEnPhrases(tokens, idx, dept = '') {
  const results = [];
  if (tokens.length < 2) return results;
  const candPhrases = new Set();
  for (const tok of tokens) {
    if (tok.length < 4 || EN_COMMON_STOPWORDS.has(tok)) continue;
    const ph = enPhoneticKey(tok);
    if (ph.length >= 2) {
      const b = idx.enPhraseByPh.get(ph.slice(0, 2));
      if (b) for (const r of b) candPhrases.add(r);
    }
  }
  // 额外把所有 2-3 词 Tier 1 短语纳入候选（仅 ~30 条，开销几乎为 0，确保首词错听也能命中如 "cyroid function test"）
  for (const item of idx.list) {
    if (item.tier === 1 && item._enWords.length >= 2 && item._enWords.length <= 4) {
      candPhrases.add({
        entry: item,
        words: item._enWords,
        stemmed: item._enWords.map(stemEnWord),
        phs: item._enWords.map(enPhoneticKey),
      });
    }
  }

  for (const p of candPhrases) {
    const plen = p.words.length;
    if (tokens.length < plen) continue;
    let bestSpan = null;
    for (let i = 0; i <= tokens.length - plen; i++) {
      let sumSim = 0;
      let goodAnchor = false;
      let ok = true;
      for (let k = 0; k < plen; k++) {
        const inp = tokens[i + k];
        const tgt = p.words[k];
        if (Math.min(inp.length, tgt.length) < 2) { ok = false; break; }
        const sim = enWordSim(inp, tgt);
        const minW = tgt.length <= 4 ? 0.72 : (p.entry.tier === 1 ? 0.56 : 0.68);
        if (sim < minW) { ok = false; break; }
        if (!EN_GENERIC_ANCHORS.has(stemEnWord(tgt)) && tgt.length >= 5 && sim >= 0.62) goodAnchor = true;
        sumSim += sim;
      }
      if (!ok || !goodAnchor) continue;
      const avg = sumSim / plen;
      const reqAvg = p.entry.tier === 1 ? (plen === 2 ? 0.72 : 0.62) : 0.80;
      if (avg < reqAvg) continue;
      if (!bestSpan || avg > bestSpan.avg) {
        bestSpan = {start: i, end: i + plen, avg, matchedText: tokens.slice(i, i + plen).join(' ')};
      }
    }
    if (bestSpan) {
      // 如果完全精确一致，跳过模糊标签
      if (bestSpan.matchedText === p.words.join(' ')) continue;
      let score = bestSpan.avg * 100 + (p.entry.tier === 1 ? 15 : 0) + plen * 2;
      if (dept && Array.isArray(p.entry.dept) && p.entry.dept.some(d => d.includes(dept) || dept.includes(d))) score += 8;
      results.push({entry: p.entry, targetPhrase: p.words.join(' '), ...bestSpan, score});
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

// 提取英文连续词段并定位原文偏移（用于精确替换为小写纠偏结果）
function extractEnSpans(text) {
  const spans = [];
  const re = /[a-z][a-z'-]*/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    spans.push({raw: m[0], lower: m[0].toLowerCase(), norm: normalizeEnSpelling(m[0]).replace(/\s+/g, ''), start: m.index, end: m.index + m[0].length});
  }
  return spans;
}

// 纯本地对离线 ASR 文本做：
// 1) 无损英文全大写 → 自然小写（保留 CT/MRI/ECG/HbA1c 等常用缩写）
// 2) 默认关闭模糊改写（enableFuzzy=false），100% 忠实保留 Qwen3-ASR 原文，杜绝把日常词误改成医学术语；
//    仅当显式开启 enableFuzzy=true（兼容旧版 sense-voice 小模型，ASR_AUTO_CORRECT=1）时才启用中英模糊纠偏。
export function correctMedicalText(text, {dept = '', enableFuzzy = false} = {}) {
  const rawInput = String(text || '');
  if (!rawInput.trim()) return {correctedText: rawInput, corrections: []};
  const caseFixed = normalizeEnglishCase(rawInput);
  if (!enableFuzzy) {
    return {correctedText: caseFixed, corrections: []};
  }
  const idx = buildIndex();
  const {zhMap, phoneticMap} = idx;
  const corrections = [];

  // A. 中文医学专名同音纠偏
  let outText = caseFixed.replace(/[\u4e00-\u9fff]{2,}/g, (run) => {
    let out = '';
    let i = 0;
    while (i < run.length) {
      let exactLen = 0;
      const maxCheck = Math.min(12, run.length - i);
      for (let len = maxCheck; len >= 2; len--) {
        if (zhMap.has(run.slice(i, i + len))) { exactLen = len; break; }
      }
      if (exactLen > 0) {
        out += run.slice(i, i + exactLen);
        i += exactLen;
        continue;
      }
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
        if (shouldAcceptZhHomophone(seg, cand, dept)) {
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
          lang: 'zh',
        });
        i += matchLen;
      } else {
        out += run[i];
        i += 1;
      }
    }
    return out;
  });

  // B. 英文医学词纠偏（多词短语 → 拆词合并 → 单词模糊）
  if (/[a-z]{4,}/i.test(outText)) {
    const spans = extractEnSpans(outText);
    const normTokens = spans.map(s => s.norm);
    const edits = []; // {start, end, replacement, from, to, entry}
    const usedSpanIdx = new Set();

    // B1. 多词短语模糊纠偏
    const phraseHits = findFuzzyEnPhrases(normTokens, idx, dept);
    for (const ph of phraseHits) {
      let conflict = false;
      for (let k = ph.start; k < ph.end; k++) if (usedSpanIdx.has(k)) { conflict = true; break; }
      if (conflict) continue;
      // 跳过已完全相同的多词
      const rawSlice = outText.slice(spans[ph.start].start, spans[ph.end - 1].end);
      if (normalizeEnSpelling(rawSlice) === ph.targetPhrase) continue;
      for (let k = ph.start; k < ph.end; k++) usedSpanIdx.add(k);
      edits.push({
        start: spans[ph.start].start,
        end: spans[ph.end - 1].end,
        replacement: ph.targetPhrase,
        from: rawSlice,
        to: ph.targetPhrase,
        entry: ph.entry,
      });
    }

    // B2. 拆词合并纠偏（如 "he materia" → "hematuria", "ibu profhen" → "ibuprofen", "colon ososccopy" → "colonoscopy"）
    // 严格禁止拼接英文冠词/介词/连词（and/or/an/to/in/of/for/the...）
    for (let i = 0; i < spans.length - 1; i++) {
      if (usedSpanIdx.has(i) || usedSpanIdx.has(i + 1)) continue;
      const gap = outText.slice(spans[i].end, spans[i + 1].start);
      if (!/^[\s-]{1,2}$/.test(gap)) continue;
      const a = spans[i].norm;
      const b = spans[i + 1].norm;
      if (EN_SPLIT_BLOCK.has(a) || EN_SPLIT_BLOCK.has(b)) continue;
      const merged = a + b;
      const mergedSpace = `${a} ${b}`;
      const directTarget = EN_ASR_DIRECT_FIX[mergedSpace] || EN_ASR_DIRECT_FIX[merged];
      let hit = null;
      if (directTarget) {
        const de = idx.enSingleExact.get(stemEnWord(directTarget));
        if (de) hit = {entry: de, targetWord: directTarget};
      } else {
        if (a.length < 2 || b.length < 3 || (a.length + b.length) < 6 || (a.length + b.length) > 20) continue;
        if (EN_COMMON_STOPWORDS.has(a) || EN_COMMON_STOPWORDS.has(b)) continue;
        if (idx.enSingleExact.has(stemEnWord(a)) || idx.enSingleExact.has(stemEnWord(b))) continue;
        if (idx.enSingleExact.get(stemEnWord(merged))) {
          hit = {entry: idx.enSingleExact.get(stemEnWord(merged)), targetWord: merged};
        } else {
          hit = findBestSingleEnMatch(merged, idx, dept, 0.72);
        }
      }
      if (hit && hit.entry.tier === 1 && hit.targetWord.length >= 6) {
        const rawSlice = outText.slice(spans[i].start, spans[i + 1].end);
        usedSpanIdx.add(i);
        usedSpanIdx.add(i + 1);
        edits.push({
          start: spans[i].start,
          end: spans[i + 1].end,
          replacement: hit.targetWord,
          from: rawSlice,
          to: hit.targetWord,
          entry: hit.entry,
        });
      }
    }

    // B3. 单词级模糊纠偏（如 "hematturia" → "hematuria", "aoxcilin" → "amoxicillin", "cyroid" → "thyroid"）
    for (let i = 0; i < spans.length; i++) {
      if (usedSpanIdx.has(i)) continue;
      const s = spans[i];
      const directW = EN_ASR_DIRECT_FIX[s.norm];
      if (directW && directW !== s.norm) {
        usedSpanIdx.add(i);
        edits.push({
          start: s.start,
          end: s.end,
          replacement: directW,
          from: s.raw,
          to: directW,
          entry: idx.enSingleExact.get(stemEnWord(directW)) || {zh: '', en: directW, category: 'term', source: ''},
        });
        continue;
      }
      if (s.norm.length < 5 || EN_COMMON_STOPWORDS.has(s.norm) || KEEP_ACRONYMS.has(s.raw.toUpperCase())) continue;
      const hit = findBestSingleEnMatch(s.norm, idx, dept, 0.68);
      if (hit && hit.targetWord !== s.norm) {
        usedSpanIdx.add(i);
        edits.push({
          start: s.start,
          end: s.end,
          replacement: hit.targetWord,
          from: s.raw,
          to: hit.targetWord,
          entry: hit.entry,
        });
      }
    }

    // 按偏移倒序应用替换，保证字符索引不乱
    edits.sort((a, b) => b.start - a.start);
    for (const ed of edits) {
      outText = outText.slice(0, ed.start) + ed.replacement + outText.slice(ed.end);
      corrections.push({
        from: ed.from,
        to: ed.to,
        zh: ed.entry.zh,
        en: ed.entry.en,
        category: CATEGORY_LABEL[ed.entry.category] || '医学术语',
        source: ed.entry.source,
        lang: 'en',
      });
    }
    corrections.reverse();
  }

  return {correctedText: outText, corrections};
}

function inferRelatedTerms(item, idx) {
  if (Array.isArray(item.relatedTerms) && item.relatedTerms.length) return item.relatedTerms;
  const out = [];
  const seen = new Set([item.zh]);
  const push = (cand) => {
    if (!cand || !cand.zh || seen.has(cand.zh)) return;
    seen.add(cand.zh);
    out.push(cand.zh);
  };
  // 1) 同 ICD-11 4 位分类前缀的近缘病种
  if (item.code && item.code.length >= 4) {
    const pfx = item.code.slice(0, 4).toUpperCase();
    for (const c of idx.byIcdPrefix.get(pfx) || []) {
      if (out.length >= 4) break;
      push(c);
    }
  }
  // 2) 同科室+同分类（优先共享 2 字中文词根或精编词）
  const d0 = (Array.isArray(item.dept) && item.dept[0]) ? item.dept[0] : '全科';
  const pool = idx.byDeptCat.get(`${d0}|${item.category || 'term'}`) || [];
  const stem = item.zh.length >= 2 ? item.zh.slice(-2) : '';
  if (stem) {
    for (const c of pool) {
      if (out.length >= 4) break;
      if (c.zh.includes(stem)) push(c);
    }
  }
  for (const c of pool) {
    if (out.length >= 4) break;
    push(c);
  }
  return out;
}

function formatTermOutput(item, matchType, matchedText, role) {
  const idx = buildIndex();
  const phonetic = item.phonetic || composeEnPhonetic(item.en) || '';
  const plainZh = item.plainZh || buildFallbackPlainZh(item);
  const relatedTerms = inferRelatedTerms(item, idx);
  return {
    zh: item.zh,
    en: item.en,
    phonetic,
    category: CATEGORY_LABEL[item.category] || '医学术语',
    categoryKey: item.category || 'term',
    dept: item.dept || [],
    source: item.source || '',
    code: item.code || '',
    url: item.url || '',
    proNote: item.proNote || '',
    plainZh,
    plainEn: item.plainEn || '',
    causes: item.causes || '',
    complications: item.complications || '',
    relatedTerms,
    hasRichDetail: Boolean(item.hasRichDetail || item.causes || item.complications),
    doctorTip: item.doctorTip || '',
    matchType,
    matchedText,
    corrected: matchType === 'phonetic_zh' || matchType === 'fuzzy_en' || matchType === 'split_en',
    role,
  };
}

// ─── 长尾词条按需多维解读（严格隐私边界：仅接收单个公开医学词条名，0 字节对话原文，结果本地持久化缓存）───
export async function enrichTermDetail(env, {zh = '', en = '', category = '', dept = ''} = {}, signal = null) {
  const cleanZh = String(zh || '').trim().slice(0, 40);
  const cleanEn = String(en || '').trim().slice(0, 80);
  if (!cleanZh && !cleanEn) throw err('缺少术语名称。', 400);

  const idx = buildIndex();
  const entry = (cleanZh && idx.zhMap.get(cleanZh)) || (cleanEn && idx.enMap.get(normalizeEnSpelling(cleanEn))) || null;
  if (entry && entry.hasRichDetail) {
    return {cached: true, term: formatTermOutput(entry, 'detail', entry.zh, 'interpreter')};
  }

  const targetZh = entry ? entry.zh : cleanZh;
  const targetEn = entry ? entry.en : cleanEn;
  const targetCat = entry ? (CATEGORY_LABEL[entry.category] || '医学术语') : (String(category || '').slice(0, 20) || '医学术语');
  const targetDept = entry ? (entry.dept || []).slice(0, 2).join('、') : String(dept || '').slice(0, 30);

  // 干跑模式返回确定性结构样例（供测试与无 Key 调试）
  if (env.DRY_RUN === '1') {
    const dryRec = {
      phonetic: composeEnPhonetic(targetEn) || '/ˈmɛdɪkəl tɜːrm/',
      plainZh: `${targetZh}（${targetEn}）是${targetDept || '临床'}常见${targetCat}，向患者解释时可用通俗日常语言描述其表现与处理方式。`,
      plainEn: `A common ${targetCat} term (${targetEn}) explained in plain patient-friendly language.`,
      proNote: entry?.proNote || `${targetZh}（${targetEn}）的标准临床释义。`,
      causes: `常见与感染、代谢异常、局部结构改变或遗传/环境因素相关（干跑样例）。`,
      complications: `若未及时规范诊治，可能进展为器官功能受损或相关继发风险（干跑样例）。`,
      relatedTerms: entry ? inferRelatedTerms(entry, idx) : [],
      doctorTip: `沟通参考：Let me explain what ${targetEn || targetZh} means in simple terms.`,
    };
    if (entry) applyRichRecord(entry, dryRec);
    return {cached: false, dry: true, term: entry ? formatTermOutput(entry, 'detail', entry.zh, 'interpreter') : {zh: targetZh, en: targetEn, ...dryRec, hasRichDetail: true}};
  }

  const prompt = `你是资深临床医学专家与医疗口译术语编审。请仅针对以下这一个公开医学词典词条生成面向医患沟通与口译员的多维解读，严格输出 JSON 对象（不要 markdown 代码块）：

词条：${targetZh}（英文：${targetEn || '无'}；分类：${targetCat}；科室：${targetDept || '通用'}）

字段要求：
- "phonetic": 英文标准 IPA 音标（带斜杠如 "/ˈriːnəl ˈkɒlɪk/"）
- "plainZh": 15-45字，温暖通俗的大白话中文解释
- "plainEn": 1句简明通俗英文解释
- "proNote": 20-60字，严谨专业释义
- "causes": 15-55字，起病原因/诱因（药物写适应证，检查写检查目的，解剖写生理功能）
- "complications": 15-55字，常见并发症/风险（药物写不良反应与禁忌，检查写风险与注意事项，解剖写该部位高发疾病）
- "relatedTerms": 3-5个同类关联中文标准医学术语数组
- "doctorTip": 1句医生视角中英双语问诊/解释参考`;

  const raw = await callModel(env, [{role: 'user', content: prompt}], {
    temperature: 0.2,
    maxTokens: 700,
    json: true,
    noReasoning: true,
    signal,
    tag: 'term-detail',
  });
  const parsed = parseJSON(raw);
  if (!parsed || typeof parsed !== 'object') throw err('词条详情解析失败，请稍后重试。', 502);

  const rec = {
    phonetic: String(parsed.phonetic || '').trim() || composeEnPhonetic(targetEn),
    plainZh: String(parsed.plainZh || '').trim(),
    plainEn: String(parsed.plainEn || '').trim(),
    proNote: String(parsed.proNote || '').trim(),
    causes: String(parsed.causes || '').trim(),
    complications: String(parsed.complications || '').trim(),
    relatedTerms: Array.isArray(parsed.relatedTerms) ? parsed.relatedTerms.map(x => String(x || '').trim()).filter(x => x && x !== targetZh).slice(0, 5) : [],
    doctorTip: String(parsed.doctorTip || '').trim(),
  };

  if (targetZh) {
    loadRuntimeTermCache()[targetZh] = rec;
    saveRuntimeTermCache();
  }
  if (entry) {
    const wasRich = Boolean(entry.hasRichDetail);
    applyRichRecord(entry, rec);
    if (!wasRich && entry.hasRichDetail) idx.stats.richCount += 1;
    return {cached: false, term: formatTermOutput(entry, 'detail', entry.zh, 'interpreter')};
  }
  return {
    cached: false,
    term: {
      zh: targetZh,
      en: targetEn,
      category: targetCat,
      dept: targetDept ? [targetDept] : [],
      source: 'AI 词典扩展解读',
      code: '',
      url: '',
      ...rec,
      hasRichDetail: true,
      matchType: 'detail',
      matchedText: targetZh,
      corrected: false,
      role: 'interpreter',
    },
  };
}

// 在给定字幕/文本中毫秒级匹配双语医学术语：
// 默认（enableFuzzy=false）仅走精确匹配 + 别名匹配 + 无损英美拼写归一，杜绝日常词误弹医学卡片；
// 显式开启 enableFuzzy=true（手动查词兜底或旧版 sense-voice 兼容模式）才叠加中文同音与英文模糊匹配。
export function matchTerms(text, {dept = '', role = 'interpreter', limit = 8, enableFuzzy = false} = {}) {
  const rawInput = String(text || '').trim();
  if (!rawInput) return [];
  const inputWasAllCaps = isMostlyUppercase(rawInput);
  const raw = normalizeEnglishCase(rawInput);
  const idx = buildIndex();
  const {zhMap, enMap, aliasMap, phoneticMap, maxZhLen, maxEnWords} = idx;
  const hitMap = new Map();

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

  // 1. 中文精确滑窗 + 同音纠错滑窗（最长匹配优先）
  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    const covered = new Uint8Array(run.length);
    for (let len = Math.min(maxZhLen, run.length); len >= 2; len--) {
      for (let i = 0; i <= run.length - len; i++) {
        const seg = run.slice(i, i + len);
        const item = zhMap.get(seg);
        if (!item) continue;
        let allCovered = true;
        for (let k = i; k < i + len; k++) if (!covered[k]) { allCovered = false; break; }
        if (allCovered) continue;
        const isAlias = seg !== item.zh;
        recordHit(item, isAlias ? 'alias' : 'exact_zh', seg, isAlias ? 90 : 100);
        for (let k = i; k < i + len; k++) covered[k] = 1;
      }
    }
    if (enableFuzzy) {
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
          if (!shouldAcceptZhHomophone(seg, item, dept)) continue;
          recordHit(item, 'phonetic_zh', seg, 80);
          for (let k = i; k < i + len; k++) covered[k] = 1;
        }
      }
    }
  }

  // 2. 英文精确词组（含英美拼写归一 & 复数词干归一；屏蔽 "or/we/to/in" 等极短小写普通词误命中别名缩写）
  const enNormText = normalizeEnSpelling(raw);
  const enWordSeq = enNormText ? enNormText.split(/\s+/).filter(Boolean) : [];
  const exactMatchedIdx = new Set();
  for (let n = Math.min(maxEnWords, enWordSeq.length); n >= 1; n--) {
    for (let i = 0; i <= enWordSeq.length - n; i++) {
      const phrase = enWordSeq.slice(i, i + n).join(' ');
      if (phrase.length < 2) continue;
      if (n === 1 && AMBIGUOUS_LOWER_SHORT_ALIAS.has(phrase)) {
        if (inputWasAllCaps) continue;
        // 仅当混合大小写文本中确实以全大写独立缩写出现时（如 "MI", "PE", "ER"）才放行
        const rawCaseHit = new RegExp(`\\b${phrase.toUpperCase()}\\b`).test(rawInput);
        if (!rawCaseHit) continue;
      }
      if (n === 1 && EN_COMMON_STOPWORDS.has(phrase)) continue;
      const stemmedPhrase = enWordSeq.slice(i, i + n).map(stemEnWord).join(' ');
      const byEn = enMap.get(phrase) || enMap.get(stemmedPhrase);
      if (byEn) {
        recordHit(byEn, 'exact_en', phrase, 100);
        for (let k = i; k < i + n; k++) exactMatchedIdx.add(k);
        continue;
      }
      const byAlias = aliasMap.get(phrase) || aliasMap.get(stemmedPhrase);
      if (byAlias) {
        recordHit(byAlias, 'alias', phrase, 90);
        for (let k = i; k < i + n; k++) exactMatchedIdx.add(k);
      }
    }
  }

  if (enableFuzzy) {
    // 3. 英文多词短语模糊匹配（覆盖 83% 多词医学词条）
    if (enWordSeq.length >= 2) {
      for (const ph of findFuzzyEnPhrases(enWordSeq, idx, dept).slice(0, 6)) {
        recordHit(ph.entry, 'fuzzy_en', ph.matchedText, Math.round(68 + ph.avg * 20));
        for (let k = ph.start; k < ph.end; k++) exactMatchedIdx.add(k);
      }
    }

    // 4. 英文拆词合并匹配（he materia → hematuria, iv profen → ibuprofen, colon ososccopy → colonoscopy）
    for (let i = 0; i < enWordSeq.length - 1; i++) {
      if (exactMatchedIdx.has(i) || exactMatchedIdx.has(i + 1)) continue;
      const a = enWordSeq[i];
      const b = enWordSeq[i + 1];
      if (EN_SPLIT_BLOCK.has(a) || EN_SPLIT_BLOCK.has(b)) continue;
      const merged = a + b;
      const mergedSpace = `${a} ${b}`;
      const directTarget = EN_ASR_DIRECT_FIX[mergedSpace] || EN_ASR_DIRECT_FIX[merged];
      if (directTarget) {
        const de = idx.enSingleExact.get(stemEnWord(directTarget));
        if (de) {
          recordHit(de, 'split_en', mergedSpace, 86);
          exactMatchedIdx.add(i);
          exactMatchedIdx.add(i + 1);
          continue;
        }
      }
      if (a.length < 2 || b.length < 3 || (a.length + b.length) < 6 || (a.length + b.length) > 20) continue;
      if (EN_COMMON_STOPWORDS.has(a) || EN_COMMON_STOPWORDS.has(b)) continue;
      if (idx.enSingleExact.has(stemEnWord(a)) || idx.enSingleExact.has(stemEnWord(b))) continue;
      const exact = idx.enSingleExact.get(stemEnWord(merged));
      if (exact && exact.tier === 1) {
        recordHit(exact, 'split_en', mergedSpace, 82);
        exactMatchedIdx.add(i);
        exactMatchedIdx.add(i + 1);
        continue;
      }
      const fuzzy = findBestSingleEnMatch(merged, idx, dept, 0.72);
      if (fuzzy && fuzzy.entry.tier === 1) {
        recordHit(fuzzy.entry, 'split_en', mergedSpace, 76);
        exactMatchedIdx.add(i);
        exactMatchedIdx.add(i + 1);
      }
    }

    // 5. 英文单词级模糊匹配（医学音近 + Damerau-Levenshtein）
    for (let i = 0; i < enWordSeq.length; i++) {
      if (exactMatchedIdx.has(i)) continue;
      const tok = enWordSeq[i];
      if (tok.length < 5 || !/^[a-z-]+$/.test(tok) || EN_COMMON_STOPWORDS.has(tok)) continue;
      const best = findBestSingleEnMatch(tok, idx, dept, 0.68);
      if (best) recordHit(best.entry, 'fuzzy_en', tok, Math.round(62 + best.sim * 20));
    }
  }

  return [...hitMap.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({item, matchType, matchedText}) => formatTermOutput(item, matchType, matchedText, role));
}

// ─── 手动输入/修正术语快速检索（支持中/英前缀、子串、拼音、ICD-11 编码、中文同音与英文错拼模糊）───
export function searchGlossary(query, {dept = '', role = 'interpreter', limit = 12, category = ''} = {}) {
  const raw = String(query || '').trim();
  if (!raw) return [];
  const qLower = normalizeEnglishCase(raw).toLowerCase().trim();
  const qNorm = normalizeEnSpelling(raw);
  const qPyFlat = isPureCjk(raw) ? zhToPhonetic(raw).replace(/\|/g, '') : (/^[a-z\s]+$/.test(qLower) ? qLower.replace(/\s+/g, '') : '');
  const idx = buildIndex();
  const hitMap = new Map();

  const add = (item, matchType, matchedText, score) => {
    if (category && CATEGORY_LABEL[item.category] !== category && item.category !== category) return;
    let s = score + (item.tier === 1 ? 22 : 0);
    if (dept && Array.isArray(item.dept) && item.dept.some(d => d.includes(dept) || dept.includes(d))) s += 10;
    const prev = hitMap.get(item.zh);
    if (!prev || s > prev.score) hitMap.set(item.zh, {item, matchType, matchedText, score: s});
  };

  for (const item of idx.list) {
    // 1) 中文精确 / 前缀 / 子串
    if (item.zh === raw) { add(item, 'exact_zh', raw, 130); continue; }
    if (item.zh.startsWith(raw)) { add(item, 'prefix_zh', raw, 108); continue; }
    if (item.zh.includes(raw)) { add(item, 'substr_zh', raw, 92); continue; }

    // 2) ICD-11 编码 / 别名精确或前缀
    if (item.code && item.code.toLowerCase().startsWith(qLower) && qLower.length >= 2) {
      add(item, 'code', item.code, 105); continue;
    }
    if (item._aliasesNorm.some(a => a === raw || a === qNorm)) {
      add(item, 'alias', raw, 112); continue;
    }
    if (item._aliasesNorm.some(a => a.includes(raw) || (qNorm.length >= 2 && a.includes(qNorm)))) {
      add(item, 'alias', raw, 88); continue;
    }

    // 3) 英文精确 / 前缀 / 子串（兼容英美拼写）
    if (qNorm.length >= 2) {
      if (item._enNorm === qNorm) { add(item, 'exact_en', raw, 128); continue; }
      if (item._enNorm.startsWith(qNorm)) { add(item, 'prefix_en', raw, 104); continue; }
      if (item._enNorm.includes(qNorm)) { add(item, 'substr_en', raw, 84); continue; }
    }

    // 4) 中文同音 / 拼音首全拼检索
    if (qPyFlat.length >= 3 && item._zhPinyinFlat) {
      if (item._zhPinyinFlat === qPyFlat) { add(item, 'phonetic_zh', raw, 96); continue; }
      if (item._zhPinyinFlat.startsWith(qPyFlat)) { add(item, 'pinyin', raw, 76); continue; }
    }
  }

  // 5) 若直接匹配数量不足，叠加智能模糊纠错召回（支持用户输入拼错的英文/同音词）
  if (hitMap.size < limit) {
    const fuzzyHits = matchTerms(raw, {dept, role, limit, enableFuzzy: true});
    for (const fh of fuzzyHits) {
      const existingItem = idx.zhMap.get(fh.zh);
      if (existingItem && !hitMap.has(existingItem.zh)) {
        add(existingItem, fh.matchType, fh.matchedText, 70);
      }
    }
  }

  return [...hitMap.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({item, matchType, matchedText}) => formatTermOutput(item, matchType, matchedText, role));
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
