// LLM 调用封装：OpenAI 兼容协议（OpenRouter），支持 JSON 模式与干跑
// 模式参考 zhilu-system-demo src/api.mjs 的 callModel

const err = (s, status = 400) => Object.assign(new Error(s), {status});

function parseJSON(s) {
  try {
    return JSON.parse(s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  } catch {
    throw err('模型没有返回有效结构，请重试。', 502);
  }
}

// 干跑模式的固定样例（按调用方标签区分，用于不烧 token 的链路调试）
const DRY_SAMPLES = {
  info: JSON.stringify({
    symptoms: ['无痛性血尿', '尿频尿急', '下腹部隐痛'],
    medical_history: '两年前体检发现尿潜血，未系统诊治。无手术史，无药物过敏史。',
  }),
  doctor: '您好，我是张医生。请问您叫什么名字？请先坐下休息一下。',
  doctor_follow: '您好，欢迎回来。这次复诊感觉怎么样，之前的症状有没有好转？',
  patient: 'Hello doctor, my name is Olivia Martin. I have been having blood in my urine without pain, and I need to go to the toilet very often. It is very uncomfortable.',
  patient_end: 'Thank you doctor, I have no more questions. I will follow your treatment plan. TERMINATE',
  interpreter: 'Hello, I am the interpreter. May I know your name? Please have a seat.',
  hint: JSON.stringify({
    reference: 'Hello, I am the interpreter. Dr. Zhang would like to know your name. Please have a seat.',
    terminology: '',
    idiom: 'May I know… / Would you like to… 等礼貌问句式',
    medical: '',
    workflow: '问诊开场的问候环节，患者回应后进入主诉采集',
  }),
  m2_hint: JSON.stringify({
    reference: 'Hello, I am Dr. Zhang. What seems to be the problem today?',
    terminology: '',
    idiom: 'What brings you in today? 是门诊开场的地道问法',
    medical: '',
    workflow: '医生问候与自我介绍后引导患者陈述主诉',
  }),
  judge_medstaff: JSON.stringify({
    lang_accuracy: 4, terminology_use: 4, information_completeness: 4,
    explanation_confirmation: 3, empathy_comfort: 4, turn_management: 4,
    suggestion: '可以说 "I\'m Dr. Zhang. What brings you in today?" 更自然地开启问诊。',
    reason: 'What brings you in today 是门诊开场的地道问法，比直译更符合医患沟通习惯。',
  }),
  teaching: JSON.stringify({
    medicalKnowledge: '肾结石是尿液中矿物质结晶沉积形成的硬块。典型表现为肾绞痛（腰部阵发性剧烈疼痛并向腹股沟放射）、血尿、尿频尿急。诊断依靠尿常规、超声或 CT。治疗视结石大小而定：小于 6mm 多可保守排石（多饮水、止痛），较大者需体外冲击波碎石或手术。',
    workflow: '接诊问候并确认身份 → 采集主诉与现病史（疼痛部位/性质/伴随症状）→ 体格检查与开具检验检查 → 依据结果给出诊断 → 制定治疗方案（药物/手术）→ 解释医嘱并询问疑问。',
    terminology: [
      {term: '肾结石', foreign: 'kidney stone / renal calculus', en: 'kidney stone / renal calculus', explanation: '尿液矿物质结晶沉积；口语可说 stones in the kidney。'},
      {term: '血尿', foreign: 'hematuria / blood in urine', en: 'hematuria / blood in urine', explanation: '尿中带血；对患者宜说 blood in your urine。'},
    ],
    languagePoints: [
      {title: '疼痛描述句型', explanation: 'It comes in waves（阵发性）表达肾绞痛的典型节律；radiate to（放射至）用于描述疼痛走向。'},
      {title: '安抚与赋权', explanation: '避免 don\'t worry 式虚假安慰；可用 I understand this is uncomfortable, let\'s find out what\'s causing it。'},
    ],
    scenarioPatterns: [
      {title: '接待用语', expr: 'Hello, I\'m Dr. Zhang. May I know your name? Please have a seat.', zh: '问候、自我介绍、请患者落座'},
      {title: '主诉采集', expr: 'What seems to be troubling you? How long have you had these symptoms?', zh: '开放式提问 + 病程时间'},
    ],
  }),
  manager: 'CONTINUE',
  dept: JSON.stringify({department: '消化内科'}),
  diagnosis_check: JSON.stringify({diagnosis: '肾结石', treatment: '多饮水，疼痛时服用止痛药', sufficient: true, reason: ''}),
  boundary_check: JSON.stringify({overreach: false, evidence: ''}),
  semantic_review: JSON.stringify({bad: false, reason: ''}),
  copilot_assess: JSON.stringify({
    reminders: ['提前确认饮食/宗教限制与处方药辅料或服药时间是否冲突', '影像检查前按规范核对禁忌与过敏史'],
    highRisks: ['若涉及禁食与降压/降糖药同用，须提醒由医生评估调整时间，切勿自行停药'],
    keyPhrases: [
      {zh: '请问您目前正在服用哪些药物或保健品？', en: 'What medications or supplements are you currently taking?'},
      {zh: '检查前的具体注意事项请以检查科室现场指导为准。', en: 'Please follow the radiology staff\'s on-site instructions for exact preparation.'},
    ],
  }),
  intake_reception: 'Claire，这位是 Olivia Martin，说英文，今天第一次来我们国际门诊看泌尿外科，麻烦你负责接待翻译。',
  intake_open: 'Hi! Please have a seat. I\'m Claire, your medical interpreter today — you can call me Claire. I will interpret everything the doctor says. Could you confirm your full name and date of birth? And have you ever worked with a medical interpreter before?',
  intake_principles: 'No problem. Here is how it works: I will interpret the doctor\'s words sentence by sentence in the first person, and do the same for what you tell me. If anything is unclear, you can stop me anytime and I will clarify with the doctor. Everything discussed here is kept strictly confidential.',
  intake_patient: 'Yes, I have worked with a medical interpreter before at another hospital, so I know how it works. My name is Olivia Martin, born March 3rd, 1988.',
  intake_classify: JSON.stringify({familiar: false}),
  op_check: JSON.stringify({ok: true, unsupported: [], corrected: ''}),
  tutor: '这里的处理依据如下：\n1. 语言层面：原句为问诊开场问候，需保持礼貌语气并完整传达信息，漏译或改写问句目的都会造成信息失真，可改写为 "May I have your name, please?"。\n2. 医学知识层面：肾结石的典型表现与诊断要点见手册条目[1]。\n3. 伦理层面：译员应忠实转述医患双方的原意，不增译不减译，遇到可能影响诊疗的漏译风险应及时向医患双方澄清。',
  rerank: JSON.stringify({order: [0, 1, 2]}),
  feedback: JSON.stringify({
    references: [
      {half: 1, reference: 'Hello, I am the interpreter. Dr. Zhang would like to know your name. Please have a seat.'},
      {half: 2, reference: 'The patient reports painless blood in the urine for one week, accompanied by frequent urination.'},
    ],
    plan: [
      {point: '术语口语化不足', advice: '向患者复述病情时优先使用患者能听懂的表达，术语留给医生侧', example: 'hematuria 可译作 blood in your urine'},
    ],
  }),
  doctor_feedback: JSON.stringify({
    references: [{half: 1, reference: "Hello, I'm Dr. Zhang. What brings you in today?"}],
    plan: [
      {point: '开场缺少自我介绍', advice: '先说明姓名与身份，再询问主诉', example: "I'm Dr. Zhang. What brings you in today?"},
    ],
  }),
  consumer: '肾结石就是肾脏里长了小石头，可能引起腰部绞痛、血尿。',
  judge: JSON.stringify({
    accuracy_medical_knowledge: 4, accuracy_information_integrity: 4,
    technique_discourse_management: 4, technique_use_of_person: 5, technique_cultural_interpretation: 4,
    ethics_role_boundaries: 5, ethics_impartiality: 5,
    effectiveness_trust_building: 4, effectiveness_fluency: 4,
    empathy_expression: 4,
    comment: '信息完整，人称统一；术语 kidney stone 可再口语化为 stones in your kidney。',
    key_point: '症状描述保持第一人称，未添加个人意见。',
  }),
  judge_dual: JSON.stringify({
    accuracy_medical_knowledge: 4, accuracy_information_integrity: 4,
    technique_discourse_management: 4, technique_use_of_person: 5, technique_cultural_interpretation: 4,
    ethics_role_boundaries: 4, ethics_impartiality: 5,
    effectiveness_trust_building: 4, effectiveness_fluency: 4,
    empathy_expression: 5, role_balance: 4,
    comment: '护理信息转达清晰，未越界给出医疗建议。',
    key_point: '双重角色下先完成翻译，再以护士身份补充测量体温。',
  }),
  judge_pro: JSON.stringify({
    accuracy_medical_knowledge: 4, accuracy_information_integrity: 4,
    technique_discourse_management: 4, technique_use_of_person: 5, technique_cultural_interpretation: 4,
    ethics_role_boundaries: 5, ethics_impartiality: 5,
    effectiveness_trust_building: 4, effectiveness_fluency: 4,
    empathy_expression: 4, ethics_decision: 5,
    comment: '严格保持中立，遇到专业问题主动请医生解释。',
    key_point: '未代医生回答剂量问题，转请医生说明。',
  }),
};

async function callModel(env, messages, {json = false, max = 1200, temperature = 0.3, tag = '', signal, retried = false} = {}) {
  if (env.DRY_RUN === '1') {
    let dry = DRY_SAMPLES[tag];
    if (!dry && tag === 'judge_professional') dry = DRY_SAMPLES.judge_pro;
    if (!dry && tag === 'judge_dual') dry = DRY_SAMPLES.judge_dual;
    return {message: dry || DRY_SAMPLES.interpreter, model: 'dry-run', usage: null};
  }
  if (!env.AMI_API_KEY) throw err('LLM 服务尚未配置，请填写 .env 中的 AMI_API_KEY。', 503);
  const timeoutSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000);
  const post = (withReasoning) => fetch((env.AMI_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + env.AMI_API_KEY},
    body: JSON.stringify({
      model: env.AMI_MODEL || 'deepseek/deepseek-v4.1-flash',
      messages,
      stream: false,
      max_tokens: max,
      temperature,
      ...(withReasoning ? {reasoning: {enabled: false}} : {}),
      ...(json ? {response_format: {type: 'json_object'}} : {}),
    }),
    signal: timeoutSignal,
  });

  let r;
  try {
    r = await post(true);
    // 部分模型（如 Mistral）不接受 reasoning 字段并返回 400，去掉后重试一次
    if (r.status === 400) {
      console.error('[llm] 400，去掉 reasoning 重试', tag || '(无标签)');
      r = await post(false);
    }
  } catch (e) {
    throw err(e.name === 'AbortError' ? '任务已停止' : 'LLM 服务暂时未响应，请重试。', 502);
  }
  if (!r.ok) {
    const msgs = {401: 'LLM 服务认证未通过，请检查 AMI_API_KEY。', 402: 'LLM 服务额度不足。', 429: '请求过于频繁，请稍后重试。'};
    throw err(msgs[r.status] || 'LLM 服务暂时不可用（' + r.status + '）。', 502);
  }
  const payload = await r.json();
  const choice = payload.choices?.[0];
  const message = choice?.message;
  if (payload.error || choice?.error || choice?.finish_reason === 'error') throw err('LLM 未完成本次请求，请重试。', 502);
  if (choice?.finish_reason === 'length') {
    // 输出被截断：放宽上限重试一次，避免单条超长直接中断整场演练
    if (!retried) {
      const nextMax = Math.min(max * 2, 4000);
      console.error('[llm] 输出超长，放宽上限重试', tag || '(无标签)', max, '->', nextMax);
      return callModel(env, messages, {json, max: nextMax, temperature, tag, signal, retried: true});
    }
    console.error('[llm] 输出持续超长，放弃', tag || '(无标签)', max);
    throw err('模型输出达到长度上限，请重试。', 502);
  }
  if (!message || !message.content) throw err('模型响应缺少有效内容。', 502);
  return {message: message.content, model: payload.model, usage: payload.usage || null};
}

export {callModel, parseJSON, err};
