import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {listHistory, readHistory} from '../src/history.mjs';
import {startServer, post, root} from './helpers.mjs';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ami-history-'));
  const record = {
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', mode: 'auto'},
    patientInfo: {name: 'Maria', language: '英文', disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '无'}},
    doctor: {name: '张医生', specialization: '泌尿外科', roleLabel: '医生'},
    interpreter: {name: '王译员'},
    log: [{role: 'doctor', content: '哪里不舒服？'}, {role: 'patient', content: '腰痛'}],
    scores: [], humanScores: [], rounds: 1, report: {overall: 80},
    medicalRecord: {chiefComplaint: '腰痛'},
  };
  fs.writeFileSync(path.join(dir, 'consult_professional_auto_20261220010101.json'), JSON.stringify(record));
  fs.writeFileSync(path.join(dir, 'broken.json'), '{bad');
  return {dir, record};
}

test('历史列表读取有效本地存档并保留复盘摘要', () => {
  const {dir} = fixture();
  const items = listHistory(dir);
  assert.equal(items.length, 1);
  assert.equal(items[0].patientName, 'Maria');
  assert.equal(items[0].disease, '肾结石');
  assert.equal(items[0].rounds, 1);
  assert.equal(items[0].overall, 80);
  assert.equal(items[0].hasMedicalRecord, true);
});

test('历史读取拒绝路径穿越与不存在的存档', async () => {
  const {dir} = fixture();
  await assert.rejects(() => readHistory('../secret.json', dir), /无效/);
  await assert.rejects(() => readHistory('missing.json', dir), /不存在/);
});

test('历史 API 支持列表、只读详情与 Word 重新下载', async t => {
  const {dir} = fixture();
  const server = await startServer({HISTORY_DIR: dir});
  t.after(() => server.stop());
  const list = await fetch(server.base + '/api/history').then(r => r.json());
  assert.equal(list.items.length, 1);
  const id = list.items[0].id;
  const detail = await fetch(server.base + '/api/history/' + encodeURIComponent(id)).then(r => r.json());
  assert.equal(detail.record.log.length, 2);
  assert.equal(detail.record.medicalRecord.chiefComplaint, '腰痛');
  const exported = await fetch(server.base + '/api/history/' + encodeURIComponent(id) + '/export');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type'), /wordprocessingml/);
  const bad = await fetch(server.base + '/api/history/..%2Fsecret.json');
  assert.equal(bad.status, 400);
});

test('并行结束的同配置演练保留各自独立存档', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const responses = await Promise.all([0, 1, 2].map(i => post(server.base, '/api/auto', {
    runId: `history-collision-${i}`, scenario: 'consult', maxRounds: 1,
    params: {disease: '肾结石', country: '美国', language: '英文'},
  })));
  const events = await Promise.all(responses.map(r => r.text()));
  const saved = events.map(text => text.split('\n\n').filter(Boolean).map(chunk => {
    const line = chunk.split('\n').find(l => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : null;
  }).find(e => e?.type === 'done')?.saved);
  assert.equal(new Set(saved).size, 3, `同秒存档不得互相覆盖：${saved.join(', ')}`);
  for (const name of saved) {
    assert.ok(fs.existsSync(path.join(root, 'output', name)));
    fs.rmSync(path.join(root, 'output', name), {force: true});
  }
});

test('历史全场朗读在播放中重新触发后仍能继续播放', async () => {
  const js = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  const source = js.slice(js.indexOf('let speakToken ='), js.indexOf('function setStatus'));
  const played = [];
  class FakeAudio {
    constructor(url) { this.url = url; }
    play() { played.push(this.url); return Promise.resolve(); }
    pause() {}
  }
  let objectUrl = 0;
  const context = {
    state: {autoSpeak: false},
    Audio: FakeAudio,
    AbortController,
    URL: {createObjectURL: () => `audio-${++objectUrl}`, revokeObjectURL: () => {}},
    fetch: async () => ({ok: true, blob: async () => new Blob(['audio'])}),
    setStatus: () => {},
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(source, context);
  context.enqueueSpeak('first', '英文', 'patient', '', '', true);
  const deadline = Date.now() + 1000;
  while (played.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(played.length, 1);
  context.speakQueueGen++;
  context.stopSpeakAll();
  context.enqueueSpeak('second', '英文', 'patient', '', '', true);
  while (played.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(played, ['audio-1', 'audio-2'], '停止旧播放必须释放朗读循环，新队列才能播放');
  context.stopSpeakAll();
});

test('历史单句朗读会取消已出队的旧请求且不被旧句抢占', async () => {
  const js = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  const source = js.slice(js.indexOf('let speakToken ='), js.indexOf('function setStatus'));
  const requests = new Map();
  const played = [];
  class FakeAudio {
    constructor(url) { this.url = url; }
    play() { played.push(this.url); return Promise.resolve(); }
    pause() {}
  }
  const context = {
    state: {autoSpeak: false},
    Audio: FakeAudio,
    AbortController,
    URL: {createObjectURL: (() => { let id = 0; return () => `audio-${++id}`; })(), revokeObjectURL: () => {}},
    fetch: (_, options) => new Promise((resolve, reject) => {
      const text = JSON.parse(options.body).text;
      requests.set(text, {resolve});
      options.signal?.addEventListener('abort', () => {
        const error = new Error('aborted'); error.name = 'AbortError'; reject(error);
      });
    }),
    setStatus: () => {}, setTimeout, clearTimeout,
  };
  vm.runInNewContext(source, context);
  context.enqueueSpeak('old', '英文', 'patient', '', '', true);
  const deadline = Date.now() + 1000;
  while (!requests.has('old') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(requests.has('old'));
  const speaking = context.speak('new', '英文', 'patient');
  while (!requests.has('new') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(requests.has('new'));
  const response = () => ({ok: true, blob: async () => new Blob(['audio'])});
  requests.get('new').resolve(response());
  while (!played.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  requests.get('old').resolve(response());
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(played, ['audio-1'], '旧队列请求返回后不得抢占新单句播放');
  context.stopSpeakAll();
  await speaking;
});

test('前端提供历史记录入口、只读详情、翻页控件、容器滚动与舒适边距', async t => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(process.cwd(), 'public', 'styles.css'), 'utf8');
  assert.match(html, /data-mode="history"/);
  assert.match(html, /id="historyView"/);
  assert.match(html, /id="historyList"/);
  assert.match(html, /id="historyDetail"/);
  assert.match(html, /id="historyPager"/);
  assert.match(html, /id="historyPrev"/);
  assert.match(html, /id="historyNext"/);
  assert.match(js, /async function loadHistory\(/);
  assert.match(js, /async function openHistory\(/);
  assert.match(js, /\/api\/history\?page=/);
  assert.match(js, /重新下载 Word/);
  assert.match(js, /重新朗读/);
  assert.ok(js.includes("['补充说明', 'additionalNotes']"), '历史病历应展示补充说明');
  assert.ok(js.includes('record.medicalRecord.disclaimer'), '历史病历应展示教学免责声明');
  assert.ok(js.includes('enqueueSpeak(e.content, info.lang, info.role, info.gender, info.country, true)'), '手动重新朗读不应受自动播放开关影响');
  assert.ok((js.match(/\(!state\.autoSpeak && !item\.manual\)/g) || []).length >= 2, '朗读队列播放前后都应允许手动历史回放');
  assert.match(js, /state\.mode === 'history'\) \{ resetStage\(\); stopSpeakAll\(\); loadHistory\(\); return; \}/);
  assert.match(css, /#libraryView,\s*#historyView\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*height:\s*100%[^}]*min-height:\s*0[^}]*padding:\s*16px 20px/,
    '历史视图必须为满高 flex 列容器且具备舒适内边距，避免裁剪无法滚动与左侧挤压');
  assert.match(css, /button\.libCard\s*\{[^}]*width:\s*100%[^}]*text-align:\s*left/,
    '历史记录卡片按钮应为全宽左对齐卡片');

  // 后端分页接口校验（5 条存档，每页 2 条 → 3 页全量可达）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ami-history-page-'));
  const baseRec = {
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional', mode: 'auto'},
    patientInfo: {name: 'Alice', language: '英文', disease_info: {disease_type: '肾结石'}},
    doctor: {name: '张医生', specialization: '泌尿外科'},
    interpreter: {name: 'Claire'},
    log: [{role: 'doctor', content: '您好'}],
    rounds: 1,
  };
  for (let i = 1; i <= 5; i++) {
    const fp = path.join(dir, `consult_professional_auto_2026122401010${i}.json`);
    fs.writeFileSync(fp, JSON.stringify({...baseRec, patientInfo: {...baseRec.patientInfo, name: `Patient-${i}`}}));
    const ts = new Date(Date.now() - (6 - i) * 1000);
    fs.utimesSync(fp, ts, ts);
  }
  const server = await startServer({HISTORY_DIR: dir});
  t.after(() => server.stop());
  const p1 = await fetch(server.base + '/api/history?page=1&pageSize=2').then(r => r.json());
  const p2 = await fetch(server.base + '/api/history?page=2&pageSize=2').then(r => r.json());
  const p3 = await fetch(server.base + '/api/history?page=3&pageSize=2').then(r => r.json());
  assert.equal(p1.total, 5);
  assert.equal(p1.totalPages, 3);
  assert.equal(p1.items.length, 2);
  assert.equal(p2.items.length, 2);
  assert.equal(p3.items.length, 1);
  assert.equal(new Set([...p1.items, ...p2.items, ...p3.items].map(x => x.id)).size, 5, '翻页应无遗漏、无重复覆盖全部 5 条存档');
});

test('全场回放滑动窗口预取不打爆限流，且遇到 429/502/空音频自动就地重试、100%按序播完全部话轮', async () => {
  const js = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  const source = js.slice(js.indexOf('let speakToken ='), js.indexOf('function setStatus'));

  const fetched = [];
  const attempts = new Map();
  const played = [];
  const onPlaySeqs = [];
  let finished = false;
  let activeAudio = null;

  class ControllableAudio {
    constructor(url) { this.url = url; }
    play() {
      played.push(this.url);
      activeAudio = this;
      return Promise.resolve();
    }
    pause() {}
  }

  const context = {
    state: {autoSpeak: false},
    Audio: ControllableAudio,
    AbortController,
    URL: {
      createObjectURL: blob => blob._label,
      revokeObjectURL: () => {},
    },
    fetch: async (_, options) => {
      const {text} = JSON.parse(options.body);
      fetched.push(text);
      const n = (attempts.get(text) || 0) + 1;
      attempts.set(text, n);
      const idx = Number(text.replace('turn-', ''));
      // 模拟真实线上故障：偶数句首访 429 限流，3 的倍数首访返回空字节流，但重试后成功
      if (n === 1 && idx % 2 === 0) return {ok: false, status: 429, text: async () => '{"error":"rate limited"}'};
      if (n === 1 && idx % 3 === 0) return {ok: true, status: 200, blob: async () => ({size: 0, _label: text})};
      return {ok: true, status: 200, blob: async () => ({size: 1024, _label: text})};
    },
    setStatus: () => {},
    setTimeout: fn => setTimeout(fn, 1),
    clearTimeout,
  };
  vm.runInNewContext(source, context);

  const TOTAL = 12;
  context.setTtsQueueHooks({
    onPlay: item => onPlaySeqs.push(item.seq),
    onFinish: () => { finished = true; },
  });
  for (let i = 1; i <= TOTAL; i++) {
    const item = context.enqueueSpeak(`turn-${i}`, '中文', 'doctor', '', '', true);
    item.seq = i;
  }

  // 等待第 1 句进入播放，此时允许预取的只能是紧邻的后 2 句（最多看到 turn-1, turn-2, turn-3），绝不能一次性把 12 句全打出去！
  const waitUntil = async pred => {
    const deadline = Date.now() + 2000;
    while (!pred() && Date.now() < deadline) await new Promise(r => setTimeout(r, 2));
  };
  await waitUntil(() => played.length === 1);
  await new Promise(r => setTimeout(r, 20));
  const uniqueDuringTurn1 = new Set(fetched);
  assert.ok(uniqueDuringTurn1.size <= 3, `播放第 1 句时预取窗口不得超过前 3 句，实际提前发出了 ${uniqueDuringTurn1.size} 句：${[...uniqueDuringTurn1].join(', ')}`);

  // 逐句结束当前音频，验证所有 12 句（含首访 429 与空音频的句子）全部通过重试补齐、严格按序播放、零漏播
  for (let step = 1; step <= TOTAL; step++) {
    await waitUntil(() => played.length >= step && activeAudio);
    const cur = activeAudio;
    activeAudio = null;
    cur.onended?.();
  }
  await waitUntil(() => finished);

  assert.deepEqual(
    played,
    Array.from({length: TOTAL}, (_, i) => `turn-${i + 1}`),
    '12 句对话必须全部按序播放，不允许因 429/空流随机漏播任何一句'
  );
  assert.deepEqual(onPlaySeqs, Array.from({length: TOTAL}, (_, i) => i + 1));
  assert.equal(finished, true, '播完全部话轮后必须触发 onFinish 复位按钮状态');
});

test('historySpeechInfo 在模式 2 正确按患者语种朗读医生话轮并尊重译员显式语种', () => {
  const js = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  const start = js.indexOf('function historySpeechInfo(');
  const end = js.indexOf('async function openHistory(');
  const ctx = {};
  vm.runInNewContext(js.slice(start, end), ctx);

  const m2Rec = {
    settings: {mode: 'm2', doctorLanguage: '中文'},
    patientInfo: {language: '英文', gender: '女', country: '英国'},
  };
  assert.equal(ctx.historySpeechInfo(m2Rec, {role: 'doctor', content: 'Hello'}).lang, '英文');
  assert.equal(ctx.historySpeechInfo(m2Rec, {role: 'patient', content: 'Hi'}).country, '英国');

  const autoRec = {
    settings: {mode: 'auto', doctorLanguage: '中文'},
    patientInfo: {language: '西班牙语'},
  };
  assert.equal(ctx.historySpeechInfo(autoRec, {role: 'interpreter', dir: 'to_patient', content: 'Hola'}).lang, '西班牙语');
  assert.equal(ctx.historySpeechInfo(autoRec, {role: 'interpreter', dir: 'to_doctor', lang: '中文', content: '你好'}).lang, '中文');
});
