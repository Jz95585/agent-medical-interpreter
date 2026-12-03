// 话轮语种状态追踪器（State-aware Turn Tracker）+ L1/L2 双层翻译质检闸门测试
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {startServer, post, root} from './helpers.mjs';
import {createTracker, checkTranslationL1, verifyTranslationQA} from '../src/turn-state.mjs';
import {interpreterTurn} from '../src/agents.mjs';

function mockLLM(handler) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const out = handler(body);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          choices: [{message: {content: typeof out === 'string' ? out : JSON.stringify(out)}, finish_reason: 'stop'}],
        }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      resolve({
        env: {AMI_BASE_URL: `http://127.0.0.1:${port}`, AMI_API_KEY: 'test', AMI_MODEL: 'mock'},
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

async function readSSE(res) {
  const txt = await res.text();
  return txt.split('\n\n').map(b => b.split('\n').find(l => l.startsWith('data: '))).filter(Boolean).map(l => JSON.parse(l.slice(6)));
}

test('L1 确定性检测：精准抓出串台复读历史、疑似严重漏译与同拉丁语系跨语种', () => {
  // 1) 复现 110803 第4轮：输出合法日文，但实际是复读患者上一轮抱怨
  const prevPatientJa = '妊娠はしていません。それより、こんなに痛いのに待たされて、こっちはもう限界なんです。早く何とかしてください。';
  const rRepeat = checkTranslationL1({
    original: '根据您一侧腰部阵发性剧痛、血尿这些表现，我初步诊断是输尿管结石引起的肾绞痛。',
    translated: '今は妊娠していません。それよりも、こんなに痛いのに待たされて、もう限界です。早く何とかしてください。',
    sourceLang: '中文',
    targetLang: '日文',
    recentSameLangTexts: [prevPatientJa],
  });
  assert.equal(rRepeat.hardFail, true);
  assert.ok(rRepeat.reasons.includes('repeated_history'));

  // 2) 复现 105126 第3轮：医生说了长段诊断评估+提问，译员只译了最后短句
  const rOmit = checkTranslationL1({
    original: '您描述的这种从腰背部向下放射到腹股沟的剧痛，加上尿痛、血尿和恶心，高度提示输尿管结石。接下来我需要了解几个关键信息。请问您以前有没有得过结石，或者有没有高血压、糖尿病这类慢性病？',
    translated: 'Have you had kidney stones before?',
    sourceLang: '中文',
    targetLang: '英文',
  });
  assert.equal(rOmit.hardFail, false);
  assert.equal(rOmit.needL2, true);
  assert.ok(rOmit.reasons.includes('suspected_omission'));

  // 3) 同拉丁语系跨语种（英文 → 西班牙语）：需 L2 核查
  const rLatin = checkTranslationL1({
    original: 'How long have you had this severe pain in your lower back?',
    translated: 'How long have you had this severe pain in your lower back?',
    sourceLang: '英文',
    targetLang: '西班牙语',
  });
  // 原样复制已被 copied_source 硬拦截
  assert.equal(rLatin.hardFail, true);
  assert.ok(rLatin.reasons.includes('copied_source'));

  const rLatinDiff = checkTranslationL1({
    original: 'How long have you had this pain?',
    translated: 'I want to know when your discomfort began.',
    sourceLang: '英文',
    targetLang: '西班牙语',
  });
  assert.equal(rLatinDiff.needL2, true);
  assert.ok(rLatinDiff.reasons.includes('same_script_pair'));
});

test('interpreterTurn 质检闸门：L1 拦截串台复读历史并隔离重译成功', async t => {
  const prevPatientJa = '妊娠はしていません。それより、こんなに痛いのに待たされて、もう限界です。早く何とかしてください。';
  const doctorSrc = '根据您一侧腰部剧痛和血尿，我初步考虑是输尿管结石引起的肾绞痛，需要尽快做超声检查。';
  let calls = 0;
  const m = await mockLLM(body => {
    calls += 1;
    const msg = body.messages.find(x => x.role === 'user')?.content || '';
    if (msg.includes('质检纠正')) {
      return '片側の激しい腰痛と血尿から、尿管結石による腎疝痛が疑われます。早めに超音波検査を行いましょう。';
    }
    return prevPatientJa; // 首次输出串台复读患者上一轮日文
  });
  t.after(() => m.close());

  const tracker = createTracker({doctorLanguage: '中文', patientLanguage: '日文'});
  tracker.setPhase('consult');
  tracker.recordTurn({role: 'patient', round: 1, text: prevPatientJa});
  const docRec = tracker.recordTurn({role: 'doctor', round: 2, text: doctorSrc});

  const state = {
    settings: {mode: 'auto', scenario: 'consult', interpreterType: 'professional', doctorLanguage: '中文', params: {}},
    doctor: {name: '张医生', roleLabel: '医生', specialization: '泌尿外科'},
    interpreter: {name: '王译员'},
    patientInfo: {name: 'María', gender: '女', age: 25, country: '日本', language: '日文', disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '无'}},
    log: [
      {role: 'patient', content: prevPatientJa},
      {role: 'doctor', content: doctorSrc},
    ],
    tracker,
  };

  const contract = {...tracker.expectTurn({role: 'interpreter', dir: 'to_patient', round: 2, sourceTurnId: docRec.id}), sourceText: doctorSrc};
  const out = await interpreterTurn(m.env, state, undefined, 1, contract);
  assert.ok(calls >= 2, '应触发质检隔离重译');
  assert.equal(out.qa.l1Failed, true);
  assert.equal(out.qa.retried, true);
  assert.equal(out.qa.status, 'retried');
  assert.ok(out.content.includes('尿管結石'), '重译后应准确输出医生诊断内容');
});

test('interpreterTurn 质检闸门：疑似严重漏译触发 L2 质检智能体确认并补全重译', async t => {
  const doctorSrc = '您描述的这种从腰背部向下放射到腹股沟的剧痛，加上尿痛、血尿和恶心，高度提示输尿管结石。接下来我需要了解几个关键信息，请问您以前有没有得过结石或者高血压？';
  let l2Called = false;
  const m = await mockLLM(body => {
    const msg = body.messages.find(x => x.role === 'user')?.content || '';
    if (msg.includes('医疗口译输出前质检员')) {
      l2Called = true;
      return {ok: false, langConverted: true, complete: false, issue: '漏译了前半段关于输尿管结石的初步判断'};
    }
    if (msg.includes('质检纠正')) {
      return 'The severe pain radiating from your lower back to your groin, along with painful urination, blood in your urine, and nausea, strongly suggests a ureteral stone. Next, I need to ask a few key questions: have you ever had stones or high blood pressure before?';
    }
    return 'Have you had stones before?'; // 首次输出严重漏译前半段
  });
  t.after(() => m.close());

  const state = {
    settings: {mode: 'auto', scenario: 'consult', interpreterType: 'professional', doctorLanguage: '中文', params: {}},
    doctor: {name: '张医生', roleLabel: '医生', specialization: '泌尿外科'},
    interpreter: {name: '王译员'},
    patientInfo: {name: 'Daniel', gender: '男', age: 51, country: '英国', language: '英文', disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '高血压'}},
    log: [{role: 'doctor', content: doctorSrc}],
  };

  const out = await interpreterTurn(m.env, state, undefined, 1, {sourceLang: '中文', targetLang: '英文', sourceText: doctorSrc});
  assert.equal(l2Called, true, '疑似严重漏译应触发 L2 轻量质检智能体');
  assert.equal(out.qa.l2Called, true);
  assert.equal(out.qa.l2Failed, true);
  assert.equal(out.qa.retried, true);
  assert.equal(out.qa.status, 'retried');
  assert.ok(out.content.includes('ureteral stone'), '重译后应补全前半段诊断提示');
});

test('runAuto 集成：话轮语种状态追踪台账随演练存档落盘', async t => {
  const s = await startServer();
  t.after(() => s.stop());

  const res = await post(s.base, '/api/auto', {
    scenario: 'consult',
    maxRounds: 1,
    params: {doctorLanguage: '中文', country: '美国', language: '英文', disease: '肾结石', intakePath: 'direct'},
  });
  assert.equal(res.status, 200);
  const events = await readSSE(res);
  const done = events.find(e => e.type === 'done');
  assert.ok(done?.saved, '演练应落盘存档');

  const savedPath = path.join(root, 'output', done.saved);
  t.after(() => fs.rmSync(savedPath, {force: true}));
  const record = JSON.parse(fs.readFileSync(savedPath, 'utf8'));

  assert.ok(record.turnState, '存档应包含 turnState 话轮状态台账');
  assert.equal(record.turnState.phase, 'done');
  assert.equal(record.turnState.doctorLanguage, '中文');
  assert.equal(record.turnState.patientLanguage, '英文');
  assert.ok(record.turnState.turns.length >= 4, '应记录各角色话轮的源语与目标语状态');

  const toPatientTurn = record.turnState.turns.find(x => x.role === 'interpreter' && x.dir === 'to_patient' && x.round >= 1);
  assert.ok(toPatientTurn, '应记录医→患口译话轮');
  assert.equal(toPatientTurn.sourceLang, '中文');
  assert.equal(toPatientTurn.targetLang, '英文');
  assert.ok(toPatientTurn.sourceTurnId > 0, '译员话轮应绑定对应的源话轮 ID');
});

test('verifyTranslationQA 服务异常时安全放行不阻塞主流程', async () => {
  const res = await verifyTranslationQA(
    {AMI_BASE_URL: 'http://127.0.0.1:1', AMI_API_KEY: 'x', AMI_MODEL: 'm'},
    {original: '您好', translated: 'Hello', sourceLang: '中文', targetLang: '英文'},
  );
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
});
