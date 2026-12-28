import test from 'node:test';
import assert from 'node:assert/strict';
import {fallbackMedicalRecord, parseMedicalRecord, generateMedicalRecord, medicalRecordRows} from '../src/medical-record.mjs';
import {buildScriptDocx} from '../src/docx.mjs';
import {startServer, root} from './helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

function state() {
  return {
    patientInfo: {
      name: 'Maria', age: 42, gender: '女',
      disease_info: {disease_type: '肾结石', symptoms: ['腰痛', '血尿'], medical_history: '两年前有类似疼痛'},
    },
    log: [
      {role: 'doctor', content: '疼痛持续多久了？'},
      {role: 'patient', content: '已经三天了。'},
    ],
  };
}

test('兜底病历只使用实际问诊对话，不读取后台症状、病史和诊断', () => {
  const record = fallbackMedicalRecord(state());
  assert.equal(record.chiefComplaint, '未提及');
  assert.match(record.presentIllness, /已经三天了/);
  assert.equal(record.pastHistory, '未提及');
  assert.equal(record.allergies, '未提及');
  assert.equal(record.diagnosis, '未提及');
  assert.match(record.disclaimer, /教学演练/);
});

test('诊前中止且没有主对话时，所有临床字段均为未提及', () => {
  const s = state();
  s.log = [{role: 'patient', content: 'Yes, I have used an interpreter before.', stage: 'intake'}];
  const record = fallbackMedicalRecord(s);
  for (const key of ['chiefComplaint', 'presentIllness', 'pastHistory', 'allergies', 'diagnosis', 'treatment', 'additionalNotes']) {
    assert.equal(record[key], '未提及');
  }
});

test('只有患者在实际主对话中明确说出的过敏信息才进入过敏史', () => {
  const s = state();
  s.patientInfo.disease_info.medical_history = '两年前有类似疼痛，无药物过敏史。';
  assert.equal(fallbackMedicalRecord(s).allergies, '未提及');
  s.log.push({role: 'patient', content: '我两年前有类似疼痛，青霉素过敏。'});
  assert.equal(fallbackMedicalRecord(s).allergies, '青霉素过敏');
  assert.match(fallbackMedicalRecord(s).pastHistory, /两年前有类似疼痛/);
});

test('模型病历统一七个字段，空值一律为未提及', () => {
  const record = parseMedicalRecord({chiefComplaint: '腰痛三天', diagnosis: '', treatment: null}, state());
  assert.equal(record.chiefComplaint, '腰痛三天');
  assert.equal(record.diagnosis, '未提及');
  assert.equal(record.treatment, '未提及');
  assert.equal(Object.keys(record).filter(k => !['disclaimer', 'generatedAt'].includes(k)).length, 7);
});

test('模型补写对话未提及的过敏史和诊断时予以拒绝', async t => {
  const llm = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({
        chiefComplaint: '已经三天了。', allergies: '青霉素过敏', diagnosis: '我觉得是肾结石。', treatment: '多喝水',
      })}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const s = state();
  s.log.push({role: 'patient', content: '我觉得是肾结石。'});
  const record = await generateMedicalRecord({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, s);
  assert.equal(record.chiefComplaint, '已经三天了。');
  assert.equal(record.allergies, '未提及');
  assert.equal(record.diagnosis, '未提及');
  assert.equal(record.treatment, '未提及');
});

test('干跑模式生成病历不调用模型', async () => {
  const record = await generateMedicalRecord({DRY_RUN: '1'}, state());
  assert.equal(record.chiefComplaint, '未提及');
  assert.match(record.presentIllness, /已经三天了/);
  assert.equal(record.diagnosis, '未提及');
});

test('病历行使用中文临床标签', () => {
  const rows = medicalRecordRows(fallbackMedicalRecord(state()));
  assert.deepEqual(rows.map(r => r.label), ['主诉', '现病史', '既往史', '过敏史', '初步诊断', '处理与医嘱', '补充说明']);
});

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

test('Word 剧本末尾包含自动生成的门诊病历', () => {
  const s = state();
  const buf = buildScriptDocx({
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', mode: 'auto'},
    patientInfo: s.patientInfo,
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    interpreter: {name: '王译员'}, log: s.log, scores: [], humanScores: [],
    medicalRecord: parseMedicalRecord({chiefComplaint: '腰痛、血尿', presentIllness: '腰痛三天'}),
  });
  const xml = readZipEntry(buf, 'word/document.xml');
  assert.match(xml, /七、门诊病历（教学演练）/);
  assert.match(xml, /主诉：/);
  assert.match(xml, /腰痛、血尿/);
  assert.match(xml, /教学演练自动生成，不构成真实医疗记录/);
});

test('Word 剧本记录停止阶段、错误类型、停止原因与复核摘要', () => {
  const buf = buildScriptDocx({
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', mode: 'auto'},
    patientInfo: {name: 'Maria', disease_info: {disease_type: '肾结石'}},
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    interpreter: {name: 'Claire'}, log: [], scores: [], humanScores: [],
    runInfo: {
      runId: 'run-error-1', stopped: 'error', stopStage: 'doctor', stopReason: '模型没有返回有效结构',
      errorType: 'HTTP_502', error: '模型没有返回有效结构', maxRounds: 30,
      reviews: {total: 2, allowed: 0, blocked: 2, lastReason: '排查不足'},
    },
  });
  const xml = readZipEntry(buf, 'word/document.xml');
  assert.match(xml, /八、运行记录（教学演练）/);
  assert.match(xml, /异常中断/);
  assert.match(xml, /停止阶段：/);
  assert.match(xml, /doctor/);
  assert.match(xml, /HTTP_502/);
  assert.match(xml, /最大轮数：/);
  assert.match(xml, /30/);
  assert.match(xml, /共 2 次，放行 0 次，拦截 2 次/);
  assert.match(xml, /排查不足/);
});

test('自动演练结束事件与落盘存档均包含病历', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const resp = await fetch(server.base + '/api/auto', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({runId: 'medical-record-test', scenario: 'consult', maxRounds: 1, params: {disease: '肾结石', country: '美国', language: '英文'}}),
  });
  assert.equal(resp.status, 200);
  const events = (await resp.text()).split('\n\n').filter(Boolean).map(chunk => {
    const line = chunk.split('\n').find(l => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : null;
  }).filter(Boolean);
  const done = events.find(e => e.type === 'done');
  assert.ok(done.medicalRecord, 'done 事件应携带病历');
  assert.equal(done.medicalRecord.allergies, '未提及');
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'output', done.saved), 'utf8'));
  assert.equal(saved.medicalRecord.chiefComplaint.length > 0, true);
  assert.equal(saved.runInfo.maxRounds, 1);
  assert.equal(saved.runInfo.stopped, done.stopped);
  assert.ok(saved.runInfo.stopReason);
  assert.ok(Array.isArray(saved.differentialReviews));
  fs.rmSync(path.join(root, 'output', done.saved), {force: true});
});

test('前端报告区提供门诊病历展示与状态更新', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  assert.match(html, /id="medicalRecordBox"/);
  assert.match(js, /function renderMedicalRecord\(/);
  assert.match(js, /state\.medicalRecord = ev\.medicalRecord/);
  assert.match(js, /state\.medicalRecord = data\.medicalRecord/);
  const finishM2 = /async function finishM2\(\) \{[\s\S]*?\n\}/.exec(js)?.[0] || '';
  assert.ok(finishM2.includes('state.medicalRecord = data.medicalRecord || null;'), '模式2主动结束应先同步病历');
  assert.ok(finishM2.indexOf('state.medicalRecord = data.medicalRecord') < finishM2.indexOf('renderReport(data.report)'), '病历必须在渲染报告前赋值');
  const stopDrill = /\$\('#stopDrillBtn'\)\.onclick = async \(\) => \{[\s\S]*?\n\};/.exec(js)?.[0] || '';
  assert.ok(stopDrill.includes('state.medicalRecord = data.medicalRecord || null;'), '模式3主动结束应同步病历');
});
