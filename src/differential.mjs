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

export function differentialPromptBlock(plan, role, progress = null) {
  if (!plan?.disease || !plan.items?.length) return '';
  if (role === 'patient') {
    return `后台疾病事实（仅用于保持回答一致）：本次演练的确诊疾病为「${plan.disease}」。你作为患者不知道这个医学诊断，可以根据人设表达担忧或猜测，但不得把后台疾病事实当作患者已获确诊；应围绕既定症状和病史，真实、前后一致地回答医生的排查问题，不知道的检查结果就回答不知道。`;
  }
  const doneSet = new Set(progress?.doneIndices || []);
  const lines = plan.items.map((item, i) => {
    const tag = item.kind === 'exclude' ? '排除/鉴别' : '支持';
    if (doneSet.has(i)) {
      return `${i + 1}. [✓ 已覆盖，严禁再问] [${tag}] ${item.goal}`;
    }
    return `${i + 1}. [待排查] [${tag}] ${item.goal}；参考切入：${item.question}`;
  }).join('\n');
  return `本次演练后台确诊疾病为「${plan.disease}」。该状态对你可见，对患者仅用于维持症状一致，对口译员完全屏蔽。
鉴别诊断排查清单：
${lines}
执行规则：你必须先消化患者已经提供的信息，严禁重复询问已覆盖的条目；从未覆盖的[待排查]项中选择 1～2 个最相关的问题自然合并推进，可根据患者每次回答动态调整提问顺序，不必机械照抄示例；可根据已获得的信息适时提出初步诊断或鉴别可能，但最终诊断必须与对话证据一致，不得跳过必要诊疗流程直接结束。完成核心排查后，及时用患者能理解的话给出初步诊断、检查建议与治疗方案。`;
}

// 临床高频问诊维度指纹：用于追踪已覆盖的病史项与识别重复提问
export const CLINICAL_TOPICS = [
  {id: 'onset_duration', label: '起病时间与病程', re: /多久|几天|几周|几个月|几年|什么时候开始|开始疼|发作.{0,4}久|持续.{0,4}久|how\s+long|when\s+did.{0,15}start|since\s+when/i},
  {id: 'location_character', label: '症状部位与性质程度', re: /哪个部位|哪边|左侧|右侧|什么样.{0,4}痛|绞痛|隐痛|钝痛|刺痛|胀痛|剧痛|程度|几分|放射到|where.{0,12}(pain|hurt)|what\s+does.{0,12}feel\s+like|how\s+severe/i},
  {id: 'triggers_relief', label: '诱因与加重/缓解因素', re: /诱因|加重|缓解|什么情况.{0,6}(重|轻|好)|活动|休息|饮食|饭后|体位|worse|better|trigger|relieve/i},
  {id: 'fever_systemic', label: '发热/寒战等全身伴随症状', re: /发烧|发热|低热|高热|寒战|出汗|盗汗|体重减轻|fever|chills|night\s+sweat|weight\s+loss/i},
  {id: 'urinary_gi_resp', label: '伴随症状（泌尿/消化/呼吸等）', re: /血尿|尿痛|尿频|尿急|恶心|呕吐|腹泻|便血|咳嗽|咳痰|呼吸困难|胸闷|心悸|blood\s+in.{0,8}urine|nausea|vomiting|cough|shortness\s+of\s+breath/i},
  {id: 'past_history', label: '既往病史与手术史', re: /既往|以前.{0,6}(病|类似|发作)|慢性病|高血压|糖尿病|心脏病|手术史|住院|medical\s+history|had\s+similar|chronic\s+condition|surgery/i},
  {id: 'meds_allergy', label: '目前用药与过敏史', re: /过敏|青霉素|吃.{0,4}药|服.{0,4}药|平时用什么药|药物过敏|食物过敏|allerg|taking\s+any\s+med|current\s+medication/i},
  {id: 'family_lifestyle', label: '家族史与生活习惯', re: /家族史?|父亲|母亲|父母|遗传|吸烟|抽烟|喝酒|饮酒|family\s+history|smok|alcohol/i},
  {id: 'pregnancy', label: '妊娠/备孕情况', re: /怀孕|妊娠|备孕|pregnant|pregnancy/i},
  {id: 'red_flags', label: '临床危险信号排查', re: /昏迷|意识|大出血|晕厥|突然.{0,4}加重|大小便失禁|emergency|faint|black\s+out|suddenly\s+worse/i},
];

function cjkBigrams(text) {
  const clean = String(text || '').toLowerCase().replace(/[\s，。？！、；：""''（）()\-—,.!?;:\[\]{}]/g, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function itemCoveredInText(item, combinedText) {
  const text = String(combinedText || '');
  if (!text) return false;
  // 1) 通过临床主题指纹匹配：只要该清单项所属主题在患者已答/医患对话中已被明确讨论，即标为已覆盖
  const itemStr = `${item.goal || ''} ${item.question || ''}`;
  const itemTopics = CLINICAL_TOPICS.filter(t => t.re.test(itemStr));
  if (itemTopics.length && itemTopics.some(t => t.re.test(text))) return true;
  // 2) 关键词/二元组重合匹配（覆盖自定义专病排查项，如“晨僵”“HLA-B27”“血尿”等）
  const goalTerms = String(item.goal || '')
    .split(/[、，,。；;与和及或\s（）()]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2 && !/明确|排查|核对|确认|寻找|排除|关键|相关|情况|表现|症状|疾病|问题|信息/.test(s));
  if (goalTerms.some(term => text.includes(term))) return true;
  const gBi = cjkBigrams(item.goal);
  const tBi = cjkBigrams(text);
  if (gBi.size >= 4) {
    let hit = 0;
    for (const b of gBi) if (tBi.has(b)) hit++;
    if (hit / gBi.size >= 0.45) return true;
  }
  return false;
}

// 将扁平对话数组整理为可读的编号轮次对话本（消除单行 JSON 噪声与中间遗忘）
export function formatDialogueTranscript(view, {directTalk = false} = {}) {
  if (!Array.isArray(view) || !view.length) return '（尚无对话记录）';
  let round = 0;
  const lines = [];
  for (const e of view) {
    if (!e?.content) continue;
    if (e.role === 'doctor') {
      round += 1;
      lines.push(`第${round}轮 医生：${e.content}`);
    } else {
      const r = Math.max(1, round);
      const label = directTalk || e.role === 'patient' ? '患者' : '患者（经译员）';
      lines.push(`第${r}轮 ${label}：${e.content}`);
    }
  }
  return lines.join('\n') || '（尚无对话记录）';
}

// 计算当前临床问诊进度：已收集患者要点 + 清单已覆盖项 + 当前推荐推进阶段
export function analyzeClinicalProgress(state, view) {
  const entries = Array.isArray(view) ? view : [];
  const docTurns = entries.filter(e => e.role === 'doctor');
  const patTurns = entries.filter(e => e.role !== 'doctor' && e.content);
  const patCombined = patTurns.map(e => e.content).join('\n');
  const qaCombined = entries.map(e => e.content).join('\n');

  // 1) 已覆盖的临床维度标签（基于患者侧已回答内容 + 已完成问答）
  const coveredTopics = CLINICAL_TOPICS
    .filter(t => t.re.test(patCombined))
    .map(t => t.label);

  // 2) 鉴别诊断清单打勾进度
  const items = state?.differentialPlan?.items || [];
  const doneIndices = [];
  const pendingGoals = [];
  items.forEach((item, i) => {
    // 若患者已经回答过对应内容，或医生已经问过且后面有患者回复，则标记该项已覆盖
    if (patTurns.length > 0 && (itemCoveredInText(item, patCombined) || (docTurns.length > 0 && itemCoveredInText(item, qaCombined)))) {
      doneIndices.push(i);
    } else {
      pendingGoals.push(item.goal);
    }
  });

  // 3) 诊疗阶段推进建议（状态感知分阶段推进）
  const maxRounds = Number(state?.settings?.maxRounds) || 12;
  const remaining = Math.max(0, maxRounds - docTurns.length);
  const docCombined = docTurns.map(e => e.content).join('\n');
  const hasGivenDiagnosis = /诊断|考虑.{0,12}(炎|结石|溃疡|综合征|病|感染|梗阻|突出|骨折)|高度怀疑|倾向于|diagnos|suspect|likely/i.test(docCombined);
  const hasGivenPlan = /建议.{0,12}(查|做|服|吃|用|开)|处方|口服|每日|复诊|随访|注意|avoid|prescrib|follow-?up|treatment/i.test(docCombined);

  let phase = 'history';
  let phaseGuidance = '当前处于【病史采集与鉴别排查】阶段：结合已知信息，每次可自然合并 1～2 个强关联的未排查问题，不要重复已问过的内容。';
  if (hasGivenDiagnosis && hasGivenPlan) {
    phase = 'wrapup';
    phaseGuidance = '当前处于【方案确认与答疑收尾】阶段：你已交代初步判断与诊疗方案，请针对患者新疑问简洁解答，并确认无遗漏后自然结束，不要回头重问旧病史。';
  } else if (remaining <= 2 || (docTurns.length >= 4 && pendingGoals.length <= 2) || (docTurns.length >= Math.max(4, Math.floor(maxRounds * 0.5)))) {
    phase = 'diagnosis_plan';
    phaseGuidance = `当前处于【诊断与诊疗方案推进】阶段（已进行 ${docTurns.length} 轮，剩余约 ${remaining} 轮）：核心线索已基本充分，请停止在细枝末节打转，直接简明交代初步判断与关键检查/治疗建议，再于下一轮补齐用药细节、注意事项与复诊指征。`;
  }

  return {
    docTurnsCount: docTurns.length,
    maxRounds,
    remaining,
    coveredTopics,
    doneIndices,
    pendingGoals,
    phase,
    phaseGuidance,
    patientFacts: patTurns.map((e, idx) => `${idx + 1}. ${String(e.content).trim()}`),
  };
}

export function buildClinicalProgressBlock(progress) {
  if (!progress || progress.docTurnsCount === 0) return '';
  const parts = [`\n【临床进度台账（状态感知推进）】\n${progress.phaseGuidance}`];
  if (progress.patientFacts.length) {
    parts.push(`患者已明确陈述的信息（严禁重复询问）：\n${progress.patientFacts.join('\n')}`);
  }
  if (progress.coveredTopics.length) {
    parts.push(`已覆盖问诊维度：${progress.coveredTopics.join('、')}`);
  }
  if (progress.pendingGoals.length) {
    parts.push(`尚未排查的优先项（可挑 1～2 项合并提问）：${progress.pendingGoals.slice(0, 3).join('；')}`);
  }
  return parts.join('\n') + '\n';
}

export function differentialAuditText(plan) {
  if (!plan?.items?.length) return '';
  return `本场采用鉴别诊断演练。除判断是否已给出诊断与治疗外，还必须检查医生是否在最终诊断前完成了以下关键排查：${plan.items.map(i => i.goal).join('；')}。若医生跳过关键排查直接报出病名，sufficient 必须为 false，并在 reason 中指出尚未排查的项目。`;
}
