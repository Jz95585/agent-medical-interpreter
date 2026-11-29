import test from 'node:test';
import assert from 'node:assert/strict';
import {missingPlaceholders, missingRequiredPlaceholders, applyCustomPrompt} from '../src/agents.mjs';

const state = {
  settings: {scenario: 'consult', doctorLanguage: '中文'},
  doctor: {specialization: '心血管内科'},
  patientInfo: {
    name: 'Emily Clark', country: '美国', language: '英文', personality: '焦虑',
    health_literacy: '一般', religion: '无特定信仰', dietary: '无特殊要求', taboos: '无特殊禁忌',
    disease_info: {disease_type: '肾结石', symptoms: ['腰痛', '血尿'], medical_history: '两年前发作'},
  },
};

test('占位符被替换为真实参数', () => {
  const {text} = applyCustomPrompt('你是一名【科室】医生，患者叫【患者姓名】，说【患者语言】。', state);
  assert.ok(text.includes('心血管内科'));
  assert.ok(text.includes('Emily Clark'));
  assert.ok(text.includes('英文'));
});

test('缺少的占位符能被识别并提示', () => {
  const def = '你是一名【科室】医生，患者叫【患者姓名】，说【患者语言】。';
  const custom = '你是一名【科室】医生。'; // 丢了患者姓名与语言
  const missing = missingPlaceholders(custom, def);
  assert.deepEqual(missing.sort(), ['【患者姓名】', '【患者语言】'].sort());
});

test('完整占位符时不提示', () => {
  const def = '你是一名【科室】医生，患者叫【患者姓名】。';
  assert.deepEqual(missingPlaceholders(def, def), []);
});

test('未知占位符原样保留并记录', () => {
  const {text, unknown} = applyCustomPrompt('使用【未知占位符】与【科室】。', state);
  assert.ok(text.includes('【未知占位符】'));
  assert.ok(text.includes('心血管内科'));
  assert.deepEqual(unknown, ['【未知占位符】']);
});

test('医生语言未在默认模板中时不强制，但患者姓名/语言缺失会提示', () => {
  assert.deepEqual(missingRequiredPlaceholders('你是一名【科室】医生。', 'doctorSystem'), []);
  const missing = missingRequiredPlaceholders('你是一名【科室】医生。', 'patientSystem');
  assert.ok(missing.includes('【患者姓名】'));
  assert.ok(missing.includes('【患者语言】'));
});
