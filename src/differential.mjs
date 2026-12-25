// 鉴别诊断演练：确诊结果作为隐藏全局状态注入医生与患者，口译员始终不可见
// 排查清单由知识库与模型在首轮生成；失败时使用通用临床问诊清单兜底
import {callModel, parseJSON} from './llm.mjs';

const FALLBACK_ITEMS = [
  {goal: '明确主诉、起病时间与病程', question: '主要不舒服是从什么时候开始的，后来有什么变化？', kind: 'support'},
  {goal: '明确症状部位、性质、程度与频率', question: '这种不舒服具体在哪个部位，是什么样的感觉，有多严重？', kind: 'support'},
  {goal: '寻找诱因、加重与缓解因素', question: '什么情况会加重或缓解这种不舒服？', kind: 'support'},
  {goal: '排查关键伴随症状与相似疾病的反向证据', question: '有没有同时出现其他不舒服，或者有没有哪些常见症状明确没有出现？', kind: 'exclude'},
  {goal: '核对既往疾病、用药、过敏与相关家族史', question: '以前有过类似情况或相关疾病吗，平时用什么药，有没有药物过敏？', kind: 'exclude'},
  {goal: '排查需要立即处理的临床危险信号', question: '有没有突然明显加重，或出现意识、呼吸、持续出血等紧急情况？', kind: 'exclude'},
];

export function fallbackDifferentialPlan(disease) {
  return {
    disease: String(disease || '').trim(),
    aliases: [],
    items: FALLBACK_ITEMS.map(item => ({...item})),
    source: 'fallback',
  };
}

export function parseDifferentialPlan(raw, disease) {
  try {
    const value = typeof raw === 'string' ? parseJSON(raw) : raw;
    const items = (Array.isArray(value?.items) ? value.items : [])
      .map(item => ({
        goal: String(item?.goal || '').trim(),
        question: String(item?.question || '').trim(),
        kind: item?.kind === 'exclude' ? 'exclude' : 'support',
      }))
      .filter(item => item.goal && item.question)
      .slice(0, 8);
    if (items.length < 5) return fallbackDifferentialPlan(disease);
    return {
      disease: String(disease || '').trim(),
      aliases: [...new Set((Array.isArray(value?.aliases) ? value.aliases : []).map(v => String(v || '').trim()).filter(Boolean))].slice(0, 5),
      items,
      source: 'generated',
    };
  } catch {
    return fallbackDifferentialPlan(disease);
  }
}

export async function buildDifferentialPlan(env, disease, refs, signal) {
  const name = String(disease || '').trim();
  if (!name || env.DRY_RUN === '1') return fallbackDifferentialPlan(name);
  const evidence = (refs || []).map(r => ({title: r.title, content: String(r.content || '').slice(0, 1200)}));
  try {
    const r = await callModel(env, [
      {role: 'system', content: '你是临床问诊教学设计专家。根据目标疾病与给定资料，设计可由医生在真实门诊中逐项完成的鉴别诊断排查清单。只输出 JSON。'},
      {role: 'user', content: `目标疾病：${name}\n参考资料：${JSON.stringify(evidence)}\n\n输出严格 JSON：{"aliases":["疾病常见别名"],"items":[{"goal":"要确认或排除的临床信息","question":"一个自然、简短的问诊问题","kind":"support 或 exclude"}]}。\n要求 5-8 项，必须同时包含支持目标疾病的关键表现和排除相似疾病的关键问题；每项只问一件事；不要泄露给患者，不要输出诊断理由或额外文字。`},
    ], {json: true, max: 900, temperature: 0.2, tag: 'differential_plan', signal});
    return parseDifferentialPlan(r.message, name);
  } catch (e) {
    if (signal?.aborted) throw e;
    return fallbackDifferentialPlan(name);
  }
}

export function safeDifferentialFollowUp(state, doctorLanguage = '中文') {
  const answered = (state?.log || []).filter(e => e.role === 'patient' && e.stage !== 'intake' && e.content).length;
  const index = answered % FALLBACK_ITEMS.length;
  if (/英|english/i.test(doctorLanguage)) {
    return [
      'When did the main discomfort start, and how has it changed since then?',
      'Where exactly is the discomfort, what does it feel like, and how severe is it?',
      'Does anything make the discomfort better or worse?',
      'Have you noticed any other symptoms, or are there any usual symptoms that you definitely do not have?',
      'Have you had similar problems or related illnesses before, and do you take any regular medicines or have any allergies?',
      'Has the discomfort suddenly become much worse, or have you had confusion, breathing difficulty, or continuous bleeding?',
    ][index];
  }
  return FALLBACK_ITEMS[index].question;
}

export function differentialPromptBlock(plan, role) {
  if (!plan?.disease || !plan.items?.length) return '';
  if (role === 'patient') {
    return `后台疾病事实（仅用于保持回答一致）：本次演练的确诊疾病为「${plan.disease}」。你作为患者不知道这个医学诊断，不得主动说出疾病名称，也不要替自己下诊断；应围绕既定症状和病史，真实、前后一致地回答医生的排查问题，不知道的检查结果就回答不知道。`;
  }
  return `本次演练后台确诊疾病为「${plan.disease}」。该状态对你可见，对患者仅用于维持症状一致，对口译员完全屏蔽。
鉴别诊断排查清单：
${plan.items.map((item, i) => `${i + 1}. [${item.kind === 'exclude' ? '排除/鉴别' : '支持'}] ${item.goal}；可这样问：${item.question}`).join('\n')}
执行规则：你必须先根据患者已经提供的信息，从清单中选择最有价值的下一项提问，可根据患者每次回答动态调整提问顺序，不必机械照抄示例；在关键支持项与排除项得到充分回答前，不得直接说出病名，不得跳过问诊直接给最终诊断。完成必要排查后，再用患者能理解的话给出最终诊断与依据。`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function diagnosisNameMentioned(content, plan) {
  const names = [plan?.disease, ...(plan?.aliases || [])].filter(name => String(name || '').trim().length >= 2);
  return names.some(name => new RegExp(escapeRegExp(name), 'i').test(String(content || '')));
}

export function differentialAuditText(plan) {
  if (!plan?.items?.length) return '';
  return `本场采用鉴别诊断演练。除判断是否已给出诊断与治疗外，还必须检查医生是否在最终诊断前完成了以下关键排查：${plan.items.map(i => i.goal).join('；')}。若医生跳过关键排查直接报出病名，sufficient 必须为 false，并在 reason 中指出尚未排查的项目。`;
}

// 真实模型路径复核所有医患草稿，避免同义病名绕过字面匹配；干跑仅使用确定性匹配
export async function reviewDiagnosisReveal(env, state, content, signal, role = 'doctor') {
  const plan = state.differentialPlan;
  const draft = String(content || '').trim();
  if (!draft) return {allowed: true};
  const mentioned = diagnosisNameMentioned(draft, plan);
  if (env.DRY_RUN === '1') {
    if (role === 'patient') return {allowed: !mentioned, reason: mentioned ? '患者不得主动说出疾病名称' : ''};
    if (!mentioned) return {allowed: true};
    return {allowed: state.log.filter(e => e.role === 'patient' && e.stage !== 'intake' && e.content).length >= plan.items.length};
  }
  const patient = role === 'patient';
  const instruction = patient
    ? '患者不知道后台确诊结果。只要草稿主动说出、暗示或询问自己是否患有某个具体疾病，allowed 均为 false；仅描述症状、病史、感受或一般疑问时 allowed 为 true。'
    : '普通问诊、情绪回应和不涉及具体疾病名称的说明应允许。只要草稿包含任何具体病名或同义说法，包括询问该病既往史、家族史或风险因素，都视为透露确诊线索；只有关键支持项与排除项均已获得患者回答时才允许，否则 allowed 为 false。';
  try {
    const r = await callModel(env, [
      {role: 'system', content: '你是鉴别诊断教学过程审核员，只输出 JSON。'},
      {role: 'user', content: `${differentialAuditText(plan)}\n已完成对话：${JSON.stringify(state.log.filter(e => e.stage !== 'intake'))}\n${patient ? '患者' : '医生'}当前草稿：${draft}\n\n${instruction}\n输出 {"allowed":布尔值,"reason":"不允许时缺少的排查或原因"}`},
    ], {json: true, max: 200, temperature: 0, tag: 'differential_reveal', signal});
    const value = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {allowed: !!value.allowed, reason: String(value.reason || '')};
  } catch (e) {
    if (signal?.aborted) throw e;
    return {allowed: false, reason: '诊断复核暂不可用，请继续完成排查后再给出诊断'};
  }
}
