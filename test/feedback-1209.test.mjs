import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {buildScriptDocx} from '../src/docx.mjs';
import {doctorSystem, patientSystem, interpreterSystem, interpreterIntakeOpen, interpreterPrinciplesTurn, patientIntakeTurn} from '../src/agents.mjs';

function readZipEntry(buf, targetName) {
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const dataLen = buf.readUInt32LE(off + 18);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    if (name === targetName) return buf.subarray(dataStart, dataStart + dataLen).toString('utf8');
    off = dataStart + dataLen;
  }
  return null;
}

function mockCaptureLLM(replyText = 'Yes, that is me, Emily Clark. My birthday is May 1st, 2003.') {
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: replyText}, finish_reason: 'stop'}]}));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({srv, bodies, port: srv.address().port})));
}

test('12/09 反馈 #1：Word 口译评估记录单列诊前沟通，正式问诊轮次与正文严格一致', () => {
  const mkScore = (pct) => ({percent: pct, total: pct, perfect: 100, comment: '正常'});
  const buf = buildScriptDocx({
    settings: {scenario: 'consult', interpreterType: 'professional', doctorLanguage: '中文', mode: 'auto'},
    patientInfo: {name: 'Emily Clark', gender: '女', age: 23, dob: '2003-05-01', country: '美国', language: '英文', disease_info: {disease_type: '脱肛', symptoms: ['肿物脱出']}},
    doctor: {name: '张医生', roleLabel: '医生', specialization: '肛肠科'},
    interpreter: {name: '王译员'},
    rounds: 2,
    log: [
      {role: 'interpreter', dir: 'to_patient', stage: 'intake', content: 'Hello, welcome.'},
      {role: 'patient', stage: 'intake', content: 'Yes, this is Emily. First time.'},
      {role: 'interpreter', dir: 'to_patient', stage: 'intake', content: 'No problem, I will interpret in first person.'},
      {role: 'patient', stage: 'intake', content: 'Got it.'},
      {role: 'doctor', content: '您好，哪里不舒服？'},
      {role: 'interpreter', dir: 'to_patient', content: 'Hello, what brings you in?'},
      {role: 'patient', content: 'I have discomfort.'},
      {role: 'interpreter', dir: 'to_doctor', content: '我感觉不舒服。'},
      {role: 'doctor', content: '持续多久了？'},
      {role: 'interpreter', dir: 'to_patient', content: 'How long has this lasted?'},
      {role: 'patient', content: 'About a month.'},
      {role: 'interpreter', dir: 'to_doctor', content: '大概一个月。'},
    ],
    scores: [mkScore(80), mkScore(88), mkScore(92), mkScore(90), mkScore(94), mkScore(95)],
  });

  const xml = readZipEntry(buf, 'word/document.xml');
  assert.ok(xml.includes('诊前沟通（开场） · AI 80 / 100'), '诊前开场应单列为「诊前沟通（开场）」');
  assert.ok(xml.includes('诊前沟通（原则说明） · AI 88 / 100'), '诊前原则说明应单列为「诊前沟通（原则说明）」');
  assert.ok(xml.includes('第 1 轮 · 医生→患 · AI 92 / 100'), '正式问诊第1轮应从医生第一句起算');
  assert.ok(xml.includes('第 2 轮 · 患→医生 · AI 95 / 100'), '正式问诊第2轮末尾应与正文一致');
  assert.ok(!xml.includes('第 3 轮 ·'), '正文仅2轮正式问诊，评估记录不得多出第3轮');
});

test('12/09 反馈 #2/#3/#7：诊前开场不并列两种场景、原则说明严禁重复自报家门、患者应答承接译员原话', async () => {
  const {srv, bodies, port} = await mockCaptureLLM();
  try {
    const env = {AMI_BASE_URL: `http://127.0.0.1:${port}/v1`, AMI_API_KEY: 't'};
    const state = {
      settings: {scenario: 'consult', interpreterType: 'professional', doctorLanguage: '中文'},
      doctor: {name: '张医生', roleLabel: '医生', specialization: '消化内科'},
      interpreter: {name: '王译员'},
      patientInfo: {
        name: 'Emily Clark', gender: '女', age: 23, dob: '2003-05-01', country: '美国', language: '英文',
        personality: '平和', health_literacy: '一般',
        disease_info: {disease_type: '便秘', symptoms: ['排便费力'], medical_history: '无既往史'},
      },
      log: [],
    };

    await interpreterIntakeOpen(env, state, {reception: ''});
    const openPrompt = bodies[0].messages[1].content;
    assert.ok(openPrompt.includes('严禁把“请坐或边走边聊”等两种并列场景同时说出来'));

    await patientIntakeTurn(env, state, {kind: 'open'});
    const patPrompt = bodies[1].messages[1].content;
    assert.ok(patPrompt.includes('口译员刚向你问好并说了'), '患者诊前应答需承接译员实际原话');
    assert.ok(patPrompt.includes('不要生硬地另起“Hi, my name is...”'));

    await interpreterPrinciplesTurn(env, state);
    const prinPrompt = bodies[2].messages[1].content;
    assert.ok(prinPrompt.includes('严禁再次以“Hello, I\'m your medical interpreter”等形式重复问候或重复自我介绍'));
    assert.ok(prinPrompt.includes('患者刚才回复'), '原则说明应承接患者上一句回复');
  } finally {
    srv.close();
  }
});

test('12/09 反馈 #5/#6：医患去套话自然口语纪律与口译员简洁短句要求已注入系统提示词', () => {
  const state = {
    settings: {scenario: 'consult', interpreterType: 'professional', doctorLanguage: '中文', params: {}},
    doctor: {name: '张医生', roleLabel: '医生', specialization: '消化内科'},
    interpreter: {name: '王译员'},
    patientInfo: {
      name: 'Sarah Jones', gender: '女', age: 20, dob: '2006-09-16', country: '美国', language: '英文',
      personality: '平和', health_literacy: '较低',
      disease_info: {disease_type: '便秘', symptoms: ['排便困难'], medical_history: '无特殊病史'},
    },
  };

  const docP = doctorSystem(state);
  assert.ok(docP.includes('自然临床口语纪律'));
  assert.ok(docP.includes('您问得很好') && docP.includes('我想先问您一个问题'));
  assert.ok(docP.includes('禁止用同义句连问两次'));

  const patP = patientSystem(state);
  assert.ok(patP.includes('自然口语过渡纪律'));
  assert.ok(patP.includes('But doctor, I have one more question'));
  assert.ok(patP.includes('Hi, thank you'));

  const intP = interpreterSystem(state);
  assert.ok(intP.includes('口译口语化与短句要求'));
  assert.ok(intP.includes('避免生硬的书面学术连接词'));
});
