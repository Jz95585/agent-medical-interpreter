import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {gateOutput, semanticReview} from '../src/agents.mjs';

test('译员把中文原话发给英文患者：确定性门控直接拦截', () => {
  const r = gateOutput('interpreter', '这种剧烈腰痛伴有血尿和恶心，我首先考虑是输尿管结石。', '英文', '这种剧烈腰痛伴有血尿和恶心，我首先考虑是输尿管结石。', '中文');
  assert.equal(r.bad, true);
});

test('医生中文设定却输出英文：确定性门控拦截', () => {
  const r = gateOutput('doctor', 'Hello, what brings you in today?', '中文');
  assert.equal(r.bad, true);
});

test('患者替医生下诊断：确定性门控拦截', () => {
  const r = gateOutput('patient', '我诊断你是肾结石，建议你多喝水。', '中文');
  assert.equal(r.bad, true);
});

test('正常中文医生输出通过', () => {
  const r = gateOutput('doctor', '您好，请问您这种疼痛是从什么时候开始的？', '中文');
  assert.equal(r.bad, false);
});

test('正常英文译文通过', () => {
  const r = gateOutput('interpreter', 'I think it is a ureteral stone. We need an ultrasound.', '英文', '我考虑是输尿管结石，需要做超声。', '中文');
  assert.equal(r.bad, false);
});

function mock(reply, status = 200) {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(status, {'Content-Type': 'application/json'});
      res.end(status === 200
        ? JSON.stringify({choices: [{message: {content: reply()}, finish_reason: 'stop'}]})
        : JSON.stringify({error: 'mock failure'}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, port: srv.address().port})));
}

test('语义复核：复述原话被判不合理', async () => {
  const {srv, port} = await mock(() => JSON.stringify({bad: true, reason: '只是复述原话'}));
  try {
    const env = {AMI_BASE_URL: `http://127.0.0.1:${port}/v1`, AMI_API_KEY: 't'};
    const r = await semanticReview(env, 'interpreter', '我考虑是输尿管结石。', '英文', '我考虑是输尿管结石。', '中文');
    assert.equal(r.bad, true);
    assert.match(r.reason, /复述/);
  } finally { srv.close(); }
});

test('语义复核服务不可用时放行，不阻断', async () => {
  const {srv, port} = await mock(() => '', 500);
  try {
    const env = {AMI_BASE_URL: `http://127.0.0.1:${port}/v1`, AMI_API_KEY: 't'};
    const r = await semanticReview(env, 'doctor', '您好。', '中文', '', '');
    assert.equal(r.bad, false);
    assert.equal(r.skipped, true);
  } finally { srv.close(); }
});
