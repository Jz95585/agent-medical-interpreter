// 2026-12-02 问题剧本反馈与测试需求专项回归测试
// 覆盖：① 译员未翻译/语种错乱的最小上下文兜底 + 多语种提示词
//      ② 评判员未翻译/语种错误代码级硬拦截（杜绝原样复制打 100 分）
//      ③ 诊前接入 reception 路径任务与评分对齐（不再误判自我介绍/核身为增译）
//      ④ 医患同语种（如英语 vs 英文）自动免译员直通对话（模式1）与拦截（模式3）
//      ⑤ 医生性别/年龄妊娠常识合规过滤（男性/已否认妊娠不问怀孕）+ 患者既往症确定性约束
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {startServer, post, root} from './helpers.mjs';

async function readSSE(res) {
  const txt = await res.text();
  return txt.split('\n\n').map(b => b.split('\n').find(l => l.startsWith('data: '))).filter(Boolean).map(l => JSON.parse(l.slice(6)));
}
import {
  normalizeLang, isSameLang, interpreterTurn, interpreterSystem,
  judgeTurn, judgeSystem, doctorSystem, SAFE_REDLINES,
  verifyOperationalAdvice, intakeReceptionTask, makePatientInfo, genTeaching,
} from '../src/agents.mjs';
import {buildScriptDocx} from '../src/docx.mjs';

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

function makeState(overrides = {}) {
  return {
    settings: {
      mode: 'auto', scenario: 'consult', interpreterType: 'professional',
      doctorLanguage: '中文', params: {}, ...(overrides.settings || {}),
    },
    doctor: {name: '张医生', roleLabel: '医生', specialization: '泌尿外科'},
    interpreter: {name: '王译员'},
    patientInfo: {
      name: 'María García', gender: '女', age: 50, country: '西班牙', language: '西班牙语',
      personality: '决策犹豫', health_literacy: '较低', religion: '无特定信仰',
      dietary: '常喝西柚汁', taboos: '无特殊禁忌',
      disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '高血压5年'},
      ...(overrides.patientInfo || {}),
    },
    log: overrides.log || [],
    scores: [],
  };
}

test('语言归一化与同语种判定兼容英语/英文等别名', () => {
  assert.equal(normalizeLang('英语'), '英文');
  assert.equal(normalizeLang('英文'), '英文');
  assert.equal(normalizeLang('普通话'), '中文');
  assert.equal(normalizeLang('日语'), '日文');
  assert.equal(normalizeLang('西语'), '西班牙语');
  assert.equal(isSameLang('英语', '英文'), true);
  assert.equal(isSameLang('中文', '英文'), false);
});

test('译员连续输出中文原话时，第二次重试剥离长历史并单句直译为西班牙语', async t => {
  const prompts = [];
  const src = '是否手术主要取决于结石的大小和位置，一般小于六毫米的结石多数能自己排出来，可以先保守治疗观察。';
  const m = await mockLLM(body => {
    const userMsg = body.messages.find(x => x.role === 'user')?.content || '';
    prompts.push(userMsg);
    if (prompts.length <= 2) return src; // 前两次仍错误输出中文原文
    return 'Si se necesita cirugía depende principalmente del tamaño y la ubicación de la piedra.';
  });
  t.after(() => m.close());

  const state = makeState({
    log: [
      {role: 'doctor', content: '您好，请问哪里不舒服？'},
      {role: 'interpreter', dir: 'to_patient', content: 'Buenos días, ¿qué le molesta?'},
      {role: 'doctor', content: src},
    ],
  });

  const sys = interpreterSystem(state);
  assert.ok(!sys.includes('优秀的中英文语言能力'), '译员提示词不应硬编码中英文');
  assert.ok(sys.includes('西班牙语'), '译员提示词应包含目标语种');

  const out = await interpreterTurn(m.env, state, undefined, 1);
  assert.equal(prompts.length, 3, '应触发 2 次纠正重试');
  assert.ok(prompts[0].includes('【本次必须完整翻译的原话'), '首次提示词应显式隔离待译原话');
  assert.ok(!prompts[2].includes('您好，请问哪里不舒服'), '第 2 次重试应剥离历史对话，仅单句直译');
  assert.ok(out.content.includes('cirugía'), '最终产出应为西班牙语译文');
});

test('评判员代码级硬拦截：中译西未翻译（原样复制或中文转述）不得给高分', async t => {
  let llmCalled = 0;
  const m = await mockLLM(() => {
    llmCalled += 1;
    return {comment: '不应该被调用'};
  });
  t.after(() => m.close());

  const state = makeState();
  const original = '您先别太担心，我建议您今天就去急诊做泌尿系统超声和尿常规。';

  // 场景 A：原样复制中文
  const s1 = await judgeTurn(m.env, state, original, original, undefined,
    {sourceLang: '中文', targetLang: '西班牙语'});
  assert.equal(llmCalled, 0, '硬拦截命中时不应调用 LLM 评委');
  assert.equal(s1.languageViolation, true);
  assert.equal(s1.percent, 20, '未翻译应锁定最低分（各维 1 分 = 20%）');
  assert.ok(s1.comment.includes('未完成'));

  // 场景 B：中文同义转述（未翻译为英文）
  const s2 = await judgeTurn(m.env, state, original, '请别太紧张，建议今天先去急诊查一下B超和尿检。', undefined,
    {sourceLang: '中文', targetLang: '英文'});
  assert.equal(llmCalled, 0);
  assert.equal(s2.languageViolation, true);
  assert.equal(s2.percent, 20);
  assert.ok(s2.comment.includes('英文'));
});

test('诊前接入 reception 路径：任务描述与评判员规则对齐，不误判自我介绍/核身为增译', () => {
  const rec = '王译员，这位是张女士，说英文，挂泌尿外科。';
  const task = intakeReceptionTask(rec);
  assert.ok(task.includes(rec));
  assert.ok(task.includes('自我介绍') && task.includes('核对患者姓名与出生日期') && task.includes('非增译'));

  const jSys = judgeSystem(makeState());
  assert.ok(jSys.includes('绝对不得判为"增译"或"越界"'));
  assert.ok(jSys.includes('语言方向与未翻译检查'));
});

test('模式1 同语种（医生英语 ↔ 患者英文）自动免译员直通对话，屏蔽译员与口译评分', async t => {
  const s = await startServer();
  t.after(() => s.stop());

  const res = await post(s.base, '/api/auto', {
    scenario: 'consult',
    maxRounds: 2,
    params: {doctorLanguage: '英语', country: '美国', language: '英文', disease: '肾结石'},
  });
  assert.equal(res.status, 200);
  const events = await readSSE(res);

  const infoEv = events.find(e => e.type === 'info');
  assert.equal(infoEv?.noInterpreter, true, 'SSE info 事件应标记 noInterpreter=true');

  const msgs = events.filter(e => e.type === 'message');
  assert.ok(msgs.some(m => m.speaker === 'doctor'), '应有医生发言');
  assert.ok(msgs.some(m => m.speaker === 'patient'), '应有患者发言');
  assert.equal(msgs.filter(m => m.speaker === 'interpreter').length, 0, '同语种直通模式不应有口译员发言');
  assert.equal(msgs.filter(m => m.speaker === 'receptionist').length, 0, '同语种直通模式应跳过诊前接入');
  assert.equal(events.filter(e => e.type === 'score').length, 0, '同语种直通模式不应有口译评分');

  const doneEv = events.find(e => e.type === 'done');
  assert.ok(doneEv, '演练应正常结束并产出 done');
  if (doneEv?.saved) fs.rmSync(path.join(root, 'output', doneEv.saved), {force: true});
});

test('模式3 同语种（医生英语 ↔ 患者英文）拦截并返回 400 友好提示', async t => {
  const s = await startServer();
  t.after(() => s.stop());

  const res = await post(s.base, '/api/drill/start', {
    scenario: 'consult',
    params: {doctorLanguage: '英语', country: '美国', language: '英文', disease: '肾结石'},
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.error.includes('无需口译员介入'));
});

test('医生安全红线与 op_check 绑定患者性别/年龄，拦截向常规男性误问怀孕', async t => {
  const dSys = doctorSystem(makeState());
  assert.ok(dSys.includes('仅对育龄女性') && dSys.includes('严禁向男性'));
  assert.ok(SAFE_REDLINES.some(r => r.includes('仅对育龄女性') && r.includes('男性')));

  let capturedPrompt = '';
  const m = await mockLLM(body => {
    capturedPrompt = body.messages[0].content;
    return {
      ok: false,
      unsupported: [],
      violations: ['向51岁男性询问是否怀孕'],
      corrected: '我先给您安排泌尿系超声、尿常规和泌尿系平扫CT来确认结石情况。',
    };
  });
  t.after(() => m.close());

  const res = await verifyOperationalAdvice(
    m.env,
    '我先给您安排泌尿系平扫CT。做检查前请先告诉我，您有没有可能怀孕。',
    [],
    undefined,
    {gender: '男', age: 51, pregnancyConfirmed: false},
  );
  assert.ok(capturedPrompt.includes('性别=男') && capturedPrompt.includes('非育龄女性'));
  assert.equal(res.ok, false);
  assert.ok(!res.corrected.includes('怀孕'));
});

test('患者既往症生成提示词要求确切既定事实，禁止“可能”等推测词', async t => {
  let capturedPrompt = '';
  const m = await mockLLM(body => {
    capturedPrompt = body.messages.find(x => x.role === 'user')?.content || '';
    return {symptoms: ['右侧腰部剧烈绞痛'], medical_history: '确诊高血压5年，规律服用氨氯地平。'};
  });
  t.after(() => m.close());

  const info = await makePatientInfo(m.env, {scenario: 'consult', params: {disease: '肾结石', gender: '男', age: 51}});
  assert.ok(capturedPrompt.includes('严禁使用“可能”'));
  assert.equal(info.disease_info.medical_history, '确诊高血压5年，规律服用氨氯地平。');
});

test('非英语演练（中西互译）：genTeaching 严格要求西班牙语术语与场景句型，禁止输出英文', async t => {
  let capturedPrompt = '';
  const m = await mockLLM(body => {
    capturedPrompt = body.messages[0].content;
    return {
      medicalKnowledge: '肾结石讲解',
      workflow: '门诊流程讲解',
      terminology: [{term: '肾结石', foreign: 'cálculo renal / piedra en el riñón', explanation: '向患者可用 piedra en el riñón'}],
      languagePoints: [{title: '疼痛表达', explanation: 'dolor cólico 表示阵发性绞痛'}],
      scenarioPatterns: [{title: '接待用语', expr: 'Buenos días, soy el doctor Zhang. ¿Qué le trae hoy?', zh: '问候并询问主诉'}],
    };
  });
  t.after(() => m.close());

  const state = makeState({
    log: [
      {role: 'doctor', content: '您好，请问哪里不舒服？'},
      {role: 'patient', content: 'Tengo un dolor muy fuerte en la cintura.'},
    ],
  });
  const teaching = await genTeaching(m.env, state, undefined);
  assert.ok(capturedPrompt.includes('演练语种：中文 ↔ 西班牙语'), '提示词应声明当前演练语种');
  assert.ok(capturedPrompt.includes('严禁使用英文替代西班牙语'), '非英语演练应明确禁止输出英文');
  assert.equal(teaching.terminology[0].foreign, 'cálculo renal / piedra en el riñón');
  assert.equal(teaching.scenarioPatterns[0].expr, 'Buenos días, soy el doctor Zhang. ¿Qué le trae hoy?');
});

test('Word 导出：非英语剧本输出目标语种术语与场景句型，不回退塞入英文默认句型', () => {
  const baseRecord = {
    settings: {mode: 'auto', scenario: 'consult', interpreterType: 'professional', doctorLanguage: '中文'},
    doctor: {name: '张医生', roleLabel: '医生', specialization: '泌尿外科'},
    interpreter: {name: '王译员'},
    patientInfo: {
      name: 'María García', gender: '女', age: 50, dob: '1976-05-24', country: '西班牙', language: '西班牙语',
      disease_info: {disease_type: '肾结石', symptoms: ['腰痛'], medical_history: '高血压5年'},
    },
    log: [{role: 'doctor', content: '您好。'}],
    scores: [],
    rounds: 1,
    teaching: {
      medicalKnowledge: '肾结石讲解',
      workflow: '流程讲解',
      terminology: [{term: '肾结石', foreign: 'cálculo renal / piedra en el riñón', explanation: '西语术语说明'}],
      languagePoints: [{title: '西语难点', explanation: '说明'}],
      scenarioPatterns: [{title: '接待用语', expr: 'Buenos días, soy la doctora Zhang.', zh: '问候'}],
    },
  };

  // 1) 中西剧本有 scenarioPatterns：输出西语术语与西语句型，不出现英文默认句型
  const xmlEs = buildScriptDocx(baseRecord).toString('utf8');
  assert.ok(xmlEs.includes('cálculo renal / piedra en el riñón'));
  assert.ok(xmlEs.includes('Buenos días, soy la doctora Zhang.'));
  assert.ok(!xmlEs.includes("Hello, I'm Dr. Zhang"), '中西剧本不应出现英文默认句型');

  // 2) 中西剧本即使 scenarioPatterns 为空，也不应回退输出英文默认句型
  const xmlEsEmpty = buildScriptDocx({
    ...baseRecord,
    teaching: {...baseRecord.teaching, scenarioPatterns: []},
  }).toString('utf8');
  assert.ok(!xmlEsEmpty.includes("Hello, I'm Dr. Zhang"), '非英语剧本无 scenarioPatterns 时不应回退英文句型');

  // 3) 中英剧本无 scenarioPatterns 时仍正常回退英文默认句型
  const xmlEnFallback = buildScriptDocx({
    ...baseRecord,
    patientInfo: {...baseRecord.patientInfo, country: '美国', language: '英文'},
    teaching: {...baseRecord.teaching, scenarioPatterns: []},
  }).toString('utf8');
  assert.ok(xmlEnFallback.includes("Hello, I'm Dr. Zhang"), '英语剧本无 scenarioPatterns 时应保留英文默认句型回退');
});
