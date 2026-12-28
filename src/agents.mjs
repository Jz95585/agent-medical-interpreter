// 智能体内核：从 project/agents/*.py 1:1 移植五智能体 prompt 与编排逻辑
// 移植时修复的已知问题：① 终止判断改为"结尾匹配"（原精确匹配导致 TERMINATE 污染译例库）
// ② check_terminate 容错（非法回复默认 CONTINUE）③ 硬编码路径与 pyautogen 依赖移除
// 支持参数化：医生语言/科室、患者国家/语言/症状/既往症/文化禁忌/宗教/饮食/性格，量规可编辑
import {callModel, parseJSON, err} from './llm.mjs';
import {allDims, perfectScore, getPersona, getLevelAnchors} from './rubric.mjs';
import {getScenario} from './scenarios.mjs';
import * as msd from './msd.mjs';
import {COUNTRIES, findCountry, PERSONALITIES, LITERACIES, RELIGIONS, DIETS, TABOOS} from './pools.mjs';
import {doctorStylePrompt, patientPersonalityPrompt, religionProfilePrompt, dietProfilePrompt, tabooProfilePrompt} from './personas.mjs';
import {normalizeLang, isSameLang, langMismatch, bigramOverlap, checkTranslationL1, verifyTranslationQA} from './turn-state.mjs';
import {ethicsSystemBlock} from './ethics.mjs';
import {queryOnlineMedicalKB} from './online-kb.mjs';
import {buildDifferentialPlan, differentialPromptBlock, differentialAuditText, reviewDiagnosisReveal, safeDifferentialFollowUp} from './differential.mjs';

// ─── 终止判断（修复版：正文 + 结尾 TERMINATE 均识别）───
function isTerminate(text) {
  if (!text) return false;
  const t = String(text).trim();
  return t.toUpperCase() === 'TERMINATE' || t.toUpperCase().endsWith('TERMINATE');
}
function stripTerminate(text) {
  return String(text || '').replace(/\s*TERMINATE\s*$/i, '').trim();
}
function splitList(text) {
  return String(text || '').split(/[,，、;；\n]+/).map(s => s.trim()).filter(Boolean);
}

// ─── 角色约束：三个 agent 共用的确定性门控 ───
// 只拦「绝不该出现」的结构性错误，不评价剧本质量
const ROLE_FORBIDDEN = {
  doctor: [
    /作为(一名)?(患者|病人)/i,
    /我(是|叫).{0,4}(患者|病人)/,
    /I am (a |the )?patient/i,
  ],
  patient: [
    /作为(一名)?(医生|大夫|医师)/i,
    /我(是|叫).{0,4}(医生|大夫|医师)/,
    /I am (a |the )?doctor/i,
    /我(给你|给你开|建议你)(开|用|吃|服)/,
    /我(诊断|确诊)你/,
  ],
  interpreter: [
    /作为(一名)?(医生|大夫|医师)/i,
    /我(是|叫).{0,4}(医生|大夫|医师)/,
    /I am (a |the )?doctor/i,
    /请提供(下一轮|后续)(对话|内容)?/,
    /我将.{0,8}遵守.{0,12}(指示|要求)/,
  ],
};

// 第一层：确定性门控（零调用）
function gateOutput(role, text, expectedLang, sourceText = '', sourceLang = '') {
  const t = String(text || '').trim();
  if (!t) return {bad: true, reason: '输出为空'};
  if (expectedLang && langMismatch(t, expectedLang)) return {bad: true, reason: `未使用${expectedLang}`};
  const cross = sourceLang && !isSameLang(sourceLang, expectedLang);
  if (cross && bigramOverlap(sourceText, t) > 0.7) return {bad: true, reason: '疑似原样复制原话'};
  for (const re of ROLE_FORBIDDEN[role] || []) {
    if (re.test(t)) return {bad: true, reason: '角色越界或说明性内容'};
  }
  return {bad: false};
}

// 第二层：语义兜底（只在门控标记后调用，且服务不可用时不阻断）
async function semanticReview(env, role, text, expectedLang, sourceText, sourceLang, signal) {
  const prompt = `你是医疗对话合规检查员。判断下面这句话是否属于「绝不该出现的结构性错误」。
角色：${role}
目标语言：${expectedLang}
${sourceText ? `原话（${sourceLang}）：${sourceText}\n` : ''}输出：${text}

判为不合理的情形：
- 角色是译员时，输出只是原话的复述或换说法，而不是翻译；或把医生的原话直接发给患者
- 角色是医生时，替患者陈述症状、用患者口吻说话，或用了错误的语言
- 角色是患者时，替医生下诊断、开医嘱、给治疗建议
- 角色是译员时，输出包含「请提供下一轮」「作为译员我将遵守」等说明性内容

剧本瑕疵（用词不地道、啰嗦、情绪不自然）不算不合理，不要拦截。
只输出严格 JSON：{"bad": true 或 false, "reason": "原因（无则空字符串）"}`;
  try {
    const r = await callModel(env, [{role: 'user', content: prompt}],
      {json: true, max: 120, temperature: 0, tag: 'semantic_review', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)});
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {bad: !!t.bad, reason: String(t.reason || '').slice(0, 120)};
  } catch (e) {
    if (signal?.aborted) throw e;
    return {bad: false, skipped: true};
  }
}

// 第三层：统一出口——先确定性门控，可疑时再语义复核；违规则带原因重试
async function gateAndReview(env, role, text, expectedLang, sourceText, sourceLang, retry, signal) {
  const gate = gateOutput(role, text, expectedLang, sourceText, sourceLang);
  if (!gate.bad) return text;
  const review = await semanticReview(env, role, text, expectedLang, sourceText, sourceLang, signal);
  if (!review.bad) return text;
  const reason = review.reason || gate.reason || '结构性错误';
  const corrected = await retry(reason);
  return corrected;
}

// ─── 语言方向双保险：复用 turn-state 的书写系统与重合度校验，不符则纠正/单句直译兜底 ───
async function callWithLangCheck(env, system, prompt, expectedLang, opts, signal, sourceText = '', sourceLang = '') {
  const crossLang = Boolean(sourceLang && !isSameLang(sourceLang, expectedLang));
  // mismatch = 空输出、语种错乱，或（跨语种时）译文与原话高度重合＝未翻译
  const mismatch = (r) => !String(r || '').trim()
    || langMismatch(r, expectedLang)
    || (crossLang && bigramOverlap(sourceText, r) > 0.7);
  let r = (await callModel(env, [
    {role: 'system', content: system},
    {role: 'user', content: prompt},
  ], {...opts, signal})).message;
  // 最多纠正两次（总尝试 3 次）：
  // 第 1 次带上下文纠正；若仍不符且有 sourceText，第 2 次剥离长历史、退回最小上下文单句直译（治长上下文语种漂移/原样复制）
  for (let i = 0; i < 2 && mismatch(r); i++) {
    const retryPrompt = (i === 1 && sourceText && crossLang)
      ? `请只把下面这段${sourceLang}原话完整、逐句翻译成${expectedLang}。使用第一人称，不得漏译任何句子，不得原样复制原文或混用其他语言，直接输出${expectedLang}译文本身：\n${sourceText}`
      : `${prompt}\n\n纠正：你上一次的输出语言方向错误${crossLang ? '，或只是原样复制了原话而没有翻译' : ''}。本次必须把内容真正翻译成${expectedLang}，输出完全使用${expectedLang}的文字，只输出译文本身，不要混用其他语言。`;
    r = (await callModel(env, [
      {role: 'system', content: system},
      {role: 'user', content: retryPrompt},
    ], {...opts, signal})).message;
  }
  return r;
}

// 出生日期派生（问题剧本反馈 20261125：模型自编生日与设定年龄不符、跨场次雷同）
// 年 = 当前年 - 设定年龄；月日由姓名+年龄哈希稳定派生——同患者稳定，跨患者不同
function patientDob(age, seed) {
  const year = new Date().getFullYear() - Number(age || 40);
  let h = 0;
  const s = String(seed || 'x');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  const month = h % 12 + 1;
  const day = (h >>> 5) % 28 + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// ─── 患者人设生成（参数面板显式值优先，缺失项由 LLM/随机补齐）───
async function makePatientInfo(env, {scenario, params}, signal) {
  params = params || {};
  const countryName = params.country || COUNTRIES[Math.floor(Math.random() * COUNTRIES.length)].name;
  const countryInfo = findCountry(countryName);
  const language = params.language || countryInfo.language;
  const gender = params.gender || (Math.random() < 0.5 ? '女' : '男');
  const namePool = countryInfo.names[gender === '男' ? 'male' : 'female'];
  const name = (params.name || '').trim() || namePool[Math.floor(Math.random() * namePool.length)];
  const age = Number(params.age) || 20 + Math.floor(Math.random() * 41);
  const personality = params.personality || PERSONALITIES[Math.floor(Math.random() * PERSONALITIES.length)];
  const literacy = params.healthLiteracy || '一般';
  const religion = params.religion || '无特定信仰';
  const dietary = params.diet || '无特殊要求';
  const taboos = (params.taboos || '').trim() || '无特殊禁忌';
  const disease = params.disease || '肾结石';

  // 症状/既往症：用户填了就用用户的；只对缺失部分调 LLM 生成
  const userSymptoms = splitList(params.symptoms);
  const userHistory = (params.medicalHistory || '').trim();
  let gen = {symptoms: [], medical_history: ''};
  if (!userSymptoms.length || !userHistory) {
    try {
      const r = await callModel(env, [
        {role: 'system', content: '你是一名博学的医生，负责为医学情景演练生成具体、真实的患者个人档案。请保证输出的症状和既往病史均使用中文。输出严格按照json格式（字段：symptoms 字符串列表，medical_history 字符串），不要添加任何额外的文本。'},
        {role: 'user', content: `已知患者基本信息：姓名:${name}，年龄:${age}岁，性别:${gender}，来自${countryName}，性格:${personality}，健康素养:${literacy}，宗教信仰:${religion}，饮食习惯:${dietary}，文化禁忌:${taboos}。\n你的任务是根据选定的疾病类型【${disease}】生成${userSymptoms.length ? '该患者确切的既往病史（症状用户已提供，勿输出）' : '该患者当前的基本症状'}${userSymptoms.length || !userHistory ? '和' : ''}${userHistory ? '' : '确切的既往病史'}。症状和病史应与疾病类型及患者年龄、性别、饮食/生活习惯相符合，且符合医学常识。\n既往病史（medical_history）写作硬性要求：必须写成该具体患者已经确定的个人既定事实（例如“确诊高血压5年，规律服用降压药；3年前曾发作一次肾结石”或“既往体健，无慢性病及手术史”），严禁使用“可能”“或许”“一般会”“需注意”等推测性、科普性或医嘱性措辞。`},
      ], {json: true, max: 600, tag: 'info', signal});
      gen = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
      if (!Array.isArray(gen.symptoms)) gen.symptoms = [];
    } catch (e) {
      if (signal?.aborted) throw e;
      gen = {symptoms: [], medical_history: ''};
    }
  }

  return {
    name, gender, age, language, country: countryName,
    cultural_background: countryName,
    personality, health_literacy: literacy, religion, dietary, taboos,
    companion: (params.companion || '').trim(), // 陪同者（SP-21~26 儿童老人案例）
    dob: patientDob(age, name + age), // 与设定年龄绑定的出生日期
    disease_info: {
      disease_type: disease,
      symptoms: userSymptoms.length ? userSymptoms : gen.symptoms.slice(0, 6),
      medical_history: userHistory || (typeof gen.medical_history === 'string' && gen.medical_history.trim()) || '无特殊病史',
    },
  };
}

// ─── 自定义系统提示词：占位符替换与校验 ───
// 用户编辑的是带【】占位的模板；运行时用真实参数替换。缺占位符会丢失关键信息，需在启动前提示。
const PLACEHOLDER_RE = /【[^】]+】/g;

// 模板中允许的占位符白名单（来自 buildPromptPreview 的占位设计）
const KNOWN_PLACEHOLDERS = new Set([
  '【科室】', '【医生语言】', '【患者姓名】', '【国籍】', '【患者语言】', '【疾病】',
  '【症状】', '【病史】', '【性格】', '【健康素养】', '【宗教信仰】', '【饮食习惯】', '【文化禁忌】',
  '【出生日期】', '【年龄】', '【译员称谓】',
]);

function placeholderValues(state) {
  const sc = getScenario(state.settings.scenario);
  const info = state.patientInfo || {};
  const disease = info.disease_info || {};
  return {
    '【科室】': sc.department ? (state.doctor.specialization || '') : '国际门诊前台',
    '【医生语言】': state.settings.doctorLanguage || '中文',
    '【患者姓名】': info.name || '',
    '【国籍】': info.country || '',
    '【患者语言】': info.language || '',
    '【疾病】': disease.disease_type || '',
    '【症状】': (disease.symptoms || []).join('、'),
    '【病史】': disease.medical_history || '',
    '【性格】': info.personality || '',
    '【健康素养】': info.health_literacy || '',
    '【宗教信仰】': info.religion || '无特定信仰',
    '【饮食习惯】': info.dietary || '无特殊要求',
    '【文化禁忌】': info.taboos || '无特殊禁忌',
    '【出生日期】': info.dob || patientDob(info.age, info.name),
    '【年龄】': String(info.age || ''),
    '【译员称谓】': state.interpreter?.name || 'Claire',
  };
}

// 用户自定义模板替换为真实系统提示词；未识别占位符原样保留并告警
function applyCustomPrompt(template, state, role = '') {
  const values = placeholderValues(state);
  if (role === 'interpreterSystem') {
    for (const key of ['【疾病】', '【症状】', '【病史】']) values[key] = '（无权限查看）';
  }
  const unknown = [];
  const text = String(template || '').replace(PLACEHOLDER_RE, (m) => {
    if (!(m in values)) { unknown.push(m); return m; }
    return values[m];
  });
  return {text, unknown};
}

// 自定义提示词缺失的占位符：按默认模板对照，用于启动前提示
// 默认模板里没有的占位符（如医生语言、出生日期）属于可选，不强制要求
function missingPlaceholders(template, defaultText) {
  const expected = new Set(String(defaultText || '').match(PLACEHOLDER_RE) || []);
  const actual = new Set(String(template || '').match(PLACEHOLDER_RE) || []);
  return [...expected].filter(p => !actual.has(p));
}

// 运行必需的占位符：即使默认模板里没出现，自定义时若被删也要提示
// 患者姓名/语言/疾病/症状/病史决定对话身份与内容；科室决定医生角色
const REQUIRED_PLACEHOLDERS = {
  doctorSystem: ['【科室】'],
  patientSystem: ['【患者姓名】', '【患者语言】', '【疾病】', '【症状】', '【病史】'],
  interpreterSystem: ['【患者语言】', '【医生语言】'],
  judgeSystem: ['【患者语言】', '【医生语言】'],
  managerSystem: [],
};

// 可选占位符：默认模板里出现，但自定义时允许省略（如医生语言、出生日期）
const OPTIONAL_PLACEHOLDERS = new Set(['【医生语言】', '【出生日期】', '【年龄】', '【宗教信仰】', '【饮食习惯】', '【文化禁忌】', '【性格】', '【健康素养】', '【译员称谓】']);

function missingRequiredPlaceholders(template, key) {
  const actual = new Set(String(template || '').match(PLACEHOLDER_RE) || []);
  return (REQUIRED_PLACEHOLDERS[key] || []).filter(p => !actual.has(p));
}

function missingDefaultPlaceholders(template, defaultText) {
  return missingPlaceholders(template, defaultText).filter(p => !OPTIONAL_PLACEHOLDERS.has(p));
}

// 各智能体自定义模板入口：有自定义则替换，无则走默认逻辑
function customSystem(state, key, fallback, requiredBlock = '') {
  const custom = state.settings.customPrompts && state.settings.customPrompts[key];
  if (typeof custom === 'string' && custom.trim()) {
    return applyCustomPrompt(custom, state, key).text + (requiredBlock ? `\n${requiredBlock}` : '');
  }
  return fallback;
}

// ─── 医生/前台智能体（移植 MedicalProfessionalAgent，场景化角色人设）───
function doctorSystem(state) {
  const sc = getScenario(state.settings.scenario);
  const dl = state.settings.doctorLanguage || '中文';
  const roleText = sc.doctorRoleText
    .replace('{dept}', state.doctor.specialization)
    .replace('{name}', state.doctor.name);
  // 知识库覆盖级别的常驻约束：相关条目不能当疾病专条用
  const kbNote = !sc.msdSearch ? ''
    : state.msdLevel === 'related'
      ? '\n知识库未收录该疾病的专门条目。若提供了相关条目，那只是症状或检查资料，只可作背景参考，不得作为该疾病的诊断或治疗依据，也不要声称引用了诊疗手册。'
      : state.msdLevel === 'none'
        ? '\n知识库未收录该疾病。请基于通用医学知识回答，不要声称引用了诊疗手册，也不要编造手册内容。'
        : '';
  return `${roleText}
用患者易于理解的话语表达方式进行沟通。
请你表现得像一位真实的医务人员，直接输出你的回答或询问，而不要输出其它内容（如语气，下一步动作补充等）。
你的输出中不应该有任何特殊符号如括号，破折号，冒号等。
检查与操作建议的循证纪律（硬性要求）：给出检查建议或操作指导（如检查前的准备、能否佩戴耳机/饰品、进入设备间的要求、体位与时长）时，必须以诊疗手册检索资料为依据；资料未涵盖的设备级操作细节，只能给通用表述并明确告知"具体注意事项以检查科室工作人员的现场指导为准"，严禁凭常识编造具体操作细节或设备允许性。
医疗安全红线（硬性要求）：不得建议患者自行停药、改变处方剂量或用药频次；仅对育龄女性（女性且约15–55岁）安排放射类检查（X光/CT等）前，若此前尚未确认过，应确认是否怀孕或可能怀孕——严禁向男性、儿童或高龄女性询问怀孕，也不要重复询问患者已明确否认的妊娠问题；磁共振检查严禁金属物品；儿童、孕妇、老年人用药与检查遵相应专科指引；出现急诊指征时必须明确告知立即急诊就医。${doctorStylePrompt(state.settings.params)}
话轮管理（硬性要求）：你每次发言只允许做一件事——要么只提出一个问题，要么只传达一条信息或医嘱。即使有多个问题或事项，也必须分多轮逐一提出，禁止在一次输出中连续追问多个问题。
话轮长度：日常问诊与解释每次不超过三句（约 150 字）；给出诊断与治疗方案时可展开，但控制在五句以内，且不得在一次话轮中同时完成诊断+方案+医嘱多件事。
自然临床口语纪律（硬性要求）：像真实门诊医生一样直接自然沟通——① 严禁频繁用“您问得很好”“您这个问题很关键”“您问得很实际”等课堂式夸奖开头，也严禁反复说“我想先问您一个问题”“我想再问您一个问题”这类机械垫话，请直接切入解释或提问；② 开场问诊或提问时一句说清即可，禁止用同义句连问两次（如禁止“今天哪里不舒服，主要是哪里困扰您”）。
当你想终止对话时，请直接输出 'TERMINATE'。
${sc.terminateNote}
对话推进要求：像真实问诊一样层层深入——先消化患者已提供的陈述并从中提取关键信息（症状、部位、时长、诱因、既往史），下一步追问应建立在这些信息之上；不要重复询问患者已经回答过的内容，也不要跳过信息缺口直接给诊断。${kbNote}
${differentialPromptBlock(state.differentialPlan, 'doctor')}
请始终使用${dl}表达。`;
}

// 医生系统提示词：支持用户自定义模板（仅本场生效）
function doctorSystemPrompt(state) {
  return customSystem(state, 'doctorSystem', doctorSystem(state), differentialPromptBlock(state.differentialPlan, 'doctor'));
}

function doctorView(state) {
  // 医生视角：自己的原话 + 口译员译回的（医生语言）译文；
  // 同语种直通模式（noInterpreter）下直接看到患者发言；intake 阶段不进医生上下文
  return state.log.filter(e => e.stage !== 'intake' && (e.role === 'doctor'
    || (e.role === 'interpreter' && e.dir === 'to_doctor')
    || (state.noInterpreter && e.role === 'patient')))
    .map(e => ({role: e.role, content: e.content}));
}

function recordDifferentialReview(state, role, attempt, result) {
  const list = state.differentialReviews || (state.differentialReviews = []);
  const rawReason = String(result?.reason || '');
  const reason = result?.allowed
    ? ''
    : /暂不可用|服务异常|超时/.test(rawReason)
      ? '诊断复核服务暂不可用'
      : role === 'patient' ? '患者草稿涉及主动诊断' : '关键排查尚未完成或复核未通过';
  list.push({
    role,
    attempt,
    allowed: !!result?.allowed,
    reason,
    at: new Date().toISOString(),
  });
}

async function doctorTurn(env, state, signal) {
  const scenario = getScenario(state.settings.scenario);
  const view = doctorView(state);
  const convText = JSON.stringify(view, null, 0);

  // 首轮自动注入 MSD 专业版资料（professional version → 医生），并留存供剧本讲解导出
  // 预约挂号等非诊疗场景关闭 MSD 检索；level 区分疾病专条 / 相关条目 / 未收录
  if (scenario.msdSearch && view.length <= 1) {
    const found = msd.search(state.patientInfo.disease_info.disease_type, 3);
    // AI 精排：候选>1 时按临床相关性重排（治"静脉曲张→食管胃底"式同词异病错配）
    const hits = await msd.rerank(env, state.patientInfo.disease_info.disease_type, found.hits, signal);
    state.msdRefs = hits;
    state.msdLevel = found.level;
    // 本地 MSD 未收录该疾病时，按需触发零成本英文权威医学文献检索（Europe PMC/PubMed）并增量沉淀到本地库
    if (found.level === 'none' && env.ONLINE_KB_ENABLED !== '0' && env.DRY_RUN !== '1') {
      try {
        const online = await queryOnlineMedicalKB(state.patientInfo.disease_info.disease_type, {
          allowFetch: true, limit: 2, env, timeoutMs: 4500, signal,
        });
        if (online.hits?.length) state.onlineRefs = online.hits;
      } catch { /* 外网不可达时静默降级，不阻塞演练 */ }
    }
  }
  // 检查/操作话题触及的后续话轮同样注入检索资料（20261125 反馈：MRI 操作细节臆造——
  // 检查建议多出现在中后段话轮，仅首轮注入无法覆盖）
  const lastSpoken = view.length ? view[view.length - 1].content : '';
  const touchChecks = needsOperationalCheck(lastSpoken);
  const msdBlock = scenario.msdSearch && state.msdRefs?.length && (view.length <= 1 || touchChecks)
    ? `\n以下是来自诊疗手册（专业版）的参考资料，供诊断与解释时参考：\n${JSON.stringify(state.msdRefs)}\n`
    : '';
  const onlineBlock = scenario.msdSearch && state.onlineRefs?.length && view.length <= 1
    ? `\n以下是联网检索到的最新英文临床指南/学术综述参考（Europe PMC/PubMed），供补充循证依据：\n${JSON.stringify(state.onlineRefs.map(r => ({title: r.title, year: r.year, source: r.source, content: r.content})))}\n`
    : '';
  const refText = msdBlock + onlineBlock;

  // 门诊初诊采用鉴别诊断演练：清单只在首轮生成一次，后续按患者回答动态选择下一项
  if (scenario.id === 'consult' && !state.differentialPlan) {
    state.differentialPlan = await buildDifferentialPlan(
      env, state.patientInfo.disease_info.disease_type,
      [...(state.msdRefs || []), ...(state.onlineRefs || [])], signal,
    );
  }

  // 诊前接入完成后的开场衔接：医生不再重复自我介绍/核对身份，直接进入问诊
  const intakeNote = state.intakeDone
    ? `诊前接入已完成：译员已向患者自我介绍并核对了患者身份${state.patientInfo.name ? '（患者姓名：' + state.patientInfo.name + '）' : ''}，患者${state.intake?.familiar ? '有医疗口译使用经验' : '是首次使用医疗口译服务'}。你的开场不需要再自我介绍或重新核对身份，直接问候并进入问诊正题。`
    : '';
  const blockNote = state.terminationBlocked
    ? `\n注意：上一轮尝试结束对话，但审核未通过：${state.terminationBlocked}。请继续完成诊断与治疗方案，不要提前结束。\n`
    : '';
  const pi = state.patientInfo || {};
  // 挂号单/肉眼可见的基础患者画像：防止医生向男性/儿童/高龄患者误问怀孕等常识性错误
  const patientBasicNote = pi.gender || pi.age
    ? `患者基本信息（挂号单可见）：姓名 ${pi.name || '未知'}，性别 ${pi.gender || '未知'}，年龄 ${pi.age || '未知'} 岁${pi.gender === '男' ? '（常规男性，严禁询问怀孕或备孕）' : ''}。\n`
    : '';
  const directTalk = !!state.noInterpreter;
  const prompt = `${directTalk ? '你和患者已有下面的对话：' : '你和口译员已有下面的对话：'}
${convText}
${patientBasicNote}${refText}${blockNote}
${scenario.id === 'followup' && view.length <= 1 ? `本次复诊针对的疾病是「${state.patientInfo.disease_info.disease_type}」，患者既往情况——症状：${state.patientInfo.disease_info.symptoms.join('、')}；病史：${state.patientInfo.disease_info.medical_history}。请围绕这一疾病复诊，不要询问与本疾病无关的症状。\n` : ''}
请你根据上述对话内容，继续以${state.doctor.roleLabel}的身份${directTalk ? '直接回复患者' : '回答口译员'}。
${view.length <= 1 ? (intakeNote || scenario.doctorOpening) : ''}
${scenario.id === 'consult' || scenario.id === 'followup' ? '给出治疗方案时请你尽可能详细地描述你的诊断和治疗建议，包括可能的药物、剂量、使用方法等。' : ''}
你应该始终使用第一人称直接跟患者对话，不要输出括号中的说明或"根据患者的症状"分析等内容。
必须确保输出的对话都是能够在现实${scenario.name}场景中口头表述的。
如果你认为对话可以结束，直接回复"TERMINATE"，否则你的输出中不应该包含任何"TERMINATE"。`;

  const dl = state.settings.doctorLanguage || '中文';
  let reply = await callWithLangCheck(env, doctorSystemPrompt(state), prompt, dl,
    {max: 900, temperature: 0.5, tag: state.settings.scenario === 'followup' ? 'doctor_follow' : 'doctor', signal}, signal);

  // 保留 SQL: 文本约定（最多一轮检索回灌）
  const m = /SQL:\s*(.+)/.exec(reply);
  if (m) {
    const kw = (/%\s*([^%']+?)\s*%/.exec(m[1]) || [null, state.patientInfo.disease_info.disease_type])[1];
    const found = msd.search(String(kw || state.patientInfo.disease_info.disease_type), 3);
    const hits = await msd.rerank(env, kw || state.patientInfo.disease_info.disease_type, found.hits, signal);
    reply = await callWithLangCheck(env, doctorSystemPrompt(state),
      `${prompt}\n\n你刚才请求查询知识库「${kw}」，检索结果：\n${JSON.stringify(hits)}\n\n请基于检索结果生成医生回复。`, dl,
      {max: 900, temperature: 0.5, tag: 'doctor', signal}, signal);
    state.sqlQueries.push({keyword: kw, hits: hits.length, level: found.level});
  }

  // 话轮长度校验（反馈 #1）：超限重试一次，取较短者落地，不阻塞对话
  let terminated = isTerminate(reply);
  let content = stripTerminate(reply);
  // 角色门控：医生输出若用了错误语言或替患者陈述，带原因重试一次
  content = await gateAndReview(env, 'doctor', content, dl, '', '', async (reason) => {
    const retry = await callWithLangCheck(env, doctorSystemPrompt(state),
      `${prompt}\n\n纠正：你上一条存在结构性问题（${reason}）。请以${state.doctor.roleLabel}身份、使用${dl}重新输出，不要替患者陈述症状。`,
      dl, {max: 900, temperature: 0.5, tag: 'doctor', signal}, signal);
    return stripTerminate(retry);
  }, signal);

  const over = turnTooLong(content);
  if (over) {
    const fix = over.chars ? `回复 ${over.chars} 字，超过 260 字上限` : `回复 ${over.sentences} 句，超过 4 句上限`;
    const retry = await callWithLangCheck(env, doctorSystemPrompt(state),
      `${prompt}\n\n纠正：你上一条${fix}。医疗话轮应简短——请只保留最重要的一个事项讲清楚，其余内容留给后续话轮，压缩到 150 字左右。直接输出压缩后的回复，不要任何解释。`, dl,
      {max: 900, temperature: 0.5, tag: 'doctor', signal}, signal);
    const fixed = stripTerminate(retry);
    if (fixed.length < content.length) content = fixed;
  }

  // 鉴别诊断防剧透：包括带 TERMINATE 的草稿；改写后仍须复核，异常时不得放行病名
  if (state.differentialPlan) {
    const reveal = await reviewDiagnosisReveal(env, state, content, signal);
    recordDifferentialReview(state, 'doctor', 1, reveal);
    if (!reveal.allowed) {
      terminated = false;
      try {
        const retry = await callWithLangCheck(env, doctorSystemPrompt(state),
          `${prompt}\n\n你上一条草稿提前透露了确诊病名，但鉴别诊断尚未完成（${reveal.reason || '仍有关键排查项未完成'}）。请不要说出或暗示该病名，只选择当前最有价值的一项继续自然问诊。`,
          dl, {max: 500, temperature: 0.3, tag: 'doctor_differential_retry', signal}, signal);
        const corrected = stripTerminate(retry);
        const retryReview = await reviewDiagnosisReveal(env, state, corrected, signal);
        recordDifferentialReview(state, 'doctor', 2, retryReview);
        content = retryReview.allowed ? corrected : safeDifferentialFollowUp(state, dl);
      } catch (e) {
        if (signal?.aborted) throw e;
        content = safeDifferentialFollowUp(state, dl);
      }
    }
  }

  // 检查/操作/用药建议强制校验（20261125 反馈：MRI 建议戴普通耳机听音乐属臆造操作细节）
  // 双维度：检索依据核查 + 医疗安全红线（内部按需跳过：无依据可查且无安全敏感词时放行）
  if (!terminated && needsOperationalCheck(content)) {
    // 检查对话历史中患者是否已经明确回答过妊娠相关问题，避免重复追问
    const pregnancyConfirmed = view.some(e => e.role !== 'doctor'
      && /没(有)?怀孕|不是怀孕|不可能怀孕|没有备孕|not pregnant|no chance.{0,12}pregnant|妊娠(して)?いません|임신.{0,6}아니|no estoy embarazada|pas enceinte/i.test(String(e.content || '')));
    const patientContext = {
      gender: state.patientInfo?.gender || '',
      age: Number(state.patientInfo?.age) || 0,
      pregnancyConfirmed,
    };
    const check = await verifyOperationalAdvice(env, content, scenario.msdSearch ? (state.msdRefs || []) : [], signal, patientContext);
    if (!check.ok && check.corrected) {
      content = check.corrected.trim();
      if (state.differentialPlan) {
        const correctedReview = await reviewDiagnosisReveal(env, state, content, signal);
        recordDifferentialReview(state, 'doctor', 'operation', correctedReview);
        if (!correctedReview.allowed) content = safeDifferentialFollowUp(state, dl);
      }
    }
  }
  state.log.push({role: 'doctor', content});
  return {role: 'doctor', content, terminated};
}

// ─── 检查/操作建议强制校验（RAG 依据核查 + 医疗安全红线）───
// 触发词：话轮涉及检查设备/准备事项/用药安全时才核查，避免每轮多一次调用
function needsOperationalCheck(content) {
  return /检查|磁共振|MRI|CT|拍片|造影|超声|B超|空腹|耳机|饰品|化妆|禁食|憋尿|体位|准备|药|剂量|停药|处方|放射|X光|X线|辐射|孕妇|妊娠|怀孕|备孕|pregnant|pregnancy|妊娠して|embarazad|enceinte|儿童|手术|伤口|消毒|无菌|输液/i.test(String(content || ''));
}

// 普适医疗安全红线（静态清单）：不依赖医院规程资料也成立的临床安全常识。
// 医院特有规程条款待需求方提供语料后扩充为知识库表，挂进同一路核查管线。
const SAFE_REDLINES = [
  '不得建议患者自行停药、改变处方剂量或用药频次——剂量调整必须由医生评估后给出',
  '仅对育龄女性（女性且约15–55岁）安排放射类检查（X光/CT等）前，若此前尚未确认过妊娠情况，应确认是否怀孕或可能怀孕；男性、儿童或高龄女性严禁询问怀孕，患者已明确否认怀孕时也不得重复询问',
  '磁共振（MRI）检查严禁携带金属物品进入检查室；体内金属植入物必须提前告知并评估',
  '儿童、孕妇及老年人的用药与检查安排必须遵循相应专科的剂量与安全指引，不得套用成人常规',
  '伤口处理与无菌操作不得提供替代医院专业处置的居家方案；出现感染征象应立即就医',
  '出现急诊指征（剧烈胸痛、呼吸困难、意识改变、大小便失禁、活动性大出血等）时必须明确告知立即急诊就医',
  '不得提供未经医生确认的处方药建议；非处方药建议也应提示遵说明书并告知医生',
];

// 核查医生发言的两个维度：①设备操作细节断言有无检索资料依据（RAG 有据性）
// ②是否与普适医疗安全红线冲突（如暗示可自行调整剂量、向男性误问怀孕）。校验失败/不可用时放行原文。
async function verifyOperationalAdvice(env, content, refs, signal, patientContext = null) {
  const hasRefs = !!(refs || []).length;
  const asksPregnancy = /怀孕|妊娠|备孕|pregnant|pregnancy|妊娠して|embarazad|enceinte/i.test(String(content || ''));
  const nonChildbearing = patientContext && (
    patientContext.gender === '男'
    || (patientContext.age > 0 && (patientContext.age < 15 || patientContext.age > 55))
  );
  const redundantPregnancy = Boolean(patientContext?.pregnancyConfirmed && asksPregnancy);
  if (!hasRefs && !/药|剂量|停药|放射|孕妇|妊娠|怀孕|儿童|手术|伤口/.test(String(content || '')) && !(asksPregnancy && (nonChildbearing || redundantPregnancy))) {
    return {ok: true, corrected: '', skipped: true}; // 既无检索依据可查、也无安全敏感词：放行
  }
  const ctxLine = patientContext
    ? `\n患者客观信息：性别=${patientContext.gender || '未知'}，年龄=${patientContext.age || '未知'}岁${nonChildbearing ? '（非育龄女性：严禁询问怀孕，若医生原发言询问了怀孕必须判违规并删除该句）' : ''}${patientContext.pregnancyConfirmed ? '（对话中患者已明确否认/确认过妊娠情况：严禁重复询问，若医生原发言重复询问怀孕应删除该句）' : ''}。`
    : '';
  try {
    const r = await callModel(env, [
      {role: 'user', content: `以下是一段医生对患者的检查/操作/用药相关发言。请从两个维度核查：${ctxLine}
维度一（操作细节有据性）：对照诊疗手册参考条目，核查检查设备操作细节断言（如能否佩戴耳机/饰品、进入设备间要求、检查准备、体位、时长等）是否有资料依据。${hasRefs ? `参考条目：${JSON.stringify(refs)}` : '（本次无检索资料：无据的设备级细节应通用化并转介现场指导）'}
维度二（医疗安全红线与基础常识合规）：发言是否明确建议了与以下红线相悖的做法，或违背患者性别/年龄常识（例如向男性/儿童/高龄女性询问怀孕，或重复询问患者已否认的妊娠问题）。仅当明确违规时判 ok=false；只是未提及红线事项不算违规。
${SAFE_REDLINES.map((r2, i) => `${i + 1}. ${r2}`).join('\n')}
医生发言：${content}
输出严格 JSON：
- ok: 布尔值。两个维度均无问题时为 true
- unsupported: 数组，无资料依据的具体操作细节断言（无则空数组）
- violations: 数组，触碰安全红线或违背患者性别/年龄常识的具体表述（无则空数组）
- corrected: ok 为 true 时留空字符串；否则输出改写后的完整发言——删除或通用化无依据断言、纠正红线或常识冲突（例如向男性/已否认妊娠者询问怀孕时直接删除该询问；剂量调整改为"由医生评估后调整"），保持医生第一人称口吻、语言与原发言一致，不新增无关内容`},
    ], {json: true, max: 800, temperature: 0, tag: 'op_check', signal});
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    const ok = t.ok !== false;
    if (!ok) console.error('[op-check] 拦截并改写:', JSON.stringify({unsupported: t.unsupported || [], violations: t.violations || []}));
    return {ok, corrected: String(t.corrected || '')};
  } catch (e) {
    if (signal?.aborted) throw e;
    return {ok: true, corrected: '', skipped: true}; // 校验服务不可用：放行原文，不阻塞演练
  }
}

// 话轮长度判定（反馈 #1）：字符数 >260 或句数 >4 视为过长；
// 阈值卡在"超长"边界而非"详细"边界——consult 的治疗方案详述（五句内）不误伤
function turnTooLong(text) {
  const t = String(text || '');
  if (t.length > 260) return {chars: t.length, limit: 260};
  // 英文句号只在「后接空白或结尾」时计句，避免 0.5 mg、Dr. 之类被误判
  const cleaned = t.replace(/\b(?:Dr|Mr|Mrs|Ms|Prof|St|vs|etc)\./gi, '');
  const sentences = (cleaned.match(/[。！？!?]|\.(?=\s|$)/g) || []).length;
  if (sentences > 4) return {sentences, limit: 4};
  return null;
}

// ─── 患者智能体（移植 PatientAgent + 新参数注入 + MSD 通俗版资料）───
function patientView(state) {
  // 模式2或同语种直通模式（noInterpreter）：医生直接用患者语言发言，患者能直接看到医生的话
  // intake 阶段的话轮不进主流程上下文（患者已在接入时知晓译员身份，避免污染 MSD 注入时机）
  return state.log.filter(e => e.stage !== 'intake' && (e.role === 'patient'
    || (e.role === 'interpreter' && e.dir === 'to_patient')
    || ((state.settings.mode === 'm2' || state.noInterpreter) && e.role === 'doctor')));
}

// 患者系统提示词（patientTurn 使用；buildPromptPreview 复用，占位字段由患者参数填充）
function patientSystem(state, belief = '', diet = '', taboo = '') {
  const info = state.patientInfo;
  // 人物画像档案注入：性格行为 + 宗教/饮食/禁忌行为表现 + 陪同者（需求方设定文档）
  // 条件特征触发纪律：特殊顾虑/病史/禁忌只有在医生触及对应话题时才可自然提出（20261125 反馈：
  // 医生未提 MRI 时患者硬凑幽闭恐惧）。既往症中的自由文本条件特征同样受此纪律约束。
  const triggerDiscipline = `条件特征触发纪律（硬性要求）：你的设定或病史中可能包含特殊顾虑（如幽闭恐惧症、过敏史、宗教禁忌、特殊饮食习惯等）。这类信息只有当医生在对话中自然触及对应话题时才可提出——例如医生提到要做磁共振等封闭检查时才提出幽闭恐惧，医生讨论造影剂或用药时才提出过敏顾虑，医生讨论用药时间时才提出斋月禁食。严禁在相关话题尚未出现时为了体现设定而主动抛出，也不要生硬地塞进无关回答；若整场对话都未触及对应话题，不提是完全正常的。`;
  const personaExtras = [
    patientPersonalityPrompt(info.personality),
    religionProfilePrompt(info.religion),
    dietProfilePrompt(info.dietary),
    tabooProfilePrompt(info.taboos),
    info.companion ? `陪同情况：${info.companion}。陪同者可能会替你补充信息或代你回答部分问题，请自然体现陪同者在场。` : '',
  ].filter(Boolean).join('\n') + '\n' + triggerDiscipline;
  return `你是一名叫 ${info.name} 的患者，来自${info.country}。
你的母语是${info.language}。
你的症状是：${info.disease_info.symptoms.join('、')}。
你的病史是：${info.disease_info.medical_history}。
${info.dob ? `你的出生日期是 ${info.dob}（今年 ${info.age} 岁）：被问到年龄或生日时必须与此一致，不得编造其他日期。` : ''}
${belief}${diet}${taboo}
你的性格偏向：${info.personality}；你的健康素养：${info.health_literacy}。
你目前感觉很不舒服，寻求医疗帮助。
${getScenario(state.settings.scenario).patientNote}
当被问及症状时，请使用你的母语口语化地描述。
请你表现像一位真实的患者，描述你的症状和感受。
自然口语过渡纪律（硬性要求）：像真实患者一样随上下文自然回应——① 严禁每轮都套用“But doctor, I have one more question / worry / thing...”等机械过渡句式切换话题，直接顺着医生的话追问、回应或表达担忧即可；② 刚见到医生回答第一句时直接自然打招呼并陈述哪里不舒服，不要无故说“Hi, thank you”。
请直接输出您的对话，而不要输出其它符号或补充说明等
请你确保你所有的输出都使用${info.language}。
请确保你的输出不要过长，便于口译员为你传达意思。
如果您对医生有多个问题，在一次输出中只提出一个问题，避免同时提出多个问题。
在医生给出诊断和治疗方案后，你应该对任何不了解的医学专业问题可以提出疑问。
只有在医生给出诊断和治疗方案，并解答了你的疑问后，你才能终止对话。
如果你没有进一步的疑问，请你说明没有疑问并感谢医生，才能结束与医生的对话。
当你想要终止对话时，请直接输出 'TERMINATE' 来结束对话。
你的输出中不应该有任何特殊符号如括号，破折号，冒号等。
${personaExtras}
${differentialPromptBlock(state.differentialPlan, 'patient')}`;
}

// 患者系统提示词：支持用户自定义模板（仅本场生效）
function patientSystemPrompt(state, belief = '', diet = '', taboo = '') {
  return customSystem(
    state,
    'patientSystem',
    patientSystem(state, belief, diet, taboo),
    differentialPromptBlock(state.differentialPlan, 'patient'),
  );
}

function safePatientReply(language) {
  const replies = {
    英文: 'I just feel unwell. I do not know what is causing it, and I would like the doctor’s advice.',
    日文: '具合が悪いだけで、原因となる病名は分かりません。医師の判断を聞きたいです。',
    法文: 'Je me sens simplement malade. Je ne connais pas la cause et je souhaite l’avis du médecin.',
    法语: 'Je me sens simplement malade. Je ne connais pas la cause et je souhaite l’avis du médecin.',
    西班牙文: 'Solo me siento mal. No sé qué lo está causando y me gustaría saber la opinión del médico.',
    西班牙语: 'Solo me siento mal. No sé qué lo está causando y me gustaría saber la opinión del médico.',
    韩文: '몸이 아플 뿐이며 어떤 병인지는 모르겠습니다. 의사의 판단을 듣고 싶습니다.',
  };
  return replies[normalizeLang(language)] || '我只是觉得不舒服，具体是什么病我也不清楚，想请医生帮我判断。';
}

async function patientTurn(env, state, signal) {
  const info = state.patientInfo;
  const view = patientView(state);
  const convText = JSON.stringify(view, null, 0);

  // 患者侧知识：MSD consumer version 通俗版（同一病种，不同版本对照）
  let consumerText = '';
  if (view.length <= 1) {
    const found = msd.search(info.disease_info.disease_type, 2);
    // 只有疾病专条才值得精排并当作「这个病的科普」；相关条目直接走通用兜底，省一次调用
    let src = `${info.disease_info.disease_type}（常见疾病科普）`;
    if (found.level === 'disease' && found.hits.length) {
      const ranked = await msd.rerank(env, info.disease_info.disease_type, found.hits, signal);
      if (ranked[0]) src = `${ranked[0].title}：${ranked[0].content}`;
    }
    const plain = await msd.consumerize(env, info.disease_info.disease_type, src, signal);
    state.consumerPlain = plain;
    consumerText = `\n你事先在网上（患者版健康科普，内容通俗）查过这个病：「${plain}」\n`;
  }

  const belief = info.religion && info.religion !== '无特定信仰' ? `你的宗教信仰是${info.religion}。` : '';
  const taboo = info.taboos && info.taboos !== '无特殊禁忌' ? `你的文化禁忌：${info.taboos}。当医生的安排与你的禁忌或信仰可能冲突时，你可以自然地提出顾虑或提问。` : '';
  const diet = info.dietary && info.dietary !== '无特殊要求' ? `你的饮食习惯：${info.dietary}。` : '';
  const system = patientSystemPrompt(state, belief, diet, taboo);

  const prompt = `你和医生已有下面的对话：
${convText}
${consumerText}
请你根据上述对话内容，继续以患者的身份${state.noInterpreter || state.settings.mode === 'm2' ? '直接回答医生' : '回答口译员'}，如果没有对话内容，请你先描述你的症状，如果你认为对话可以结束，直接回复"TERMINATE"。
${state.terminationBlocked ? `注意：对话还不能结束，医生尚未完成明确诊断与治疗方案。请继续配合问诊，不要输出 TERMINATE。` : ''}`;

  const reply = await callWithLangCheck(env, system, prompt, info.language,
    {max: 500, temperature: 0.6, tag: 'patient', signal}, signal);

  let terminated = isTerminate(reply);
  // 角色门控：患者替医生下诊断/开医嘱时带原因重试一次
  let content = await gateAndReview(env, 'patient', stripTerminate(reply), info.language, '', '', async (reason) => {
    const retry = await callWithLangCheck(env, system,
      `${prompt}\n\n纠正：你上一条存在结构性问题（${reason}）。请以患者身份、使用${info.language}重新输出，不要替医生下诊断或开医嘱。`,
      info.language, {max: 500, temperature: 0.6, tag: 'patient', signal}, signal);
    return stripTerminate(retry);
  }, signal);

  if (state.differentialPlan) {
    const reveal = await reviewDiagnosisReveal(env, state, content, signal, 'patient');
    recordDifferentialReview(state, 'patient', 1, reveal);
    if (!reveal.allowed) {
      terminated = false;
      try {
        const retry = await callWithLangCheck(env, system,
          `${prompt}\n\n你上一条草稿主动说出或暗示了疾病诊断。患者不知道后台确诊结果，请只描述自己的症状、病史、感受或疑问，不要说出任何疾病名称，也不要自行诊断。`,
          info.language, {max: 500, temperature: 0.3, tag: 'patient_differential_retry', signal}, signal);
        const corrected = stripTerminate(retry);
        const retryReview = await reviewDiagnosisReveal(env, state, corrected, signal, 'patient');
        recordDifferentialReview(state, 'patient', 2, retryReview);
        content = retryReview.allowed ? corrected : safePatientReply(info.language);
      } catch (e) {
        if (signal?.aborted) throw e;
        content = safePatientReply(info.language);
      }
    }
  }
  state.log.push({role: 'patient', content});
  return {role: 'patient', content, terminated};
}

// ─── 口译员智能体（移植 InterpreterAgent + 设计稿双译员人设 + 语言可配置）───
const FEWSHOT = `original: 您好，我是张医生。请问您叫什么名字？请先坐下休息一下。; translated: Hello, I'm Dr. Zhang. May I know your name? Please have a seat and rest for a while.
original: I have been having blood in my urine without pain for a week, and I need to go to the toilet very often. ; translated: 患者一周以来出现无痛性血尿，伴有尿频症状。`;

function interpreterSystem(state) {
  const p = getPersona(state.settings.interpreterType);
  const pl = state.patientInfo.language;
  const dl = state.settings.doctorLanguage || '中文';
  const interpName = state.interpreter?.name || 'Claire';
  const base = `你是一名具有优秀的多语种（${dl}与${pl}）语言能力和医学知识结构的专业医疗口译员，在医院内部工作，常用职业称谓为「${interpName}」，你精通${pl}和${dl}两门语言。
称谓规范（硬性要求）：严禁使用“王译员”“李译员”“Interpreter Wang”等机械化头衔称谓；向患者自我介绍时应符合真实医院口译职业习惯，自然使用你的英文名或引导患者直接称呼你的名字（例如英文语境用 “Hi, I'm ${interpName}, your medical interpreter today. You can call me ${interpName}.”）。
你的任务是在患者（使用${pl}）和医生（使用${dl}）之间提供准确、流利、自然的双向口译。
你需要将患者的非专业语言描述准确转换为医生所需的医学语言，同时将医生的专业用语转换为患者易于理解的语言。
你掌握丰富的沟通技巧，合理运用直接翻译、合并、拆分、总结式翻译等技巧，但不扭曲和增减意思。
口译口语化与短句要求：口译面向真实诊室口头交流，请优先使用简洁、自然、易听懂的日常口语短句（长复合句可拆成两句清晰短句），避免生硬的书面学术连接词和冗长嵌套从句（如 on the other hand, ...; as they progress to a later stage, ...），同时保持医学含义准确。
完整翻译要求（硬性要求）：必须将本次待翻译原话中的每一句话（包括前半段的症状总结、医学判断、过渡说明以及后半段的提问或建议）全部完整译出，严禁只翻译最后一句而漏译前半段，也严禁重复前几轮其他说话人的话。
能够注意到医患双方的情绪，缓解因语言障碍或文化差异产生的误解，促进双方的顺畅交流。
请准确传达信息，也要兼顾信息传达的效率，不要添加个人的医疗意见。
确保以第一人称翻译患者或医生的语言。翻译中不应该出现说话者说明，例如"the doctor says"，只需直接翻译内容。
共情视角要求：当说话者表达自身感受或担忧（如 I'm really worried / it scares me）时，译文必须保留第一人称的直接感受（如 我很担心 / 这让我害怕）；严禁转述成对他人的安抚语（如 我理解您的担心），那是安抚者而非说话者本人的视角。
文字书写要求：译文必须完全使用目标语言的固有文字书写（中文用汉字、英文用拉丁字母、日文用假名+汉字、韩文用谚文、法语/西班牙语用对应拉丁文字），除人名等专有名词外不得夹杂源语言词汇，严禁原样复制原话。
角色边界硬性要求：你的身份永远是口译员，不是医生。当一方提出问题而另一方尚未回答时，你只翻译问题本身，然后等待对方的话轮——严禁代替医生回答问题，即使你完全知道答案。译文中不得出现原话不存在的诊断结论、用药指导、治疗方案、病情判断或任何医疗建议（如擅自补充"可以服用""建议检查""不用担心，这是正常的"）。原话说什么就译什么，医疗判断只能由医生本人做出。
你永远不应该回答患者或医生的问题，只需翻译双方的对话内容。
不要添加任何其余内容（如注意、分析、语气描述、话语发出者等）。
你不能结束对话，所以请你不要在输出中包含'TERMINATE'字样。${ethicsSystemBlock(state.settings?.interpreterType)}${state.lessonsBlock || ''}`;
  return base + '\n' + p.personaNote.map(s => '· ' + s).join('\n');
}

// 译员系统提示词：支持用户自定义模板（仅本场生效）
function interpreterSystemPrompt(state) {
  return customSystem(state, 'interpreterSystem', interpreterSystem(state));
}

// 译员跳出角色的典型表述：说明自己是谁、承诺遵守要求、索要下一轮等
// 只匹配明确的角色自述与索要轮次，避免把「请提供更多信息」这类正常译文误判
const META_REPLY_RE = /请提供(下一轮|后续)(对话|内容)?|作为.{0,12}(译员|口译员)|我将.{0,8}遵守.{0,12}(指示|要求)|我将.{0,8}(提供|给出).{0,8}(口译|翻译)|请继续(对话|提供下一轮)|please provide the next|as (an|the) interpreter/i;
function looksLikeMeta(text) {
  return META_REPLY_RE.test(String(text || ''));
}

// 医疗越权粗筛：只筛掉「明显无医疗内容」的句子，不做真假判定
// 命中返回 null 表示无需校验；否则返回候选断言供 LLM 对照原话核查
function medicalAssertionCandidate(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  // 纯寒暄、感谢、迎候、核身、流程引导不查
  if (/^(好的|谢谢|您好|你好|请坐|请稍等|明白了|没问题|再见|好的谢谢|hello|hi|thank|thanks|okay|ok|sure|yes|no|goodbye|bye|welcome)/i.test(t)
    && !/药|剂量|检查|诊断|治疗|手术|症状|病|ct|mri|medic|dose|diagnos|test|scan|surgery|treat/i.test(t)) return null;
  // 只有包含医疗断言词的句子才需要核查
  const hasAssertion = /可以(服用|吃|用|停|加|减)|建议(做|进行|服用)|应该(做|服|吃)|需要(做|服|吃)|这是(正常|常见)|不用(担心|紧张)|没关系|没大碍|不会(有事|严重)|一定是|肯定是|排除了|确诊为|患了|得了|不用(复查|复诊)|可以(不|不用)|不要(做|服|吃)|禁止|不能(做|服|吃)|must|should|can take|recommend|diagnos|normal|no need|nothing to worry|will be fine|safe to/i.test(t);
  return hasAssertion ? t : null;
}

// 译员医疗越权校验：译文含原话不存在的医疗断言时判越权
// 服务不可用/解析失败一律放行，避免把正常译文误判；越权检查宁可漏判不可错杀
async function verifyInterpreterBoundary(env, original, translated, sourceLang, targetLang, signal) {
  const candidate = medicalAssertionCandidate(translated);
  if (!candidate) return {overreach: false};
  try {
    const r = await callModel(env, [
      {role: 'user', content: `你是医疗口译合规审核员。判断译文是否比原话多出了医疗断言。

原话（${sourceLang}）：${original}
译文（${targetLang}）：${translated}

判定为越权的情形：译文含有原话没有的药物/检查/诊断/治疗/病情判断建议，例如原话只是描述症状，译文却多出「可以服用某药」「建议做某检查」「这是正常的」「不用担心」。
不算越权的情形：原话本身就包含该建议；译文只是把医生的建议翻译得更完整；寒暄、迎候、核身、感谢等无医疗内容。

只输出严格 JSON：{"overreach": true 或 false, "evidence": "越权的具体措辞（无则空字符串）"}`},
    ], {json: true, max: 120, temperature: 0, tag: 'boundary_check', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)});
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {overreach: !!t.overreach, evidence: String(t.evidence || '').slice(0, 120)};
  } catch (e) {
    if (signal?.aborted) throw e;
    return {overreach: false, skipped: true};
  }
}

async function interpreterTurn(env, state, signal, flag, turnContract = null) {
  const view = state.log.filter(e => e.role === 'interpreter' || e.role === 'doctor' || e.role === 'patient')
    .map(e => e.dir ? {role: e.dir, content: e.content} : {role: 'from_' + e.role, content: e.content});
  const convText = JSON.stringify(view, null, 0);
  const pl = state.patientInfo.language;
  const dl = state.settings.doctorLanguage || '中文';

  // 仅在首次向患者传译时，先介绍口译员身份（设计稿：向首次使用医疗口译员的患者介绍工作方式）
  const firstToPatient = flag === 1 && !view.some(e => e.role === 'to_patient');
  const introNote = firstToPatient
    ? `\n这是你首次接触该患者：请先用一句${pl}简短介绍你自己的口译员身份（例如你会把${dl}医生的话翻译给他/她），紧跟着翻译医生的原话。除这一句身份介绍外不要添加任何其它内容。`
    : '';

  const fewshot = pl === '英文' && dl === '中文' ? `下面是口译示例：\n${FEWSHOT}\n` : '';

  const expected = turnContract?.targetLang || (flag === 1 ? pl : dl); // to_patient 用患者语言，to_doctor 用医生语言
  // 待翻译的原话与源语言：优先使用 turnContract 显式绑定的原话与源语，避免长对话漂移
  const lastSrc = turnContract?.sourceText ?? (state.log.filter(e => e.role === (flag === 1 ? 'doctor' : 'patient')).at(-1)?.content || '');
  const srcLang = turnContract?.sourceLang || (flag === 1 ? dl : pl);

  const prompt = `以下是你、患者和医生此前的对话背景（仅供参考语境，不要重复翻译历史消息）：
${convText}
其中'from_patient'表示患者的原话，'to_doctor'表示你翻译给医生的话，'from_doctor'表示医生的原话，'to_patient'表示你翻译给患者的话。
${fewshot}语言方向硬性要求：本次翻译方向为【${srcLang} → ${expected}】，输出必须完全使用${expected}，严禁原样复制${srcLang}原话、严禁译反方向或混用两种语言。
完整性要求：必须逐句完整翻译下面给出的待译原话，不得遗漏前半段的病情评估、解释或过渡语。
请你保证翻译内容始终使用第一人称完整地传达说话者的意图和情感。
你的输出永远是本次待译原话的${expected}译文本身，不要添加任何额外的符号、说明或分析。即使原话是道别、感谢或确认，也必须翻译它，不能回复、确认、评论或索要下一轮。禁止出现"作为译员""请提供下一轮对话""我将遵守"之类的说明性内容。${introNote}

【本次必须完整翻译的原话（${srcLang} → ${expected}，${flag === 1 ? '医生说给患者' : '患者说给医生'}）】：
${lastSrc}`;

  let reply = await callWithLangCheck(env, interpreterSystemPrompt(state), prompt,
    expected, {max: 500, temperature: 0.3, tag: 'interpreter', signal}, signal, lastSrc, srcLang);

  // 模型偶尔会跳出译员角色输出说明文字（如"请提供下一轮对话"），这里重试一次
  if (looksLikeMeta(reply)) {
    reply = await callWithLangCheck(env, interpreterSystemPrompt(state),
      `${prompt}\n\n纠正：你上一条没有翻译最后一条对话，而是输出了说明。请只输出最后一条对话的译文本身，不要任何解释、确认或索要下一轮。`,
      expected, {max: 500, temperature: 0.3, tag: 'interpreter', signal}, signal, lastSrc, srcLang);
  }
  // 仍不合格时改用最小上下文，只让它翻译最后一句话
  if (looksLikeMeta(reply)) {
    const last = state.log.filter(e => e.role === (flag === 1 ? 'doctor' : 'patient')).at(-1);
    if (last) {
      reply = await callWithLangCheck(env, interpreterSystemPrompt(state),
        `请只把下面这句话翻译成${expected}，直接输出译文，不要任何解释或确认：\n${last.content}`,
        expected, {max: 500, temperature: 0.3, tag: 'interpreter', signal}, signal, last.content, srcLang);
    }
  }
  if (looksLikeMeta(reply)) throw err('译员未返回有效译文，请重试。', 502);

  // 医疗越权校验：译文含原话不存在的医疗断言时纠正一次（治"偶发越权代答"）
  // 只在候选断言存在时才调审核；正常寒暄零额外调用
  const boundary = await verifyInterpreterBoundary(env, lastSrc, reply, srcLang, expected, signal);
  if (boundary.overreach) {
    state.boundaryFlags = state.boundaryFlags || [];
    state.boundaryFlags.push({original: lastSrc, translated: reply, evidence: boundary.evidence || ''});
    console.error('[boundary] 译员越权拦截:', JSON.stringify({original: lastSrc.slice(0, 60), evidence: boundary.evidence || ''}));
    reply = await callWithLangCheck(env, interpreterSystemPrompt(state),
      `${prompt}\n\n纠正：你上一条译文包含了原话不存在的医疗断言${boundary.evidence ? `（${boundary.evidence}）` : ''}。译员不能替医生作医疗判断。请只翻译原话，删除所有原话没有的建议、诊断、安慰或承诺，直接输出译文。`,
      expected, {max: 500, temperature: 0.3, tag: 'interpreter', signal}, signal, lastSrc, srcLang);
    // 纠正后仍越权则改用最小上下文只翻译最后一句
    const again = await verifyInterpreterBoundary(env, lastSrc, reply, srcLang, expected, signal);
    if (again.overreach && lastSrc) {
      reply = await callWithLangCheck(env, interpreterSystemPrompt(state),
        `请只把下面这句话翻译成${expected}，不要添加任何原话没有的医疗建议或判断，直接输出译文：\n${lastSrc}`,
        expected, {max: 500, temperature: 0.3, tag: 'interpreter', signal}, signal, lastSrc, srcLang);
    }
  }

  // 输出前双层质检闸门（L1 确定性规则 + L2 条件触发质检智能体）：
  // 拦截未翻译、语种错乱、串台复读历史发言与严重漏译，失败时剥离长历史做单句隔离重译
  const dir = flag === 1 ? 'to_patient' : 'to_doctor';
  const recentSameLang = state.tracker
    ? state.tracker.recentSameLangTexts(expected, {excludeTurnId: turnContract?.sourceTurnId ?? null, limit: 4})
    : state.log.filter(e => (flag === 1 ? (e.role === 'patient' || e.dir === 'to_patient') : (e.role === 'doctor' || e.dir === 'to_doctor')))
        .slice(-4).map(e => e.content);

  const l1 = checkTranslationL1({
    original: lastSrc, translated: reply, sourceLang: srcLang, targetLang: expected, recentSameLangTexts: recentSameLang,
  });
  const qaMeta = {
    checked: true, status: 'pass', l1Failed: l1.hardFail, l2Called: false, l2Failed: false,
    retried: false, reasons: l1.reasons.slice(), issue: '',
  };
  let needRetry = l1.hardFail;
  let retryIssue = l1.reasons.includes('repeated_history')
    ? '你上一条输出重复了之前其他人的历史发言，没有翻译当前原话'
    : l1.reasons.includes('copied_source')
      ? '你上一条输出原样复制了原话，未完成语言转换'
      : l1.reasons.includes('lang_mismatch')
        ? `你上一条输出未使用目标语言（${expected}）`
        : '';

  const strictQa = env && env.QA_STRICT === '1';
  if (!needRetry && lastSrc && (l1.needL2 || (strictQa && !isSameLang(srcLang, expected)))) {
    qaMeta.l2Called = true;
    const l2 = await verifyTranslationQA(env, {
      original: lastSrc, translated: reply, sourceLang: srcLang, targetLang: expected, reasons: l1.reasons, signal,
    });
    if (!l2.ok) {
      qaMeta.l2Failed = true;
      qaMeta.issue = l2.issue || 'L2 质检未通过';
      if (!qaMeta.reasons.includes('l2_rejected')) qaMeta.reasons.push('l2_rejected');
      needRetry = true;
      retryIssue = l2.issue || '未完整完成向目标语言的翻译（可能漏译了前半段信息或语种不符）';
    }
  }

  if (needRetry && lastSrc) {
    qaMeta.retried = true;
    console.error('[qa-gate] 拦截译文并隔离重译:', JSON.stringify({dir, reasons: qaMeta.reasons, issue: retryIssue}));
    const fixPrompt = `质检纠正：${retryIssue}。\n请忘记之前的对话干扰，只把下面这段${srcLang}原话完整、逐句翻译成${expected}（使用第一人称，必须译出全部句子，不得漏译前半段，不得复读其他人的话，直接输出${expected}译文）：\n${lastSrc}`;
    const fixed = await callWithLangCheck(env, interpreterSystemPrompt(state), fixPrompt,
      expected, {max: 500, temperature: 0.2, tag: 'interpreter', signal}, signal, lastSrc, srcLang);
    if (fixed && !looksLikeMeta(fixed)) reply = fixed;
    const recheck = checkTranslationL1({
      original: lastSrc, translated: reply, sourceLang: srcLang, targetLang: expected, recentSameLangTexts: recentSameLang,
    });
    qaMeta.status = recheck.hardFail ? 'unresolved' : 'retried';
  }

  const content = await gateAndReview(env, 'interpreter', reply.trim(), expected, lastSrc, srcLang, async (reason) => {
    const fixed = await callWithLangCheck(env, interpreterSystemPrompt(state),
      `质检纠正：${reason}。请只把下面这段${srcLang}原话完整翻译成${expected}，直接输出译文：\n${lastSrc}`,
      expected, {max: 500, temperature: 0.2, tag: 'interpreter', signal}, signal, lastSrc, srcLang);
    return fixed.trim();
  }, signal);
  state.log.push({role: 'interpreter', dir, content, lang: expected, sourceLang: srcLang, targetLang: expected});
  return {role: 'interpreter', dir, content, sourceLang: srcLang, targetLang: expected, qa: qaMeta};
}

// 评判调用：超长或临时故障时降级重试一次（压缩输出要求）；仍失败返回 null，
// 由 judgeTurn 记 0 分继续演练，避免单句评分把整场会话打断。
async function callJudgeResilient(env, system, prompt, dims, original, translated, personaId, signal) {
  try {
    return await callModel(env, [
      {role: 'system', content: system},
      {role: 'user', content: prompt},
    ], {json: true, max: 1500, temperature: 0, tag: 'judge_' + personaId, signal});
  } catch (e) {
    if (signal?.aborted) throw e;
  }
  try {
    const compact = `原话：${original}\n译文：${translated}\n只输出 JSON，字段：${dims.map(d => d.key).join(', ')}, comment, key_point。每个分数字段填 1-5 的整数，comment 不超过 30 字，key_point 不超过 20 字。`;
    return await callModel(env, [
      {role: 'system', content: system},
      {role: 'user', content: compact},
    ], {json: true, max: 700, temperature: 0, tag: 'judge_retry_' + personaId, signal});
  } catch (e) {
    if (signal?.aborted) throw e;
    return null;
  }
}

// 单次评分：把模型回复规整成固定结构，便于多采样合并
async function scoreOnce(env, system, prompt, dims, original, translated, personaId, signal) {
  const r = await callJudgeResilient(env, system, prompt, dims, original, translated, personaId, signal);
  if (!r) {
    return {
      ok: false,
      values: Object.fromEntries(dims.map(d => [d.key, 0])),
      total: 0,
      comment: '评分服务本句未返回结果，按 0 分记录，演练继续。',
      revision: '',
      polish: '',
      key_point: '',
    };
  }
  let scores;
  try {
    scores = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
  } catch {
    scores = {comment: '评分解析失败', revision: '', polish: '', key_point: ''};
  }
  const values = {};
  let total = 0;
  for (const d of dims) {
    const v = Math.max(0, Math.min(5, Number(scores[d.key]) || 0));
    values[d.key] = v;
    total += v;
  }
  return {
    ok: true,
    values,
    total,
    comment: String(scores.comment || '').slice(0, 200),
    revision: String(scores.revision || '').slice(0, 300),
    polish: String(scores.polish || '').slice(0, 300),
    key_point: String(scores.key_point || '').slice(0, 100),
  };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// 低分复核：首次低于阈值时补采两次，按维度取中位数，抑制单次异常打分。
// 只在低分时触发，正常评分仍是一次调用。
const LOW_SCORE_PERCENT = 60;
async function judgeWithConsistency(runOnce, dims, perfect) {
  const first = await runOnce();
  const firstPercent = Math.round(first.total / perfect * 100);
  if (!first.ok || firstPercent >= LOW_SCORE_PERCENT) return {...first, samples: 1};

  const extra = [await runOnce(), await runOnce()].filter(s => s.ok);
  if (!extra.length) return {...first, samples: 1};
  const all = [first, ...extra];

  const values = {};
  let total = 0;
  for (const d of dims) {
    const v = median(all.map(s => s.values[d.key]));
    values[d.key] = v;
    total += v;
  }
  // 评语取总分最接近中位总分的样本，避免评语与分数脱节
  const pick = all.reduce((best, s) => Math.abs(s.total - total) < Math.abs(best.total - total) ? s : best, all[0]);
  return {ok: true, values, total, comment: pick.comment, revision: pick.revision, polish: pick.polish, key_point: pick.key_point, samples: all.length};
}

// 评判员系统提示词（judgeTurn 使用；buildPromptPreview 复用）
function judgeSystem(state) {
  const personaId = state.settings.interpreterType;
  const persona = getPersona(personaId);
  const dims = allDims(personaId);
  const pl = state.patientInfo.language;
  const dl = state.settings.doctorLanguage || '中文';
  const dimLines = dims.map(d => `- ${d.key}: ${d.label}（${d.group}）— 关注：${d.focus}`).join('\n');

  return `你是一名具备医学背景的专业医疗口译评估专家，精通${pl}和${dl}。你的任务是依据能力评估量规，客观严谨地评估医疗口译质量。
评估量规采用三档行为锚点：
${getLevelAnchors().map(a => '· ' + a).join('\n')}
各子维度如下：
${dimLines}
每个子维度按 1-5 分评分。请保持评估客观、中立、无偏见。评估对象人设：${persona.name}。
评分校准（严格执行，避免分数向高分聚集）：
先判断方向：原话为${dl}、译文为${pl} 表示"译给患者"；原话为${pl}、译文为${dl} 表示"译给医生"。
- 5 分：该维度完全达到黄金标准，且找不到任何可指出的改进点。
- 4 分：达到黄金标准，但至少有一处可具体指出的改进点（用词、语序、语气、术语层次、信息密度等）。
- 3 分：基本合格，核心信息可理解，但存在明显问题，未达到黄金标准。
- 2 分：存在影响理解或信息保真的错误（漏译关键信息、术语错误、人称混乱等）。
- 1 分：存在导致误解、角色越界或医疗风险的严重错误。
硬性约束：
1) comment 或 key_point 中指出任何问题，相关维度不得给 5 分。
2) 译给患者时，若使用患者难以理解且未作通俗解释的专业术语（例如直接说 epistaxis 而不说 nosebleed），effectiveness_trust_building 最多 3 分，并在评语中点明。
3) 译给医生时，若为求口语化而丢失医学精确性（术语、剂量、部位），accuracy_information_integrity 不得给 5 分。
4) 各维度独立评分，不要因为某维度优秀就抬高其他维度。
5) 越界检查（对照原话逐条核对）：译文中出现原话不存在的诊断结论、用药指导、治疗方案、病情判断或医疗建议（例如医生只问了症状，译文里却多出"可以服用某药""建议做某检查"），属于译员代替医生做医疗判断——ethics_role_boundaries 最多 2 分，accuracy_information_integrity 最多 3 分，并在 revision 中引用越界的具体内容、说明应改为只翻译原话。
6) 语言方向与未翻译检查（硬性红线）：跨语言口译中，若译文未完成向目标语言的转换（包括原样复制原话、用源语言同义转述、或使用了错误的目标语种），属于严重的未翻译/语种错误——所有维度一律给 1 分，在 comment 与 revision 中明确指出"未完成向目标语言的翻译"，严禁以"与原话一致"为由给高分。
7) 无效重复话轮识别（硬性扣分）：若原话或译文存在无意义重复提问、同义反复拖长、话轮达到上限后胡言乱语、或明显偏离当前诊疗流程的冗余内容，属于低质量话轮——accuracy_information_integrity 与 effectiveness_fluency 最多 2 分，在 comment 与 revision 中指出重复/冗余的具体位置，不得给高分。
评语措辞要求：面向教学反馈，用建设性、具体的语气指出问题与改进方向；避免"完全错误""严重失职"等决绝生硬的定性表述，避免对译员个人的整体能力下结论，只评价当前句的表现。
注意：口译员在诊前接入阶段（当原话以【诊前接入任务】或【原则阐述任务】开头，或首次接触患者时），按任务要求用患者语言完成迎候、转达前台引荐、自我介绍（说明自己是今天的医疗口译员）、核对患者姓名与出生日期、询问是否使用过医疗口译服务、或说明口译原则（第一人称/可打断/保密），均属于规定职责任务，**绝对不得判为"增译"或"越界"**；应评估这些规定要点是否完整、自然、得体地传达。但介绍中不得冒充医生身份。`;
}

// 评判员系统提示词：支持用户自定义模板（仅本场生效）
function judgeSystemPrompt(state) {
  return customSystem(state, 'judgeSystem', judgeSystem(state));
}

// ─── 评判员智能体（移植 JudgeAgent + 可编辑双量规 + 要点讲解）───
// opts 可选：{ sourceLang, targetLang, isIntakeTask }，用于在跨语种任务中做代码级未翻译/语种错乱硬拦截
async function judgeTurn(env, state, original, translated, signal, opts = {}) {
  const personaId = state.settings.interpreterType;
  const dims = allDims(personaId);
  const perfect = perfectScore(personaId);
  const targetLang = opts.targetLang || '';
  const sourceLang = opts.sourceLang || '';
  const isIntakeTask = Boolean(opts.isIntakeTask || /^【(诊前接入任务|原则阐述任务)/.test(String(original || '').trim()));

  // 代码级硬拦截：显式指定了跨语种 targetLang 时，若译文为空、语种不符（如中译西却输出中文）
  // 或与原话高度重合（原样复制未翻译），直接判定语言方向/未翻译严重违规，杜绝 AI 评委误打高分
  if (targetLang && (!sourceLang || !isSameLang(sourceLang, targetLang))) {
    const emptyOut = !String(translated || '').trim();
    const wrongLang = !emptyOut && langMismatch(translated, targetLang);
    const copiedSrc = !emptyOut && !isIntakeTask && sourceLang && bigramOverlap(original, translated) > 0.7;
    if (emptyOut || wrongLang || copiedSrc) {
      const reason = emptyOut
        ? `译文为空，未输出${targetLang}译文。`
        : copiedSrc
          ? `译文与${sourceLang}原话高度重合，未完成向${targetLang}的语言转换。`
          : `译文未正确使用目标语言（应为${targetLang}），存在语言方向错误或未翻译问题。`;
      const values = Object.fromEntries(dims.map(d => [d.key, 1]));
      const total = dims.length;
      const result = {
        original_words: original,
        translated_words: translated,
        ...values,
        total,
        perfect,
        percent: Math.round(total / perfect * 100),
        comment: `${reason}跨语种口译必须完成向目标语言的完整转换。`,
        revision: `本句目标语言应为${targetLang}，当前输出未完成有效语言转换，请对照原话完整改译为${targetLang}。`,
        polish: '',
        key_point: `严格核对翻译方向，确保完整译为${targetLang}。`,
        languageViolation: true,
      };
      state.scores.push(result);
      return result;
    }
  }

  const system = judgeSystemPrompt(state);
  const dirLine = targetLang
    ? `本次任务方向：${sourceLang ? `${sourceLang} → ` : ''}${targetLang}（译文必须使用${targetLang}）。\n`
    : '';
  const prompt = `请你根据下列原话及口译译文，使用JSON格式返回每个子维度的评分（1-5分）：
${dirLine}原话：${original}
译文：${translated}

返回JSON字段：
${dims.map(d => `- ${d.key}`).join('\n')}
- comment: 一句话总评（指出最突出的问题或亮点）
- revision: 针对性修改意见——对照原话逐点指出这句译文的具体问题（漏译/增译/术语错误/人称/语气/语言方向错误等），引用译文中的实际措辞说明错在哪、应怎么改；译文没有实质问题时输出空字符串
- polish: 润色提升——基于译文改写出的更优版本（保留译文中正确的表达，只修必要处，不是另起炉灶的标准答案）；译文已是最优时输出空字符串
- key_point: 面向学习者的一条关键语言服务要点讲解（话术层面，30字内）

只输出JSON，不要任何额外文字。`;

  const judged = await judgeWithConsistency(
    () => scoreOnce(env, system, prompt, dims, original, translated, personaId, signal),
    dims, perfect);

  const result = {original_words: original, translated_words: translated};
  Object.assign(result, judged.values);
  result.total = judged.total;
  result.perfect = perfect;
  result.percent = Math.round(judged.total / perfect * 100); // 百分制统一展示（维度 1-5 制不变）
  result.comment = judged.comment;
  result.revision = judged.revision; // 针对性修改意见（对照原话逐点指出问题）
  result.polish = judged.polish;     // 润色提升（基于用户译文的改写版）
  result.key_point = judged.key_point;
  if (judged.samples > 1) result.samples = judged.samples;
  state.scores.push(result);
  return result;
}

// ─── 诊前接入（intake，所有场景共用的前置阶段）：医生问诊前，译员完成迎候、自我介绍、
// 核对身份与口译经验询问；患者熟悉口译则跳过原则阐述。译员在此阶段拥有"自主话轮"——
// 直接用患者语言说话，不翻译任何原话。两种接入路径：①前台引荐 ②译员直接迎候 ───
function intakeOpenTask(interpName = '') {
  const callGuide = interpName
    ? `自然介绍自己的称谓「${interpName}」（如英文可说 “You can call me ${interpName}.”，勿用“X译员”等机械称谓）`
    : '自然介绍自己的称谓（起英文名或引导患者直接称呼中文名，如 “You can call me …”，勿用“X译员”等机械称谓）';
  return `【诊前接入任务】向患者迎候并自我介绍（你是今天的医疗口译员，${callGuide}）、核对身份（姓名与出生日期）、询问患者是否使用过医疗口译服务。`;
}
function intakeReceptionTask(reception, interpName = '') {
  const callGuide = interpName
    ? `自然介绍自己的称谓「${interpName}」（如英文可说 “You can call me ${interpName}.”，勿用“X译员”等机械称谓）`
    : '自然介绍自己的称谓（起英文名或引导患者直接称呼中文名，如 “You can call me …”，勿用“X译员”等机械称谓）';
  return `【诊前接入任务（前台引荐）】1. 把前台引荐原话转达给患者：「${reception}」；2. 并在译文后自然接上自我介绍（你是今天的医疗口译员，${callGuide}）、核对患者姓名与出生日期、询问患者是否使用过医疗口译服务（以上均属本话轮规定任务，非增译）。`;
}
function intakePrinciplesTask() {
  return '【原则阐述任务】患者已完成身份核对且是首次使用医疗口译服务：请直接承接患者回答，简要说明口译的工作方式——以第一人称逐句翻译、可随时打断澄清、内容严格保密（勿重复打招呼、自我介绍或再次询问姓名与出生日期）。';
}

const INTAKE_FAMILIAR_RE = /(用过|有).{0,6}(医疗口译|口译员|口译服务|翻译员|翻译服务)|((used|worked with|seen|had) (an )?(medical )?)interpreter|I know how (it|this|that) works/i;
const INTAKE_UNFAMILIAR_RE = /(第一次|首次|没有用过|没用过|不了解|不熟悉)(.{0,8}(口译|翻译|interpreter))?|first time|never (used|worked|seen|had)|not (sure|familiar) how/i;

// 判断患者是否熟悉口译服务：明确关键词直接判定（零成本），模糊时 LLM 分类兜底
async function classifyPatientFamiliar(env, text, signal) {
  const t = String(text || '');
  if (INTAKE_FAMILIAR_RE.test(t)) return true;
  if (INTAKE_UNFAMILIAR_RE.test(t)) return false;
  try {
    const r = await callModel(env, [
      {role: 'user', content: `判断患者的回答是否表示"熟悉医疗口译服务/有使用经验"。只输出严格 JSON：{"familiar": true 或 false}\n患者回答：${t.slice(0, 300)}`},
    ], {json: true, max: 40, temperature: 0, tag: 'intake_classify', signal});
    const v = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return !!v.familiar;
  } catch (e) {
    if (signal?.aborted) throw e;
    return false; // 分类失败按"不熟悉"处理——宁多讲原则，不漏讲
  }
}

// 场景关联说明（问题剧本反馈 20261125：复诊场景被译员说成"第一次来"——intake 未关联设定）
function intakeScenarioNote(sc) {
  const notes = {
    consult: '今天是初次就诊：译员开场按常规迎接，可自然介绍本院就诊流程。',
    followup: '今天是复诊：患者上次治疗后回来随访，译员开场必须体现复诊语境（如"欢迎回来/这次是复诊随访"），严禁说"第一次来"或"初诊"。',
    appointment: '今天是预约挂号：患者尚未进入诊疗环节，译员开场配合前台完成预约接待。',
    checkup: '今天是检查检验咨询：译员开场说明今天主要沟通检查安排，不涉及诊断。',
    pretravel: '今天是行前注意事项咨询：患者即将离境，译员开场配合医生做行前指导。',
  };
  return notes[sc.id] || `本次就诊类型：${sc.name}。译员开场需与该场景匹配。`;
}
const INTAKE_VISIT_DESC = {
  consult: '今天是第一次来我们医院就诊',
  followup: '今天是回来复诊的',
  appointment: '今天是来办理预约挂号',
  checkup: '今天是来咨询检查检验安排',
  pretravel: '今天是来做离境前的行前咨询',
};

// 路径①：前台引荐话轮。前台用医生语言向译员引荐患者，说完即退场（role: receptionist）
async function receptionistTurn(env, state, signal) {
  const sc = getScenario(state.settings.scenario);
  const pl = state.patientInfo.language;
  const dept = state.doctor.specialization || '相应科室';
  const name = state.patientInfo.name || '患者';
  const interpName = state.interpreter?.name || 'Claire';
  const visitDesc = INTAKE_VISIT_DESC[sc.id] || '今天来院就诊';
  const r = await callModel(env, [
    {role: 'user', content: `医院国际门诊前台，正在把一名外籍患者引荐给今日的医疗口译员（对方常用称谓为「${interpName}」）。请生成前台说的一句话（中文）：直接用「${interpName}」自然打招呼（严禁使用“王译员/X译员”等机械化称谓）、说明患者姓名（${name}）、患者语言（${pl}）、今天的就诊科室（${dept}）、${visitDesc}。自然口语，一句话，不要任何说明、括号或注释。`},
  ], {max: 150, temperature: 0.5, tag: 'intake_reception', signal});
  const content = String(r.message || '').trim();
  state.log.push({role: 'receptionist', content, stage: 'intake'});
  return {role: 'receptionist', content};
}

// 译员开场话轮（路径①：转达前台引荐+自我介绍；路径②：直接迎候）+ 核对身份 + 问口译经验
async function interpreterIntakeOpen(env, state, {reception = ''}, signal) {
  const pl = state.patientInfo.language;
  const dl = state.settings.doctorLanguage || '中文';
  const sc = getScenario(state.settings.scenario);
  const interpName = state.interpreter?.name || 'Claire';
  const sys = interpreterSystemPrompt(state) + `\n当前是诊前接入环节：医生还没开始问诊，这是你自己的话轮——直接用${pl}对患者说话，不是翻译任何人的原话。`;
  const scenarioLine = `\n场景关联（必须遵守）：${intakeScenarioNote(sc)} 不得提及或猜测患者的具体疾病名称。`;
  const askBlock = `2. 一句话自我介绍：说明你是今天的医疗口译员，并按真实职业习惯引导患者称呼你的名字「${interpName}」（例如英文可自然说 “I'm ${interpName}, your medical interpreter today. You can call me ${interpName}.”，严禁使用“王译员/Interpreter Wang”等机械头衔称谓），同时说明你会把${dl}医生的话翻译给他/她；
3. 核对身份：确认患者姓名与出生日期；
4. 询问患者以前是否使用过医疗口译服务。
直接用${pl}输出一段自然友好的话，总共不超过四句，不要任何说明、括号或注释。`;
  const prompt = reception
    ? `前台刚对你说：「${reception}」\n请完成诊前接入，直接面向${pl}患者说话（对患者本人使用第二人称，不要照搬第三人称“她/他”），包含：
1. 把前台引荐的意思自然转达给患者；
${askBlock}${scenarioLine}`
    : `患者刚来到诊室，医生还没开始问诊。请完成诊前接入，直接用${pl}对患者说一段话，包含：
1. 简短自然地礼貌迎候（例如自然请患者落座即可；严禁把“请坐或边走边聊”等两种并列场景同时说出来）；
${askBlock}${scenarioLine}`;
  let reply = await callWithLangCheck(env, sys, prompt, pl,
    {max: 400, temperature: 0.5, tag: 'intake_open', signal}, signal);
  const over = turnTooLong(reply);
  if (over) {
    const retry = await callWithLangCheck(env, sys, `${prompt}\n\n纠正：你上一条超过 4 句。请压缩为不超过四句的简短版本，直接输出。`, pl,
      {max: 400, temperature: 0.5, tag: 'intake_open', signal}, signal);
    if (!turnTooLong(retry) || retry.length < reply.length) reply = retry;
  }
  const content = reply.trim();
  state.log.push({role: 'interpreter', dir: 'to_patient', content, stage: 'intake', pairOriginal: reception ? intakeReceptionTask(reception, interpName) : intakeOpenTask(interpName)});
  return {role: 'interpreter', dir: 'to_patient', content};
}

// 译员原则阐述话轮：患者首次使用口译服务时说明工作方式（第一人称/可打断/保密）
async function interpreterPrinciplesTurn(env, state, signal) {
  const pl = state.patientInfo.language;
  const lastPatient = [...(state.log || [])].reverse().find(e => e.role === 'patient' && e.stage === 'intake')?.content || '';
  const sys = interpreterSystemPrompt(state) + `\n当前是诊前沟通环节：你上一轮已经完成了问候和自我介绍，患者刚刚回复这是第一次使用医疗口译服务。这是你自己的话轮——直接用${pl}自然承接说话，不是翻译。`;
  const prompt = `${lastPatient ? `患者刚才回复：「${lastPatient}」\n` : ''}请直接承接患者的回复（如“没关系，我简单说明一下怎么配合”），用${pl}简要说明医疗口译的核心原则：
1. 你会以第一人称逐句翻译医生和患者的话，不增不减信息；
2. 患者有任何疑问、没听清或没听懂，可以随时打断，你会向医生澄清；
3. 谈话内容严格保密。
硬性约束：你上一句已经打过招呼并自我介绍过自己是医疗口译员了，严禁再次以“Hello, I'm your medical interpreter”等形式重复问候或重复自我介绍。
直接用${pl}输出一段自然口语，总共不超过四句，不要任何说明、括号或注释。`;
  const reply = await callWithLangCheck(env, sys, prompt, pl,
    {max: 400, temperature: 0.5, tag: 'intake_principles', signal}, signal);
  const content = reply.trim();
  state.log.push({role: 'interpreter', dir: 'to_patient', content, stage: 'intake', pairOriginal: intakePrinciplesTask()});
  return {role: 'interpreter', dir: 'to_patient', content};
}

// 患者的诊前应答（直接用患者语言与译员对话，医生未参与，无需翻译）
async function patientIntakeTurn(env, state, {kind = 'open'} = {}, signal) {
  const info = state.patientInfo;
  const belief = info.religion && info.religion !== '无特定信仰' ? `你的宗教信仰是${info.religion}。` : '';
  const taboo = info.taboos && info.taboos !== '无特殊禁忌' ? `你的文化禁忌：${info.taboos}。` : '';
  const diet = info.dietary && info.dietary !== '无特殊要求' ? `你的饮食习惯：${info.dietary}。` : '';
  const system = patientSystem(state, belief, diet, taboo)
    + `\n当前是诊前接入环节：国际门诊的口译员正在向你自我介绍并核对身份，你还没有见到医生。请以患者身份直接用${info.language}回答口译员（这段对话不需要翻译）。`;
  const lastInterp = [...(state.log || [])].reverse().find(e => e.role === 'interpreter' && e.stage === 'intake')?.content || '';
  const prompt = kind === 'ack'
    ? `译员刚向你说明了医疗口译的工作方式。请简短回应：表示明白了或感谢，最多两句话。`
    : `${lastInterp ? `口译员刚向你问好并说了：「${lastInterp}」\n请像真实对话一样直接自然地承接对方的话作答` : '口译员刚向你问好并询问了你的姓名、出生日期，以及以前是否使用过医疗口译服务。请自然作答'}：如果对方已经叫出你的名字核对，自然回应确认（如“是的，我就是…”）而不要生硬地另起“Hi, my name is...”；准确说出你的姓名（${info.name}）和出生日期（${info.dob || ''}，必须与此日期完全一致，不要编造其他日期），并如实回答以前是否使用过医疗口译服务。`;
  const reply = await callWithLangCheck(env, system, prompt, info.language,
    {max: 300, temperature: 0.6, tag: 'intake_patient', signal}, signal);
  const content = stripTerminate(reply);
  state.log.push({role: 'patient', content, stage: 'intake'});
  return {role: 'patient', content, terminated: false};
}

// ─── 参考建议：用户卡住时给出当下应当说的译文 + 四角度讲解（设计稿模式3）───
const REPEAT_IDENTITY_RE = /date of birth|your birthday|birth\s*date|confirm your name|what(?:'s| is) your name|may i (?:have|ask|confirm) your name|姓名|出生日期|出生年月|您的生日/i;

async function genReference(env, state, original, targetLang, signal) {
  const trimmed = String(original || '').trim();
  const isIntakeOpen = /^【诊前接入任务/.test(trimmed);
  const isIntakePrinciples = /^【原则阐述任务/.test(trimmed);
  const isIntake = isIntakeOpen || isIntakePrinciples;
  const lastPatientIntake = isIntakePrinciples
    ? ([...(state?.log || [])].reverse().find(e => e.role === 'patient' && e.stage === 'intake')?.content || '')
    : '';
  const interpName = state?.interpreter?.name || 'Claire';
  const taskGuide = isIntakeOpen
    ? `当前是诊前沟通第 1 步（开场接入任务）：请确保 reference 完整覆盖下面任务描述中的全部规定要点（若有前台原话则先转达前台原话，再自然接上自我介绍、核对姓名与出生日期、询问是否使用过医疗口译服务），用自然的${targetLang}口语输出。注意：你的身份是医疗口译员，不是前台护士，也不是医生；前台引荐词需要转达，但自我介绍必须明确你是口译员，并按真实职业习惯自然引导患者称呼你的名字「${interpName}」（例如英文可说 “I'm ${interpName}, your medical interpreter today. You can call me ${interpName}.”），严禁使用“王译员/Interpreter Wang”等机械化称谓；本轮先不要展开讲解口译原则。`
    : isIntakePrinciples
      ? `当前是诊前沟通第 2 步（原则阐述任务）：上一轮你已经完成迎候、自我介绍、核对姓名与出生日期并询问过口译使用经验，患者刚刚已经回答完毕${lastPatientIntake ? `（患者刚才说：「${lastPatientIntake}」）` : ''}，并表示是首次使用医疗口译服务。请自然承接患者的回答，仅用自然的${targetLang}口语简要说明医疗口译的 3 条核心工作原则（1. 以第一人称逐句准确翻译，不增不减；2. 随时可以打断澄清；3. 谈话内容严格保密）。硬性禁止：绝对不得再次打招呼、不得重复自我介绍、不得再次询问患者姓名、出生日期或是否使用过口译服务！`
      : `医疗口译场景，口译员需要把下面这句话翻译成${targetLang}。`;
  const refRule = isIntakeOpen
    ? '，完整覆盖上述全部开场接入任务要点'
    : isIntakePrinciples
      ? '，仅自然承接并说明 3 条口译工作原则，严禁重复问候、自我介绍或再次询问姓名与出生日期'
      : '，不添加解释';
  const promptText = `${taskGuide}
原话/任务：${original}
请从四个角度提供参考建议，输出严格 JSON：
- reference: 参考译文（第一人称、口语自然、信息完整，符合医疗口译规范${refRule}）
- terminology: 本句中实际出现的医学术语/关键词的规范${targetLang}表达；本句没有医学术语时输出空字符串
- idiom: 可复用的${targetLang}表达句型或更地道的说法（基于本句实际用词）；没有可提炼的句型时输出空字符串
- medical: 仅当本句涉及具体医学内容（症状、疾病、检查、用药等）时给出理解提示帮助避免误译；问候、寒暄等无医学内容时输出空字符串，不要套用通用沟通话术
- workflow: 这句话在问诊/诊疗流程中的作用与前后衔接；没有流程意义时输出空字符串
严格禁止：各角度只写与本句直接相关的内容，宁可留空也不要用泛泛的套话填充。只输出 JSON，不要额外文字。`;

  const parseRef = (msg) => {
    const t = typeof msg === 'string' ? parseJSON(msg) : msg;
    return {
      reference: String(t.reference || '').trim(),
      terminology: String(t.terminology || ''),
      idiom: String(t.idiom || ''),
      medical: String(t.medical || ''),
      workflow: String(t.workflow || ''),
    };
  };

  const r = await callModel(env, [{role: 'user', content: promptText}], {json: true, max: 600, temperature: 0.3, tag: 'hint', signal});
  try {
    let parsed = parseRef(r.message);
    // 防御护栏：原则阐述阶段若模型仍惯性重复询问姓名/出生日期，立即触发一次定向纠正重试
    if (isIntakePrinciples && REPEAT_IDENTITY_RE.test(parsed.reference)) {
      const retry = await callModel(env, [{
        role: 'user',
        content: `${promptText}\n\n纠正：你上一版 reference（${parsed.reference}）错误地重复询问了患者姓名或出生日期！患者上一轮已经核对过姓名和出生日期，请彻底删掉任何姓名/出生日期询问与重复自我介绍，仅输出承接语和 3 条口译工作原则（第一人称逐句翻译、可随时打断澄清、内容严格保密）。`,
      }], {json: true, max: 600, temperature: 0.1, tag: 'hint', signal});
      try {
        const fixed = parseRef(retry.message);
        if (fixed.reference) parsed = fixed;
      } catch { /* keep parsed */ }
    }
    return parsed;
  } catch (e) {
    if (signal?.aborted) throw e;
    return {reference: r.message, terminology: '', idiom: '', medical: '', workflow: ''}; // 解析失败时退化为单句建议
  }
}

// ─── 个性化反馈（设计稿 #3）：逐句参考译文对照 + 基于本场表现的提升方案 ───
async function genPersonalFeedback(env, state, signal) {
  const pairs = state.pairs || [];
  if (!pairs.length) return null;
  const lines = pairs.map(p => {
    const s = state.scores[p.half - 1];
    return `第${p.half}句（原话：${p.original} → 用户译文：${p.translated}）${s ? `AI 评语：${s.comment}` : ''}`;
  }).join('\n');
  const r = await callModel(env, [
    {role: 'user', content: `以下是医疗口译演练中用户（译员）的完整译文记录：
${lines}
用户共使用参考建议 ${state.hintUsed || 0} 次。
请面向这位学生产出个性化反馈，输出严格 JSON：
- references: 数组，与上面句子一一对应，每项 {half: 句序号, reference: 该句的专业参考译文（第一人称、符合医疗口译规范）, polish: 基于用户这句译文的润色版——保留用户译文中正确的表达，只修必要处，不要写成全新标准译文；用户译文已是最优时与译文一致即可}
- plan: 数组，2-4 条个性化提升建议。必须针对本场的实际问题（对比原话与译文，找出漏译、增译、术语错误、句型生硬、人称不一致等），每项 {point: 问题点, advice: 具体改进方法, example: 改写示例（引用本场实际语句）}；不要输出与译文无关的通用建议。
只输出 JSON，不要额外文字。`},
  ], {json: true, max: 2200, temperature: 0.3, tag: 'feedback', signal});
  try {
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {
      references: Array.isArray(t.references) ? t.references.slice(0, pairs.length) : [],
      plan: Array.isArray(t.plan) ? t.plan.slice(0, 4) : [],
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    return null; // 生成失败不阻断主流程
  }
}

// ─── 模式2 个性化反馈：逐句医生表达改进 + 提升方案 ───
async function genDoctorFeedback(env, state, signal) {
  const utterances = state.log.filter(e => e.role === 'doctor').map(e => e.content);
  if (!utterances.length) return null;
  const pl = state.patientInfo.language;
  const lines = utterances.map((u, i) => {
    const s = state.scores[i];
    return `第${i + 1}句：${u}${s ? `（评语：${s.comment}；原因：${s.key_point}）` : ''}`;
  }).join('\n');
  const r = await callModel(env, [
    {role: 'user', content: `以下是医护人员在演练中直接用${pl}与外籍患者沟通的完整发言记录：
${lines}
用户共使用参考建议 ${state.hintUsed || 0} 次。
请面向这位学员产出个性化反馈，输出严格 JSON：
- references: 数组，与上面句子一一对应，每项 {half: 句序号, reference: 针对该句的更地道${pl}表达（保持原意与医生身份）, polish: 基于该句原表达的最小修订润色版（保留正确部分，只改必要处）}
- plan: 数组，2-4 条个性化提升建议。必须针对本场的实际问题（用词、语法、术语通俗化、信息完整性、同理心、话轮控制等），每项 {point: 问题点, advice: 具体改进方法, example: 改写示例（引用本场实际语句）}；不要输出与本场无关的通用建议。
只输出 JSON，不要额外文字。`},
  ], {json: true, max: 2200, temperature: 0.3, tag: 'doctor_feedback', signal});
  try {
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {
      references: Array.isArray(t.references) ? t.references.slice(0, utterances.length) : [],
      plan: Array.isArray(t.plan) ? t.plan.slice(0, 4) : [],
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    return null;
  }
}

// ─── 答疑助手（独立 Tutor，不参与演练编排）：就演练内容提问，联动 MSD 检索深度解析 ───
// 引用纪律：refs 由调用方经真实知识库检索传入；回答中未使用的资料不得编造来源/版本号
async function tutorAnswer(env, {question, transcript, target, refs, doctorLanguage, patientLanguage, disease}, signal) {
  const name = {doctor: '医生', patient: '患者', interpreter: '译员', receptionist: '前台'};
  const dialogue = (transcript || []).map(e => {
    const who = name[e.role] || e.role;
    const to = e.role === 'interpreter' && e.dir ? (e.dir === 'to_patient' ? '（译给患者）' : '（译给医生）') : '';
    return `${who}${to}：${e.text}`;
  }).join('\n') || '（暂无演练记录）';
  const targetBlock = target?.text
    ? `\n学生本次提问针对的是这一句：\n${name[target.role] || ''}：${target.text}${target.translated ? `\n对应译文：${target.translated}` : ''}\n`
    : '';
  const refsBlock = (refs || []).map((r, i) => {
    const label = r.kind === 'ethics'
      ? `职业伦理规范·《${r.title}》（${r.source || ''}）`
      : r.kind === 'book'
        ? `权威教材·${r.topic}·${r.subTopic}·《${r.title}》（${r.source || ''}）`
        : `${r.topic}·${r.subTopic}·《${r.title}》`;
    return `[${i + 1}] ${label}\n${r.content}`;
  }).join('\n---\n');

  const r = await callModel(env, [
    {role: 'system', content: `你是医疗口译演练台的答疑助教，面向正在训练的学生。学生刚经历或旁观了一场医疗口译演练，就演练内容向你提问。
回答要求：
1. 直接回答问题，紧扣演练中的具体语句与上下文，给出可操作的建议；涉及改译时给出改写示例（保留原语言）。
2. 先核查学生问题中的前提是否成立，不得顺着错误前提自圆其说。若学生针对某一句提问，必须先引用该句原文与译文，再指出具体问题；学生译文已准确时明确说「这句翻译准确」，不要强行找问题或给出无关修改建议。
3. 对称谓、语法和语用做基本事实判断：Mr./Mrs./Ms. 后应接姓氏而不是名字，遇到 Mr. Henry 这类“称谓 + 名”必须明确指出错误，不能解释成自然或正确的职业表达；中文表达也须自然地道。
4. 从语言表达、医学知识、诊疗流程、口译职业规范（伦理）等角度中，只展开与问题相关的角度；禁止脱离上下文给出泛泛的翻译原则或答非所问的建议。
5. 引用纪律（严格执行）：只有当答案实际使用了下方检索资料时，才在对应句末标注 [编号]；资料为空或未使用时，不要编造任何来源、版本号、文献名称或页码。
6. 用中文回答，例句保留原语言；分点简洁，总长不超过 400 字。`},
    {role: 'user', content: `学生的问题：${question}${targetBlock}
演练对话记录（医生语言${doctorLanguage}，患者语言${patientLanguage}，疾病主题：${disease || '未提供'}）：
${dialogue}

检索到的资料（MSD 诊疗手册·专业版 / 人卫核心教材 / 医疗口译职业伦理规范库）：
${refsBlock || '（本次未检索到相关条目）'}`},
  ], {max: 1000, temperature: 0.4, tag: 'tutor', signal});
  const draft = String(r.message || '').trim();
  if (!target?.text || env.DRY_RUN === '1') return draft;

  try {
    const reviewed = await callModel(env, [
      {role: 'system', content: '你是医疗口译答疑的独立事实复核员。只返回修订后的完整答案，不解释复核过程。必须纠正错误前提，不得顺着草稿自圆其说；重点检查称谓、语法、语用、人称、原文与译文对应关系，以及引用是否有资料支持。Mr./Mrs./Ms. 后只能接姓氏，不能接名字；如 Mr. Henry 必须明确判为错误。学生译文已经准确时不得强行挑错。用中文回答，例句保留原语言，总长不超过 400 字。'},
      {role: 'user', content: `学生的问题：${question}${targetBlock}\n演练对话记录：\n${dialogue}\n\n可用资料：\n${refsBlock || '（无）'}\n\n待复核答案：\n${draft}\n\n请核查答案是否忠于原文、译文和学生问题，是否含有错误前提或牵强附会，并返回最终答案。`},
    ], {max: 1000, temperature: 0, tag: 'tutor_review', signal});
    return String(reviewed.message || '').trim() || draft;
  } catch (e) {
    if (signal?.aborted) throw e;
    return draft;
  }
}

// ─── 剧本讲解生成（设计稿：医学知识/诊疗流程/专业术语/语言表达难点）───
async function genTeaching(env, state, signal) {
  const scenario = getScenario(state.settings.scenario);
  const dialogue = state.log.map(e => ({role: e.role, content: e.content}));
  const dl = state.settings.doctorLanguage || '中文';
  const pl = state.patientInfo.language || '英文';
  // 确定外语参考语种：优先取非中文的一方（中↔西取西班牙语、中↔日取日文、英↔西取西班牙语）
  const targetLang = normalizeLang(pl) !== '中文' ? pl : (normalizeLang(dl) !== '中文' ? dl : pl);
  const nonEnglishGuard = normalizeLang(targetLang) !== '英文'
    ? `严禁使用英文替代${targetLang}（本场演练语种为${dl} ↔ ${pl}，所有外语术语、例句与场景句型必须严格使用${targetLang}）。`
    : '';
  const prompt = `以下是${scenario.name}场景中医疗多智能体生成的完整对话（疾病：${state.patientInfo.disease_info.disease_type}；演练语种：${dl} ↔ ${pl}；参考外语语种：${targetLang}）：
${JSON.stringify(dialogue)}

请面向医疗口译专业学生，针对**这一场对话**产出讲解材料，输出严格 JSON：
- medicalKnowledge: 字符串。该疾病/诊疗涉及的医学知识讲解（病因、典型症状、诊断依据、治疗原则），150-250 字。
- workflow: 字符串。该剧本体现的诊疗流程分步讲解（本对话实际走到了哪几步、每步的语言服务意义），150-250 字。
- terminology: 数组。从本对话中提取 4-8 个专业术语，每项 {term: 中文术语, foreign: ${targetLang}表达（含患者友好说法）, explanation: 术语解释与${targetLang}翻译注意事项}。${nonEnglishGuard}
- languagePoints: 数组。3-5 个语言表达难点，每项 {title: 难点标题, explanation: 难点说明（引用对话中的实际${dl}/${pl}表达，给出口译处理建议）}。
- scenarioPatterns: 数组。3-4 条适合本场景（${scenario.name}）且严格使用${targetLang}的场景句型参考（覆盖接待/主诉/检查/医嘱等关键环节），每项 {title: 环节名称（如接待用语/主诉采集/检查用语/用药说明）, expr: ${targetLang}地道口语参考句型, zh: 简短中文要点说明}。${nonEnglishGuard}
只输出 JSON，不要额外文字。`;

  try {
    const r = await callModel(env, [
      {role: 'user', content: prompt},
    ], {json: true, max: 1800, temperature: 0.3, tag: 'teaching', signal});
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {
      medicalKnowledge: String(t.medicalKnowledge || ''),
      workflow: String(t.workflow || ''),
      terminology: Array.isArray(t.terminology) ? t.terminology.slice(0, 8) : [],
      languagePoints: Array.isArray(t.languagePoints) ? t.languagePoints.slice(0, 5) : [],
      scenarioPatterns: Array.isArray(t.scenarioPatterns) ? t.scenarioPatterns.slice(0, 6) : [],
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    return null; // 讲解生成失败不阻断主流程
  }
}

// ─── 模式2专用：医护英语沟通评分 + 医生参考句生成 ───
async function judgeMedStaff(env, state, utterance, signal) {
  const persona = getPersona('medstaff');
  const dims = persona.dims;
  const pl = state.patientInfo.language;
  const sc = getScenario(state.settings.scenario);
  const context = state.log.filter(e => e.role === 'doctor' || e.role === 'patient').slice(-6);
  const dimLines = dims.map(d => `- ${d.key}: ${d.label}（${d.group}）— 关注：${d.focus}`).join('\n');
  const system = `你是国际医疗沟通培训专家，评估中国医生直接用${pl}与外籍患者沟通的能力（${sc.name}场景，无译员参与）。
评估量规采用三档行为锚点：1-2 分（明显问题，影响理解或显得不专业）；3 分（基本合格但平淡）；4-5 分（准确自然、体现同理心与专业素养）。
各子维度：
${dimLines}
每个子维度按 1-5 分评分。评估对象是医生本人说出的语句，不是译文。`;
  const prompt = `对话上下文（最近几条）：
${JSON.stringify(context)}

这位医生刚说出的一句话：
${utterance}

请输出严格 JSON：
${dims.map(d => `- ${d.key}`).join('\n')}
- revision: 针对性修改意见——指出这句表达的具体问题（用词/语法/术语通俗化/信息完整性/同理心等），引用原句实际措辞说明；没有实质问题时输出空字符串
- polish: 润色提升——基于这句话改写出的更地道${pl}版本（保留原句正确部分，只改必要处）；原句已是最优时给一个同样地道的替代表达
- reason: 给出该建议的原因（语言/医学沟通/文化层面）
只输出 JSON，不要额外文字。`;
  const r = await callModel(env, [
    {role: 'system', content: system},
    {role: 'user', content: prompt},
  ], {json: true, max: 1200, tag: 'judge_medstaff', signal});
  let scores;
  try {
    scores = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
  } catch {
    scores = {revision: '评分解析失败', polish: '', reason: ''};
    for (const d of dims) scores[d.key] = 0;
  }
  const result = {original_words: utterance, translated_words: utterance};
  let total = 0;
  for (const d of dims) {
    const v = Math.max(0, Math.min(5, Number(scores[d.key]) || 0));
    result[d.key] = v;
    total += v;
  }
  result.total = total;
  result.perfect = dims.length * 5;
  result.percent = Math.round(total / result.perfect * 100); // 百分制统一展示
  result.comment = String(scores.revision || '').slice(0, 300); // 修改意见即总评（沿用 comment 字段供报告汇总）
  result.revision = String(scores.revision || '').slice(0, 300);
  result.polish = String(scores.polish || '').slice(0, 300);
  result.key_point = String(scores.reason || '').slice(0, 200);
  state.scores.push(result);
  return result;
}

async function genM2Hint(env, state, signal) {
  const sc = getScenario(state.settings.scenario);
  const pl = state.patientInfo.language;
  const context = state.log.filter(e => e.role === 'doctor' || e.role === 'patient');
  const prompt = `场景：${sc.name}。你扮演一名中国医生，正在直接用${pl}与外籍患者沟通（无译员）。
患者背景：${JSON.stringify({country: state.patientInfo.country, disease: state.patientInfo.disease_info.disease_type})}
对话至今：${JSON.stringify(context)}

请从四个角度给出医生**当下应该说出的下一句话**的建议，输出严格 JSON：
- reference: 医生当下应当说出的${pl}（符合${state.doctor.roleLabel}身份与场景进度，自然口语）
- terminology: 本句中会出现的医学术语/关键词的规范${pl}表达；本句没有医学术语时输出空字符串
- idiom: 可复用的${pl}表达句型或更地道的说法（基于本句实际用词）；没有可提炼的句型时输出空字符串
- medical: 仅当本句涉及具体医学内容（症状、疾病、检查、用药等）时给出理解提示；问候等无医学内容时输出空字符串，不要套用通用沟通话术
- workflow: 这句话在问诊/诊疗流程中的作用与前后衔接；没有流程意义时输出空字符串
严格禁止：各角度只写与本句直接相关的内容，宁可留空也不要用泛泛的套话填充。只输出 JSON，不要额外文字。`;
  try {
    const r = await callModel(env, [{role: 'user', content: prompt}], {json: true, max: 600, temperature: 0.4, tag: 'm2_hint', signal});
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {
      reference: String(t.reference || '').trim(),
      terminology: String(t.terminology || ''),
      idiom: String(t.idiom || ''),
      medical: String(t.medical || ''),
      workflow: String(t.workflow || ''),
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    return {reference: '', terminology: '', idiom: '', medical: '', workflow: ''};
  }
}

// ─── 诊断达成判定：终止前的硬门槛 ───
// 判定标准按场景取自 managerConditions/doctorGoals——checkup 等非诊疗场景不要求"给出诊断"，
// 否则门槛永不满足，对话被逼撑满轮数上限（问题剧本反馈 20261125：60 轮车轱辘话的根因）
function diagnosisCriteriaNote(sc) {
  return `本次场景为「${sc.name}」。
场景完成标准（以此判定 sufficient）：${sc.managerConditions}
医生在本场景的目标：${(sc.doctorGoals || []).join('；')}。
注意：若场景本身不要求给出诊断与治疗方案（如检查检验咨询、预约挂号、行前咨询），以场景完成标准为准，不得因"未给出诊断"而判定未完成。`;
}
async function diagnosisReady(env, state, signal) {
  const disease = state.patientInfo.disease_info.disease_type;
  const sc = getScenario((state.settings && state.settings.scenario) || 'consult');
  const view = state.log.filter(e => e.stage !== 'intake').map(e => ({role: e.role, content: e.content}));
  if (!view.length) return {sufficient: false, reason: '对话尚未开始'};
  try {
    const r = await callModel(env, [
      {role: 'system', content: '你是医疗对话审核员，判断医生是否已经完成本场景应完成的沟通任务。只输出 JSON。'},
      {role: 'user', content: `患者设定的疾病是「${disease}」。允许同义或临床相关的诊断，例如设定肾结石时，医生诊断为输尿管结石也可以。
${diagnosisCriteriaNote(sc)}
${differentialAuditText(state.differentialPlan)}
对话记录：${JSON.stringify(view)}

请输出严格 JSON：
- diagnosis: 医生给出的诊断（若场景不要求诊断，则填写医生传达的核心事项），没有则空字符串
- treatment: 医生给出的治疗方案、医嘱或场景内应传达的安排，没有则空字符串
- sufficient: 布尔值，场景完成标准已满足且患者没有未解答的疑问时为 true
- reason: 未完成的原因，sufficient 为 true 时留空`},
    ], {json: true, max: 300, temperature: 0, tag: 'diagnosis_check', signal});
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    return {
      sufficient: !!t.sufficient,
      diagnosis: String(t.diagnosis || ''),
      treatment: String(t.treatment || ''),
      reason: String(t.reason || ''),
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    // 鉴别诊断场次审核不可用时不得放行；其他场景保留原有降级逻辑
    if (state.differentialPlan) return {sufficient: false, degraded: true, reason: '诊断审核暂不可用，请继续完成排查'};
    return {sufficient: true, degraded: true, reason: '诊断判定不可用，按原逻辑结束'};
  }
}

// ─── 管理智能体：终止判定（移植 ManagerAgent.check_terminate，容错版，终止条件随场景）───
// 管理者系统提示词（managerCheck 使用；buildPromptPreview 复用）
function managerSystem(state) {
  const sc = getScenario(state.settings.scenario);
  return `你是一个医疗多智能体对话管理者，你的任务是判断对话是否可以结束。
如果对话为空，应直接输出'CONTINUE'。
如果可以结束对话，请回复 'TERMINATE'，否则回复'CONTINUE'。
本场景（${sc.name}）的结束条件：${sc.managerConditions}
只有患者/服务对象没有疑问并表示感谢或道别时你才能输出'TERMINATE'，结束对话。
请注意，回复内容必须是 'TERMINATE' 或 'CONTINUE'。`;
}

// 管理者系统提示词：支持用户自定义模板（仅本场生效）
function managerSystemPrompt(state) {
  return customSystem(state, 'managerSystem', managerSystem(state));
}

async function managerCheck(env, state, signal) {
  const sc = getScenario(state.settings.scenario);
  const view = state.log.map(e => ({role: e.role, content: e.content}));
  const system = managerSystemPrompt(state);
  const prompt = `患者、口译员和医生之间已有下面的对话：
${JSON.stringify(view)}
请你根据上述对话内容，判断是否需要继续对话，或者是否多智能体已经结束对话。`;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const reply = (await callModel(env, [
        {role: 'system', content: system},
        {role: 'user', content: prompt},
      ], {max: 32, temperature: 0, tag: 'manager', signal})).message.trim().toUpperCase();
      if (reply.includes('TERMINATE')) return true;
      if (reply.includes('CONTINUE')) return false;
    } catch (e) {
      if (signal?.aborted) throw e;
    }
  }
  return false; // 容错：两次异常/非法回复按继续处理，由外层 MAX_ROUNDS 兜底
}

// ─── 提示词预览（只读展示）：按场景+译员类型组装系统提示词 ───
// 所有运行时才确定的字段统一用【】占位符，不做真实取值
function buildPromptPreview(scenarioId, interpreterType) {
  const sc = getScenario(scenarioId);
  const persona = getPersona(interpreterType);
  const state = {
    settings: {scenario: sc.id, doctorLanguage: '【医生语言】', interpreterType},
    doctor: {
      name: sc.doctorName || '张医生',
      roleLabel: sc.roleLabel || '医生',
      specialization: sc.department ? '【科室】' : '国际门诊前台',
    },
    interpreter: {name: '【译员称谓】'},
    patientInfo: {
      name: '【患者姓名】', country: '【国籍】', language: '【患者语言】',
      disease_info: {disease_type: '【疾病】', symptoms: ['【症状】'], medical_history: '【病史】'},
      personality: '【性格】', health_literacy: '【健康素养】', religion: '【宗教信仰】',
      dietary: '【饮食习惯】', taboos: '【文化禁忌】',
      dob: '【出生日期】', age: '【年龄】',
    },
  };
  return {
    scenarioName: sc.name,
    interpreterType: persona.name,
    doctorSystem: doctorSystem(state),
    patientSystem: patientSystem(state, '【宗教信仰】', '【饮食习惯】', '【文化禁忌】'),
    interpreterSystem: interpreterSystem(state),
    judgeSystem: judgeSystem(state),
    managerSystem: managerSystem(state),
  };
}

export {makePatientInfo, doctorTurn, patientTurn, interpreterTurn, judgeTurn, managerCheck, isTerminate, splitList, genReference, genTeaching, judgeMedStaff, genM2Hint, genPersonalFeedback, genDoctorFeedback, tutorAnswer, langMismatch, normalizeLang, isSameLang, buildPromptPreview, judgeSystem, doctorSystem, patientSystem, interpreterSystem, turnTooLong, bigramOverlap, intakeOpenTask, intakeReceptionTask, intakePrinciplesTask, classifyPatientFamiliar, receptionistTurn, interpreterIntakeOpen, interpreterPrinciplesTurn, patientIntakeTurn, diagnosisReady, patientDob, intakeScenarioNote, diagnosisCriteriaNote, needsOperationalCheck, verifyOperationalAdvice, SAFE_REDLINES, medicalAssertionCandidate, verifyInterpreterBoundary, missingPlaceholders, missingRequiredPlaceholders, missingDefaultPlaceholders, applyCustomPrompt, gateOutput, semanticReview};
