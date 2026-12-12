import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {classifyLesson, recordLessons, lessonsPromptBlock} from '../src/lessons.mjs';
import {interpreterSystem} from '../src/agents.mjs';

function tmpFile() {
  return path.join(os.tmpdir(), `lessons_test_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
}

// 归因归类：具体优先于笼统
test('classifyLesson 关键词归类', () => {
  assert.equal(classifyLesson('译员代替医生回答了用药问题', ''), 'overreach');
  assert.equal(classifyLesson('', '译文添加了原话没有的建议'), 'addition');
  assert.equal(classifyLesson('漏译了药物剂量', ''), 'omission');
  assert.equal(classifyLesson('术语未作通俗化处理', ''), 'terminology');
  assert.equal(classifyLesson('出现第三人称转述 the doctor says', ''), 'person');
  assert.equal(classifyLesson('语气生硬，未传递安抚', ''), 'tone');
  assert.equal(classifyLesson('输出语言混杂，部分未翻译', ''), 'direction');
  assert.equal(classifyLesson('话轮过长且重复', ''), 'length');
  assert.equal(classifyLesson('xyz 无关内容', ''), 'generic');
});

// 记录→阈值→注入 闭环；高频优先、开关生效
test('recordLessons 与 lessonsPromptBlock 闭环', t => {
  const file = tmpFile();
  t.after(() => fs.rmSync(file, {force: true}));
  const env = {LESSONS_LEARN: '1', AMI_LESSONS_FILE: file};
  const state = {
    scores: [
      {percent: 65, comment: '漏译了药物剂量', revision: ''},
      {percent: 88, comment: '准确', revision: ''},              // 高分不计
      {percent: 55, comment: '', revision: '译文添加了原话没有的建议'}, // 无 comment 也可归因
    ],
  };
  assert.equal(recordLessons(env, state).recorded, 2, '两个低分句入库');

  // 阈值去噪：同类问题出现 1 次即注入（MIN_COUNT=1）
  const firstBlock = lessonsPromptBlock(env);
  assert.ok(firstBlock.includes('历史扣分教训'), '单次低分即应注入教训块');
  assert.ok(firstBlock.includes('不增译的前提下确保'), '漏译类应带平衡语');

  // 第二场再犯同类 → count=2 → 仍注入
  recordLessons(env, {scores: [{percent: 60, comment: '又漏译了剂量信息', revision: ''}]});
  const block = lessonsPromptBlock(env);
  assert.ok(block.includes('历史扣分教训'), '达到阈值后应注入教训块');
  assert.ok(block.includes('不增译的前提下确保'), '漏译类应带平衡语');
  assert.ok(!block.includes('角色边界'), '未达到阈值的类别不应注入');

  // 开关关闭
  assert.equal(lessonsPromptBlock({LESSONS_LEARN: '0', AMI_LESSONS_FILE: file}), '');
  assert.equal(recordLessons({LESSONS_LEARN: '0', AMI_LESSONS_FILE: file}, state).recorded, 0);
});

// 注入点：interpreterSystem 消费 state.lessonsBlock
test('interpreterSystem 注入历史教训块', () => {
  const baseState = {
    settings: {scenario: 'consult', interpreterType: 'professional', params: {}},
    interpreter: {name: '王译员'},
    patientInfo: {language: '英文'},
  };
  const plain = interpreterSystem(baseState);
  assert.ok(!plain.includes('历史扣分教训'), '无教训时不注入');
  const sys = interpreterSystem({...baseState, lessonsBlock: '\n历史扣分教训（测试）：\n· 逐句核对信息点。'});
  assert.ok(sys.includes('历史扣分教训（测试）'), '译员系统提示词应携带教训块');
});
