import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {startServer, post, root} from './helpers.mjs';

const RUBRIC_FILE = path.join(root, 'data', 'rubric.json');
let backup = null;

function cleanup() {
  // 测试后恢复测试前的完整量规与锁定状态，避免污染后续测试
  if (backup) {
    fs.writeFileSync(RUBRIC_FILE, backup);
    backup = null;
  }
}

test('量规锁定后保存与恢复默认返回 403，解锁后恢复', async t => {
  backup = fs.existsSync(RUBRIC_FILE) ? fs.readFileSync(RUBRIC_FILE, 'utf8') : null;
  const s = await startServer({RUBRIC_PUBLIC: '1'});
  t.after(() => { s.stop(); cleanup(); });

  const lock = await post(s.base, '/api/rubric/lock', {locked: true});
  assert.equal(lock.status, 200);
  const lockData = await lock.json();
  assert.equal(lockData.locked, true);

  const save = await post(s.base, '/api/rubric/save', {persona: 'professional', dims: []});
  assert.equal(save.status, 403);

  const reset = await post(s.base, '/api/rubric/reset', {});
  assert.equal(reset.status, 403);

  const unlock = await post(s.base, '/api/rubric/lock', {locked: false});
  assert.equal(unlock.status, 200);
  const unlockData = await unlock.json();
  assert.equal(unlockData.locked, false);

  // 恢复默认量规，避免把测试维度写进真实存档影响其他用例
  const resetDefault = await post(s.base, '/api/rubric/reset', {});
  assert.equal(resetDefault.status, 200);
});

test('重跑评分：同一剧本按当前量规重新计算', async t => {
  const s = await startServer();
  t.after(s.stop);

  const start = await post(s.base, '/api/drill/start', {
    scenario: 'consult', interpreterType: 'professional', scoringMode: 'ai', maxRounds: 1,
    params: {disease: '肾结石', country: '美国', language: '英文', department: '泌尿外科', doctorLanguage: '中文'},
  });
  assert.equal(start.status, 200);
  const session = await start.json();

  const step1 = await post(s.base, '/api/drill/step', {sessionId: session.sessionId, translation: 'Hello, I am the interpreter.'});
  assert.equal(step1.status, 200);
  // 诊前接入后需要主动结束才能拿到 exportId
  const finish = await post(s.base, '/api/drill/finish', {sessionId: session.sessionId});
  assert.equal(finish.status, 200);
  const done = await finish.json();
  assert.ok(done.exportId);

  const rescore = await post(s.base, '/api/rescore', {exportId: done.exportId});
  assert.equal(rescore.status, 200);
  const data = await rescore.json();
  assert.ok(data.report);
  assert.ok(data.scores.length >= 1);
  assert.ok(data.pairs.length >= 1);

  // 原存档的 scores 不应被重跑改写：再次导出应仍可用
  const again = await post(s.base, '/api/rescore', {exportId: done.exportId});
  assert.equal(again.status, 200);
});

test('量规读取不返回内部 __locked 字段', async t => {
  const s = await startServer({RUBRIC_PUBLIC: '1'});
  t.after(s.stop);
  const resp = await fetch(s.base + '/api/rubric');
  assert.equal(resp.status, 200);
  const store = await resp.json();
  assert.equal(store.__locked, undefined);
  assert.equal(typeof store.locked, 'boolean');
});
