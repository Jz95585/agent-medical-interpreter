import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startServer, post} from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('模式1 自动演练 SSE：医生提及解剖/影像知识点时实时推送 visual_aid 事件且会话级去重', async t => {
  let docCall = 0;
  const llmSrv = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const reqJson = JSON.parse(body);
        const sys = reqJson.messages?.[0]?.content || '';
        const usr = reqJson.messages?.[1]?.content || '';
        let reply = 'CONTINUE';
        if (usr.includes('生成患者信息') || sys.includes('信息生成')) {
          reply = JSON.stringify({
            name: 'John', gender: '男', age: 42, country: '美国', language: '英文',
            personality: '温和', health_literacy: '一般',
            disease_info: {disease_type: '肾结石', symptoms: ['腰痛', '血尿'], medical_history: '无既往史'},
          });
        } else if (sys.includes('鉴别诊断教学过程审核员')) {
          reply = JSON.stringify({allowed: true});
        } else if (usr.includes('是否应该终止') || sys.includes('管理者')) {
          reply = docCall >= 2 ? 'TERMINATE' : 'CONTINUE';
        } else if (usr.includes('诊断和治疗方案') || usr.includes('sufficient')) {
          reply = JSON.stringify({diagnosis: '肾结石', treatment: '止痛并影像检查', sufficient: true, reason: ''});
        } else if (usr.includes('medicalKnowledge') || usr.includes('scenarioPatterns')) {
          reply = JSON.stringify({medicalKnowledge: '肾结石说明', workflow: '问诊流程', terminology: [], languagePoints: [], scenarioPatterns: []});
        } else if (sys.includes('医生') || sys.includes('主治')) {
          docCall += 1;
          reply = docCall === 1
            ? '我们怀疑您有肾结石，先结合肾与输尿管造影检查来明确结石位置。'
            : '接下来我们还要再复查一次肾与输尿管造影，并评估肾脏CT表现。TERMINATE';
        } else if (sys.includes('患者')) {
          reply = 'I understand, doctor. Thank you for explaining.';
        } else if (sys.includes('评判') || usr.includes('accuracy_medical_knowledge')) {
          reply = JSON.stringify({
            accuracy_medical_knowledge: 5, accuracy_information_integrity: 5,
            technique_discourse_management: 5, technique_use_of_person: 5,
            technique_cultural_interpretation: 5, ethics_role_boundaries: 5,
            ethics_impartiality: 5, effectiveness_trust_building: 5,
            effectiveness_fluency: 5, empathy_expression: 5, ethics_decision: 5,
            comment: '准确', revision: '', polish: '', key_point: '术语准确',
          });
        } else if (sys.includes('口译员')) {
          reply = 'We suspect kidney stones and will check with a kidney and ureter imaging scan.';
        } else {
          reply = JSON.stringify({ok: true, pass: true, bad: false, familiar: true, overreach: false, unsupported: [], violations: []});
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({choices: [{message: {content: reply}, finish_reason: 'stop'}]}));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({port: srv.address().port, close: () => new Promise(r => srv.close(r))}));
  });
  t.after(() => llmSrv.close());

  const s = await startServer({
    DRY_RUN: '0',
    AMI_BASE_URL: `http://127.0.0.1:${llmSrv.port}/v1`,
    AMI_API_KEY: 'test-key',
  });
  t.after(() => s.stop());

  const resp = await post(s.base, '/api/auto', {
    scenario: 'consult',
    interpreterType: 'professional',
    maxRounds: 2,
    params: {doctorLanguage: '中文', language: '英文', disease: '肾结石', department: '泌尿外科', intakePath: 'direct'},
  });
  assert.equal(resp.status, 200);
  const sseText = await resp.text();
  const events = sseText
    .split('\n\n')
    .map(chunk => chunk.replace(/^data:\s*/, '').trim())
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);

  const visualEvents = events.filter(e => e.type === 'visual_aid');
  assert.ok(visualEvents.length >= 1, `医生提及肾与输尿管造影时应实时推送 visual_aid SSE 事件：${JSON.stringify(events.filter(e => e.type === 'error' || e.type === 'message' || e.type === 'done'))}`);
  const allIds = visualEvents.flatMap(e => e.images.map(im => im.id));
  assert.equal(allIds.length, new Set(allIds).size, '同一场对话内不得重复推送同一张教材配图');
  const firstImg = visualEvents[0].images[0];
  assert.ok(firstImg.imageUrl.startsWith('/kb-images/'));
  assert.ok(firstImg.patientExplainZh && firstImg.patientExplainEn);
  assert.ok(firstImg.sourceLabel.includes('《'));

  // 清理生成的存档文件
  const doneEv = events.find(e => e.type === 'done');
  if (doneEv?.saved) fs.rmSync(path.join(ROOT, 'output', doneEv.saved), {force: true});
});

test('Copilot /api/copilot/terms 实时字幕同步唤起教材配图与冷却去重', async t => {
  const s = await startServer();
  t.after(() => s.stop());

  const r1 = await post(s.base, '/api/copilot/terms', {
    text: '患者膝关节疼痛明显，我们先对照膝关节解剖结构和韧带示意图给您解释',
    dept: '骨科',
    role: 'interpreter',
  });
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.ok(Array.isArray(d1.visualAids) && d1.visualAids.length >= 1, '应实时唤起膝关节配图');
  const shownId = d1.visualAids[0].id;

  // 传入 excludeImageIds 冷却去重
  const r2 = await post(s.base, '/api/copilot/terms', {
    text: '还是看看膝关节解剖结构',
    dept: '骨科',
    role: 'interpreter',
    excludeImageIds: [shownId],
  });
  const d2 = await r2.json();
  assert.ok(!(d2.visualAids || []).some(v => v.id === shownId), 'excludeImageIds 中的图片不得重复弹出');

  // 日常寒暄不弹图
  const r3 = await post(s.base, '/api/copilot/terms', {
    text: '您好，请坐，谢谢医生',
    dept: '骨科',
    role: 'interpreter',
  });
  const d3 = await r3.json();
  assert.equal((d3.visualAids || []).length, 0);
});

test('前端三方共享图鉴视图与大图灯箱结构完整', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(html.includes('id="visualAidDock"') && html.includes('id="visualModal"'));
  assert.ok(html.includes('id="copilotVisualList"') && html.includes('id="vmExplainZh"') && html.includes('id="vmExplainEn"'));
  assert.ok(js.includes("case 'visual_aid':") && js.includes('function pushVisualAids') && js.includes('function openVisualModal'));
});
