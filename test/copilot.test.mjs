// 医疗现场 Copilot Phase 1 专项测试
// 覆盖：① 白名单隐私网关 0 字节泄露（姓名/手机号/检验数值/个人诊断绝不出现在发往云端的请求中）
//      ② 本地双语术语库精确匹配 + 中文同音纠错 + 英文模糊纠错 + 科室热词导出
//      ③ 诊前跨文化与高风险提示卡（纯本地）
//      ④ Copilot HTTP API 端到端 & 严禁现场语音回退云端 ASR 的硬护栏
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startServer, post} from './helpers.mjs';
import {extractSafeTags} from '../src/privacy.mjs';
import {matchTerms, correctMedicalText, normalizeEnglishCase, searchGlossary, getHotwords, glossarySize, glossaryStats} from '../src/glossary.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {buildPreVisitBrief, assessPatientRisk} from '../src/copilot.mjs';

function mockLLM(handler) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const out = handler(JSON.parse(rawBody), rawBody);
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

test('白名单隐私网关：姓名、手机号、检验数值、具体诊断原文绝不进入 safeTags', () => {
  const sensitiveText = '患者王大明，男，58岁，电话13812345678，昨日肌酐342 μmol/L、空腹血糖14.2，确诊IgA肾病。穆斯林目前斋月期间，常喝西柚汁，长期吃降压药，明天要做增强CT。';
  const res = extractSafeTags(sensitiveText);
  const joined = res.safeTags.join('|');

  // 隐私与生物信息必须 0 泄露
  assert.ok(!joined.includes('王大明'), '不得包含姓名');
  assert.ok(!joined.includes('13812345678'), '不得包含电话');
  assert.ok(!joined.includes('342'), '不得包含检验数值');
  assert.ok(!joined.includes('14.2'), '不得包含血糖数值');
  assert.ok(!joined.includes('IgA'), '不得包含具体诊断原文');
  assert.equal(res.rawDropped, true);

  // 公开白名单通用标签应准确命中
  assert.ok(res.safeTags.includes('男性患者'));
  assert.ok(res.safeTags.includes('中老年患者'));
  assert.ok(res.safeTags.includes('伊斯兰教（斋月期间）'));
  assert.ok(res.safeTags.includes('常喝西柚汁'));
  assert.ok(res.safeTags.includes('涉及放射类影像检查（CT/X光）'));
  assert.ok(res.safeTags.includes('涉及造影剂检查'));
});

test('assessPatientRisk 发往云端大模型的请求体 0 字节包含敏感原文', async t => {
  let capturedRaw = '';
  const m = await mockLLM((_body, raw) => {
    capturedRaw = raw;
    return {
      reminders: ['注意斋月服药时间与西柚汁相互作用'],
      highRisks: ['造影剂检查前核对过敏史与肾功能'],
      keyPhrases: [{zh: '请问您平时喝西柚汁吗？', en: 'Do you regularly drink grapefruit juice?'}],
    };
  });
  t.after(() => m.close());

  const sensitiveText = '李建国，男，62岁，病历号MR998877，空腹血糖15.8，肌酐410，确诊慢性肾衰竭，穆斯林斋月期间，平时喝西柚汁，准备做磁共振。';
  const out = await assessPatientRisk(m.env, {freeText: sensitiveText, role: 'interpreter'});

  assert.ok(capturedRaw.length > 0, '应仅携带白名单标签调用云端');
  for (const secret of ['李建国', 'MR998877', '15.8', '410', '慢性肾衰竭']) {
    assert.ok(!capturedRaw.includes(secret), `发往云端的请求体严禁出现敏感信息：${secret}`);
  }
  assert.ok(capturedRaw.includes('伊斯兰教（斋月期间）'));
  assert.ok(capturedRaw.includes('常喝西柚汁'));
  assert.ok(out.llmInsights?.reminders?.length >= 1);
  assert.ok(out.riskAlerts.some(r => r.title.includes('MRI')));
});

test('本地双语术语引擎：默认精确保真，显式开启 enableFuzzy 支持中文同音/英文模糊纠错与科室热词导出', () => {
  assert.ok(glossarySize() >= 30, '初始双语医学词典应包含高频术语');

  // 1) 中文同音错字纠错（兼容旧版小模型需显式 enableFuzzy: true）
  const fuzzyZh = matchTerms('患者昨晚突发严重身较痛，小便有雪尿，检查可能需要打造影记。', {dept: '泌尿外科', role: 'interpreter', enableFuzzy: true});
  const zhNames = fuzzyZh.map(x => x.zh);
  assert.ok(zhNames.includes('肾绞痛'), '应同音纠错命中肾绞痛');
  assert.ok(zhNames.includes('血尿'), '应同音纠错命中血尿');
  assert.ok(zhNames.includes('造影剂'), '应同音纠错命中造影剂');
  assert.equal(fuzzyZh.find(x => x.zh === '肾绞痛').corrected, true);

  // 2) 英文精确 + 显式模糊纠错（hydronephrosys → hydronephrosis）
  const fuzzyEn = matchTerms('We should check for hydronephrosys and hematuria first.', {dept: '泌尿外科', role: 'doctor', enableFuzzy: true});
  assert.ok(fuzzyEn.some(x => x.zh === '肾积水' && x.corrected === true), '应模糊纠错命中肾积水');
  assert.ok(fuzzyEn.some(x => x.zh === '血尿' && x.corrected === false), '应精确命中血尿');
  assert.ok(fuzzyEn[0].doctorTip.length > 0, '医生视角术语卡应含外语表达参考');

  // 3) 科室热词导出
  const hot = getHotwords('泌尿外科');
  assert.ok(hot.includes('肾绞痛') && hot.includes('renal colic'));
});

test('诊前跨文化提示卡（纯本地）：准确识别宗教/饮食/禁忌冲突与临床红线', () => {
  const brief = buildPreVisitBrief({
    profile: {religion: '伊斯兰教（斋月期间）', diet: '常喝西柚汁', taboos: '不接受异性医护身体接触', gender: '女', age: 32},
    freeText: '准备安排平扫CT并长期服用降压药',
  });
  assert.ok(brief.cultureAlerts.some(c => c.tag === '伊斯兰教（斋月期间）'));
  assert.ok(brief.cultureAlerts.some(c => c.tag === '常喝西柚汁'));
  assert.ok(brief.cultureAlerts.some(c => c.tag === '不接受异性医护身体接触'));
  assert.ok(brief.riskAlerts.some(r => r.title.includes('妊娠确认')), '育龄女性+放射检查应触发妊娠确认高风险预警');
  assert.ok(brief.riskAlerts.some(r => r.title.includes('斋月')), '斋月+长期用药应触发用药冲突预警');
});

test('Copilot API 端到端 & 严禁现场语音回退云端 ASR 隐私护栏', async t => {
  const s = await startServer({LOCAL_ASR_URL: ''});
  t.after(() => s.stop());

  // 1) /api/copilot/brief
  const rBrief = await post(s.base, '/api/copilot/brief', {
    profile: {religion: '耶和华见证人', department: '泌尿外科'},
  });
  assert.equal(rBrief.status, 200);
  const bData = await rBrief.json();
  assert.ok(bData.cultureAlerts.some(c => c.tag === '耶和华见证人'));

  // 2) /api/copilot/terms（默认精确保真弹词）
  const rTerms = await post(s.base, '/api/copilot/terms', {text: '患者突发肾绞痛伴血尿', dept: '泌尿外科', role: 'interpreter'});
  assert.equal(rTerms.status, 200);
  const tData = await rTerms.json();
  assert.ok(tData.terms.some(x => x.zh === '肾绞痛'));
  assert.ok(tData.terms.some(x => x.zh === '血尿'));

  // 3) /api/copilot/hotwords
  const rHot = await fetch(s.base + '/api/copilot/hotwords?dept=' + encodeURIComponent('泌尿外科'));
  assert.equal(rHot.status, 200);
  const hData = await rHot.json();
  assert.ok(hData.hotwords.includes('输尿管结石'));

  // 4) /api/copilot/assess（干跑模式下返回脱敏标签与云端通用提醒）
  const rAssess = await post(s.base, '/api/copilot/assess', {
    freeText: '王小明，男，55岁，肌酐300，穆斯林斋月期间，常喝西柚汁',
    role: 'doctor',
  });
  assert.equal(rAssess.status, 200);
  const aData = await rAssess.json();
  assert.ok(!aData.sentTags.join('|').includes('王小明'));
  assert.ok(!aData.sentTags.join('|').includes('300'));
  assert.ok(aData.llmInsights?.reminders?.length >= 1);

  // 5) /api/copilot/asr 未配置本机离线 ASR 时必须返回 503，严禁回退云端
  const rAsr = await fetch(s.base + '/api/copilot/asr', {method: 'POST', body: 'fake-audio'});
  assert.equal(rAsr.status, 503);
  const asrErr = await rAsr.json();
  assert.ok(asrErr.error.includes('严禁回退云端'));

  // 6) 若 LOCAL_ASR_URL 误配为外部域名，必须 403 拦截
  const sBad = await startServer({LOCAL_ASR_URL: 'https://cloud.example.com/asr'});
  t.after(() => sBad.stop());
  const rAsrBad = await fetch(sBad.base + '/api/copilot/asr', {method: 'POST', body: 'fake-audio'});
  assert.equal(rAsrBad.status, 403);

  // 7) 合法本机 127.0.0.1 离线 ASR 正常转发 WAV 并返回转写文本
  const localAsr = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({text: '患者有肾绞痛和血尿', bytes: Buffer.concat(chunks).length}));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({port: srv.address().port, close: () => new Promise(r => srv.close(r))}));
  });
  t.after(() => localAsr.close());
  const sLocal = await startServer({LOCAL_ASR_URL: `http://127.0.0.1:${localAsr.port}/asr`});
  t.after(() => sLocal.stop());
  const rAsrOk = await fetch(sLocal.base + '/api/copilot/asr', {
    method: 'POST', headers: {'Content-Type': 'audio/wav'}, body: Buffer.alloc(64),
  });
  assert.equal(rAsrOk.status, 200);
  const asrData = await rAsrOk.json();
  assert.equal(asrData.text, '患者有肾绞痛和血尿');
  assert.equal(asrData.bytes, 64);

  // 8) 默认关闭自动纠偏（ASR_AUTO_CORRECT=0）：字幕原样保真，避免过度纠偏日常英文/中文词；显式开启 ASR_AUTO_CORRECT=1 才启用兼容纠偏
  const localAsrMixed = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({text: 'My brother and teacher had chicken for dinner in the office this evening while waiting.'}));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({port: srv.address().port, close: () => new Promise(r => srv.close(r))}));
  });
  t.after(() => localAsrMixed.close());
  const sDefault = await startServer({LOCAL_ASR_URL: `http://127.0.0.1:${localAsrMixed.port}/asr`});
  t.after(() => sDefault.stop());
  const rDefault = await fetch(sDefault.base + '/api/copilot/asr', {
    method: 'POST', headers: {'Content-Type': 'audio/wav'}, body: Buffer.alloc(64),
  });
  assert.equal(rDefault.status, 200);
  const defData = await rDefault.json();
  assert.equal(defData.text, 'My brother and teacher had chicken for dinner in the office this evening while waiting.');
  assert.equal((defData.corrections || []).length, 0, '默认模式不得将日常英文词误改为医学术语');

  const localAsrTypo = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({text: '患者平时吃安绿地平和二假双瓜，怀疑有头包曲松过敏'}));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({port: srv.address().port, close: () => new Promise(r => srv.close(r))}));
  });
  t.after(() => localAsrTypo.close());
  const sTypo = await startServer({LOCAL_ASR_URL: `http://127.0.0.1:${localAsrTypo.port}/asr`, ASR_AUTO_CORRECT: '1'});
  t.after(() => sTypo.stop());
  const rTypo = await fetch(sTypo.base + '/api/copilot/asr', {
    method: 'POST', headers: {'Content-Type': 'audio/wav', 'X-Copilot-Dept': encodeURIComponent('心血管内科')}, body: Buffer.alloc(64),
  });
  assert.equal(rTypo.status, 200);
  const typoData = await rTypo.json();
  assert.ok(typoData.text.includes('氨氯地平'), '显式开启 ASR_AUTO_CORRECT=1 应纠偏“安绿地平”→“氨氯地平”，实际：' + typoData.text);
  assert.ok(typoData.text.includes('二甲双胍'), '显式开启 ASR_AUTO_CORRECT=1 应纠偏“二假双瓜”→“二甲双胍”，实际：' + typoData.text);
  assert.ok(typoData.text.includes('头孢曲松'), '显式开启 ASR_AUTO_CORRECT=1 应纠偏“头包曲松”→“头孢曲松”，实际：' + typoData.text);
  assert.ok(typoData.corrections.length >= 3);
});

test('扩展权威医学/药物/ICD-11 词库：规模、精准弹词、可选同音纠错与日常对话零误伤', () => {
  const stats = glossaryStats();
  assert.ok(stats.total >= 15000, '融合词库应包含 15,000+ 条权威术语，实际：' + stats.total);
  assert.ok(stats.byCategory.drug >= 1000, '药物词条应 >= 1000，实际：' + stats.byCategory.drug);
  assert.ok(stats.byCategory.disease >= 10000, '疾病词条应 >= 10000，实际：' + stats.byCategory.disease);

  // 1) 显式开启 enableFuzzy 时，复杂临床句同音纠偏 + 弹词（覆盖药物、疾病、检查）
  const noisy = '医生开了安绿地平和阿莫希林，排查急兴兰尾炎和心芳颤动，再查个超生心动图';
  const {correctedText, corrections} = correctMedicalText(noisy, {dept: '心血管内科', enableFuzzy: true});
  assert.ok(correctedText.includes('氨氯地平'));
  assert.ok(correctedText.includes('阿莫西林'));
  assert.ok(correctedText.includes('急性阑尾炎'));
  assert.ok(correctedText.includes('心房颤动'));
  assert.ok(correctedText.includes('超声心动图'));
  assert.ok(corrections.length >= 5);

  const hits = matchTerms(noisy, {dept: '心血管内科', role: 'interpreter', limit: 10, enableFuzzy: true});
  const zhSet = new Set(hits.map(h => h.zh));
  for (const expected of ['氨氯地平', '阿莫西林', '急性阑尾炎', '心房颤动', '超声心动图']) {
    assert.ok(zhSet.has(expected), `应弹出候选词「${expected}」，实际命中：${[...zhSet].join('、')}`);
  }
  const afib = hits.find(h => h.zh === '心房颤动');
  assert.ok(afib.en.toLowerCase().includes('atrial fibrillation'));
  assert.ok(afib.code || afib.source, '扩展词条应携带权威出处或 ICD-11 编码');

  // 2) 日常对话与医学科普口语零误伤（无论默认模式还是开启 enableFuzzy，均不得误改写）
  const casual = '您好，我今天有点不舒服，大概有一个月没睡好了，请问怎么挂号，谢谢医生';
  const casualRes = correctMedicalText(casual, {enableFuzzy: true});
  assert.equal(casualRes.correctedText, casual, '日常问诊寒暄不得被同音误替换：' + JSON.stringify(casualRes.corrections));
  assert.equal(casualRes.corrections.length, 0);

  const realWorldSamples = [
    '要请开窗，请通风。还没有接种疫苗的，建议尽早的去接种流感疫苗，因为流感它可以流行到明年。',
    '还有一种更严重的情况，它可能会攻击我们的心脏，导致病毒性心肌炎。',
    '五点二万人因为流感出现超额死亡，所以流感它并不是小感冒，是真的会死人的。普通的感冒它主要攻击上呼吸道。',
    '把毛巾泡在水中，别心急，我真就不去了，未经允许不要迈向那一步。',
  ];
  for (const s of realWorldSamples) {
    for (const enableFuzzy of [false, true]) {
      const r = correctMedicalText(s, {enableFuzzy});
      assert.equal(r.correctedText, s, `中文常规表达不得被过度纠偏(fuzzy=${enableFuzzy})：「${s}」→「${r.correctedText}」(${JSON.stringify(r.corrections)})`);
      assert.equal(r.corrections.length, 0);
    }
  }
  const fluHits = matchTerms('还有一种更严重的情况，它可能会攻击我们的心脏，是真的会死人的，请开窗通风。', {role: 'interpreter', enableFuzzy: true});
  const fluNames = fluHits.map(x => x.zh);
  assert.ok(!fluNames.includes('喙肱肌'), '“会攻击”不得误弹“喙肱肌”');
  assert.ok(!fluNames.includes('痛风'), '“通风”不得误弹“痛风”');
  assert.ok(!fluNames.includes('湿疹'), '“是真的”不得误弹“湿疹”');

  // 3) 毫秒级性能基线：100 次查询总耗时 < 250ms
  const t0 = Date.now();
  for (let i = 0; i < 100; i++) {
    matchTerms(noisy, {dept: '心血管内科', limit: 8});
  }
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 250, `100 次匹配耗时过长：${elapsed}ms`);
});

test('英文 ASR 默认保真零过度纠偏（保留大小写规范与英美拼写归一），显式 enableFuzzy 兼容旧模型', () => {
  // 1) 无损英文全大写转小写，保留医学缩写
  const norm = normalizeEnglishCase('THE PATIENT NEEDS A CT MRI ECG CBC AND HBA1C TEST FOR COPD AND HIV');
  assert.equal(norm, 'the patient needs a CT MRI ECG CBC and HbA1c test for COPD and HIV');

  // 2) 默认模式：常见日常英文词 100% 零篡改、零误弹医学术语（彻底根治 chicken→cocaine / brother→proteinuria / waiting→fainting 等过度纠偏）
  const everydayEn = 'My brother, sister, student, and teacher had chicken for dinner in the office this evening while waiting, running, calling, and talking about the future and October today; nothing someone said mattered anymore.';
  const defRes = correctMedicalText(everydayEn);
  assert.equal(defRes.correctedText, everydayEn, '默认模式不得改写日常英文句子：' + JSON.stringify(defRes.corrections));
  assert.equal(defRes.corrections.length, 0);
  const defHits = matchTerms(everydayEn, {limit: 12});
  assert.equal(defHits.length, 0, '默认模式日常英文不得误弹医学术语：' + JSON.stringify(defHits.map(x => `${x.zh}(${x.en})`)));

  // 3) 默认模式：真实英文临床词（含英美拼写归一 & 全大写转小写）精准弹词且不篡改原文
  const cleanClinical = correctMedicalText('PATIENT HAS HAEMATURIA AND OEDEMA AND TAKES PARACETAMOL AND AMOXICILLIN');
  assert.equal(cleanClinical.correctedText, 'patient has haematuria and oedema and takes paracetamol and amoxicillin');
  assert.equal(cleanClinical.corrections.length, 0);
  const clinicalHits = matchTerms(cleanClinical.correctedText, {limit: 10}).map(x => x.zh);
  for (const z of ['血尿', '水肿', '阿莫西林']) {
    assert.ok(clinicalHits.includes(z), `默认精确+英美归一应命中「${z}」，实际：${clinicalHits.join('、')}`);
  }

  // 4) 显式开启 enableFuzzy=true：兼容旧版 SenseVoice 严重误听（单字、多词、拆分、英式拼写）
  const cases = [
    ['DOES THE PATIENT HAVE HEMATTURIA OR HYDRONEPHROSYS', ['血尿', '肾积水']],
    ['WE PRESCRIBED AOXCILIN AND IV PROFEN FOR NUONIA', ['阿莫西林', '布洛芬', '肺炎']],
    ['PLEASE ORDER AN ECHCOARTDIOGRAM FOR HYPEOTENSION', ['超声心动图', '高血压']],
    ['RULE OUT ATRIOL FIBRILATION MOARDIAL INFARCCTION AND PULINARY EMBLISM', ['心房颤动', '心肌梗死', '肺栓塞']],
    ['CHECK HE MATERIA PROTEN AREA AND SCHEDULE COLON OSOSCCOPY', ['血尿', '蛋白尿', '结肠镜']],
    ['PATIENT HAS HAEMATURIA AND OEDEMA WITH METRX EATE', ['血尿', '水肿', '甲氨蝶呤']],
  ];
  for (const [raw, expectedZhs] of cases) {
    const corr = correctMedicalText(raw, {enableFuzzy: true});
    assert.ok(corr.correctedText === corr.correctedText.replace(/[A-Z]+/g, m => ['CT', 'MRI', 'ECG', 'EKG', 'CBC', 'ICU', 'HIV', 'COPD'].includes(m) ? m : m.toLowerCase()), '输出应已完成小写规范化：' + corr.correctedText);
    const hits = matchTerms(corr.correctedText, {limit: 12, enableFuzzy: true});
    const zhSet = new Set(hits.map(h => h.zh));
    for (const z of expectedZhs) {
      assert.ok(zhSet.has(z) || [...zhSet].some(x => x.includes(z)), `句子「${raw}」纠偏为「${corr.correctedText}」后应命中「${z}」，实际：${[...zhSet].join('、')}`);
    }
  }

  // 5) 全大写日常英文零误伤（不得把 OR/WE/TO/IN/HE/IV 误命中成英文缩写术语）
  const casualEn = 'WE WANT TO CHECK IF HE OR SHE IS IN GOOD CONDITION';
  const casualCorr = correctMedicalText(casualEn);
  assert.equal(casualCorr.correctedText, casualEn.toLowerCase());
  assert.equal(casualCorr.corrections.length, 0);
  const casualHits = matchTerms(casualCorr.correctedText, {limit: 10});
  assert.equal(casualHits.length, 0, '日常英文不得误命中术语缩写：' + JSON.stringify(casualHits.map(x => `${x.zh}(${x.en})`)));

  // 6) 合法医学词保护：creatinine 不得被误纠偏成 proteinuria
  const creat = correctMedicalText('You have elevated creatinine in protonuria.', {enableFuzzy: true});
  assert.ok(creat.correctedText.includes('creatinine'), '合法词 creatinine 不得被覆盖：' + creat.correctedText);
  assert.ok(creat.correctedText.includes('proteinuria'), '错拼词 protonuria 应纠偏为 proteinuria：' + creat.correctedText);
  const creatHits = matchTerms(creat.correctedText, {limit: 10, enableFuzzy: true}).map(x => x.zh);
  assert.ok(creatHits.includes('肾功能') && creatHits.includes('蛋白尿'), '应同时命中肾功能与蛋白尿：' + creatHits.join('、'));
});

test('扩充多专科词库（19,800+ 含中医）与手动查词/修正术语 API + UI 契约', async t => {
  const stats = glossaryStats();
  assert.ok(stats.total >= 19500, '扩充后融合词库应 >= 19,500 条，实际：' + stats.total);
  assert.ok(stats.byCategory.drug >= 1050, '药物词条应 >= 1,050，实际：' + stats.byCategory.drug);
  assert.ok(stats.byCategory.disease >= 13500, '疾病词条应 >= 13,500，实际：' + stats.byCategory.disease);

  // 1) searchGlossary 直测：前缀、错拼、拼音、ICD-11
  assert.ok(searchGlossary('amox').some(x => x.en.toLowerCase().includes('amoxicillin')));
  assert.ok(searchGlossary('hematurea').some(x => x.zh === '血尿'));
  assert.ok(searchGlossary('erjiashuanggua').some(x => x.zh === '二甲双胍'));
  assert.ok(searchGlossary('BC81').some(x => x.zh.includes('心房颤动') || (x.code || '').startsWith('BC81')));
  assert.ok(searchGlossary('心肾不交').some(x => x.zh === '心肾不交'), '应支持中医专科术语检索');

  // 2) /api/copilot/search（保持模糊容错）& /api/copilot/terms & /api/copilot/asr（默认无损小写保真，显式 ASR_AUTO_CORRECT=1 才启用旧小模型模糊纠偏）
  const mockAsr = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({text: 'THE PATIENT TOOK AMOXICILLIN AND NEEDS A CT FOR HYPERTENSION'}));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({port: srv.address().port, close: () => new Promise(r => srv.close(r))}));
  });
  t.after(() => mockAsr.close());
  const s = await startServer({LOCAL_ASR_URL: `http://127.0.0.1:${mockAsr.port}/asr`});
  t.after(() => s.stop());

  const rSearch = await fetch(s.base + '/api/copilot/search?q=hematurea&role=doctor');
  assert.equal(rSearch.status, 200);
  const sData = await rSearch.json();
  assert.ok(sData.items.some(x => x.zh === '血尿'));

  const rTerms = await post(s.base, '/api/copilot/terms', {text: 'CHECK COLONOSCOPY AND ECG', role: 'interpreter'});
  assert.equal(rTerms.status, 200);
  const tData = await rTerms.json();
  assert.ok(tData.correctedText.includes('colonoscopy'));
  assert.ok(tData.correctedText.includes('ECG'));
  assert.ok(tData.terms.some(x => x.zh.includes('结肠镜')));

  const rAsr = await fetch(s.base + '/api/copilot/asr', {
    method: 'POST', headers: {'Content-Type': 'audio/wav'}, body: Buffer.alloc(64),
  });
  assert.equal(rAsr.status, 200);
  const asrData = await rAsr.json();
  assert.ok(asrData.text.startsWith('the patient took '), 'ASR 输出应为小写：' + asrData.text);
  assert.ok(asrData.text.includes('amoxicillin'), 'ASR 应原样保真输出英文药物：' + asrData.text);
  assert.ok(asrData.text.includes('CT'), 'ASR 输出应保留大写 CT 缩写：' + asrData.text);
  assert.ok(asrData.text.includes('hypertension'), 'ASR 应原样保真输出英文疾病：' + asrData.text);

  // 3) 前端手动查词、单句字幕修正与可折叠多维术语卡 UI 契约
  const pubDir = path.resolve('public');
  const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');
  assert.ok(html.includes('id="copilotTermSearchInput"'));
  assert.ok(html.includes('id="copilotTermSearchResults"'));
  assert.ok(js.includes('/api/copilot/search?'));
  assert.ok(js.includes('openCopilotSubEditor'));
  assert.ok(js.includes('copilotSubEditBtn'));
  assert.ok(js.includes('class="termMore"') && js.includes('termIpa') && js.includes('termRelBtn'));
  assert.ok(js.includes('/api/copilot/term-detail'));
});

test('术语通俗化多维扩展：IPA 音标、病因/并发症/同类关联术语离线覆盖与长尾按需补充', async t => {
  const stats = glossaryStats();
  assert.ok(stats.total >= 22000, '37 本教材融合词库应 >= 22,000 条，实际：' + stats.total);
  assert.ok(stats.richCount >= 400, '离线多维精编词条应 >= 400 条，实际：' + stats.richCount);

  // 1) Tier 1 核心词具备完整维度：音标 + 通俗中英 + 病因 + 并发症 + 关联术语
  const hits = matchTerms('患者出现肾绞痛和血尿，怀疑输尿管结石', {dept: '泌尿外科', role: 'interpreter'});
  const colic = hits.find(x => x.zh === '肾绞痛');
  assert.ok(colic, '应命中肾绞痛');
  assert.ok(colic.phonetic && colic.phonetic.startsWith('/'), '应包含 IPA 音标：' + colic.phonetic);
  assert.ok(colic.plainZh.length >= 8 && colic.plainEn.length >= 8, '应包含通俗中英解释');
  assert.ok(colic.causes.length >= 8, '应包含起病原因：' + colic.causes);
  assert.ok(colic.complications.length >= 8, '应包含并发症/风险：' + colic.complications);
  assert.ok(Array.isArray(colic.relatedTerms) && colic.relatedTerms.length >= 2, '应包含同类关联术语');
  assert.equal(colic.hasRichDetail, true);

  // 2) 长尾 Tier 2 词条自动兜底：非空通俗提示 + 本地关联术语 + 离线 IPA 音标
  const longTail = searchGlossary('acute appendicitis', {limit: 5}).find(x => x.zh === '急性阑尾炎');
  assert.ok(longTail, '应检出急性阑尾炎');
  assert.ok(longTail.plainZh.length >= 8, '长尾词也应有非空通俗解释');
  assert.ok(longTail.phonetic.startsWith('/'), '应具备离线 IPA 音标：' + longTail.phonetic);
  assert.ok(longTail.relatedTerms.length >= 2, '应具备本地推断或精编同类关联术语');

  // 3) POST /api/copilot/term-detail 端到端（干跑模式返回完整多维解读且仅接收公开词条名）
  const s = await startServer({DRY_RUN: '1'});
  t.after(() => s.stop());
  const rDet = await post(s.base, '/api/copilot/term-detail', {zh: '急性咽炎', en: 'acute pharyngitis', category: '疾病', dept: '耳鼻喉科'});
  assert.equal(rDet.status, 200);
  const dDet = await rDet.json();
  assert.ok(dDet.term.plainZh && dDet.term.causes && dDet.term.complications && dDet.term.phonetic);
});
