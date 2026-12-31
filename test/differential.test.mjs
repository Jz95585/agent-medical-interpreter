import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {fallbackDifferentialPlan, differentialPromptBlock, parseDifferentialPlan, formatDialogueTranscript, analyzeClinicalProgress, buildClinicalProgressBlock} from '../src/differential.mjs';
import {interpreterSystem, doctorSystem, patientSystem, diagnosisReady, interpreterIntakeOpen, patientTurn, doctorTurn, detectRepeatedDoctorQuestion} from '../src/agents.mjs';
import {startServer, post} from './helpers.mjs';

async function mockModel(t, respond) {
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      const content = respond(body, bodies.length);
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  return {port: srv.address().port, bodies};
}

const envOf = mock => ({AMI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`, AMI_API_KEY: 't'});
const reviewCalls = mock => mock.bodies.filter(b => String(b.messages?.[0]?.content || '').includes('鉴别诊断教学过程审核员'));

function agentState() {
  return {
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', params: {}},
    patientInfo: {
      name: 'Maria', country: '美国', language: '英文', age: 42, gender: '女',
      disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '无'},
      personality: '焦虑', health_literacy: '一般',
    },
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    interpreter: {name: 'Claire'},
    differentialPlan: fallbackDifferentialPlan('肾结石'),
    log: [], sqlQueries: [],
  };
}

function planJson() {
  return JSON.stringify({
    aliases: [],
    items: Array.from({length: 6}, (_, i) => ({goal: `排查项${i}`, question: `问题${i}？`, kind: i < 3 ? 'support' : 'exclude'})),
  });
}

test('无知识库时也生成可执行的鉴别诊断排查清单', () => {
  const plan = fallbackDifferentialPlan('高血压');
  assert.equal(plan.disease, '高血压');
  assert.ok(plan.items.length >= 5);
  assert.ok(plan.items.some(i => i.kind === 'exclude'));
  assert.ok(plan.items.every(i => i.goal && i.question));
});

test('提示词保留问诊清单，但允许医生初步诊断和患者表达猜测', () => {
  const plan = fallbackDifferentialPlan('肾结石');
  const doctor = differentialPromptBlock(plan, 'doctor');
  const patient = differentialPromptBlock(plan, 'patient');
  assert.match(doctor, /肾结石/);
  assert.match(doctor, /动态调整提问顺序/);
  assert.match(doctor, /适时提出初步诊断或鉴别可能/);
  assert.doesNotMatch(doctor, /不得直接说出病名/);
  assert.match(patient, /表达担忧或猜测/);
  assert.doesNotMatch(patient, /不得主动说出疾病名称/);
});

test('口译员系统提示词不包含隐藏确诊状态', () => {
  const state = agentState();
  assert.doesNotMatch(interpreterSystem(state), /肾结石|鉴别诊断排查清单/);
});

test('口译员诊前开场提示词也不包含隐藏确诊病名', async t => {
  const mock = await mockModel(t, () => 'Hello, I am your interpreter.');
  const state = agentState();
  await interpreterIntakeOpen(envOf(mock), state, {});
  assert.doesNotMatch(JSON.stringify(mock.bodies), /肾结石/);
});

test('自定义译员提示词不能通过占位符读取疾病与病史', async t => {
  const mock = await mockModel(t, () => 'Hello, I am your interpreter.');
  const state = agentState();
  state.patientInfo.disease_info.medical_history = '隐匿病史';
  state.settings.customPrompts = {interpreterSystem: '你是口译员，使用【患者语言】和【医生语言】，疾病【疾病】，病史【病史】。'};
  await interpreterIntakeOpen(envOf(mock), state, {});
  const prompts = JSON.stringify(mock.bodies);
  assert.doesNotMatch(prompts, /肾结石|隐匿病史/);
  assert.doesNotMatch(prompts, /【疾病】|【病史】/);
});

test('模型清单只保留合法字段，异常输出回退到通用清单', () => {
  const parsed = parseDifferentialPlan(JSON.stringify({
    aliases: ['尿路结石'],
    items: [{goal: '确认疼痛病程', question: '疼痛持续多久了', kind: 'support'}, {goal: '', question: '无效项', kind: 'exclude'}],
  }), '肾结石');
  assert.equal(parsed.disease, '肾结石');
  assert.deepEqual(parsed.aliases, []);
  assert.equal(parsed.items.length, 6);
  assert.equal(parsed.source, 'fallback');
  assert.equal(parseDifferentialPlan('不是 JSON', '肾结石').source, 'fallback');
});

test('医生与患者实际系统提示词均接收隐藏确诊状态', () => {
  const state = agentState();
  assert.match(doctorSystem(state), /鉴别诊断排查清单/);
  assert.match(patientSystem(state), /后台疾病事实/);
});

test('终止审核请求仍携带鉴别诊断排查标准', async t => {
  const mock = await mockModel(t, () => '{"sufficient":false,"reason":"排查不足"}');
  const state = agentState();
  state.log = [{role: 'doctor', content: '可能是肾结石。'}];
  const result = await diagnosisReady(envOf(mock), state);
  assert.equal(result.sufficient, false);
  const requestText = JSON.stringify(mock.bodies);
  assert.match(requestText, /鉴别诊断演练/);
  assert.match(requestText, /排查需要立即处理的临床危险信号/);
});

test('医生可以提前说出确诊病名且不触发逐话轮复核', async t => {
  const mock = await mockModel(t, body => {
    const system = String(body.messages?.[0]?.content || '');
    return system.includes('鉴别诊断排查清单') ? '考虑肾结石。' : '{"order":[0]}';
  });
  const state = agentState();
  const result = await doctorTurn(envOf(mock), state);
  assert.equal(result.content, '考虑肾结石。');
  assert.equal(state.log[0].content, '考虑肾结石。');
  assert.equal(reviewCalls(mock).length, 0);
});

test('患者可以表达疾病猜测且不触发复核改写', async t => {
  const mock = await mockModel(t, body => String(body.messages?.[0]?.content || '').includes('你是一名叫')
    ? 'I think I have kidney stones.' : '{}');
  const state = agentState();
  state.settings.mode = 'm2';
  state.log = [{role: 'doctor', content: 'How are you?'}, {role: 'doctor', content: 'What do you feel?'}];
  const result = await patientTurn(envOf(mock), state);
  assert.equal(result.content, 'I think I have kidney stones.');
  assert.equal(state.log.at(-1).content, 'I think I have kidney stones.');
  assert.equal(reviewCalls(mock).length, 0);
});

test('操作安全改写保留结果且不再触发额外病名复核', async t => {
  const mock = await mockModel(t, body => {
    const system = String(body.messages?.[0]?.content || '');
    const user = String(body.messages?.at(-1)?.content || '');
    if (user.includes('以下是一段医生对患者的检查')) {
      return JSON.stringify({ok: false, corrected: '考虑肾结石，建议做B超检查。', unsupported: [], violations: []});
    }
    return system.includes('鉴别诊断排查清单') ? '建议做B超检查。' : '{"order":[0]}';
  });
  const state = agentState();
  const result = await doctorTurn(envOf(mock), state);
  assert.equal(result.content, '考虑肾结石，建议做B超检查。');
  assert.equal(state.log[0].content, result.content);
  assert.equal(reviewCalls(mock).length, 0);
});

async function runDrillTermination(t, actor) {
  let diagnosisChecks = 0;
  const mock = await mockModel(t, body => {
    const system = String(body.messages?.[0]?.content || '');
    if (system.includes('临床问诊教学设计专家')) return planJson();
    if (system.includes('医疗对话审核员')) {
      diagnosisChecks++;
      return JSON.stringify({sufficient: false, reason: '排查不足'});
    }
    if (system.includes('当前是诊前接入环节')) return 'Yes, I have worked with an interpreter before.';
    if (system.includes('你是一名叫')) return 'Thank you doctor, I have no more questions. TERMINATE';
    if (system.includes('鉴别诊断排查清单')) return actor === 'doctor' ? '你患肾结石 TERMINATE' : '哪里不舒服？';
    if (body.response_format) return JSON.stringify({order: [0]});
    return '{}';
  });
  const server = await startServer({DRY_RUN: '0', AMI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`, AMI_API_KEY: 't', ONLINE_KB_ENABLED: '0'});
  t.after(() => server.stop());
  const start = await post(server.base, '/api/drill/start', {
    scenario: 'consult', scoringMode: 'human', maxRounds: 5,
    params: {disease: '肾结石', country: '美国', language: '英文', doctorLanguage: '中文', symptoms: '腰痛', medicalHistory: '无', intakePath: 'direct'},
  }).then(r => r.json());
  const first = await post(server.base, '/api/drill/step', {sessionId: start.sessionId, translation: 'Hello, I am your interpreter.'});
  const firstData = await first.json();
  if (actor === 'doctor') return {response: first, data: firstData, diagnosisChecks, mock};
  const second = await post(server.base, '/api/drill/step', {sessionId: start.sessionId, translation: 'Where do you feel pain?'});
  return {response: second, data: await second.json(), diagnosisChecks, mock};
}

test('模式3医生可提前说病名，但完成度不足仍不能终止', async t => {
  const {response, data, diagnosisChecks, mock} = await runDrillTermination(t, 'doctor');
  assert.equal(response.status, 200);
  assert.equal(data.finished, undefined);
  assert.equal(data.next.speaker, 'doctor');
  assert.match(data.next.text, /肾结石/);
  assert.equal(diagnosisChecks, 1, '只应触发终止完成度审核');
  assert.equal(reviewCalls(mock).length, 0, '不得再调用病名公开复核');
});

test('模式3患者提前终止仍须通过诊断完成度审核', async t => {
  const {response, data, diagnosisChecks, mock} = await runDrillTermination(t, 'patient');
  assert.equal(response.status, 200);
  assert.equal(data.finished, undefined);
  assert.equal(data.next.speaker, 'patient');
  assert.equal(diagnosisChecks, 1);
  assert.equal(reviewCalls(mock).length, 0);
});

test('模式2患者保留隐藏疾病一致性，但可表达担忧或猜测', async t => {
  let planRequests = 0;
  let patientSystemText = '';
  const mock = await mockModel(t, body => {
    const system = String(body.messages?.[0]?.content || '');
    if (system.includes('临床问诊教学设计专家')) planRequests++;
    if (system.includes('你是一名叫')) patientSystemText = system;
    return system.includes('临床问诊教学设计专家') ? planJson()
      : system.includes('你是一名叫') ? 'I think I have kidney stones.' : '{}';
  });
  const server = await startServer({DRY_RUN: '0', AMI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`, AMI_API_KEY: 't', ONLINE_KB_ENABLED: '0'});
  t.after(() => server.stop());
  const start = await post(server.base, '/api/m2/start', {
    scenario: 'consult', maxRounds: 2,
    customPrompts: {patientSystem: '你是一名叫【患者姓名】的患者，使用【患者语言】，疾病【疾病】，症状【症状】，病史【病史】。'},
    params: {disease: '肾结石', country: '美国', language: '英文', symptoms: '腰痛', medicalHistory: '无'},
  }).then(r => r.json());
  const turn = await post(server.base, '/api/m2/turn', {sessionId: start.sessionId, utterance: 'What brings you in today?'}).then(r => r.json());
  assert.equal(planRequests, 1);
  assert.match(patientSystemText, /后台疾病事实/);
  assert.match(patientSystemText, /表达担忧或猜测/);
  assert.equal(turn.next.text, 'I think I have kidney stones.');
  assert.equal(reviewCalls(mock).length, 0);
});

test('模式2患者提前终止仍须通过诊断完成度审核', async t => {
  let diagnosisChecks = 0;
  const mock = await mockModel(t, body => {
    const system = String(body.messages?.[0]?.content || '');
    if (system.includes('临床问诊教学设计专家')) return planJson();
    if (system.includes('医疗对话审核员')) {
      diagnosisChecks++;
      return JSON.stringify({sufficient: false, reason: '排查不足'});
    }
    if (system.includes('你是一名叫')) return 'Thank you doctor. TERMINATE';
    return '{}';
  });
  const server = await startServer({DRY_RUN: '0', AMI_BASE_URL: `http://127.0.0.1:${mock.port}/v1`, AMI_API_KEY: 't', ONLINE_KB_ENABLED: '0'});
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
  assert.equal(reviewCalls(mock).length, 0);
});

test('临床进度台账与动态打勾清单：清晰展示编号对话、标记已覆盖项并推进诊疗阶段', () => {
  const s = agentState();
  s.settings.maxRounds = 8;
  const view = [
    {role: 'doctor', content: '您好，疼痛是从什么时候开始的，具体在哪个部位？'},
    {role: 'interpreter', content: '右侧腰部绞痛已经三天了，疼得很厉害。'},
    {role: 'doctor', content: '以前有过类似情况吗？有没有药物过敏？'},
    {role: 'interpreter', content: '以前没有过，也没有药物过敏。'},
    {role: 'doctor', content: '有没有发烧或者血尿？'},
    {role: 'interpreter', content: '没有发烧，今天早上有一点血尿。'},
    {role: 'doctor', content: '什么情况会加重或缓解疼痛？'},
    {role: 'interpreter', content: '活动的时候更痛，休息会稍微好一点。'},
  ];
  const transcript = formatDialogueTranscript(view);
  assert.match(transcript, /第1轮 医生：/);
  assert.match(transcript, /第1轮 患者（经译员）：右侧腰部绞痛已经三天了/);

  const progress = analyzeClinicalProgress(s, view);
  assert.ok(progress.doneIndices.length >= 4, `已问并已答的清单项应被打勾覆盖：${progress.doneIndices.join(',')}`);
  assert.equal(progress.phase, 'diagnosis_plan', '核心病史已齐备且到第4轮时应推进至诊断与方案阶段');

  const dynBlock = differentialPromptBlock(s.differentialPlan, 'doctor', progress);
  assert.match(dynBlock, /\[✓ 已覆盖，严禁再问\]/);
  const progressBlock = buildClinicalProgressBlock(progress);
  assert.match(progressBlock, /患者已明确陈述的信息（严禁重复询问）/);
  assert.match(progressBlock, /诊断与诊疗方案推进/);
});

test('医生防重复提问检测与定向重写：隔轮重问已答问题自动拦截并推进诊疗', async t => {
  const view = [
    {role: 'doctor', content: '您好，请问今天主要哪里不舒服，疼了几天了？'},
    {role: 'interpreter', content: '右侧腰痛三天了。'},
    {role: 'doctor', content: '平时有吃什么药吗，有没有药物过敏？'},
    {role: 'interpreter', content: '平时不吃药，也没有药物过敏。'},
    {role: 'doctor', content: '有没有发烧或者恶心呕吐？'},
    {role: 'interpreter', content: '没有发烧，也没有呕吐。'},
  ];

  // 1) 确定性检测：隔轮再次询问药物过敏 → 命中重复
  const rep = detectRepeatedDoctorQuestion('对了，我想再问一下您有没有什么药物过敏史？', view);
  assert.ok(rep, '隔轮重问药物过敏应被识别');
  assert.equal(rep.round, 2);
  // 新话题问诊或给出初步判断/检查建议 → 不误伤
  assert.equal(detectRepeatedDoctorQuestion('家里人有类似病史吗？', view), null);
  assert.equal(detectRepeatedDoctorQuestion('结合您右侧腰痛三天且无发热，初步考虑肾结石，建议先做泌尿系超声检查确认结石位置。', view), null);

  // 2) 端到端 doctorTurn：模型首次草稿重复第2轮问题 → 触发定向纠正并改写为推进诊断
  let callCount = 0;
  let sawDedupCorrection = false;
  const mock = await mockModel(t, body => {
    const usr = String(body.messages?.[1]?.content || '');
    callCount++;
    if (usr.includes('严禁重复询问患者已答内容')) {
      sawDedupCorrection = true;
      return '结合您右侧腰痛三天、无发热也无过敏史的情况，初步考虑肾结石，建议先做泌尿系超声确认结石大小与位置。';
    }
    return '请问您平时有没有什么药物过敏或者长期吃的药？';
  });
  const s = agentState();
  s.log = [
    {role: 'doctor', content: view[0].content},
    {role: 'interpreter', dir: 'to_doctor', content: view[1].content},
    {role: 'doctor', content: view[2].content},
    {role: 'interpreter', dir: 'to_doctor', content: view[3].content},
    {role: 'doctor', content: view[4].content},
    {role: 'interpreter', dir: 'to_doctor', content: view[5].content},
  ];
  const turn = await doctorTurn(envOf(mock), s);
  assert.equal(sawDedupCorrection, true, '应触发防重复提问定向纠正');
  assert.ok(callCount >= 2);
  assert.match(turn.content, /初步考虑肾结石/);
  // 校验发给模型的对话已改用编号文本而非单行 JSON，且带上了临床进度台账
  const firstReq = String(mock.bodies[0]?.messages?.[1]?.content || '');
  assert.match(firstReq, /第1轮 医生：/);
  assert.match(firstReq, /临床进度台账/);
});
