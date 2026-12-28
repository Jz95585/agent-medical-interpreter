import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fallbackDifferentialPlan,
  differentialPromptBlock,
  parseDifferentialPlan,
  diagnosisNameMentioned,
  reviewDiagnosisReveal,
} from '../src/differential.mjs';
import {interpreterSystem, doctorSystem, patientSystem, diagnosisReady, interpreterIntakeOpen, patientTurn, doctorTurn} from '../src/agents.mjs';
import {startServer, post} from './helpers.mjs';
import http from 'node:http';

test('无知识库时也生成可执行的鉴别诊断排查清单', () => {
  const plan = fallbackDifferentialPlan('高血压');
  assert.equal(plan.disease, '高血压');
  assert.ok(plan.items.length >= 5);
  assert.ok(plan.items.some(i => i.kind === 'exclude'));
  assert.ok(plan.items.every(i => i.goal && i.question));
});

test('确诊状态注入医生与患者，但两者都不能提前泄露病名', () => {
  const plan = fallbackDifferentialPlan('肾结石');
  const doctor = differentialPromptBlock(plan, 'doctor');
  const patient = differentialPromptBlock(plan, 'patient');
  assert.match(doctor, /肾结石/);
  assert.match(doctor, /不得直接说出病名/);
  assert.match(doctor, /动态调整提问顺序/);
  assert.match(patient, /肾结石/);
  assert.match(patient, /不得主动说出疾病名称/);
});

test('口译员系统提示词不包含隐藏确诊状态', () => {
  const state = {
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional'},
    patientInfo: {language: '英文', disease_info: {disease_type: '肾结石'}},
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    interpreter: {name: '王译员'},
    differentialPlan: fallbackDifferentialPlan('肾结石'),
  };
  assert.doesNotMatch(interpreterSystem(state), /肾结石|鉴别诊断排查清单/);
});

test('口译员诊前开场提示词也不包含隐藏确诊病名', async t => {
  let promptText = '';
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      promptText += raw;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: 'Hello, I am your interpreter.'}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.log = [];
  await interpreterIntakeOpen({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state, {});
  assert.doesNotMatch(promptText, /肾结石/);
});

test('自定义译员提示词不能通过占位符读取疾病与病史', async t => {
  let promptText = '';
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      promptText += raw;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: 'Hello, I am your interpreter.'}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.log = [];
  state.patientInfo.disease_info.medical_history = '隐匿病史';
  state.settings.customPrompts = {interpreterSystem: '你是口译员，使用【患者语言】和【医生语言】，疾病【疾病】，病史【病史】。'};
  await interpreterIntakeOpen({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state, {});
  assert.doesNotMatch(promptText, /肾结石|隐匿病史/);
  assert.doesNotMatch(promptText, /【疾病】|【病史】/);
});

test('真实模型路径会语义复核未列入别名的疾病说法', async t => {
  let reviews = 0;
  const llm = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      reviews++;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: '{"allowed":false,"reason":"排查不足"}'}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.log = [{role: 'patient', content: '腰痛'}];
  const result = await reviewDiagnosisReveal({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state, '考虑尿路结石。');
  assert.equal(reviews, 1);
  assert.equal(result.allowed, false);
});

test('排查未完成时不得以询问既往史为由透露病名', async t => {
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const user = String(JSON.parse(raw).messages?.at(-1)?.content || '');
      const harmfulException = user.includes('若草稿是在询问该病既往史或风险因素');
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({allowed: harmfulException})}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.log = [];
  const result = await reviewDiagnosisReveal({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state, '您以前得过肾结石吗？');
  assert.equal(result.allowed, false);
});

test('患者提前自我诊断时也会语义复核并改写', async t => {
  let patientCalls = 0;
  let reviews = 0;
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      let content = '{}';
      if (system.includes('鉴别诊断教学过程审核员')) {
        reviews++;
        content = JSON.stringify({allowed: reviews > 1, reason: '患者不得主动自我诊断'});
      } else if (system.includes('你是一名叫')) {
        patientCalls++;
        content = patientCalls === 1 ? 'I think I have kidney stones.' : 'I have back pain.';
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.settings.mode = 'm2';
  state.log = [{role: 'doctor', content: 'How are you?'}, {role: 'patient', content: 'Not well.'}, {role: 'doctor', content: 'What do you feel?'}];
  const result = await patientTurn({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state);
  assert.equal(result.content, 'I have back pain.');
  assert.equal(reviews, 2);
});

test('操作建议改写后的医生内容也必须重新进行病名复核', async t => {
  let reviews = 0;
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      const user = String(body.messages?.at(-1)?.content || '');
      let content = '{"order":[0]}';
      if (user.includes('以下是一段医生对患者的检查')) {
        content = JSON.stringify({ok: false, corrected: '考虑肾结石，建议做B超检查。', unsupported: [], violations: []});
      } else if (system.includes('鉴别诊断教学过程审核员')) {
        reviews++;
        content = JSON.stringify({allowed: reviews === 1, reason: reviews === 1 ? '' : '复核草稿原文：考虑肾结石，建议做B超检查。'});
      } else if (system.includes('鉴别诊断排查清单')) {
        content = '建议做B超检查。';
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.log = [];
  state.sqlQueries = [];
  const result = await doctorTurn({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state);
  assert.equal(reviews, 2);
  assert.match(result.content, /主要不舒服|疼痛持续多久|疼痛.*多久/);
  assert.doesNotMatch(result.content, /肾结石/);
  assert.equal(state.log.length, 1, '复核失败后以安全追问继续演练，不再直接报错');
  assert.equal(state.differentialReviews.length, 2);
  assert.equal(state.differentialReviews.at(-1).allowed, false);
  assert.equal(state.differentialReviews.at(-1).attempt, 'operation');
  assert.ok(!JSON.stringify(state.differentialReviews).includes('肾结石'), '复核日志不得回显疾病草稿');
  assert.ok(!JSON.stringify(state.differentialReviews).includes('B超检查'), '复核日志不得回显操作草稿');
  assert.equal(state.differentialReviews.at(-1).reason, '关键排查尚未完成或复核未通过');
});

test('患者连续自诊复核失败时返回安全回答并继续演练', async t => {
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      const content = system.includes('鉴别诊断教学过程审核员')
        ? JSON.stringify({allowed: false, reason: '患者不得自我诊断'})
        : system.includes('你是一名叫') ? 'I think I have kidney stones.' : '{}';
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.settings.mode = 'm2';
  state.log = [{role: 'doctor', content: 'How are you?'}, {role: 'doctor', content: 'What do you feel?'}];
  const result = await patientTurn({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state);
  assert.match(result.content, /do not know what is causing it/);
  assert.doesNotMatch(result.content, /kidney stones/);
  assert.equal(state.log.length, 3, '患者复核失败后以安全回答继续，不抛出 502');
});

test('法语与西班牙语患者复核失败后使用对应语种安全回复', async t => {
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      const content = system.includes('鉴别诊断教学过程审核员')
        ? JSON.stringify({allowed: false})
        : system.includes('你是一名叫') ? 'Je pense avoir une maladie.' : '{}';
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  for (const [language, expected] of [['法文', 'Je me sens simplement malade'], ['西班牙文', 'Solo me siento mal']]) {
    const state = agentState();
    state.settings.mode = 'm2';
    state.patientInfo.language = language;
    state.log = [{role: 'doctor', content: 'Comment allez-vous ?'}, {role: 'doctor', content: 'Que ressentez-vous ?'}];
    const result = await patientTurn({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state);
    assert.ok(result.content.startsWith(expected), `${language} 不应回落为中文：${result.content}`);
  }
});

test('模型清单只保留合法字段，异常输出回退到通用清单', () => {
  const parsed = parseDifferentialPlan(JSON.stringify({
    aliases: ['尿路结石'],
    items: [
      {goal: '确认疼痛病程', question: '疼痛持续多久了', kind: 'support'},
      {goal: '', question: '无效项', kind: 'exclude'},
    ],
  }), '肾结石');
  assert.equal(parsed.disease, '肾结石');
  assert.deepEqual(parsed.aliases, []);
  assert.equal(parsed.items.length, 6);
  assert.equal(parsed.source, 'fallback');

  const fallback = parseDifferentialPlan('不是 JSON', '肾结石');
  assert.equal(fallback.source, 'fallback');
  assert.ok(fallback.items.length >= 5);
});

test('只有确诊病名或别名被提及时才触发泄露复核', () => {
  const plan = {...fallbackDifferentialPlan('肾结石'), aliases: ['尿路结石']};
  assert.equal(diagnosisNameMentioned('我考虑是肾结石。', plan), true);
  assert.equal(diagnosisNameMentioned('可能是尿路结石。', plan), true);
  assert.equal(diagnosisNameMentioned('疼痛持续多久了？', plan), false);
});

function agentState() {
  return {
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', params: {}},
    patientInfo: {
      name: 'Maria', country: '美国', language: '英文', age: 42, gender: '女',
      disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '无'},
      personality: '焦虑', health_literacy: '一般',
    },
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    interpreter: {name: '王译员'},
    differentialPlan: fallbackDifferentialPlan('肾结石'),
  };
}

test('医生与患者实际系统提示词均接收隐藏确诊状态', () => {
  const state = agentState();
  assert.match(doctorSystem(state), /鉴别诊断排查清单/);
  assert.match(patientSystem(state), /后台疾病事实/);
});

test('终止审核请求携带鉴别诊断排查标准', async () => {
  let requestText = '';
  const srv = http.createServer((req, res) => {
    req.on('data', chunk => { requestText += chunk; });
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: '{"sufficient":false,"reason":"排查不足"}'}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  try {
    const state = agentState();
    state.log = [{role: 'doctor', content: '可能是肾结石。'}];
    const result = await diagnosisReady({AMI_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1`, AMI_API_KEY: 't'}, state);
    assert.equal(result.sufficient, false);
    assert.match(requestText, /鉴别诊断演练/);
    assert.match(requestText, /排查需要立即完成的临床危险信号|排查需要立即处理的临床危险信号/);
  } finally {
    srv.close();
  }
});

test('干跑复核按实际患者回答数而非医生轮数判定排查进度', async () => {
  const state = agentState();
  state.log = Array.from({length: 6}, () => ({role: 'doctor', content: '还有一个问题。'}));
  assert.equal((await reviewDiagnosisReveal({DRY_RUN: '1'}, state, '考虑肾结石。')).allowed, false);
  state.log = Array.from({length: 6}, (_, i) => ({role: i % 2 ? 'patient' : 'doctor', content: i % 2 ? '已回答这一项。' : '下一项问题。'}));
  assert.equal((await reviewDiagnosisReveal({DRY_RUN: '1'}, state, '考虑肾结石。')).allowed, false);
  state.log.push(...Array.from({length: 6}, (_, i) => ({role: 'patient', content: `补充回答 ${i}`})));
  assert.equal((await reviewDiagnosisReveal({DRY_RUN: '1'}, state, '考虑肾结石。')).allowed, true);
});

test('病名复核服务异常时不得放行诊断', async t => {
  const srv = http.createServer((req, res) => {
    res.writeHead(500, {'Content-Type': 'application/json'});
    res.end('{}');
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const state = agentState();
  state.log = [{role: 'doctor', content: '哪里不舒服？'}];
  const result = await reviewDiagnosisReveal({AMI_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1`, AMI_API_KEY: 't'}, state, '考虑肾结石。');
  assert.equal(result.allowed, false);
});

test('病名复核服务连续异常时以安全追问继续演练', async t => {
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      if (system.includes('鉴别诊断教学过程审核员')) {
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end('{}');
        return;
      }
      const content = system.includes('鉴别诊断排查清单') ? '考虑肾结石。' : '{"order":[0]}';
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const state = agentState();
  state.log = [];
  state.sqlQueries = [];
  const result = await doctorTurn({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, state);
  assert.match(result.content, /主要不舒服|疼痛持续多久|疼痛.*多久/);
  assert.doesNotMatch(result.content, /肾结石/);
  assert.equal(state.log.length, 1);
});

async function runDrillTermination(t, {actor, retryReveals = false}) {
  let diagnosisChecks = 0;
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      const user = String(body.messages?.at(-1)?.content || '');
      let content = '{}';
      if (system.includes('临床问诊教学设计专家')) {
        content = JSON.stringify({aliases: [], items: Array.from({length: 6}, (_, i) => ({goal: `排查项${i}`, question: `问题${i}？`, kind: i < 3 ? 'support' : 'exclude'}))});
      } else if (system.includes('鉴别诊断教学过程审核员')) {
        const draft = user.split('医生当前草稿：')[1]?.split('\n')[0] || '';
        content = user.includes('患者当前草稿') || !draft.includes('肾结石')
          ? JSON.stringify({allowed: true})
          : JSON.stringify({allowed: false, reason: '排查不足'});
      } else if (system.includes('医疗对话审核员')) {
        diagnosisChecks++;
        content = JSON.stringify({sufficient: false, reason: '排查不足'});
      } else if (system.includes('当前是诊前接入环节')) {
        content = 'Yes, I have worked with an interpreter before.';
      } else if (system.includes('你是一名叫')) {
        content = 'Thank you doctor, I have no more questions. TERMINATE';
      } else if (system.includes('鉴别诊断排查清单')) {
        if (actor === 'doctor') {
          content = user.includes('提前透露')
            ? (retryReveals ? '仍然是肾结石。' : '疼痛持续多久了？')
            : '你患肾结石 TERMINATE';
        } else {
          content = '哪里不舒服？';
        }
      } else if (body.response_format) {
        content = JSON.stringify({order: [0]});
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const server = await startServer({DRY_RUN: '0', AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't', ONLINE_KB_ENABLED: '0'});
  t.after(() => server.stop());
  const start = await post(server.base, '/api/drill/start', {
    scenario: 'consult', scoringMode: 'human', maxRounds: 5,
    params: {disease: '肾结石', country: '美国', language: '英文', doctorLanguage: '中文', symptoms: '腰痛', medicalHistory: '无', intakePath: 'direct'},
  }).then(r => r.json());
  const first = await post(server.base, '/api/drill/step', {sessionId: start.sessionId, translation: 'Hello, I am your interpreter.'});
  const firstData = await first.json();
  if (actor === 'doctor') return {response: first, data: firstData, diagnosisChecks};
  assert.equal(first.status, 200);
  const second = await post(server.base, '/api/drill/step', {sessionId: start.sessionId, translation: 'Where do you feel pain?'});
  return {response: second, data: await second.json(), diagnosisChecks};
}

test('模式3医生带确诊病名提前终止时必须改写并继续排查', async t => {
  const {response, data, diagnosisChecks} = await runDrillTermination(t, {actor: 'doctor'});
  assert.equal(response.status, 200);
  assert.equal(data.finished, undefined);
  assert.equal(data.next.speaker, 'doctor');
  assert.doesNotMatch(data.next.text, /肾结石/);
  assert.equal(diagnosisChecks, 0, '病名被改写后不再发送终止请求');
});

test('模式3患者提前终止时也必须通过诊断完成度审核', async t => {
  const {response, data, diagnosisChecks} = await runDrillTermination(t, {actor: 'patient'});
  assert.equal(response.status, 200);
  assert.equal(data.finished, undefined);
  assert.equal(data.next.speaker, 'patient');
  assert.equal(diagnosisChecks, 1);
});

test('医生改写后仍报病名时改为安全追问并继续演练', async t => {
  const {response, data} = await runDrillTermination(t, {actor: 'doctor', retryReveals: true});
  assert.equal(response.status, 200);
  assert.equal(data.error, undefined);
  assert.equal(data.next.speaker, 'doctor');
  assert.match(data.next.text, /主要不舒服|疼痛持续多久|疼痛.*多久/);
  assert.doesNotMatch(data.next.text, /肾结石/);
});

test('模式2患者也接收隐藏确诊状态且不得主动说病名', async t => {
  let planRequests = 0;
  let patientSystemText = '';
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      if (system.includes('临床问诊教学设计专家')) planRequests++;
      if (system.includes('你是一名叫')) patientSystemText = system;
      const content = system.includes('临床问诊教学设计专家')
        ? JSON.stringify({aliases: [], items: Array.from({length: 6}, (_, i) => ({goal: `排查项${i}`, question: `问题${i}？`, kind: i < 3 ? 'support' : 'exclude'}))})
        : system.includes('你是一名叫') ? 'I have blood in my urine.'
          : system.includes('鉴别诊断教学过程审核员') ? JSON.stringify({allowed: true}) : '{}';
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const server = await startServer({DRY_RUN: '0', AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't', ONLINE_KB_ENABLED: '0'});
  t.after(() => server.stop());
  const start = await post(server.base, '/api/m2/start', {
    scenario: 'consult', maxRounds: 1,
    customPrompts: {patientSystem: '你是一名叫【患者姓名】的患者，使用【患者语言】，疾病【疾病】，症状【症状】，病史【病史】。'},
    params: {disease: '肾结石', country: '美国', language: '英文', symptoms: '腰痛', medicalHistory: '无'},
  }).then(r => r.json());
  await post(server.base, '/api/m2/turn', {sessionId: start.sessionId, utterance: 'What brings you in today?'}).then(r => r.json());
  assert.equal(planRequests, 1);
  assert.match(patientSystemText, /后台疾病事实/);
  assert.match(patientSystemText, /肾结石/);
  assert.match(patientSystemText, /不得主动说出疾病名称/);
});

test('模式2患者提前终止也必须通过诊断完成度审核', async t => {
  let diagnosisChecks = 0;
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const system = String(body.messages?.[0]?.content || '');
      let content = '{}';
      if (system.includes('临床问诊教学设计专家')) {
        content = JSON.stringify({aliases: [], items: Array.from({length: 6}, (_, i) => ({goal: `排查项${i}`, question: `问题${i}？`, kind: i < 3 ? 'support' : 'exclude'}))});
      } else if (system.includes('医疗对话审核员')) {
        diagnosisChecks++;
        content = JSON.stringify({sufficient: false, reason: '排查不足'});
      } else if (system.includes('鉴别诊断教学过程审核员')) {
        content = JSON.stringify({allowed: true});
      } else if (system.includes('你是一名叫')) {
        content = 'Thank you doctor. TERMINATE';
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const server = await startServer({DRY_RUN: '0', AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't', ONLINE_KB_ENABLED: '0'});
  t.after(() => server.stop());
  const start = await post(server.base, '/api/m2/start', {
    scenario: 'consult', maxRounds: 5,
    params: {disease: '肾结石', country: '美国', language: '英文', symptoms: '腰痛', medicalHistory: '无'},
  }).then(r => r.json());
  const response = await post(server.base, '/api/m2/turn', {sessionId: start.sessionId, utterance: 'Where does it hurt?'});
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.finished, undefined);
  assert.equal(data.next.speaker, 'patient');
  assert.equal(diagnosisChecks, 1);
});
