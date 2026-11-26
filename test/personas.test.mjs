import test from 'node:test';
import assert from 'node:assert/strict';
import {startServer} from './helpers.mjs';
import {doctorSystem, patientSystem} from '../src/agents.mjs';
import {SP_PRESETS, PATIENT_PERSONALITY_PROFILES} from '../src/personas.mjs';
import {PERSONALITIES} from '../src/pools.mjs';

// 医生风格注入：D-B 行为表现 + 附加标签进入医生系统提示词
test('doctorSystem 注入医生风格与附加标签', () => {
  const state = {
    settings: {scenario: 'consult', doctorLanguage: '中文', params: {doctorStyle: 'D-B 耐心解释型', tagTime: '紧张', tagTone: '亲和'}},
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    patientInfo: {language: '英文'},
  };
  const sys = doctorSystem(state);
  assert.ok(sys.includes('D-B 耐心解释型'), '应包含风格标签');
  assert.ok(sys.includes('语气亲和'), '应包含语气标签行为');
  assert.ok(sys.includes('压缩解释、催促回答'), '应包含时间压力行为');

  const plain = doctorSystem({...state, settings: {...state.settings, params: {}}});
  assert.ok(!plain.includes('沟通风格是【'), '未指定风格时不注入');
});

// 患者画像注入：性格行为/宗教/饮食/禁忌/陪同者进入患者系统提示词
test('patientSystem 注入患者画像档案', () => {
  const state = {
    settings: {scenario: 'consult', mode: 'drill'},
    patientInfo: {
      name: 'James Miller', country: '美国', language: '英文',
      personality: '焦虑多问', religion: '伊斯兰教（斋月期间）', dietary: '服用保健品或草药',
      taboos: '重视隐私,疼痛表达克制', health_literacy: '一般',
      disease_info: {symptoms: ['头晕'], medical_history: '高血压'},
      companion: '儿子 Thomas 陪同，补充服药情况',
    },
  };
  const sys = patientSystem(state);
  assert.ok(sys.includes('性格行为设定：【焦虑多问】'), '应注入性格行为');
  assert.ok(sys.includes('白天禁食'), '应注入宗教行为（斋月）');
  assert.ok(sys.includes('圣约翰草'), '应注入饮食行为（保健品）');
  assert.ok(sys.includes('不愿当着家人说病史'), '应注入禁忌行为（隐私）');
  assert.ok(sys.includes('陪同情况：儿子 Thomas'), '应注入陪同者');
});

// SP 预设库：数量、字段完整性、陪同者、语言映射
test('SP 预设库完整性与配置下发', async t => {
  assert.equal(SP_PRESETS.length, 26, 'SP-01~26 共 26 个预设');
  for (const p of SP_PRESETS) {
    for (const k of ['id', 'label', 'name', 'age', 'gender', 'country', 'language', 'disease', 'department', 'symptoms', 'history', 'personality', 'healthLiteracy', 'religion', 'diet', 'companion']) {
      assert.ok(k in p, `${p.id} 缺少字段 ${k}`);
    }
    assert.ok(PERSONALITIES.includes(p.personality), `${p.id} 的性格 ${p.personality} 应在下拉列表内`);
    assert.ok(PATIENT_PERSONALITY_PROFILES[p.personality], `${p.id} 的性格应有画像档案`);
  }
  assert.ok(SP_PRESETS.slice(20).every(p => p.companion), 'SP-21~26 应含陪同者');
  assert.equal(SP_PRESETS[0].language, '英文');

  // /api/config 下发：presets 含 SP + doctorStyles/doctorTags
  const s = await startServer();
  t.after(() => s.stop());
  const cfg = await (await fetch(s.base + '/api/config')).json();
  assert.equal(cfg.paramOptions.presets.length, 26 + 8, '预设应为 SP26 + 情境 8');
  assert.equal(cfg.paramOptions.doctorStyles.length, 8);
  assert.equal(cfg.paramOptions.doctorTags.length, 4);
  assert.ok(cfg.paramOptions.personalities.includes('焦虑多问'), '性格下拉应含新画像');
});
