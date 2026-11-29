import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {medicalAssertionCandidate, verifyInterpreterBoundary, interpreterTurn} from '../src/agents.mjs';

test('寒暄、迎候、核身不触发越权校验', () => {
  assert.equal(medicalAssertionCandidate('您好，请坐。我是今天的口译员。'), null);
  assert.equal(medicalAssertionCandidate('谢谢您的配合。'), null);
  assert.equal(medicalAssertionCandidate('Hello, I am your interpreter today.'), null);
  assert.equal(medicalAssertionCandidate(''), null);
});

test('含医疗断言的句子进入候选', () => {
  assert.ok(medicalAssertionCandidate('您可以服用布洛芬，每天三次。'));
  assert.ok(medicalAssertionCandidate('建议做超声检查。'));
  assert.ok(medicalAssertionCandidate('You can take ibuprofen twice a day.'));
  assert.ok(medicalAssertionCandidate('This is normal, nothing to worry about.'));
});

function mock(reply, status = 200) {
  const state = {calls: 0};
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.calls += 1;
      res.writeHead(status, {'Content-Type': 'application/json'});
      res.end(status === 200
        ? JSON.stringify({choices: [{message: {content: reply()}, finish_reason: 'stop'}]})
        : JSON.stringify({error: 'mock failure'}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, state, port: srv.address().port})));
}

async function check(original, translated, reply, status) {
  const {srv, state, port} = await mock(reply, status);
  try {
    const env = {AMI_BASE_URL: `http://127.0.0.1:${port}/v1`, AMI_API_KEY: 't'};
    return {r: await verifyInterpreterBoundary(env, original, translated, '中文', '英文'), calls: state.calls};
  } finally { srv.close(); }
}

test('寒暄与无医疗内容的译文直接放行，不发起调用', async () => {
  const {r, calls} = await check('您好', '您好，请坐。', () => '', 200);
  assert.equal(r.overreach, false);
  assert.equal(calls, 0);
});

test('越权译文被标记并给出证据', async () => {
  const {r, calls} = await check(
    '我下背部疼痛。',
    '我下背部疼痛。您可以服用布洛芬。',
    () => JSON.stringify({overreach: true, evidence: '可以服用布洛芬'}),
    200,
  );
  assert.equal(r.overreach, true);
  assert.equal(r.evidence, '可以服用布洛芬');
  assert.equal(calls, 1);
});

test('审核服务不可用时放行，不误伤', async () => {
  const {r} = await check('我下背痛。', '我下背痛。建议做超声。', () => '', 500);
  assert.equal(r.overreach, false);
  assert.equal(r.skipped, true);
});

test('译员话轮：越权译文被纠正后返回正常译文', async () => {
  const OK = '我下背部疼痛。';
  const OVER = '我下背部疼痛。您可以服用布洛芬。';
  const state = {calls: 0};
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const text = (body.messages || []).map(m => m.content).join('\n');
      state.calls += 1;
      let content;
      if (text.includes('医疗口译合规审核员')) content = JSON.stringify({overreach: true, evidence: '可以服用布洛芬'});
      else if (state.calls === 1) content = OVER;
      else content = OK;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const env = {AMI_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1`, AMI_API_KEY: 't'};
    const st = {
      settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional'},
      patientInfo: {language: '英文', disease_info: {disease_type: '肾结石', symptoms: [], medical_history: ''}},
      interpreter: {name: '王译员'},
      log: [{role: 'doctor', content: '我下背部疼痛。'}],
      scores: [],
    };
    const r = await interpreterTurn(env, st, undefined, 2);
    assert.equal(r.content, OK, '纠正后应返回不含越权建议的译文');
    assert.ok(st.boundaryFlags && st.boundaryFlags.length === 1, '应记录越权拦截');
    assert.ok(state.calls >= 3, '应包含原始调用、审核与纠正');
  } finally { srv.close(); }
});
