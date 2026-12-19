import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startServer} from './helpers.mjs';
import {searchImages, listImages, imageKbStats} from '../src/image-kb.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('多模态医学配图知识库完整性：每张图文件存在、语义字段与出版溯源齐全', () => {
  const stats = imageKbStats();
  assert.ok(stats.total >= 380, '扩充后应包含 380+ 张结构化医学配图，实际：' + stats.total);
  const all = listImages();
  for (const img of all) {
    assert.ok(img.id && img.title && img.enTitle, `基础标题完整: ${img.id}`);
    assert.ok(img.visualDescription.length >= 15, `视觉描述非空: ${img.id}`);
    assert.ok(img.patientExplainZh.length >= 10 && img.patientExplainEn.length >= 10, `医患双语通俗解说非空: ${img.id}`);
    assert.ok(Array.isArray(img.keywords) && img.keywords.length >= 5, `语义关键词充足: ${img.id}`);
    assert.ok(img.metadata?.title && img.metadata?.publisher === '人民卫生出版社' && img.metadata?.pageStart >= 1, `文献溯源完整: ${img.id}`);
    const absFile = path.join(ROOT, 'public', img.imageUrl.replace(/^\//, ''));
    assert.ok(fs.existsSync(absFile), `图片文件应真实存在: ${absFile}`);
    assert.ok(fs.statSync(absFile).size > 2000, `图片文件不应为空或损坏: ${absFile}`);
  }
});

test('医学配图语义检索：高频临床场景精准召回、去重冷却生效、日常寒暄零误触发', () => {
  const cases = [
    ['医生怀疑我有肾结石，建议做肾与输尿管造影或CT检查', '泌尿'],
    ['我们需要做心电图检查，听诊一下心脏杂音', '心'],
    ['患者膝关节疼痛，先看看膝关节解剖结构和韧带位置', '膝关节'],
    ['怀疑甲状腺问题，先解释一下颈部甲状腺的位置', '甲状腺'],
    ['食管有异物感，医生结合消化系统解剖图给患者解释', '食管'],
    ['患者眼睛视网膜或青光眼问题，用眼科图给患者讲解', '眼'],
    ['皮肤三层解剖结构与皮疹湿疹说明', '皮肤'],
    ['孕产妇子宫卵巢盆腔结构或分娩过程讲解', '子宫'],
    ['口腔恒牙乳牙排列与牙齿结构说明', '牙'],
    ['中医任脉督脉经络循行与穴位位置图', '脉'],
  ];
  for (const [q, expectedHint] of cases) {
    const hits = searchImages(q, {limit: 3});
    assert.ok(hits.length >= 1, `应为临床句召回配图：${q}`);
    assert.ok(
      hits.some(h => h.title.includes(expectedHint) || h.bucket.includes(expectedHint) || h.keywords.some(k => k.includes(expectedHint))),
      `召回图应匹配「${expectedHint}」，实际：${hits.map(h => h.title).join(' / ')}`,
    );
  }

  // excludeIds 冷却去重
  const first = searchImages('需要做心电图检查', {limit: 2});
  assert.ok(first.length >= 1);
  const second = searchImages('需要做心电图检查', {limit: 2, excludeIds: [first[0].id]});
  assert.ok(!second.some(x => x.id === first[0].id), '已排除的图片不得重复召回');

  // 日常寒暄零误触发
  const casual = searchImages('您好，请问今天怎么挂号，谢谢医生，我先坐一下', {dept: '心血管内科', limit: 3});
  assert.equal(casual.length, 0, '日常寒暄不应误唤起医学配图，实际：' + JSON.stringify(casual.map(c => c.title)));
});

test('GET /api/kb/images 与 /kb-images/*.jpg 静态托管端到端验证', async t => {
  const s = await startServer();
  t.after(() => s.stop());

  const r1 = await fetch(s.base + '/api/kb/images?q=' + encodeURIComponent('肾与输尿管造影'));
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.ok(d1.count >= 1);
  const firstImg = d1.items[0];
  assert.ok(firstImg.imageUrl.startsWith('/kb-images/'));

  const rImg = await fetch(s.base + firstImg.imageUrl);
  assert.equal(rImg.status, 200);
  assert.equal(rImg.headers.get('content-type'), 'image/jpeg');
  const buf = Buffer.from(await rImg.arrayBuffer());
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8);
});
