import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {startServer, post, root} from './helpers.mjs';
import {listScripts, getScript, drawScript} from '../src/script-library.mjs';

// A 类标准剧本库：转换产出完整性
test('标准剧本库数据完整性', () => {
  const all = listScripts({scope: 'standard'});
  assert.equal(all.length, 18, '18 份正负样本全部入库');
  const positives = all.filter(s => s.kind === 'positive');
  const negatives = all.filter(s => s.kind === 'negative');
  assert.equal(positives.length, 9, '正样本 9 份');
  assert.equal(negatives.length, 9, '负样本 9 份');
  assert.ok(all.every(s => s.actCount > 0 && s.lineCount > 0), '每份剧本应有幕与台词');
  // 详情
  const ks = getScript('泌尿外科-肾结石::positive');
  assert.equal(ks.scope, 'standard');
  assert.ok(ks.acts.length >= 4);
  assert.ok(ks.acts[0].lines.some(l => l.role === 'interpreter'), '应含译员台词行');
  // 404
  assert.throws(() => getScript('不存在::positive'), /剧本不存在/);
});

// B 类收藏池：收藏→计数→列表→分发加权
test('收藏入库与分发抽取闭环', async t => {
  const s = await startServer();
  t.after(() => s.stop());
  // 无存档时收藏应 404
  const bad = await post(s.base, '/api/scripts/favorite', {exportId: 'nonexistent'});
  assert.equal(bad.status, 404);

  // 列表 API
  const listResp = await fetch(s.base + '/api/scripts?scope=standard');
  const listData = await listResp.json();
  assert.equal(listData.scripts.length, 18);
  assert.ok(listData.scripts.every(x => x.scope === 'standard'));

  // 详情 API
  const detail = await fetch(s.base + '/api/scripts/' + encodeURIComponent('泌尿外科-肾结石::positive'));
  const detailData = await detail.json();
  assert.equal(detailData.scope, 'standard');
  assert.ok(detailData.acts.length >= 4);

  // 分发抽取：标准范围内返回合法剧本
  const drawn = await fetch(s.base + '/api/scripts/draw?scope=standard&kind=positive');
  const drawnData = await drawn.json();
  assert.equal(drawn.status, 200);
  assert.equal(drawnData.kind, 'positive');
  assert.equal(drawnData.scope, 'standard');

  // 逐句评分 API（干跑）
  const score = await post(s.base, '/api/score-line', {
    original: '您好，请问您叫什么名字？',
    translation: 'Hello, may I have your name please?',
  });
  const scoreData = await score.json();
  assert.equal(score.status, 200);
  assert.ok(scoreData.score.percent >= 0 && scoreData.score.percent <= 100);
});

test('剧本研练重放练习：点击下一句不调用 scrollIntoView，输入框聚焦使用 preventScroll', () => {
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const m = /function renderReplay[\s\S]*?\n\}/.exec(appJs);
  assert.ok(m, '应存在 renderReplay 函数');
  assert.ok(!m[0].includes('scrollIntoView'), 'renderReplay 不应调用 scrollIntoView 导致页面跳动');
  assert.ok(m[0].includes('preventScroll: true'), '输入框聚焦应传入 preventScroll: true 避免页面跳动');
});
