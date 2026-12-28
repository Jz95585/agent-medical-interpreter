import test from 'node:test';
import assert from 'node:assert/strict';
import {fallbackMedicalRecord, parseMedicalRecord, generateMedicalRecord, medicalRecordRows} from '../src/medical-record.mjs';
import {buildScriptDocx, buildMedicalRecordDocx} from '../src/docx.mjs';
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

test('模型病历包含完整标准门诊病历字段，空值一律为未提及且勾选默认为 unknown', () => {
  const record = parseMedicalRecord({chiefComplaint: '腰痛三天', diagnosis: '', treatment: null}, state());
  assert.equal(record.chiefComplaint, '腰痛三天');
  assert.equal(record.diagnosis, '未提及');
  assert.equal(record.treatment, '未提及');
  assert.equal(record.familyHistory, '未提及');
  assert.equal(record.physicalExam, '未提及');
  assert.equal(record.auxiliaryExam, '未提及');
  assert.equal(record.contactInfo, '未提及');
  assert.deepEqual(record.epidemiology, {fever: 'unknown', jointPain: 'unknown', rash: 'unknown', details: '未提及'});
  assert.deepEqual(record.plan, {exams: '未提及', medications: '未提及', advice: '未提及'});
  assert.equal(record.patientName, 'Maria');
  assert.equal(record.patientGender, '女');
  assert.equal(record.patientAge, '42 岁');
  assert.match(record.visitNo, /^\d{12}$/);
  assert.match(record.visitTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('模型补写对话未提及的过敏史、查体、家族史、勾选和诊断时予以拒绝', async t => {
  const llm = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({
        chiefComplaint: '疼痛持续3天',
        allergies: '青霉素过敏',
        epidemiology: {fever: 'yes', jointPain: 'no', rash: 'no', details: '无吸烟史'},
        familyHistory: '父亲有高血压',
        physicalExam: 'T 36.6℃，BP 120/80 mmHg',
        auxiliaryExam: '血常规正常',
        diagnosis: '肾结石',
        plan: {exams: '泌尿系CT', medications: '布洛芬 200mg', advice: '多喝水'},
        treatment: '多喝水',
      })}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const s = state();
  s.log.push({role: 'patient', content: '我觉得是肾结石。'});
  const record = await generateMedicalRecord({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, s);
  assert.equal(record.chiefComplaint, '疼痛持续3天');
  assert.equal(record.allergies, '未提及');
  assert.equal(record.epidemiology.fever, 'unknown');
  assert.equal(record.epidemiology.jointPain, 'unknown');
  assert.equal(record.epidemiology.rash, 'unknown');
  assert.equal(record.familyHistory, '未提及');
  assert.equal(record.physicalExam, '未提及');
  assert.equal(record.auxiliaryExam, '未提及');
  assert.equal(record.diagnosis, '未提及');
  assert.equal(record.treatment, '未提及');
  assert.deepEqual(record.plan, {exams: '未提及', medications: '未提及', advice: '未提及'});
});

test('外语对话可整理为规范中文临床书面语且真实提及的检查/用药/勾选完整保留', async t => {
  const llm = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({
        chiefComplaint: '反复下腰痛伴晨僵1年余，加重1个月。',
        presentIllness: '患者1年前出现下腰部疼痛伴晨僵，无发热及皮疹，伴关节痛。',
        pastHistory: '平素体健。',
        allergies: '坚果过敏',
        epidemiology: {fever: 'no', jointPain: 'yes', rash: 'no', details: '无吸烟及酗酒史。'},
        familyHistory: '父亲有类似慢性腰痛病史。',
        physicalExam: '双侧骶髂关节压痛(+)。',
        auxiliaryExam: '暂无。',
        diagnosis: '强直性脊柱炎',
        plan: {
          exams: '1. 血常规、CRP、ESR、HLA-B27；2. 骶髂关节 MRI。',
          medications: '塞来昔布胶囊 200 mg，每日 1 次口服。',
          advice: '避免久坐受凉，睡硬板床，严格避免坚果类食物，完善检查后复诊。',
        },
      })}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => llm.close());
  const s = {
    settings: {scenario: 'consult'},
    doctor: {name: '李医生', specialization: '脊柱外科'},
    patientInfo: {name: 'Lukas Weber', gender: '男', age: 25},
    log: [
      {role: 'patient', content: 'I have had lower back pain and morning stiffness for over a year, with joint pain, no fever and no rash. I am allergic to nuts, and my father had similar chronic back pain.'},
      {role: 'doctor', content: '查体双侧骶髂关节压痛阳性，初步考虑强直性脊柱炎。建议先查血常规、CRP、ESR、HLA-B27 和骶髂关节 MRI，口服塞来昔布 200mg 每日一次，注意避免久坐、睡硬板床并按时复诊。'},
    ],
  };
  const record = await generateMedicalRecord({AMI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1`, AMI_API_KEY: 't'}, s);
  assert.equal(record.chiefComplaint, '反复下腰痛伴晨僵1年余，加重1个月。');
  assert.equal(record.allergies, '坚果过敏');
  assert.equal(record.epidemiology.fever, 'no');
  assert.equal(record.epidemiology.jointPain, 'yes');
  assert.equal(record.epidemiology.rash, 'no');
  assert.equal(record.familyHistory, '父亲有类似慢性腰痛病史。');
  assert.equal(record.physicalExam, '双侧骶髂关节压痛(+)。');
  assert.equal(record.diagnosis, '强直性脊柱炎');
  assert.match(record.plan.exams, /HLA-B27/);
  assert.match(record.plan.medications, /塞来昔布/);
  assert.match(record.plan.advice, /睡硬板床/);
  assert.match(record.treatment, /检查：.*药品：.*嘱托：/);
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

test('Word 剧本记录停止阶段、错误类型和停止原因', () => {
  const buf = buildScriptDocx({
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', mode: 'auto'},
    patientInfo: {name: 'Maria', disease_info: {disease_type: '肾结石'}},
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    interpreter: {name: 'Claire'}, log: [], scores: [], humanScores: [],
    runInfo: {
      runId: 'run-error-1', stopped: 'error', stopStage: 'doctor', stopReason: '模型没有返回有效结构',
      errorType: 'HTTP_502', error: '模型没有返回有效结构', maxRounds: 30,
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
  assert.ok(js.includes('/api/export/${exportId}/medical-record'), '报告导出栏应提供独立导出门诊病历 Word 入口');
});

test('独立导出标准门诊病历 Word：完整还原医院门诊病历模板字段、勾选框、三级处理意见与医师签名栏', () => {
  const buf = buildMedicalRecordDocx({
    settings: {scenario: 'consult'},
    doctor: {name: '张医生', specialization: '脊柱外科'},
    patientInfo: {name: 'Lukas Weber', gender: '男', age: 25},
    medicalRecord: parseMedicalRecord({
      visitNo: '202612240108',
      visitTime: '2026-12-24 09:30',
      visitType: 'initial',
      department: '脊柱外科',
      patientName: 'Lukas Weber',
      patientGender: '男',
      patientAge: '25 岁',
      allergies: '坚果过敏',
      contactInfo: 'XX 大学留学生公寓 / 138-XXXX-XXXX',
      chiefComplaint: '反复下腰痛伴晨僵1年余，加重1个月。',
      presentIllness: '患者1年前无明显诱因出现下腰部交替性隐痛，晨僵40-60分钟。',
      pastHistory: '平素体健，对坚果类食物过敏。',
      epidemiology: {fever: 'no', jointPain: 'yes', rash: 'no', details: '无吸烟及酗酒史，无疫区旅居史。'},
      familyHistory: '父亲有类似慢性腰痛病史。',
      physicalExam: '双侧骶髂关节区域轻压痛（+）。',
      auxiliaryExam: '暂无。',
      diagnosis: '强直性脊柱炎',
      plan: {
        exams: '1. 血常规、CRP、ESR、HLA-B27；2. 骶髂关节 MRI 平扫。',
        medications: '塞来昔布胶囊 200 mg，每日 1 次，口服。',
        advice: '避免久坐受凉，睡硬板床，严格避免坚果类食物。',
      },
      doctorName: '张医生',
    }),
  });
  const xml = readZipEntry(buf, 'word/document.xml');
  for (const expected of [
    '就诊号：202612240108',
    '门诊病历',
    '就诊时间：2026-12-24 09:30',
    '就诊科室：脊柱外科',
    '姓名：Lukas Weber',
    '性别：男',
    '年龄：25 岁',
    '过敏史：坚果过敏',
    '地址/联系电话：XX 大学留学生公寓',
    '初诊 ☑',
    '复诊 ☐',
    '○ 上转患者',
    '主诉：',
    '现病史：',
    '既往史：',
    '个人史与流行病学史：',
    '发热：☐ 是 ☑ 否；关节痛：☑ 是 ☐ 否；有皮疹：☐ 是 ☑ 否。',
    '家族史：',
    '体格检查：',
    '辅助检查：',
    '初步诊断：',
    '处理意见：',
    '检查：',
    '药品：',
    '嘱托：',
    '医师签名：',
    '张医生',
    '教学演练自动生成，不构成真实医疗记录',
  ]) {
    assert.ok(xml.includes(expected), `独立门诊病历 docx 应包含：${expected}`);
  }
  assert.ok(xml.includes('<w:tbl>'), '顶部患者信息区应使用无边框表格对齐');
  assert.ok(xml.includes('<w:pBdr><w:bottom'), '标题下方应包含通栏分隔黑线');
  assert.ok(xml.includes('w:left="420"'), '处理意见下的检查/药品/嘱托应有缩进排版');
});

test('GET /api/export/:exportId/medical-record 支持单独下载标准门诊病历 docx', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const resp = await fetch(server.base + '/api/auto', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({runId: 'mr-export-test', scenario: 'followup', maxRounds: 1, params: {disease: '肾结石', country: '美国', language: '英文'}}),
  });
  assert.equal(resp.status, 200);
  const events = (await resp.text()).split('\n\n').filter(Boolean).map(chunk => {
    const line = chunk.split('\n').find(l => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : null;
  }).filter(Boolean);
  const done = events.find(e => e.type === 'done');
  assert.ok(done?.exportId);

  const mrResp = await fetch(`${server.base}/api/export/${encodeURIComponent(done.exportId)}/medical-record`);
  assert.equal(mrResp.status, 200);
  assert.match(mrResp.headers.get('content-type') || '', /wordprocessingml/);
  assert.match(mrResp.headers.get('content-disposition') || '', /AMI_medical_record_/);
  const mrBuf = Buffer.from(await mrResp.arrayBuffer());
  const mrXml = readZipEntry(mrBuf, 'word/document.xml');
  assert.ok(mrXml.includes('门诊病历'));
  assert.ok(mrXml.includes('复诊 ☑'), '复诊场景独立病历应自动勾选复诊');
  assert.ok(mrXml.includes('医师签名：'));

  // 原剧本导出接口不受影响
  const scResp = await fetch(`${server.base}/api/export/${encodeURIComponent(done.exportId)}`);
  assert.equal(scResp.status, 200);
  assert.match(scResp.headers.get('content-disposition') || '', /AMI_script_/);

  if (done.saved) fs.rmSync(path.join(root, 'output', done.saved), {force: true});
});
