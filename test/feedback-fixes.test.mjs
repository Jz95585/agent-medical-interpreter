import test from 'node:test';
import assert from 'node:assert/strict';
import {patientDob, intakeScenarioNote, diagnosisCriteriaNote, patientSystem, doctorSystem, needsOperationalCheck, verifyOperationalAdvice, SAFE_REDLINES} from '../src/agents.mjs';
import {religionProfilePrompt, dietProfilePrompt, tabooProfilePrompt} from '../src/personas.mjs';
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

// 条件特征触发纪律：信息披露类设定休眠到触发时机，行为方式类正常注入
test('条件特征分主动/休眠两型注入', () => {
  const jw = religionProfilePrompt('耶和华见证人');
  assert.ok(jw.includes('条件触发') && jw.includes('输血'), '耶和华见证人应休眠，输血话题触发');
  const ramadan = dietProfilePrompt('间歇性断食') || religionProfilePrompt('伊斯兰教（斋月期间）');
  assert.ok(ramadan.includes('条件触发'), '斋月禁食应休眠');
  const activeTaboo = tabooProfilePrompt('疼痛表达外放');
  assert.ok(activeTaboo.includes('强烈的语言') && !activeTaboo.includes('条件触发'), '行为方式类禁忌不休眠');
  const mixed = tabooProfilePrompt('疼痛表达克制,重视隐私');
  assert.ok(mixed.includes('条件触发') && mixed.includes('不愿当着家人说病史'), '混合禁忌应分组注入');
});

// patientSystem 通用纪律覆盖既往症自由文本（f1 幽闭恐惧症案例）
test('patientSystem 注入条件特征触发纪律', () => {
  const state = {
    settings: {scenario: 'followup', mode: 'drill'},
    patientInfo: {
      name: 'Emily', country: '英国', language: '英文', personality: '平和',
      religion: '无特定信仰', dietary: '无特殊要求', taboos: '无特殊禁忌', health_literacy: '一般',
      disease_info: {symptoms: ['腰痛'], medical_history: '幽闭恐惧症'},
    },
  };
  const sys = patientSystem(state);
  assert.ok(sys.includes('条件特征触发纪律'), '应注入触发纪律');
  assert.ok(sys.includes('磁共振'), '纪律应含幽闭恐惧/MRI 示例');
  assert.ok(sys.includes('严禁在相关话题尚未出现时'), '应明确禁止无铺垫植入');
});

// RAG 强制校验：医生检查/操作建议的循证纪律 + 触发词 + 校验放行
test('检查操作建议循证纪律与强制校验', t => {
  // doctorSystem 硬性规则
  const state = {
    settings: {scenario: 'checkup', doctorLanguage: '中文', params: {}},
    doctor: {name: '张医生', specialization: '骨科', roleLabel: '医生'},
    patientInfo: {language: '英文'},
  };
  const sys = doctorSystem(state);
  assert.ok(sys.includes('检查与操作建议的循证纪律'), '应包含循证纪律');
  assert.ok(sys.includes('严禁凭常识编造具体操作细节'), '应禁止臆造设备级细节');
  assert.ok(sys.includes('以检查科室工作人员的现场指导为准'), '无据时应转介现场指导');
  assert.ok(sys.includes('医疗安全红线'), '应包含安全红线预防行');

  // 触发词判定：扩展覆盖用药/放射/孕妇/手术等安全敏感话轮
  assert.equal(needsOperationalCheck('建议做一个磁共振检查看看神经受压情况'), true);
  assert.equal(needsOperationalCheck('检查前需要空腹八小时'), true);
  assert.equal(needsOperationalCheck('这个药每天吃两次，不能自己加量'), true, '用药安全话轮应触发校验');
  assert.equal(needsOperationalCheck('做个X光之前先确认一下有没有怀孕'), true);
  assert.equal(needsOperationalCheck('您好，请问哪里不舒服？'), false);

  // 静态红线清单：普适临床安全常识
  assert.ok(SAFE_REDLINES.length >= 6, '红线清单至少 6 条');
  assert.ok(SAFE_REDLINES.some(r => r.includes('自行停药')), '应含自行停药红线');
  assert.ok(SAFE_REDLINES.some(r => r.includes('金属')), '应含 MRI 金属红线');

  // 校验服务：干跑返回 ok=true 放行原文
  const refs = [{title: '腰椎间盘突出症', topic: '肌肉骨骼', subTopic: '颈背痛', content: '诊断依靠CT或MRI'}];
  return verifyOperationalAdvice({DRY_RUN: '1'}, '检查时可以戴耳机听音乐', refs).then(res => {
    assert.equal(res.ok, true, '干跑校验放行');
  });
});
