// 演练结束后抽取问诊信息生成教学门诊病历；未提及的信息不得由模型补写
import {callModel, parseJSON} from './llm.mjs';

const FIELDS = ['chiefComplaint', 'presentIllness', 'pastHistory', 'allergies', 'diagnosis', 'treatment', 'additionalNotes'];
const DISCLAIMER = '教学演练自动生成，不构成真实医疗记录。';

function text(value) {
  const s = String(value ?? '').trim();
  return s || '未提及';
}

export function fallbackMedicalRecord(state) {
  const entries = (state?.log || []).filter(e => e.stage !== 'intake' && e.content);
  const patientText = entries.filter(e => e.role === 'patient').map(e => String(e.content).trim()).filter(Boolean);
  const clauses = patientText.flatMap(value => value.split(/[，。；\n]+/).map(part => part.trim()).filter(Boolean));
  const allergy = clauses.find(part => /过敏|allerg/i.test(part));
  const history = clauses.filter(part => /既往|以前|曾经|病史|手术史|过敏|年前|月前|周前|\bago\b|history|allerg/i.test(part));
  return {
    chiefComplaint: '未提及',
    presentIllness: text(patientText.join('；')),
    pastHistory: text(history.join('；')),
    allergies: text(allergy),
    diagnosis: '未提及',
    treatment: '未提及',
    additionalNotes: '未提及',
    generatedAt: new Date().toISOString(),
    disclaimer: DISCLAIMER,
  };
}

export function parseMedicalRecord(raw) {
  let value = raw;
  try {
    if (typeof raw === 'string') value = parseJSON(raw);
  } catch {
    value = {};
  }
  const record = {};
  for (const key of FIELDS) record[key] = text(value?.[key]).slice(0, 1500);
  record.generatedAt = new Date().toISOString();
  record.disclaimer = DISCLAIMER;
  return record;
}

function normalizeEvidence(value) {
  return String(value || '').toLowerCase().replace(/[\s，。；、,.!?！？:：'"“”‘’()（）\-]/g, '');
}

function groundedInDialogue(value, entries) {
  const transcript = normalizeEvidence(entries.map(e => e.content).join('\n'));
  const clauses = String(value || '').split(/[；\n]+/).map(normalizeEvidence).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => clause.length >= 2 && transcript.includes(clause));
}

export async function generateMedicalRecord(env, state, signal) {
  const fallback = fallbackMedicalRecord(state);
  const log = (state?.log || []).filter(e => e.stage !== 'intake' && e.content);
  if (!log.length || env.DRY_RUN === '1') return fallback;
  const info = state.patientInfo || {};
  try {
    const r = await callModel(env, [
      {role: 'system', content: '你是门诊病历整理助手。只能逐字摘录对话中明确出现的信息，不得改写、补充医学常识或推测。输出严格 JSON。'},
      {role: 'user', content: `患者：${info.name || '未知'}，${info.gender || '未知'}，${info.age || '未知'} 岁。\n问诊对话：${JSON.stringify(log.map(e => ({role: e.role, content: e.content})))}\n\n整理为门诊病历 JSON，字段：chiefComplaint（主诉）、presentIllness（现病史）、pastHistory（既往史）、allergies（过敏史）、diagnosis（医生明确给出的初步诊断）、treatment（医生明确给出的处理与医嘱）、additionalNotes（其他明确信息）。\n规则：每个字段只能摘录对话原文，可用中文分号连接多条原文；没有明确提到的字段填“未提及”；不得把后台设定疾病当作医生诊断；患者自己猜测的疾病不能写成医生诊断；不要编造检查数值、药物剂量或过敏情况。`},
    ], {json: true, max: 1000, temperature: 0, tag: 'medical_record', signal});
    const record = parseMedicalRecord(r.message);
    const patientEntries = log.filter(e => e.role === 'patient');
    const doctorEntries = log.filter(e => e.role === 'doctor');
    for (const key of FIELDS) {
      const entries = ['diagnosis', 'treatment'].includes(key)
        ? doctorEntries
        : key === 'additionalNotes' ? log : patientEntries;
      if (record[key] !== '未提及' && !groundedInDialogue(record[key], entries)) record[key] = fallback[key];
    }
    return record;
  } catch (e) {
    if (signal?.aborted) throw e;
    return fallback;
  }
}

export function medicalRecordRows(record) {
  if (!record) return [];
  const labels = {
    chiefComplaint: '主诉', presentIllness: '现病史', pastHistory: '既往史', allergies: '过敏史',
    diagnosis: '初步诊断', treatment: '处理与医嘱', additionalNotes: '补充说明',
  };
  return FIELDS.map(key => ({key, label: labels[key], value: record[key] || '未提及'}));
}
