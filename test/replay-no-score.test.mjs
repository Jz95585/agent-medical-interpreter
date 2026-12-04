import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startServer, post} from './helpers.mjs';

function mockModel() {
  const state = {calls: 0};
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.calls += 1;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: '{}'}, finish_reason: 'stop'}]}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, state, port: srv.address().port})));
}

test('标准剧本重放不调用评分模型，仅返回对照标记', async t => {
  const mock = await mockModel();
  const s = await startServer({DRY_RUN: '0', AMI_API_KEY: 'test', AMI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`});
  t.after(() => { s.stop(); mock.srv.close(); });

  const resp = await post(s.base, '/api/score-line', {
    original: '您好，我是张医生。', translation: 'Hello, I am Dr. Zhang.',
    scope: 'standard', scenario: 'consult', interpreterType: 'professional',
  });
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.score, null);
  assert.equal(data.skipped, 'standard_script');
  assert.equal(mock.state.calls, 0, '标准剧本不应调用评分模型');
});

test('用户收藏剧本仍保留评分', async t => {
  const s = await startServer();
  t.after(s.stop);
  const resp = await post(s.base, '/api/score-line', {
    original: '您好，我是张医生。', translation: 'Hello, I am Dr. Zhang.',
    scope: 'favorite', scenario: 'consult', interpreterType: 'professional',
  });
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.ok(data.score, '收藏剧本应返回评分');
  assert.ok(data.score.percent >= 0);
});
