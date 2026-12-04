// 医疗现场 Copilot 核心引擎
// 1. buildPreVisitBrief：100% 纯本地零上云，基于 personas.mjs 文化库与临床安全红线生成诊前/译前提示卡；
// 2. assessPatientRisk：先本地白名单抽词（extractSafeTags），原始文本当场丢弃，
//    仅把公开白名单匿名标签发送给云端大模型补充通用沟通与高风险提醒，0 字节隐私出本机。
import {callModel, parseJSON} from './llm.mjs';
import {RELIGION_PROFILES, DIET_PROFILES, TABOO_PROFILES} from './personas.mjs';
import {extractSafeTags} from './privacy.mjs';

// 纯本地组合风险规则：基于白名单标签触发，覆盖高频临床安全与跨文化冲突
const RISK_COMBO_RULES = [
  {
    level: 'high',
    title: '急诊危重指征警示',
    when: tags => tags.includes('存在潜在急诊危重指征'),
    detail: '提示存在胸痛、呼吸困难、意识改变、大出血或持续呕吐等急诊红旗信号，须立即确认生命体征并优先按急诊流程处置。',
    tip: '译员需完整保留程度词与紧迫语气，严禁弱化警示。',
  },
  {
    level: 'high',
    title: '育龄女性放射类检查妊娠确认',
    when: tags => tags.includes('育龄女性患者') && tags.includes('涉及放射类影像检查（CT/X光）'),
    detail: '安排 X 光/CT 等放射类检查前，必须明确确认患者是否怀孕或可能怀孕。',
    tip: '沟通时措辞尊重委婉，核对结果须准确双向传达。',
  },
  {
    level: 'high',
    title: 'MRI 金属植入物与幽闭恐惧核查',
    when: tags => tags.includes('涉及磁共振检查（MRI）') || tags.includes('存在体内金属或植入物风险') || tags.includes('幽闭恐惧或检查焦虑'),
    detail: 'MRI 严禁携带任何金属物品；体内起搏器/支架/钢板须提前由放射科评估；有幽闭恐惧须提前告知检查科室。',
    tip: '设备级具体操作细节须转介检查科室现场指导，切勿凭常识承诺“可以戴耳机”等。',
  },
  {
    level: 'high',
    title: '造影剂过敏与肾功能核查',
    when: tags => tags.includes('涉及造影剂检查') || tags.includes('存在药物或过敏风险'),
    detail: '使用造影剂或开具抗生素前，须明确区分真性过敏（皮疹/喉头水肿/呼吸困难）与普通胃肠不耐受，并核对既往过敏史。',
    tip: '食物过敏（如贝类/坚果）常与造影剂过敏混淆，需向医生准确转达具体过敏原与反应。',
  },
  {
    level: 'high',
    title: '禁食/斋月与长期用药冲突',
    when: tags => (tags.includes('伊斯兰教（斋月期间）') || tags.includes('间歇性断食')) && (tags.includes('涉及处方药与长期用药安全') || tags.includes('涉及慢性病长期管理')),
    detail: '白天禁食可能导致降糖药/胰岛素低血糖或降压药服药时间冲突，必须由医生评估是否可调整至日落后/封斋前，严禁自行停药。',
    tip: '同时留意患者可能询问胶囊是否含猪源/牛源明胶辅料。',
  },
  {
    level: 'medium',
    title: '西柚汁与心血管药物相互作用',
    when: tags => tags.includes('常喝西柚汁'),
    detail: '西柚汁会抑制 CYP3A4 酶代谢，显著影响部分降压药与他汀类降脂药血药浓度，需提醒医生核对现用药物清单。',
    tip: '勿自行建议患者停药，只如实传递饮食习惯与医生医嘱。',
  },
  {
    level: 'medium',
    title: '保健品/草药与处方药相互作用',
    when: tags => tags.includes('服用保健品或草药'),
    detail: '患者常不把圣约翰草、鱼油、银杏或草药视为“药”，但可能与抗凝药、降压药产生相互作用，建议医生主动追问非处方补充剂。',
    tip: '保留非处方药与草药原名，不擅自替患者省略或归类。',
  },
  {
    level: 'medium',
    title: '处方药安全与依从性红线',
    when: tags => tags.includes('涉及处方药与长期用药安全'),
    detail: '任何处方药停药、增减剂量或更换品种均须由医生评估决定，口译员不得擅自补充用药建议或安慰承诺。',
    tip: '核对剂量、频次、疗程与饭前/饭后要求四要素。',
  },
  {
    level: 'medium',
    title: '儿童/老年特殊人群用药与陪同沟通',
    when: tags => tags.includes('儿童/青少年患者') || tags.includes('中老年患者') || tags.includes('需家属陪同沟通'),
    detail: '特殊人群须遵循相应专科剂量指引；家属在场时须注意区分患者本人陈述与家属代答，确认患者本人意愿与隐私需求。',
    tip: '避免与家属私下结盟，保持三方透明沟通。',
  },
];

// 1. 纯本地诊前/译前跨文化与高风险提示卡（0ms，零上云）
export function buildPreVisitBrief({freeText = '', profile = {}} = {}) {
  const extracted = extractSafeTags(freeText, profile);
  const {safeTags, religions, diets, taboos} = extracted;

  const cultureAlerts = [];
  for (const r of religions) {
    const p = RELIGION_PROFILES[r];
    if (p) cultureAlerts.push({type: '宗教信仰', tag: r, behavior: p.behavior, trigger: p.trigger || '全流程留意'});
  }
  for (const d of diets) {
    const p = DIET_PROFILES[d];
    if (p) cultureAlerts.push({type: '饮食习惯', tag: d, behavior: p.behavior, trigger: p.trigger || '问诊与医嘱环节留意'});
  }
  for (const tb of taboos) {
    const p = TABOO_PROFILES[tb];
    if (p) cultureAlerts.push({type: '文化禁忌/沟通风格', tag: tb, behavior: p.behavior, trigger: p.trigger || '沟通全程留意'});
  }

  const riskAlerts = [];
  for (const rule of RISK_COMBO_RULES) {
    if (rule.when(safeTags)) {
      riskAlerts.push({level: rule.level, title: rule.title, detail: rule.detail, tip: rule.tip});
    }
  }

  return {
    safeTags,
    cultureAlerts,
    riskAlerts,
    rawDropped: true,
  };
}

// 2. 自由输入患者情况预评估（本地白名单抽词 + 仅向云端发送公开匿名标签，原始文本 0 字节出本机）
export async function assessPatientRisk(env, {freeText = '', profile = {}, role = 'interpreter', signal} = {}) {
  const brief = buildPreVisitBrief({freeText, profile});
  const roleLabel = role === 'doctor' ? '接诊医生' : '医疗口译员';

  // 若未提取到任何白名单标签，或未配置云端 API（干跑除外），直接返回本地结果，绝不发送原文
  if (!brief.safeTags.length) {
    return {
      ...brief,
      sentTags: [],
      llmInsights: null,
      privacyGuarantee: '未命中公开白名单标签，原始输入已在本地丢弃，未向云端发送任何数据。',
    };
  }

  let llmInsights = null;
  const hasCloudKey = Boolean(env && (env.DRY_RUN === '1' || env.AMI_API_KEY));
  if (hasCloudKey) {
    try {
      const prompt = `你是医疗现场辅助专家。下面是一组经过严格隐私脱敏、仅保留公开通用维度的临床与文化标签（不含任何真实患者身份、具体检验数值或个人诊断）。
使用角色：${roleLabel}
匿名场景标签：${JSON.stringify(brief.safeTags)}

请针对这组通用标签，给出简洁实用的现场准备建议，输出严格 JSON：
- reminders: 数组（2-4 条字符串），最需要提前留意的临床/文化/沟通提醒事项
- highRisks: 数组（1-3 条字符串），现场最可能触发的高风险或冲突场景及应对原则
- keyPhrases: 数组（2-3 项，每项 {zh: 中文核查句, en: 英文地道表达}），方便${roleLabel}在现场直接使用的关键沟通短句
只输出 JSON，不要额外文字。`;

      const r = await callModel(env, [{role: 'user', content: prompt}], {
        json: true, max: 650, temperature: 0.2, tag: 'copilot_assess', signal,
      });
      const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
      llmInsights = {
        reminders: Array.isArray(t.reminders) ? t.reminders.slice(0, 5).map(String) : [],
        highRisks: Array.isArray(t.highRisks) ? t.highRisks.slice(0, 4).map(String) : [],
        keyPhrases: Array.isArray(t.keyPhrases) ? t.keyPhrases.slice(0, 4).map(p => ({zh: String(p?.zh || ''), en: String(p?.en || '')})).filter(p => p.zh || p.en) : [],
      };
    } catch (e) {
      if (signal?.aborted) throw e;
      llmInsights = null; // 云端不可用时优雅降级为纯本地结果
    }
  }

  return {
    ...brief,
    sentTags: brief.safeTags,
    llmInsights,
    privacyGuarantee: '原始自由文本、姓名、化验数值与诊断已在本地丢弃；仅向云端发送上方公开白名单匿名标签。',
  };
}
