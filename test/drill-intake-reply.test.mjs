import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startServer, post} from './helpers.mjs';

const JUDGE = JSON.stringify({
  accuracy_medical_knowledge: 4, accuracy_information_integrity: 4,
  technique_discourse_management: 4, technique_use_of_person: 5,
  technique_cultural_interpretation: 4, ethics_role_boundaries: 5,
  ethics_impartiality: 5, effectiveness_trust_building: 4,
  effectiveness_fluency: 4, empathy_expression: 4, ethics_decision: 5,
  comment: '开场完整', revision: '', polish: '', key_point: '保持第一人称',
});

// 模拟 LLM：按提示词特征返回对应内容，覆盖患者信息、诊前开场、患者应答、评分与两阶段参考建议
function mockModel(capturedHints = []) {
  let principlesHintCalls = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const text = (body.messages || []).map(m => m.content).join('\n');
      let content = 'ok';
      if (text.includes('你的任务是根据选定的疾病类型')) content = JSON.stringify({symptoms: ['下背痛'], medical_history: '无'});
      else if (text.includes('请从四个角度提供参考建议')) {
        capturedHints.push(text);
        if (text.includes('诊前沟通第 1 步')) {
          content = JSON.stringify({
            reference: 'Hello, I am your medical interpreter today. May I confirm your name and date of birth, and have you worked with a medical interpreter before?',
            terminology: '', idiom: '', medical: '', workflow: '诊前开场核验身份',
          });
        } else if (text.includes('诊前沟通第 2 步')) {
          principlesHintCalls += 1;
          // 第 1 次故意模拟 LLM 惯性重复问姓名和生日，验证防御重试护栏会拦截并纠正
          content = principlesHintCalls === 1
            ? JSON.stringify({
                reference: 'Hello! May I confirm your name and date of birth? Also, I will interpret everything in the first person and keep it confidential.',
                terminology: '', idiom: '', medical: '', workflow: '诊前原则阐述',
              })
            : JSON.stringify({
                reference: 'No problem at all. I will interpret everything you and the doctor say accurately in the first person. Please feel free to interrupt anytime if you need clarification, and everything we discuss is strictly confidential.',
                terminology: '', idiom: '', medical: '', workflow: '诊前原则阐述',
              });
        }
      }
      else if (text.includes('请完成诊前接入')) content = 'Hello, I am your medical interpreter today. May I confirm your name and date of birth? Have you used a medical interpreter before?';
      else if (text.includes('口译员刚向你问好')) content = 'No, I have never used a medical interpreter. My name is Emily Clark and my birthday is May 12, 1988.';
      else if (text.includes('请你根据下列原话及口译译文')) content = JUDGE;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, port: srv.address().port})));
}

test('模式3 诊前接入：第1句参考建议核验姓名/生日，第2句原则阐述参考建议绝不重复询问姓名/出生日期', async t => {
  const capturedHints = [];
  const mock = await mockModel(capturedHints);
  const s = await startServer({DRY_RUN: '0', AMI_API_KEY: 'test', AMI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`});
  t.after(() => { s.stop(); mock.srv.close(); });

  const start = await post(s.base, '/api/drill/start', {
    scenario: 'consult', interpreterType: 'professional', scoringMode: 'ai', maxRounds: 2,
    params: {disease: '肾结石', country: '美国', language: '英文', department: '泌尿外科', doctorLanguage: '中文', intakePath: 'direct'},
  });
  assert.equal(start.status, 200);
  const session = await start.json();
  assert.equal(session.intake.path, 'direct');

  // 第 1 句（intake_open）请求参考建议：应包含核对姓名与出生日期
  const hint1Res = await post(s.base, '/api/drill/hint', {sessionId: session.sessionId});
  assert.equal(hint1Res.status, 200);
  const hint1 = await hint1Res.json();
  assert.match(hint1.reference, /name and date of birth/i, '第1句开场参考建议应包含核对姓名与出生日期');

  const step = await post(s.base, '/api/drill/step', {
    sessionId: session.sessionId,
    translation: 'Hello, welcome. I am your medical interpreter today. May I confirm your name and date of birth? Have you used a medical interpreter before?',
  });
  assert.equal(step.status, 200);
  const data = await step.json();

  assert.ok(data.reply, '患者的回答应回传给前端展示');
  assert.match(data.reply.text, /never used a medical interpreter/);
  assert.equal(data.next.speaker, 'task', '不熟悉口译的患者应进入原则阐述任务');
  assert.ok(data.score, '开场话轮应有评分');

  // 第 2 句（intake_principles）请求参考建议：提示词须携带患者回答、明确禁止重复询问姓名/生日，且防重护栏会纠偏
  const hint2Res = await post(s.base, '/api/drill/hint', {sessionId: session.sessionId});
  assert.equal(hint2Res.status, 200);
  const hint2 = await hint2Res.json();
  assert.ok(capturedHints.some(p => p.includes('诊前沟通第 2 步') && p.includes('Emily Clark') && p.includes('不得再次询问患者姓名、出生日期')),
    '第2句提示词应独立区分原则阐述阶段、注入患者上轮回答并硬性禁止重复询问姓名/出生日期');
  assert.doesNotMatch(hint2.reference, /name|date of birth|birthday|姓名|出生日期/i, '第2句参考建议严禁再重复询问患者姓名或出生日期');
  assert.match(hint2.reference, /first person|confidential/i, '第2句参考建议应聚焦口译工作原则');
});
