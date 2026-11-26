import test from 'node:test';
import assert from 'node:assert/strict';
import {patientDob, intakeScenarioNote, diagnosisCriteriaNote} from '../src/agents.mjs';
import {buildScriptDocx} from '../src/docx.mjs';
import {getScenario} from '../src/scenarios.mjs';

// P1：出生日期由设定年龄派生——年份一致、同参稳定、跨患者不同
test('patientDob 与设定年龄绑定且稳定', () => {
  const year = new Date().getFullYear();
  const a = patientDob(43, 'Olivia Martin43');
  const b = patientDob(43, 'Olivia Martin43');
  const c = patientDob(49, 'Sarah Jones49');
  assert.equal(a, b, '同一患者两次派生应一致');
  assert.notEqual(a, c, '不同患者生日应不同');
  assert.equal(Number(a.slice(0, 4)), year - 43, '出生年 = 当前年 - 设定年龄');
  assert.equal(Number(c.slice(0, 4)), year - 49, '49 岁患者出生年对应 49 岁');
  assert.match(a, /^\d{4}-\d{2}-\d{2}$/);
});

// P2：诊前接入场景关联——复诊不得说成初诊
test('intakeScenarioNote 按场景区分初诊/复诊/专项', () => {
  const fu = intakeScenarioNote(getScenario('followup'));
  assert.ok(fu.includes('复诊'), '复诊场景应体现复诊语境');
  assert.ok(fu.includes('严禁说"第一次来"'), '应显式禁止初诊表述');
  const co = intakeScenarioNote(getScenario('consult'));
  assert.ok(co.includes('初次就诊'), 'consult 按初诊迎接');
  assert.ok(intakeScenarioNote(getScenario('checkup')).includes('检查'), 'checkup 应关联检查场景');
  assert.ok(intakeScenarioNote(getScenario('pretravel')).includes('离境'), 'pretravel 应关联行前场景');
});

// P3：诊断门槛判定标准按场景取自 managerConditions
test('diagnosisCriteriaNote 场景化判定标准', () => {
  const checkup = diagnosisCriteriaNote(getScenario('checkup'));
  assert.ok(checkup.includes('检查目的、准备注意事项与流程已解释清楚'), 'checkup 用自身完成标准');
  assert.ok(checkup.includes('不得因"未给出诊断"而判定未完成'), '非诊疗场景显式豁免诊断要求');
  const consult = diagnosisCriteriaNote(getScenario('consult'));
  assert.ok(consult.includes('诊断'), 'consult 标准包含诊断要求');
});

// P5：docx 导出包含修改意见/润色建议与出生日期
test('docx 导出带修改意见、润色建议与出生日期', () => {
  const record = {
    settings: {scenario: 'consult', mode: 'auto', interpreterType: 'professional', doctorLanguage: '中文', params: {disease: '肾结石'}},
    patientInfo: {
      name: 'Test Patient', gender: '女', age: 40, country: '美国', language: '英文',
      personality: '平和', health_literacy: '一般', religion: '无特定信仰', dietary: '无特殊要求',
      taboos: '无特殊禁忌', dob: '1986-03-05',
      disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '无特殊病史'},
    },
    doctor: {name: '张医生', roleLabel: '医生', specialization: '泌尿外科'},
    interpreter: {name: '王译员'},
    log: [
      {role: 'doctor', content: '您好，请问哪里不舒服？'},
      {role: 'interpreter', dir: 'to_patient', content: 'Hello, what brings you in today?'},
    ],
    scores: [{percent: 80, comment: '总体准确', key_point: '保持第一人称', revision: '漏译了"哪里"', polish: 'Hello, where do you feel uncomfortable?'}],
    report: {perDim: []},
    rounds: 1,
    teaching: {},
  };
  const buf = buildScriptDocx(record);
  assert.ok(buf.includes(Buffer.from('修改意见', 'utf8')), 'docx 应包含修改意见');
  assert.ok(buf.includes(Buffer.from('润色建议', 'utf8')), 'docx 应包含润色建议');
  assert.ok(buf.includes(Buffer.from('1986-03-05', 'utf8')), '患者小传应包含出生日期');
  assert.ok(buf.includes(Buffer.from('漏译了', 'utf8')), '修改意见内容应落盘');
});
