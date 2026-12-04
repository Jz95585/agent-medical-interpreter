// 本地隐私保护白名单网关（Allowlist-Only Privacy Gateway）
// 核心原则：
// 1. 绝不使用“黑名单正则删隐私后发原文”的脆弱路线（姓名、口语化检验值、诊断原文必然存在漏网风险）；
// 2. 采用“白名单只放行”机制：原始自由文本仅在本地内存扫描后即丢弃，
//    向外（云端大模型）发送的每一个标签都严格来自本文件事先审核好的公开通用白名单词表；
// 3. 任何姓名、手机号/病历号、具体日期、检查检验具体数值、具体诊断原文均不在白名单内，
//    从物理机制上保证 0 字节敏感信息发往第三方云端。
import {RELIGION_PROFILES, DIET_PROFILES, TABOO_PROFILES} from './personas.mjs';
import {DEPARTMENTS} from './pools.mjs';

// 公开白名单规则：仅匹配通用临床/文化维度，绝不收录具体人名、检验数值或特定个人标识
const WHITELIST_RULES = [
  // 年龄段（绝不透传具体年龄或出生日期）
  {tag: '儿童/青少年患者', category: 'population', re: /儿童|小孩|孩子|幼儿|婴儿|少年|未满\s*1[0-7]|[1-9]\s*岁|1[0-7]\s*岁/},
  {tag: '育龄女性患者', category: 'population', re: /育龄|备孕|孕妇|怀孕|妊娠|哺乳期/},
  {tag: '中老年患者', category: 'population', re: /老人|老年|高龄|退休|[6-9]\d\s*岁|5\d\s*岁|中年/},
  {tag: '男性患者', category: 'population', re: /(?:^|[\s，,。；;（(])男(?:性|患者|士|子)?(?:$|[\s，,。；;）)])|先生|大叔|老爷子/},
  {tag: '女性患者', category: 'population', re: /(?:^|[\s，,。；;（(])女(?:性|患者|士|子)?(?:$|[\s，,。；;）)])|女士|阿姨|老太太/},
  {tag: '需家属陪同沟通', category: 'population', re: /陪同|家属|家人|丈夫|妻子|儿子|女儿|父母|监护人/},

  // 文化与宗教（映射至 personas.mjs 公开标签）
  {tag: '伊斯兰教（斋月期间）', category: 'religion', re: /斋月|禁食|拉马丹|ramadan/i},
  {tag: '伊斯兰教', category: 'religion', re: /伊斯兰|穆斯林|回族|muslim|islam/i},
  {tag: '耶和华见证人', category: 'religion', re: /耶和华见证人|拒绝输血|不输血|jehovah/i},
  {tag: '犹太教', category: 'religion', re: /犹太教|洁食|安息日|kosher|jewish/i},
  {tag: '印度教', category: 'religion', re: /印度教|不吃牛肉|hindu/i},
  {tag: '锡克教', category: 'religion', re: /锡克教|头巾|不剪发|不剃须|sikh/i},
  {tag: '佛教', category: 'religion', re: /佛教|信佛|buddhis/i},
  {tag: '天主教', category: 'religion', re: /天主教|神父|catholic/i},
  {tag: '基督复临安息日会', category: 'religion', re: /复临安息日|周六安息日|adventist/i},
  {tag: '基督教科学派', category: 'religion', re: /基督教科学派|祈祷治疗/i},

  // 饮食与生活方式
  {tag: '严格素食（vegan）', category: 'diet', re: /严格素食|纯素|vegan|不接受明胶/i},
  {tag: '清真饮食', category: 'diet', re: /清真|halal|不吃猪/i},
  {tag: '常喝西柚汁', category: 'diet', re: /西柚|葡萄柚|grapefruit/i},
  {tag: '生酮或低碳饮食', category: 'diet', re: /生酮|低碳|keto/i},
  {tag: '间歇性断食', category: 'diet', re: /间歇性断食|轻断食|16\s*[:：]\s*8/i},
  {tag: '乳糖不耐受', category: 'diet', re: /乳糖不耐|喝牛奶.{0,4}(腹泻|拉肚子|胀)/},
  {tag: '食物过敏（坚果、贝类）', category: 'diet', re: /坚果过敏|贝类过敏|海鲜过敏|花生过敏|食物过敏/},
  {tag: '服用保健品或草药', category: 'diet', re: /保健品|草药|中药|圣约翰草|鱼油|银杏/},
  {tag: '大量饮酒', category: 'diet', re: /大量饮酒|酗酒|常喝酒|每天喝酒/},
  {tag: '不饮酒', category: 'diet', re: /不饮酒|戒酒|酒精过敏|不含酒精/},
  {tag: '大量喝咖啡或能量饮料', category: 'diet', re: /大量喝咖啡|能量饮料|浓茶|咖啡因/},

  // 文化习惯与沟通风险
  {tag: '家属主导决策', category: 'taboo', re: /家属(主导|决定|代答)|家里人决定/},
  {tag: '隐瞒坏消息的习惯', category: 'taboo', re: /隐瞒病情|不要告诉患者|别告诉他实情/},
  {tag: '忌讳直接谈论死亡', category: 'taboo', re: /忌讳.{0,4}死|不愿谈.{0,4}预后|避讳死亡/},
  {tag: '不接受异性医护身体接触', category: 'taboo', re: /同性医生|同性医护|女医生检查|男医生检查|不接受异性/},
  {tag: '身体接触敏感', category: 'taboo', re: /身体接触敏感|抗拒触碰|不习惯触碰/},
  {tag: '重视隐私', category: 'taboo', re: /重视隐私|单独交流|避开家人|不想当着家人/},
  {tag: '对精神疾病有污名感', category: 'taboo', re: /精神疾病污名|抑郁|焦虑症|心理科避讳/},
  {tag: '幽闭恐惧或检查焦虑', category: 'risk', re: /幽闭恐惧|害怕封闭|怕窄空间|claustrophobia/i},
  {tag: '健康素养较低（需通俗解释）', category: 'communication', re: /健康素养低|文化程度低|听不懂专业词|需要通俗解释/},
  {tag: '焦虑或情绪激动', category: 'communication', re: /很焦虑|非常紧张|情绪激动|愤怒|抱怨|哭泣|害怕/},

  // 临床流程与通用风险场景（只抽大类，绝不抽具体数值与个人诊断原文）
  {tag: '涉及放射类影像检查（CT/X光）', category: 'exam', re: /\bCT\b|X光|X线|拍片|胸片|放射|射线/i},
  {tag: '涉及磁共振检查（MRI）', category: 'exam', re: /\bMRI\b|磁共振|核磁/i},
  {tag: '涉及造影剂检查', category: 'exam', re: /增强|造影|对比剂|contrast/i},
  {tag: '涉及超声检查', category: 'exam', re: /超声|B超|彩超|ultrasound/i},
  {tag: '涉及实验室检验沟通', category: 'exam', re: /化验|检验|抽血|血常规|尿常规|血糖|肌酐|肝功|肾功|指标|报告/},
  {tag: '涉及处方药与长期用药安全', category: 'medication', re: /降压药|降糖药|胰岛素|他汀|抗凝|阿司匹林|华法林|止痛药|抗生素|处方药|停药|调剂量|长期服药|利尿剂/},
  {tag: '存在药物或过敏风险', category: 'risk', re: /过敏|青霉素|头孢|磺胺|造影剂过敏|allergy/i},
  {tag: '存在体内金属或植入物风险', category: 'risk', re: /起搏器|支架|钢板|金属植入|假牙|人工耳蜗/},
  {tag: '涉及手术或有创操作知情同意', category: 'procedure', re: /手术|麻醉|穿刺|活检|碎石|镜检|胃镜|肠镜|知情同意/},
  {tag: '存在潜在急诊危重指征', category: 'emergency', re: /剧烈胸痛|呼吸困难|意识不清|昏迷|大出血|剧烈绞痛|持续呕吐|高热不退|无法排尿|急诊/},
  {tag: '涉及慢性病长期管理', category: 'chronic', re: /高血压|糖尿病|慢阻肺|哮喘|肾病|心脏病|冠心病|痛风|慢性病/},
  {tag: '涉及泌尿/疼痛类常见症状沟通', category: 'symptom_group', re: /结石|血尿|尿痛|尿频|腰痛|肾绞痛/},
  {tag: '涉及呼吸/发热类常见症状沟通', category: 'symptom_group', re: /咳嗽|咳痰|气促|喘息|发烧|发热|流感/},
  {tag: '涉及消化/腹痛类常见症状沟通', category: 'symptom_group', re: /腹痛|胃痛|反酸|恶心|呕吐|腹泻|便血/},
];

// 公开白名单科室集合（复用 pools.DEPARTMENTS）
const VALID_DEPTS = new Set(DEPARTMENTS);
const VALID_RELIGIONS = new Set(Object.keys(RELIGION_PROFILES).filter(k => RELIGION_PROFILES[k]));
const VALID_DIETS = new Set(Object.keys(DIET_PROFILES).filter(k => DIET_PROFILES[k]));
const VALID_TABOOS = new Set(Object.keys(TABOO_PROFILES).filter(k => TABOO_PROFILES[k]));

// 从自由文本与可选结构化选项中，严格按白名单抽取匿名通用标签
// 返回的 safeTags 中绝不包含任何原文片段、姓名、检验数值或未审核自由词
export function extractSafeTags(freeText = '', profile = {}) {
  const raw = String(freeText || '');
  const tagSet = new Set();
  const matched = {
    religions: new Set(),
    diets: new Set(),
    taboos: new Set(),
    departments: new Set(),
    categories: {},
  };

  const add = (tag, cat) => {
    tagSet.add(tag);
    if (!matched.categories[cat]) matched.categories[cat] = [];
    if (!matched.categories[cat].includes(tag)) matched.categories[cat].push(tag);
    if (cat === 'religion' && VALID_RELIGIONS.has(tag)) matched.religions.add(tag);
    if (cat === 'diet' && VALID_DIETS.has(tag)) matched.diets.add(tag);
    if (cat === 'taboo' && VALID_TABOOS.has(tag)) matched.taboos.add(tag);
  };

  // 1. 吸收结构化下拉框中已有的公开选项（白名单校验）
  if (profile.department && VALID_DEPTS.has(profile.department)) {
    matched.departments.add(profile.department);
    add(`科室：${profile.department}`, 'department');
  }
  if (profile.religion && VALID_RELIGIONS.has(profile.religion)) add(profile.religion, 'religion');
  if (profile.diet && VALID_DIETS.has(profile.diet)) add(profile.diet, 'diet');
  if (profile.taboos) {
    for (const tb of VALID_TABOOS) {
      if (String(profile.taboos).includes(tb)) add(tb, 'taboo');
    }
  }
  if (profile.gender === '男') add('男性患者', 'population');
  if (profile.gender === '女') add('女性患者', 'population');
  const ageNum = Number(profile.age);
  if (ageNum > 0) {
    if (ageNum < 18) add('儿童/青少年患者', 'population');
    else if (ageNum >= 50) add('中老年患者', 'population');
    if (profile.gender === '女' && ageNum >= 15 && ageNum <= 55) add('育龄女性患者', 'population');
  }

  // 2. 扫描自由文本（仅命中白名单规则才输出对应标准标签，原文随后即丢弃）
  if (raw.trim()) {
    for (const dept of VALID_DEPTS) {
      if (raw.includes(dept)) {
        matched.departments.add(dept);
        add(`科室：${dept}`, 'department');
      }
    }
    for (const rule of WHITELIST_RULES) {
      if (rule.re.test(raw)) add(rule.tag, rule.category);
    }
  }

  return {
    safeTags: [...tagSet],
    religions: [...matched.religions],
    diets: [...matched.diets],
    taboos: [...matched.taboos],
    departments: [...matched.departments],
    categories: matched.categories,
    rawDropped: true, // 明确声明：原始自由文本未保留，不会发往云端
  };
}
