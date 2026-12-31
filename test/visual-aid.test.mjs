import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startServer, post} from './helpers.mjs';
import {searchImages, search3dModels, selectVisualAidWithContext, hasMedicationMention, hasDoctorVisualIntent} from '../src/image-kb.mjs';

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
        } else if (sys.includes('配图相关性裁判')) {
          // 模拟 LLM 上下文裁判：从候选列表中选中最贴合肾结石/输尿管的配图（首个候选 ID）
          const m = /id="([^"]+)"/.exec(usr);
          reply = JSON.stringify({selectedId: m ? m[1] : null, reason: '与当前肾结石造影讲解高度相关'});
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
  assert.ok(visualEvents.every(e => e.speaker === 'doctor'), '非用药患者话轮绝不应唤起解剖/影像图，应全部由医生话轮提供');
  const allIds = visualEvents.flatMap(e => e.images.map(im => im.id));
  assert.equal(allIds.length, new Set(allIds).size, '同一场对话内不得重复推送同一张教材配图');
  const firstImg = visualEvents[0].images[0];
  assert.ok(firstImg.imageUrl.startsWith('/kb-images/') || firstImg.is3d);
  assert.ok(firstImg.patientExplainZh && firstImg.patientExplainEn);
  assert.ok(firstImg.sourceLabel?.includes('《') || firstImg.is3d);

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

test('对话配图 RAG 相关性门控：泌尿外科提腰痛/X光/CT/超声绝不误唤起骨科膝关节、妇科超声或口腔/眼科CT', () => {
  // 1) 泌尿外科讨论腰痛、背痛、X光、CT：绝不能唤起膝关节骨关节炎、腰椎间盘突出、腮腺瘤或视网膜母细胞瘤
  const uroCases = [
    '我右侧腰痛很厉害，昨晚就开始背痛了',
    '我右侧腰痛，先拍个X光片或者做个CT检查看看',
    '您做过X光或者CT检查吗，我先给您拍个片子看看结石位置',
  ];
  for (const q of uroCases) {
    const imgs = searchImages(q, {dept: '泌尿外科', limit: 3, minScore: 16, strictDept: true});
    const m3ds = search3dModels(q, {dept: '泌尿外科', limit: 2, minScore: 18, strictDept: true});
    assert.ok(!imgs.some(x => /膝关节|骨关节炎|腰椎|腮腺|视网膜|子宫|卵巢/.test(x.title)), `泌尿外科语句「${q}」误唤起跨科配图：${imgs.map(x => x.title).join('、')}`);
    assert.ok(!m3ds.some(x => x.id === '3d_knee' || x.id === '3d_uterus'), `泌尿外科语句「${q}」误唤起跨科 3D 模型：${m3ds.map(x => x.title).join('、')}`);
  }

  // 2) 泌尿外科提及“超声显示右侧肾结石”：只唤起泌尿相关配图/3D，绝不误弹妇科子宫/卵巢超声
  const uroStone = searchImages('您的超声显示右侧肾结石，平时排尿痛不痛？', {dept: '泌尿外科', limit: 3, minScore: 16, strictDept: true});
  assert.ok(uroStone.some(x => /肾|输尿管/.test(x.title)), '应精准召回肾/输尿管配图');
  assert.ok(!uroStone.some(x => /子宫|卵巢|妇科/.test(x.title)), '不得误唤起妇科超声图：' + uroStone.map(x => x.title).join('、'));

  // 3) 内分泌科讨论糖尿病胰岛素+视力模糊：只命中胰腺/胰岛，不串台甲状腺眼病
  const endo = searchImages('我血糖高，需要打胰岛素，平时视力有点模糊', {dept: '内分泌科', limit: 3, minScore: 16, strictDept: true});
  assert.ok(endo.some(x => /胰腺|胰岛/.test(x.title)));
  assert.ok(!endo.some(x => /甲状腺|角膜|眼球/.test(x.title)), '不得误弹甲状腺眼病/眼科图：' + endo.map(x => x.title).join('、'));

  // 4) 骨科明确讨论膝关节骨关节炎与全膝置换：正常精准命中膝关节配图与 3D 膝关节
  const ortho = searchImages('患者膝关节骨关节炎明显，准备评估人工全膝关节置换术后X线', {dept: '骨科', limit: 3, minScore: 16, strictDept: true});
  assert.ok(ortho[0]?.title.includes('膝关节骨关节炎'), '骨科应精准命中膝关节骨关节炎配图');
});

test('角色隔离 + 两阶段 LLM 上下文裁判：非用药患者/译员不弹图，同科异病可被裁判果断否决（宁缺毋滥）', async t => {
  // 1) 患者非用药话轮 & 译员话轮：即使直呼肾结石/膝关节也绝不唤起教材解剖/影像图，且零模型调用
  let llmCalls = 0;
  let judgeResponse = {selectedId: null, reason: '当前无高度贴合配图'};
  const llmSrv = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      llmCalls++;
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({choices: [{message: {content: JSON.stringify(judgeResponse)}, finish_reason: 'stop'}]}));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({port: srv.address().port, close: () => new Promise(r => srv.close(r))}));
  });
  t.after(() => llmSrv.close());
  const env = {DRY_RUN: '0', AMI_BASE_URL: `http://127.0.0.1:${llmSrv.port}/v1`, AMI_API_KEY: 'test-key'};

  // 患者描述症状/器官（未提用药）：直接拦截，不调模型、不弹图
  const patNoMed = await selectVisualAidWithContext(env, {
    speaker: 'patient',
    text: 'I have severe kidney stone pain and my knee hurts too.',
    dept: '泌尿外科',
    disease: '肾结石',
  });
  assert.deepEqual(patNoMed, []);
  assert.equal(llmCalls, 0);

  // 患者提到用药信息（方案 B：仅检索 medication 分类，当前库无药图时不硬凑解剖/影像图）
  assert.equal(hasMedicationMention('I have been taking ibuprofen 200 mg and using an asthma inhaler.'), true);
  const patWithMed = await selectVisualAidWithContext(env, {
    speaker: 'patient',
    text: '我每天吃布洛芬止痛药，还在用胰岛素注射笔和哮喘吸入器',
    dept: '内分泌科',
    disease: '糖尿病',
  });
  assert.deepEqual(patWithMed, [], '方案 B：无 medication 专用图时绝不能拿胰腺解剖/核医学图硬凑');
  assert.equal(llmCalls, 0);

  // 译员话轮永不触发
  const interpTurn = await selectVisualAidWithContext(env, {
    speaker: 'interpreter',
    text: '医生说要看肾与输尿管造影示意图',
    dept: '泌尿外科',
    disease: '肾结石',
  });
  assert.deepEqual(interpTurn, []);
  assert.equal(llmCalls, 0);

  // 医生纯寒暄/无视觉意图话轮：直接跳过，不调模型
  assert.equal(hasDoctorVisualIntent('您好，请坐，昨晚休息得怎么样？'), false);
  const docGreeting = await selectVisualAidWithContext(env, {
    speaker: 'doctor',
    text: '您好，请坐，昨晚休息得怎么样？',
    dept: '泌尿外科',
    disease: '肾结石',
  });
  assert.deepEqual(docGreeting, []);
  assert.equal(llmCalls, 0);

  // 2) 医生讲解话轮：LLM 裁判发现候选与上下文不符（如肾结石遇到肾结核/膀胱癌）返回 null → 宁缺毋滥，0 弹图
  judgeResponse = {selectedId: null, reason: '候选为肾结核或膀胱癌，与当前肾结石语境不符'};
  const docRejected = await selectVisualAidWithContext(env, {
    speaker: 'doctor',
    text: '我们怀疑您有肾结石，先评估一下肾与输尿管的情况',
    dept: '泌尿外科',
    disease: '肾结石',
    recentLog: [{role: 'patient', content: '右侧腰部绞痛两天了'}],
  });
  assert.equal(llmCalls, 1, '有候选的医生讲解话轮应调用 LLM 上下文裁判');
  assert.deepEqual(docRejected, [], '裁判否决时必须宁缺毋滥，不弹出任何图');

  // 3) 医生讲解话轮：LLM 裁判选中高相关候选 → 精确返回该张图并附 matchReason
  const realCands = searchImages('我们怀疑您有肾结石，先结合肾与输尿管造影检查来明确结石位置', {dept: '泌尿外科', limit: 3, minScore: 16, strictDept: true});
  assert.ok(realCands.length >= 1);
  judgeResponse = {selectedId: realCands[0].id, reason: '直接展示肾与输尿管位置，辅助解释结石检查'};
  const docApproved = await selectVisualAidWithContext(env, {
    speaker: 'doctor',
    text: '我们怀疑您有肾结石，先结合肾与输尿管造影检查来明确结石位置',
    dept: '泌尿外科',
    disease: '肾结石',
    recentLog: [{role: 'patient', content: '右侧腰部绞痛两天了'}],
  });
  assert.equal(docApproved.length, 1);
  assert.equal(docApproved[0].id, realCands[0].id);
  assert.match(docApproved[0].matchReason, /肾与输尿管/);
});
