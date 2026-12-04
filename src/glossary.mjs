// 本地双语医学术语实时匹配引擎（零依赖、0ms 级匹配、支持同音/音近模糊纠错）
// 面向「现场辅助 · Copilot」的实时辅助听模式：
// 1. 原始字幕流 100% 在本地匹配，绝不上云；
// 2. 支持中英精确匹配、别名匹配、中文同音错字纠错（如“身较痛”→“肾绞痛”、“雪尿”→“血尿”）与英文编辑距离纠错；
// 3. 按视角格式化输出（译员视角：中英双语+通俗/专业双解释；医生视角：患者口语释义+外语问诊表达建议）；
// 4. 按科室导出热词表，供本机离线 ASR（如 sherpa-onnx）偏置提准。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const GLOSSARY_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'glossary.json');

// 医学高频汉字同音归类表（专治本地离线 ASR 医学专名同音错字，零第三方拼音库依赖）
const CHAR_PHONETIC = {
  // shen / sheng
  '肾': 'shen', '身': 'shen', '审': 'shen', '神': 'shen', '伸': 'shen', '深': 'shen', '渗': 'shen',
  '声': 'sheng', '生': 'sheng', '升': 'sheng', '胜': 'sheng',
  // jiao / tong
  '绞': 'jiao', '较': 'jiao', '角': 'jiao', '脚': 'jiao', '教': 'jiao', '交': 'jiao', '胶': 'jiao',
  '痛': 'tong', '通': 'tong', '同': 'tong', '桶': 'tong', '统': 'tong',
  // shu / niao / guan / jie / shi
  '输': 'shu', '书': 'shu', '舒': 'shu', '疏': 'shu', '术': 'shu', '数': 'shu',
  '尿': 'niao', '鸟': 'niao',
  '管': 'guan', '官': 'guan', '关': 'guan', '观': 'guan', '惯': 'guan',
  '结': 'jie', '节': 'jie', '洁': 'jie', '接': 'jie', '截': 'jie', '解': 'jie',
  '石': 'shi', '时': 'shi', '实': 'shi', '十': 'shi', '食': 'shi', '湿': 'shi', '失': 'shi',
  // xue / ji / shui
  '血': 'xue', '雪': 'xue', '学': 'xue', '穴': 'xue',
  '积': 'ji', '机': 'ji', '肌': 'ji', '急': 'ji', '激': 'ji', '剂': 'ji', '记': 'ji', '忌': 'ji', '计': 'ji', '及': 'ji', '脊': 'ji',
  '水': 'shui', '睡': 'shui', '税': 'shui',
  // mi / chao / zao / ying
  '泌': 'mi', '密': 'mi', '秘': 'mi', '蜜': 'mi',
  '超': 'chao', '抄': 'chao', '潮': 'chao', '炒': 'chao',
  '造': 'zao', '早': 'zao', '燥': 'zao', '灶': 'zao',
  '影': 'ying', '应': 'ying', '硬': 'ying', '迎': 'ying', '营': 'ying',
  // ci / gong / zhen / you / bi / kong / ju
  '磁': 'ci', '次': 'ci', '词': 'ci', '刺': 'ci',
  '共': 'gong', '工': 'gong', '公': 'gong', '供': 'gong', '宫': 'gong',
  '振': 'zhen', '阵': 'zhen', '震': 'zhen', '针': 'zhen', '诊': 'zhen', '镇': 'zhen',
  '幽': 'you', '优': 'you', '忧': 'you', '游': 'you',
  '闭': 'bi', '必': 'bi', '毕': 'bi', '避': 'bi', '鼻': 'bi',
  '恐': 'kong', '空': 'kong', '控': 'kong', '孔': 'kong',
  '惧': 'ju', '剧': 'ju', '距': 'ju', '聚': 'ju', '局': 'ju',
  // shuang / lv / fen / suan / na / tong / ge
  '双': 'shuang', '霜': 'shuang',
  '氯': 'lv', '绿': 'lv', '滤': 'lv', '律': 'lv', '率': 'lv',
  '芬': 'fen', '分': 'fen', '纷': 'fen', '粉': 'fen',
  '酸': 'suan', '算': 'suan', '蒜': 'suan',
  '钠': 'na', '纳': 'na', '拿': 'na', '那': 'na',
  '酮': 'tong', '咯': 'ge', '格': 'ge', '隔': 'ge', '割': 'ge',
  // fei / zai / ti / kang / yan / yao
  '非': 'fei', '肺': 'fei', '肥': 'fei', '飞': 'fei', '费': 'fei',
  '甾': 'zai', '灾': 'zai', '载': 'zai', '再': 'zai', '在': 'zai',
  '体': 'ti', '替': 'ti', '提': 'ti', '题': 'ti',
  '抗': 'kang', '康': 'kang', '亢': 'kang',
  '炎': 'yan', '严': 'yan', '眼': 'yan', '盐': 'yan', '咽': 'yan', '验': 'yan',
  '药': 'yao', '腰': 'yao', '要': 'yao', '咬': 'yao',
  // xin / dian / tu / geng / si / gao / ya / tang / yi / dao / su
  '心': 'xin', '新': 'xin', '辛': 'xin', '信': 'xin',
  '电': 'dian', '点': 'dian', '店': 'dian', '垫': 'dian', '碘': 'dian',
  '图': 'tu', '突': 'tu', '吐': 'tu', '涂': 'tu',
  '梗': 'geng', '更': 'geng', '颈': 'geng',
  '死': 'si', '四': 'si', '丝': 'si', '思': 'si',
  '高': 'gao', '膏': 'gao', '告': 'gao',
  '压': 'ya', '牙': 'ya', '亚': 'ya', '哑': 'ya',
  '糖': 'tang', '汤': 'tang', '躺': 'tang', '堂': 'tang',
  '胰': 'yi', '移': 'yi', '疑': 'yi', '医': 'yi', '抑': 'yi', '异': 'yi', '易': 'yi',
  '岛': 'dao', '导': 'dao', '倒': 'dao', '道': 'dao', '到': 'dao',
  '素': 'su', '速': 'su', '诉': 'su', '宿': 'su',
  // wei / jing / man / zu / xiao / chuan / xi / ru / guo / min
  '胃': 'wei', '位': 'wei', '味': 'wei', '卫': 'wei', '微': 'wei', '维': 'wei',
  '镜': 'jing', '静': 'jing', '经': 'jing', '精': 'jing', '颈': 'jing', '惊': 'jing',
  '慢': 'man', '满': 'man', '漫': 'man',
  '阻': 'zu', '组': 'zu', '足': 'zu', '卒': 'zu',
  '哮': 'xiao', '消': 'xiao', '小': 'xiao', '效': 'xiao', '笑': 'xiao',
  '喘': 'chuan', '穿': 'chuan', '传': 'chuan', '串': 'chuan',
  '吸': 'xi', '息': 'xi', '西': 'xi', '稀': 'xi', '细': 'xi',
  '入': 'ru', '乳': 'ru', '如': 'ru',
  '过': 'guo', '果': 'guo', '国': 'guo',
  '敏': 'min', '民': 'min', '悯': 'min',
  // li / ning / ta / ting / sui / fu / zhi / nang / luan / chao
  '利': 'li', '力': 'li', '立': 'li', '粒': 'li', '历': 'li', '例': 'li',
  '凝': 'ning', '宁': 'ning', '拧': 'ning',
  '他': 'ta', '它': 'ta', '她': 'ta', '踏': 'ta',
  '汀': 'ting', '停': 'ting', '听': 'ting', '挺': 'ting',
  '碎': 'sui', '岁': 'sui', '随': 'sui',
  '麸': 'fu', '肤': 'fu', '腹': 'fu', '复': 'fu', '副': 'fu', '服': 'fu', '浮': 'fu',
  '质': 'zhi', '止': 'zhi', '指': 'zhi', '脂': 'zhi', '治': 'zhi', '支': 'zhi', '知': 'zhi',
  '囊': 'nang', '脓': 'nang',
  '卵': 'luan', '乱': 'luan',
  '巢': 'chao', '脉': 'mai', '卖': 'mai', '迈': 'mai',
  '曲': 'qu', '取': 'qu', '去': 'qu', '驱': 'qu',
  '张': 'zhang', '胀': 'zhang', '涨': 'zhang', '掌': 'zhang',
  '常': 'chang', '肠': 'chang', '长': 'chang', '场': 'chang',
  '规': 'gui', '归': 'gui', '硅': 'gui',
  '平': 'ping', '评': 'ping', '瓶': 'ping', '频': 'ping',
  '扫': 'sao', '骚': 'sao', '增': 'zeng', '曾': 'zeng',
  '强': 'qiang', '腔': 'qiang', '呛': 'qiang',
  '降': 'jiang', '浆': 'jiang', '僵': 'jiang',
  '管': 'guan', '气': 'qi', '器': 'qi', '起': 'qi', '期': 'qi',
  '症': 'zheng', '正': 'zheng', '证': 'zheng', '征': 'zheng',
  '情': 'qing', '清': 'qing', '轻': 'qing', '青': 'qing',
  '同': 'tong', '意': 'yi', '史': 'shi', '使': 'shi', '始': 'shi',
};

function zhToPhonetic(str) {
  const chars = [...String(str || '')];
  return chars.map(c => CHAR_PHONETIC[c] || c).join('|');
}

function isPureCjk(str) {
  return /^[\u4e00-\u9fff]+$/.test(str);
}

// 简单 Levenshtein 编辑距离（用于英文术语拼写/ASR 音近模糊匹配）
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

let CACHE = null;
function loadGlossary() {
  if (CACHE) return CACHE;
  try {
    const raw = JSON.parse(fs.readFileSync(GLOSSARY_PATH, 'utf8'));
    CACHE = (Array.isArray(raw) ? raw : []).map(item => ({
      ...item,
      _zhPhonetic: isPureCjk(item.zh) && item.zh.length >= 2 ? zhToPhonetic(item.zh) : '',
      _enLower: String(item.en || '').toLowerCase(),
      _enWords: String(item.en || '').toLowerCase().replace(/[^a-z0-9\s-]/g, '').split(/\s+/).filter(Boolean),
      _aliasesLower: (item.aliases || []).map(a => String(a || '').toLowerCase()).filter(Boolean),
    }));
  } catch {
    CACHE = [];
  }
  return CACHE;
}

// 在给定字幕/文本中毫秒级匹配双语医学术语（精确 + 别名 + 中文同音纠错 + 英文拼写模糊）
export function matchTerms(text, {dept = '', role = 'interpreter', limit = 8} = {}) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  const enTokens = lower.match(/[a-z][a-z-]{4,}/g) || [];
  const list = loadGlossary();
  const hits = [];

  for (const item of list) {
    let matchType = '';
    let matchedText = '';
    let score = 0;

    // 1. 中文精确命中
    if (item.zh && raw.includes(item.zh)) {
      matchType = 'exact_zh';
      matchedText = item.zh;
      score = 100;
    }
    // 2. 英文精确命中（完整词边界，避免短词误伤）
    if (!score && item._enLower && item._enLower.length >= 3) {
      const escaped = item._enLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
        matchType = 'exact_en';
        matchedText = item.en;
        score = 100;
      }
    }
    // 3. 别名精确命中
    if (!score) {
      for (const al of item._aliasesLower) {
        if (al.length < 2) continue;
        if (/^[a-z0-9\s-]+$/i.test(al)) {
          const escaped = al.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
            matchType = 'alias';
            matchedText = al;
            score = 90;
            break;
          }
        } else if (raw.includes(al)) {
          matchType = 'alias';
          matchedText = al;
          score = 90;
          break;
        }
      }
    }
    // 4. 中文同音/音近模糊纠错（如“身较痛”→“肾绞痛”、“雪尿”→“血尿”、“造影记”→“造影剂”）
    if (!score && item._zhPhonetic && cjkRuns.length) {
      const len = item.zh.length;
      outer: for (const run of cjkRuns) {
        if (run.length < len) continue;
        for (let i = 0; i <= run.length - len; i++) {
          const seg = run.slice(i, i + len);
          if (seg === item.zh) continue;
          // 必须至少一半以上汉字在同音表中有定义，避免无映射汉字凑巧相同
          const mappedCount = [...seg].filter(c => CHAR_PHONETIC[c]).length;
          if (mappedCount >= Math.ceil(len * 0.6) && zhToPhonetic(seg) === item._zhPhonetic) {
            matchType = 'phonetic_zh';
            matchedText = seg;
            score = 80;
            break outer;
          }
        }
      }
    }
    // 5. 英文单词级编辑距离模糊纠错（仅对长度 >= 7 的专业长词，如 hematuria / hydronephrosis / diclofenac）
    if (!score && item._enWords.length === 1 && item._enWords[0].length >= 7 && enTokens.length) {
      const target = item._enWords[0];
      const maxD = target.length >= 10 ? 2 : 1;
      for (const tok of enTokens) {
        if (editDist(tok, target) <= maxD) {
          matchType = 'fuzzy_en';
          matchedText = tok;
          score = 75;
          break;
        }
      }
    }

    if (score > 0) {
      // 科室加权：当前科室相关术语排在最前
      if (dept && Array.isArray(item.dept) && item.dept.some(d => d.includes(dept) || dept.includes(d))) {
        score += 15;
      }
      hits.push({
        zh: item.zh,
        en: item.en,
        dept: item.dept || [],
        proNote: item.proNote || '',
        plainZh: item.plainZh || '',
        plainEn: item.plainEn || '',
        doctorTip: item.doctorTip || '',
        matchType,
        matchedText,
        corrected: matchType === 'phonetic_zh' || matchType === 'fuzzy_en',
        role,
        _score: score,
      });
    }
  }

  return hits
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map(({_score, ...rest}) => rest);
}

// 导出指定科室的热词列表（供本机离线 ASR 如 sherpa-onnx 偏置提准）
export function getHotwords(dept = '') {
  const list = loadGlossary();
  const filtered = dept
    ? list.filter(it => Array.isArray(it.dept) && it.dept.some(d => d.includes(dept) || dept.includes(d)))
    : list;
  const pool = filtered.length ? filtered : list;
  const set = new Set();
  for (const it of pool) {
    if (it.zh) set.add(it.zh);
    if (it.en) set.add(it.en);
    for (const a of it.aliases || []) if (a) set.add(a);
  }
  return [...set];
}

export function glossarySize() {
  return loadGlossary().length;
}
