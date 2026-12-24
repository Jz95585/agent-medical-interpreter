import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  interpreterSystem,
  buildPromptPreview,
  intakeOpenTask,
  intakeReceptionTask,
  receptionistTurn,
  interpreterIntakeOpen,
  genReference,
} from '../src/agents.mjs';
import {startServer, post, root} from './helpers.mjs';

test('提示词预览与译员系统提示词取消“王译员”机械称谓，统一为真实职业称谓规范', () => {
  const preview = buildPromptPreview('consult', 'professional');
  assert.ok(!preview.interpreterSystem.includes('名为 王译员'), '提示词预览不应把译员命名为“王译员”');
  assert.ok(!preview.interpreterSystem.includes('称谓为「王译员」'), '提示词预览不应硬编码“王译员”称谓');
  assert.ok(preview.interpreterSystem.includes('【译员称谓】'), '提示词预览应使用【译员称谓】占位符');
  assert.ok(preview.interpreterSystem.includes('You can call me'), '应引导真实医院口译称谓习惯');

  const sys = interpreterSystem({
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional'},
    interpreter: {name: '林清'},
    patientInfo: {language: '英文'},
  });
  assert.ok(sys.includes('林清'));
  assert.ok(sys.includes('You can call me 林清'));
  assert.ok(sys.includes('严禁使用“王译员”'));

  assert.ok(intakeOpenTask('Luna').includes('You can call me Luna'));
  assert.ok(intakeReceptionTask('前台原话', '林清').includes('林清'));
});

test('前台引荐、诊前开场与参考建议提示词均注入自定义称谓并禁止“X译员”称谓', async t => {
  const captured = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const joined = (body.messages || []).map(m => m.content).join('\n');
      captured.push(joined);
      const isJson = body.response_format?.type === 'json_object';
      const content = isJson
        ? JSON.stringify({reference: 'Hi, I am Luna, your medical interpreter today. You can call me Luna.', terminology: '', idiom: '', medical: '', workflow: ''})
        : (joined.includes('医院国际门诊前台')
            ? 'Luna，你好，这位是 Emily，说英文，今天挂泌尿外科。'
            : 'Hi! Please have a seat. I am Luna, your medical interpreter today. You can call me Luna. May I confirm your name and date of birth? Have you used a medical interpreter before?');
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content}, finish_reason: 'stop'}]}));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());

  const env = {DRY_RUN: '0', AMI_API_KEY: 'test', AMI_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1`};
  const state = {
    settings: {scenario: 'consult', doctorLanguage: '中文', interpreterType: 'professional'},
    doctor: {name: '张医生', roleLabel: '医生', specialization: '泌尿外科'},
    interpreter: {name: 'Luna'},
    patientInfo: {name: 'Emily', language: '英文', disease_info: {disease_type: '肾结石'}},
    log: [],
  };

  const rec = await receptionistTurn(env, state);
  assert.ok(rec.content.includes('Luna'));
  await interpreterIntakeOpen(env, state, {reception: rec.content});
  await genReference(env, state, intakeOpenTask('Luna'), '英文');

  assert.ok(captured.some(p => p.includes('对方常用称谓为「Luna」') && p.includes('严禁使用“王译员/X译员”')), '前台提示词应使用自定义称谓并禁止机械称谓');
  assert.ok(captured.some(p => p.includes('You can call me Luna')), '诊前开场与参考建议提示词应包含 You can call me 自定义称谓');
});

test('模式3（我扮演译员）支持用户输入自定义英文名/中文名并贯通会话提示与 Word 导出', async t => {
  const s = await startServer();
  t.after(s.stop);

  const startResp = await post(s.base, '/api/drill/start', {
    scenario: 'consult',
    interpreterType: 'professional',
    scoringMode: 'ai',
    maxRounds: 1,
    params: {
      disease: '肾结石', country: '美国', language: '英文', gender: '女', age: 35,
      doctorLanguage: '中文', intakePath: 'direct', interpreterName: '林清',
    },
  });
  assert.equal(startResp.status, 200);
  const start = await startResp.json();
  assert.equal(start.settings.interpreterName, '林清');
  assert.ok(start.intakeHint.includes('林清') && start.intakeHint.includes('You can call me 林清'));
  assert.ok(start.intakeTask.includes('林清'));

  await post(s.base, '/api/drill/step', {sessionId: start.sessionId, translation: 'Hi, my name is Lin Qing, you can call me Lin Qing.'});
  await post(s.base, '/api/drill/step', {sessionId: start.sessionId, translation: 'Hello, what brings you in today?'});
  const step3 = await post(s.base, '/api/drill/step', {sessionId: start.sessionId, translation: '我腰痛两天了。'});
  const done = await step3.json();
  assert.ok(done.exportId);

  const docx = await fetch(`${s.base}/api/export/${done.exportId}`);
  const buf = Buffer.from(await docx.arrayBuffer());
  assert.ok(buf.includes(Buffer.from('林清', 'utf8')), '导出的 Word 剧本应使用用户自定义的称谓「林清」');
  assert.ok(!buf.includes(Buffer.from('王译员', 'utf8')), '导出 Word 不得包含“王译员”');
});

test('前端配置栏提供译员自定义称谓输入框与本地记忆契约', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  assert.ok(html.includes('id="interpreterName"'));
  assert.ok(html.includes('id="interpreterNameField"'));
  assert.ok(html.includes('id="interpreterNameList"'));
  assert.ok(js.includes('ami_interpreter_name_v1'));
  assert.ok(js.includes('interpreterName:'));
});
