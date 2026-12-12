import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {judgeTurn} from '../src/agents.mjs';

function mockModel() {
  const state = {bodies: []};
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      state.bodies.push(JSON.parse(raw));
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({
        accuracy_medical_knowledge: 2, accuracy_information_integrity: 2,
        technique_discourse_management: 3, technique_use_of_person: 4,
        technique_cultural_interpretation: 3, ethics_role_boundaries: 4,
        ethics_impartiality: 4, effectiveness_trust_building: 3,
        effectiveness_fluency: 2, empathy_expression: 3, ethics_decision: 4,
        comment: '存在重复提问', revision: '第2句与第1句重复', polish: '', key_point: '避免重复',
      })}, finish_reason: 'stop'}]}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, state, port: srv.address().port})));
}

test('评判员提示词包含无效重复话轮扣分规则', async () => {
  const {srv, state, port} = await mockModel();
  try {
    const env = {AMI_BASE_URL: `http://127.0.0.1:${port}/v1`, AMI_API_KEY: 't'};
    const st = {
      settings: {interpreterType: 'professional', doctorLanguage: '中文'},
      patientInfo: {language: '英文'},
      scores: [],
    };
    await judgeTurn(env, st, '原话', '译文');
    const system = state.bodies[0].messages[0].content;
    assert.match(system, /无效重复话轮识别/);
    assert.match(system, /重复提问/);
    assert.match(system, /effectiveness_fluency 最多 2 分/);
  } finally { srv.close(); }
});
