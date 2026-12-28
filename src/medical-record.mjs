// 演练结束后抽取问诊信息生成标准门诊病历（参照中国医院标准门诊病历模板）
// 原则：用规范临床书面语整理对话中明确出现的信息；未提及一律标“未提及/unknown”，严禁编造检查数值、药量、过敏史或提前写入后台确诊病名
import {callModel, parseJSON} from './llm.mjs';

const CORE_FIELDS = ['chiefComplaint', 'presentIllness', 'pastHistory', 'allergies', 'diagnosis', 'treatment', 'additionalNotes'];
const TEMPLATE_TEXT_FIELDS = ['contactInfo', 'familyHistory', 'physicalExam', 'auxiliaryExam'];
const DISCLAIMER = '教学演练自动生成，不构成真实医疗记录。';

function text(value, empty = '未提及') {
  const s = String(value ?? '').trim();
  return s || empty;
}

function normTriState(value) {
  if (value === true) return 'yes';
  if (value === false) return 'no';
  const s = String(value ?? '').trim().toLowerCase();
  if (['yes', 'y', 'true', '是', '有', '阳性', '+'].includes(s)) return 'yes';
  if (['no', 'n', 'false', '否', '无', '阴性', '-'].includes(s)) return 'no';
  return 'unknown';
}

function formatVisitTime(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function makeVisitNo(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const suffix = String(Math.floor(1000 + Math.random() * 9000));
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${suffix}`;
}

function visitTypeOf(state) {
  const sc = state?.settings?.scenario || '';
  if (sc === 'followup') return 'followup';
  if (sc === 'referral') return 'referral';
  return 'initial';
}

function buildMeta(state, existing = {}) {
  const now = new Date();
  const info = state?.patientInfo || {};
  const doc = state?.doctor || {};
  const ageVal = info.age != null && String(info.age).trim() !== ''
    ? (/岁/.test(String(info.age)) ? String(info.age).trim() : `${info.age} 岁`)
    : '未提及';
  return {
    visitNo: text(existing.visitNo, '') || makeVisitNo(now),
    visitTime: text(existing.visitTime, '') || formatVisitTime(now),
    visitType: ['initial', 'followup', 'referral'].includes(existing.visitType) ? existing.visitType : visitTypeOf(state),
    department: text(existing.department || doc.specialization || state?.settings?.params?.department),
    patientName: text(existing.patientName || info.name),
    patientGender: text(existing.patientGender || info.gender),
    patientAge: text(existing.patientAge, '') || ageVal,
    doctorName: text(existing.doctorName || doc.name, ''),
  };
}

function combineTreatmentFromPlan(plan, fallbackTreatment = '') {
  const parts = [];
  if (plan?.exams && plan.exams !== '未提及') parts.push(`检查：${plan.exams}`);
  if (plan?.medications && plan.medications !== '未提及') parts.push(`药品：${plan.medications}`);
  if (plan?.advice && plan.advice !== '未提及') parts.push(`嘱托：${plan.advice}`);
  if (parts.length) return parts.join('；');
  return text(fallbackTreatment);
}

export function fallbackMedicalRecord(state) {
  const entries = (state?.log || []).filter(e => e.stage !== 'intake' && e.content);
  const patientText = entries.filter(e => e.role === 'patient').map(e => String(e.content).trim()).filter(Boolean);
  const clauses = patientText.flatMap(value => value.split(/[，。；\n]+/).map(part => part.trim()).filter(Boolean));
  const allergy = clauses.find(part => /过敏|allerg/i.test(part));
  const history = clauses.filter(part => /既往|以前|曾经|病史|手术史|过敏|年前|月前|周前|\bago\b|history|allerg/i.test(part));
  const meta = buildMeta(state);
  return {
    ...meta,
    contactInfo: '未提及',
    chiefComplaint: '未提及',
    presentIllness: text(patientText.join('；')),
    pastHistory: text(history.join('；')),
    allergies: text(allergy),
    epidemiology: {fever: 'unknown', jointPain: 'unknown', rash: 'unknown', details: '未提及'},
    familyHistory: '未提及',
    physicalExam: '未提及',
    auxiliaryExam: '未提及',
    diagnosis: '未提及',
    plan: {exams: '未提及', medications: '未提及', advice: '未提及'},
    treatment: '未提及',
    additionalNotes: '未提及',
    generatedAt: new Date().toISOString(),
    disclaimer: DISCLAIMER,
  };
}

export function parseMedicalRecord(raw, state = null) {
  let value = raw;
  try {
    if (typeof raw === 'string') value = parseJSON(raw);
  } catch {
    value = {};
  }
  const obj = (value && typeof value === 'object') ? value : {};
  const meta = buildMeta(state, obj);
  const epiRaw = (obj.epidemiology && typeof obj.epidemiology === 'object') ? obj.epidemiology : {};
  const planRaw = (obj.plan && typeof obj.plan === 'object') ? obj.plan : {};

  const plan = {
    exams: text(planRaw.exams ?? obj.planExams).slice(0, 800),
    medications: text(planRaw.medications ?? obj.planMedications).slice(0, 800),
    advice: text(planRaw.advice ?? obj.planAdvice).slice(0, 800),
  };
  const explicitTreatment = text(obj.treatment, '').slice(0, 1500);
  const treatment = explicitTreatment || combineTreatmentFromPlan(plan);

  const record = {
    ...meta,
    contactInfo: text(obj.contactInfo).slice(0, 200),
    chiefComplaint: text(obj.chiefComplaint).slice(0, 400),
    presentIllness: text(obj.presentIllness).slice(0, 1500),
    pastHistory: text(obj.pastHistory).slice(0, 1000),
    allergies: text(obj.allergies).slice(0, 300),
    epidemiology: {
      fever: normTriState(epiRaw.fever ?? obj.fever),
      jointPain: normTriState(epiRaw.jointPain ?? obj.jointPain),
      rash: normTriState(epiRaw.rash ?? obj.rash),
      details: text(epiRaw.details ?? obj.personalHistory).slice(0, 600),
    },
    familyHistory: text(obj.familyHistory).slice(0, 600),
    physicalExam: text(obj.physicalExam).slice(0, 1000),
    auxiliaryExam: text(obj.auxiliaryExam).slice(0, 1000),
    diagnosis: text(obj.diagnosis).slice(0, 500),
    plan,
    treatment: treatment || '未提及',
    additionalNotes: text(obj.additionalNotes).slice(0, 800),
    generatedAt: new Date().toISOString(),
    disclaimer: DISCLAIMER,
  };
  for (const key of [...CORE_FIELDS, ...TEMPLATE_TEXT_FIELDS]) {
    record[key] = text(record[key]);
  }
  return record;
}

// ─── 防幻觉领域门控（允许规范临床书面语总结，但对话中从未触及的维度一律拦截回退，绝不编造）───
const MENTION_PATTERNS = {
  allergies: /过敏|致敏|青霉素|头孢|磺胺|阿司匹林|坚果|花粉|海鲜|allerg|anaphylax|hypersensitiv|penicillin|nut\b/i,
  contactInfo: /地址|住址|住在|公寓|小区|电话|手机|号码|联系|address|phone|mobile|telephone|contact|apartment|street|dorm/i,
  fever: /发烧|发热|低热|高热|烧到|体温|寒战|fever|febrile|temperature|chills/i,
  jointPain: /关节痛|关节疼|关节酸|关节肿|关节僵|joint\s*pain|arthralgia|arthritis|stiff\s*joint/i,
  rash: /皮疹|红疹|起疹|风团|荨麻疹|斑丘疹|皮肤发红|rash|hives|urticaria|eruption/i,
  familyHistory: /家族|父亲|母亲|爸爸|妈妈|父母|爷爷|奶奶|外公|外婆|兄弟|姐妹|遗传|家人.*病|family\s*history|father|mother|parents?|sibling|hereditary|genetic/i,
  physicalExam: /体格检查|查体|血压|心率|脉搏|呼吸频率|体温|血氧|听诊|触诊|叩诊|压痛|叩击痛|反跳痛|肌力|生理反射|直腿抬高|4字试验|schober|vital|blood\s*pressure|heart\s*rate|pulse|respirat|auscultat|palpat|tenderness|physical\s*exam|bp\s*\d/i,
  auxiliaryExam: /辅助检查|化验|检查结果|报告显示|血常规|尿常规|肝功能|肾功能|血糖|心电图|b超|超声|彩超|ct|mri|核磁|x线|x光|胸片|胃镜|肠镜|活检|病理|lab\s*result|blood\s*test|urinalysis|ultrasound|x-?ray|ecg|ekg|biopsy|scan\s*show/i,
  doctorDiagnosis: /诊断|考虑|高度怀疑|倾向于|可能是|属于|确诊|判断为|符合|初步认为|炎\b|结石|溃疡|肿瘤|骨折|贫血|高血压|糖尿病|哮喘|肺炎|流感|感染|综合征|diagnos|suspect|likely|consistent\s*with|impression|assessment|condition\s*is/i,
  doctorExams: /建议.*查|做个|做一个|开.*检查|安排.*检查|抽血|化验|血常规|尿常规|拍片|ct|mri|核磁|b超|超声|心电图|胃镜|肠镜|基因检测|c反应蛋白|血沉|order|test|blood\s*work|lab|scan|ultrasound|x-?ray|mri|ct\b|ecg|ekg|urinalysis|check\s*your/i,
  doctorMeds: /开.*药|服用|口服|外用|注射|输液|滴眼|含服|每日|一天.*次|每次|毫克|片|粒|胶囊|布洛芬|阿莫西林|头孢|塞来昔布|对乙酰氨基酚|止痛药|消炎药|抗生素|处方|prescrib|medicat|medicine|drug|tablet|capsule|mg\b|dose|daily|take\s+.{0,25}(pain|antibiotic|pill|ibuprofen|acetaminophen)/i,
  doctorAdvice: /注意|避免|忌口|多喝水|多休息|复诊|随访|如果.*加重|及时就医|急诊|睡硬板床|锻炼|戒烟|戒酒|饮食|护理|清淡|avoid|rest|hydrate|drink\s*water|follow-?up|return\s*if|seek\s*emergency|diet|exercise|lifestyle|come\s*back/i,
};

function applyHallucinationGuards(record, log, fallback) {
  const allText = log.map(e => String(e.content || '')).join('\n');
  const doctorSide = log
    .filter(e => e.role === 'doctor' || (e.role === 'interpreter' && e.dir === 'to_patient'))
    .map(e => String(e.content || ''))
    .join('\n');

  if (!MENTION_PATTERNS.allergies.test(allText)) record.allergies = fallback.allergies;
  if (!MENTION_PATTERNS.contactInfo.test(allText)) record.contactInfo = '未提及';
  if (!MENTION_PATTERNS.fever.test(allText)) record.epidemiology.fever = 'unknown';
  if (!MENTION_PATTERNS.jointPain.test(allText)) record.epidemiology.jointPain = 'unknown';
  if (!MENTION_PATTERNS.rash.test(allText)) record.epidemiology.rash = 'unknown';
  if (!MENTION_PATTERNS.familyHistory.test(allText)) record.familyHistory = '未提及';
  if (!MENTION_PATTERNS.physicalExam.test(allText)) record.physicalExam = '未提及';
  if (!MENTION_PATTERNS.auxiliaryExam.test(allText)) record.auxiliaryExam = '未提及';

  // 初步诊断与处理意见（检查/药品/嘱托）必须以医生侧实际输出为依据，拒绝患者自猜或模型臆造
  if (!MENTION_PATTERNS.doctorDiagnosis.test(doctorSide)) record.diagnosis = '未提及';
  if (!MENTION_PATTERNS.doctorExams.test(doctorSide)) record.plan.exams = '未提及';
  if (!MENTION_PATTERNS.doctorMeds.test(doctorSide)) record.plan.medications = '未提及';
  if (!MENTION_PATTERNS.doctorAdvice.test(doctorSide)) record.plan.advice = '未提及';

  const hasAnyPlanSignal =
    MENTION_PATTERNS.doctorExams.test(doctorSide) ||
    MENTION_PATTERNS.doctorMeds.test(doctorSide) ||
    MENTION_PATTERNS.doctorAdvice.test(doctorSide);
  if (!hasAnyPlanSignal) {
    record.treatment = '未提及';
  } else {
    const combined = combineTreatmentFromPlan(record.plan, '');
    if (combined) record.treatment = combined;
  }
  return record;
}

export async function generateMedicalRecord(env, state, signal) {
  const fallback = fallbackMedicalRecord(state);
  const log = (state?.log || []).filter(e => e.stage !== 'intake' && e.content);
  if (!log.length || env.DRY_RUN === '1') return fallback;
  const info = state.patientInfo || {};
  const doc = state.doctor || {};
  const dialogue = log.map(e => ({
    role: e.role,
    ...(e.dir ? {dir: e.dir} : {}),
    content: e.content,
  }));
  try {
    const r = await callModel(env, [
      {
        role: 'system',
        content: '你是中国三甲医院资深临床病历书写助手。请严格依据本次问诊对话中实际出现的信息，整理为规范、简洁的中文标准「门诊病历」JSON。即使对话为英文或其他语种，也统一归纳为规范的中文临床书面语。严禁编造对话中未提及的任何信息（如体温、血压、检查结果、过敏史、用药剂量或疾病诊断）。只输出严格 JSON。',
      },
      {
        role: 'user',
        content: `患者基础信息：姓名 ${info.name || '未知'}，性别 ${info.gender || '未知'}，年龄 ${info.age || '未知'}，科室 ${doc.specialization || '未指定'}。\n问诊对话记录：\n${JSON.stringify(dialogue)}\n\n请输出标准门诊病历 JSON，包含以下字段：
- contactInfo：地址/联系电话（仅限患者在对话中主动提到的地址或电话，未提及填"未提及"）
- chiefComplaint：主诉（规范临床主诉写法，如"反复腰痛伴血尿3天"，不超过40字；未提及填"未提及"）
- presentIllness：现病史（按起病时间、部位性质、伴随症状、加重缓解因素、诊治经过等规范书面语整理；未提及填"未提及"）
- pastHistory：既往史（既往疾病、手术外伤、传染病史等；未提及填"未提及"）
- allergies：过敏史（仅限对话中明确提到的过敏原或否认过敏；未提及填"未提及"）
- epidemiology：{"fever":"yes|no|unknown","jointPain":"yes|no|unknown","rash":"yes|no|unknown","details":"个人史与流行病学史补充（如吸烟饮酒史、疫区旅居史、职业暴露等；未提及填\"未提及\"）"}（三项症状对话中明确有填"yes"、明确否认填"no"、未问及一律填"unknown"）
- familyHistory：家族史（对话中明确提及的家族病史或否认；未提及填"未提及"）
- physicalExam：体格检查（仅限对话中医生明确告知的查体/生命体征结果；未进行或未提及填"未提及"）
- auxiliaryExam：辅助检查（仅限患者已做过并在对话中提及的检查化验结果；未提及填"未提及"）
- diagnosis：初步诊断（仅限医生明确给出的初步诊断或临床判断；患者自行猜测的病名绝对不能写入；医生未下诊断填"未提及"）
- plan：{"exams":"医生建议进行的检查项目，未提及填\"未提及\"","medications":"医生建议或开具的药品及用法，未提及填\"未提及\"","advice":"医生给出的生活指导、复诊与警示嘱托，未提及填\"未提及\""}
- treatment：处理与医嘱总述（由 plan 汇总；无则填"未提及"）
- additionalNotes：其他需补充的明确临床信息（无则填"未提及"）

铁律：
1. 严禁脑补未出现的体温/血压/查体数据、化验数值、药物剂量或过敏史；
2. 严禁把患者自己猜的病名写成医生初步诊断；
3. 未提及的文字字段统一填"未提及"，未提及的勾选状态统一填"unknown"。`,
      },
    ], {json: true, max: 1400, temperature: 0, tag: 'medical_record', signal});
    const record = parseMedicalRecord(r.message, state);
    return applyHallucinationGuards(record, log, fallback);
  } catch (e) {
    if (signal?.aborted) throw e;
    return fallback;
  }
}

export function formatEpiSummary(epi) {
  const e = epi || {};
  const box = v => (v === 'yes' ? '☑ 是 ☐ 否' : v === 'no' ? '☐ 是 ☑ 否' : '☐ 是 ☐ 否');
  const head = `发热：${box(e.fever)}；关节痛：${box(e.jointPain)}；有皮疹：${box(e.rash)}。`;
  return e.details && e.details !== '未提及' ? `${head}${e.details}` : head;
}

export function medicalRecordRows(record) {
  if (!record) return [];
  const labels = {
    chiefComplaint: '主诉', presentIllness: '现病史', pastHistory: '既往史', allergies: '过敏史',
    diagnosis: '初步诊断', treatment: '处理与医嘱', additionalNotes: '补充说明',
  };
  return CORE_FIELDS.map(key => ({key, label: labels[key], value: record[key] || '未提及'}));
}
