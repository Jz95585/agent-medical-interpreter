import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startServer, post} from './helpers.mjs';
import {ethicsSystemBlock, searchEthics, listEthics, ethicsSources} from '../src/ethics.mjs';
import {interpreterSystem} from '../src/agents.mjs';

test('职业口译伦理知识库完整性与权威来源溯源', () => {
  const items = listEthics();
  const sources = ethicsSources();
  assert.ok(items.length >= 15, '应包含至少 15 条核心职业伦理规范，实际：' + items.length);
  assert.ok(sources.imia_code_2006 && sources.ncihc_sop_2005 && sources.chia_2017 && sources.iso_21998_2020);
  for (const it of items) {
    assert.ok(it.id && it.title && it.summary, `条款字段完整: ${it.id}`);
    assert.ok(it.rules.length >= 2, `条款应有可执行细则: ${it.id}`);
    assert.ok(it.citationText.length > 5, `条款应有真实权威出处与页码: ${it.id}`);
  }
});

test('ethicsSystemBlock 与 interpreterSystem 底层设定注入（含双角色规范）', () => {
  const proBlock = ethicsSystemBlock('professional');
  assert.ok(proBlock.includes('IMIA') && proBlock.includes('ISO 21998:2020'));
  assert.ok(proBlock.includes('严格保密') && proBlock.includes('角色边界'));
  assert.ok(!proBlock.includes('NCIHC Standard 18'), '普通职业译员不注入双角色专属条目');

  const dualBlock = ethicsSystemBlock('dual');
  assert.ok(dualBlock.includes('NCIHC Standard 18'), '双角色护士译员应注入 NCIHC Standard 18 规范');

  const baseState = {
    settings: {interpreterType: 'professional', doctorLanguage: '中文'},
    patientInfo: {language: '英文'},
    interpreter: {name: '林译员'},
  };
  const proPrompt = interpreterSystem(baseState);
  assert.ok(proPrompt.includes('职业医疗口译伦理核心准则'));
  assert.ok(proPrompt.includes('角色边界'));

  const dualPrompt = interpreterSystem({...baseState, settings: {...baseState.settings, interpreterType: 'dual'}});
  assert.ok(dualPrompt.includes('双角色规范（NCIHC Standard 18）'));
});

test('searchEthics 按场景精准召回对应伦理条文与真实出处页码', () => {
  const consent = searchEthics('医生让我直接视译手术知情同意书给患者签字，可以吗？', 3);
  assert.equal(consent[0]?.id, 'sight_translation_consent');
  assert.ok(consent[0].citationText.includes('Standard 22'));

  const boundary = searchEthics('患者直接问我这个药该不该吃、有没有副作用，我可以代答吗？', 3);
  assert.equal(boundary[0]?.id, 'role_boundaries');
  assert.ok(boundary[0].citationText.includes('IMIA'));

  const dual = searchEthics('双角色护士口译员可以在患者面前和医生私下沟通吗？', 3);
  assert.equal(dual[0]?.id, 'dual_role_standards');
  assert.ok(dual[0].citationText.includes('Standard 18'));

  const culture = searchEthics('遇到穆斯林患者斋月服药的文化冲突，译员怎么澄清？', 3);
  assert.equal(culture[0]?.id, 'cultural_mediation');
  assert.ok(culture[0].citationText.includes('CHIA'));

  const conf = searchEthics('口译时的笔记要不要销毁，涉及患者隐私保密怎么处理？', 3);
  assert.equal(conf[0]?.id, 'confidentiality');
  assert.ok(conf[0].citationText.includes('ISO 21998:2020'));
});

test('GET /api/ethics 与 POST /api/ask 联动伦理规范库检索并返回真实标准出处', async t => {
  // 模拟一个真实 LLM 服务端，验证 /api/ask 发给模型的 prompt 包含伦理检索条文并返回 [1] 引用
  const captured = [];
  const llmSrv = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const reqBody = JSON.parse(body);
        captured.push(reqBody);
        const promptText = reqBody.messages?.[1]?.content || '';
        const refMatch = promptText.match(/\[(\d+)\]\s*职业伦理规范·《视译规范与知情同意书处理》/);
        const refNum = refMatch ? refMatch[1] : '1';
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          choices: [{
            message: {content: `根据医疗口译职业伦理规范，面对复杂手术知情同意书时，口译员不应独立视译，而应请医生口头解释后再同步口译 [${refNum}]。`},
            finish_reason: 'stop',
          }],
        }));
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

  // 1) GET /api/ethics 全量与关键词查询
  const rAll = await fetch(s.base + '/api/ethics');
  assert.equal(rAll.status, 200);
  const allData = await rAll.json();
  assert.ok(allData.count >= 15);

  const rQ = await fetch(s.base + '/api/ethics?q=' + encodeURIComponent('知情同意 视译'));
  assert.equal(rQ.status, 200);
  const qData = await rQ.json();
  assert.equal(qData.items[0]?.id, 'sight_translation_consent');

  // 2) POST /api/ask 提问伦理规范问题，验证模型上下文注入与 sources 返回
  const rAsk = await post(s.base, '/api/ask', {
    question: '医生让我直接视译手术知情同意书，符合职业伦理吗？',
    doctorLanguage: '中文',
    patientLanguage: '英文',
  });
  assert.equal(rAsk.status, 200);
  const askData = await rAsk.json();
  assert.ok(captured.length === 1);
  const userPrompt = captured[0].messages[1].content;
  assert.ok(userPrompt.includes('职业伦理规范'), '应将检索到的伦理规范注入助教上下文');
  assert.ok(userPrompt.includes('Standard 22'), '应携带真实标准条款号');
  assert.ok(askData.sources.some(src => src.kind === 'ethics' && src.id === 'sight_translation_consent'),
    '回答引用 [1] 后 sources 应返回对应伦理规范出处');
});
