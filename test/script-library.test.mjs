import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {startServer, post, root} from './helpers.mjs';
import {listScripts, getScript, drawScript} from '../src/script-library.mjs';
import {searchScriptNotes, scriptNotesStats} from '../src/script-notes-kb.mjs';

// A 类标准剧本库：仅保留正样本，标题无「正样本/附讲解」字样，正文无显性讲解文本
test('标准剧本库数据完整性：仅保留9份纯净正样本，无负样本与显性讲解杂讯', () => {
  const all = listScripts({scope: 'standard'});
  assert.equal(all.length, 9, '剧本研练模式仅保留 9 份标准正样本');
  assert.equal(all.filter(s => s.kind === 'negative').length, 0, '不得包含任何负样本');
  assert.equal(listScripts({scope: 'standard', kind: 'negative'}).length, 0, '显式筛选 negative 应返回空');
  assert.ok(all.every(s => s.actCount > 0 && s.lineCount > 0), '每份剧本应有幕与台词');
  for (const s of all) {
    assert.doesNotMatch(s.title, /正样本|负样本|附讲解/, `标题不应包含正/负样本或附讲解字样: ${s.title}`);
    const full = getScript(s.id);
    const joined = full.acts.flatMap(a => a.lines.map(l => l.text || '')).join('\n');
    assert.ok(!joined.includes('案例运用提示'), `${s.title} 正文不应保留显性“案例运用提示”`);
    assert.ok(!joined.includes('任务分工表'), `${s.title} 正文不应保留“任务分工表”`);
    assert.ok(!joined.includes('剧本撰写反思总结'), `${s.title} 正文不应保留“剧本撰写反思总结”`);
    assert.ok(!joined.includes('此处删除了负样本'), `${s.title} 正文不应保留显性教学原则批注`);
  }
  // 详情
  const ks = getScript('泌尿外科-肾结石::positive');
  assert.equal(ks.scope, 'standard');
  assert.equal(ks.title, '肾结石');
  assert.ok(ks.acts.length >= 4);
  assert.ok(ks.acts[0].lines.some(l => l.role === 'interpreter'), '应含译员台词行');
  // 404（含原负样本 ID）
  assert.throws(() => getScript('泌尿外科-肾结石::negative'), /剧本不存在/);
  assert.throws(() => getScript('不存在::positive'), /剧本不存在/);
});

test('剥离的显性讲解已沉淀至后台知识库（script-notes-kb），支持精准检索与 API 调用', async t => {
  const st = scriptNotesStats();
  assert.ok(st.total >= 20, `后台讲解知识库应包含 >=20 条结构化条目，实际 ${st.total}`);

  const personHits = searchScriptNotes('医疗口译为什么要使用第一人称？');
  assert.ok(personHits.some(h => h.title.includes('医疗口译的人称')), '应命中“医疗口译的人称”教学要点');

  const touchHits = searchScriptNotes('口译员可以和患者家属有肢体接触吗？');
  assert.ok(touchHits.some(h => h.title.includes('肢体接触')), '应命中“肢体接触与角色边界原则”');

  const wishHits = searchScriptNotes('结束问诊怎么恰当祝福晚期患者？');
  assert.ok(wishHits.some(h => h.title.includes('祝福患者')), '应命中“祝福患者”教学要点');

  const s = await startServer();
  t.after(() => s.stop());
  const r = await fetch(s.base + '/api/kb/script-notes?q=' + encodeURIComponent('医疗口译的人称'));
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.ok(d.count >= 1 && d.items[0].title.includes('人称'));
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
  assert.equal(listData.scripts.length, 9);
  assert.ok(listData.scripts.every(x => x.scope === 'standard' && x.kind === 'positive'));

  // 详情 API
  const detail = await fetch(s.base + '/api/scripts/' + encodeURIComponent('泌尿外科-肾结石::positive'));
  const detailData = await detail.json();
  assert.equal(detailData.scope, 'standard');
  assert.equal(detailData.title, '肾结石');
  assert.ok(detailData.acts.length >= 4);

  // 分发抽取：标准范围内返回合法正样本剧本
  const drawn = await fetch(s.base + '/api/scripts/draw?scope=standard');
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

test('前端剧本研练视图移除负样本筛选框与正样本标签，重放不跳滚', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  assert.ok(!html.includes('id="libKind"'), '前端应移除正负样本下拉框');
  assert.ok(!html.includes('负样本（对照）'), '前端不应展示负样本选项');
  const m = /function renderReplay[\s\S]*?\n\}/.exec(appJs);
  assert.ok(m, '应存在 renderReplay 函数');
  assert.ok(!m[0].includes('scrollIntoView'), 'renderReplay 不应调用 scrollIntoView 导致页面跳动');
  assert.ok(m[0].includes('preventScroll: true'), '输入框聚焦应传入 preventScroll: true 避免页面跳动');
});
