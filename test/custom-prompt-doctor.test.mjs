import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {doctorTurn} from '../src/agents.mjs';

function mockModel() {
  const state = {bodies: []};
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      state.bodies.push(body);
      const system = String(body.messages?.[0]?.content || '');
      const content = system.includes('鉴别诊断教学过程审核员')
        ? JSON.stringify({allowed: true})
        : '您好，请问您哪里不舒服？';
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, state, port: srv.address().port})));
}

function makeState(custom) {
  return {
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', customPrompts: custom},
    patientInfo: {language: '英文', name: 'Emily', country: '美国', disease_info: {disease_type: '肾结石', symptoms: [], medical_history: ''}},
    log: [], scores: [], sqlQueries: [],
    doctor: {name: '张医生', roleLabel: '医生', specialization: '泌尿外科'},
  };
}

async function run(custom) {
  const {srv, state: mock, port} = await mockModel();
  try {
    const env = {AMI_BASE_URL: `http://127.0.0.1:${port}/v1`, AMI_API_KEY: 't'};
    await doctorTurn(env, makeState(custom), undefined);
    // 首轮可能依次出现 MSD 精排、鉴别诊断清单；医生请求的用户消息含对话引导
    const docReq = mock.bodies.find(b => b.messages.length === 2 && b.messages[1]?.content.includes('你和'));
    return docReq.messages[0].content;
  } finally { srv.close(); }
}

test('自定义医生提示词生效并替换占位符', async () => {
  const system = await run({doctorSystem: '你是一名【科室】医生，患者叫【患者姓名】，请用【医生语言】交流。'});
  assert.ok(system.includes('泌尿外科'));
  assert.ok(system.includes('Emily'));
  assert.ok(system.includes('中文'));
  assert.ok(system.includes('肾结石'), '自定义提示词不得移除隐藏确诊状态');
  assert.ok(system.includes('鉴别诊断排查清单'), '自定义提示词不得移除排查清单');
});

test('不传自定义时回到默认提示词', async () => {
  const system = await run(null);
  assert.ok(system.includes('经验丰富的 泌尿外科 医生，名为 张医生'));
});
