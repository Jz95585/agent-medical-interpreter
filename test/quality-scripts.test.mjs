import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startServer, post, root} from './helpers.mjs';

test('收藏达到 3 次标记优质，并支持优质池筛选与分发', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ami-quality-'));
  const server = await startServer({FAVORITES_FILE: path.join(dir, 'favorites.json')});
  t.after(() => server.stop());
  const resp = await fetch(server.base + '/api/auto', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({runId: 'quality-script-test', scenario: 'consult', maxRounds: 1, params: {disease: '肾结石', country: '美国', language: '英文'}}),
  });
  const events = (await resp.text()).split('\n\n').filter(Boolean).map(chunk => {
    const line = chunk.split('\n').find(l => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : null;
  }).filter(Boolean);
  const exportId = events.find(e => e.type === 'done')?.exportId;
  assert.ok(exportId);

  for (const expected of [1, 2, 3]) {
    const favorite = await post(server.base, '/api/scripts/favorite', {exportId}).then(r => r.json());
    assert.equal(favorite.favorites, expected);
    assert.equal(favorite.quality, expected >= 3);
  }
  const quality = await fetch(server.base + '/api/scripts?scope=quality').then(r => r.json());
  assert.equal(quality.scripts.length, 1);
  assert.equal(quality.scripts[0].quality, true);
  assert.equal(quality.scripts[0].favorites, 3);
  const drawn = await fetch(server.base + '/api/scripts/draw?scope=quality').then(r => r.json());
  assert.equal(drawn.scope, 'favorite');
  assert.equal(drawn.quality, true);
});

test('前端剧本库可筛选并展示优质标记', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  assert.match(html, /value="quality"/);
  assert.match(js, /优质/);
  assert.match(js, /favorites/);
  assert.ok(js.includes("s.quality ? '🏅 优质剧本' :"), '优质标签后不应重复拼接分隔点');
});
