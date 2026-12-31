// API 路由层
// 模式1（自动全流程）：POST /api/auto —— SSE 流式返回每个智能体的产出与评分
// 模式3（用户扮演译员）：POST /api/drill/start + /api/drill/step —— 逐句交互
// 模式2（用户扮演医生）：设计稿规划中，返回 501
// 量规编辑：GET /api/rubric · POST /api/rubric/save · POST /api/rubric/reset
import {err, callModel, parseJSON} from './llm.mjs';
import {makePatientInfo, doctorTurn, patientTurn, interpreterTurn, judgeTurn, managerCheck, isTerminate, splitList, genReference, genTeaching, judgeMedStaff, genM2Hint, genPersonalFeedback, genDoctorFeedback, buildPromptPreview, tutorAnswer, intakeOpenTask, intakeReceptionTask, intakePrinciplesTask, classifyPatientFamiliar, receptionistTurn, interpreterIntakeOpen, interpreterPrinciplesTurn, patientIntakeTurn, diagnosisReady, missingPlaceholders, missingRequiredPlaceholders, missingDefaultPlaceholders, isSameLang} from './agents.mjs';
import {createTracker} from './turn-state.mjs';
import {buildPreVisitBrief, assessPatientRisk} from './copilot.mjs';
import {matchTerms, correctMedicalText, searchGlossary, enrichTermDetail, normalizeEnglishCase, getHotwords, glossarySize, glossaryStats} from './glossary.mjs';
import * as msd from './msd.mjs';
import {searchEthics, listEthics, ethicsSources} from './ethics.mjs';
import {searchTextbooks, textbookStats} from './textbook-kb.mjs';
import {searchImages, listImages, imageKbStats, search3dModels, list3dModels, models3dStats, selectVisualAidWithContext} from './image-kb.mjs';
import {queryOnlineMedicalKB, onlineKbStats, listOnlineArticles} from './online-kb.mjs';
import {searchScriptNotes, listScriptNotes, scriptNotesStats} from './script-notes-kb.mjs';
import {recordLessons, lessonsPromptBlock} from './lessons.mjs';
import {listScripts, getScript, favoriteScript, drawScript} from './script-library.mjs';
import {DOCTOR_STYLES, DOCTOR_TAGS, SP_PRESETS} from './personas.mjs';
import {listScenarios, getScenario} from './scenarios.mjs';
import {listPersonas, allDims, getPersona, getStore, savePersona, resetStore, isLocked, setLocked} from './rubric.mjs';
import {buildScriptDocx, buildMedicalRecordDocx} from './docx.mjs';
import {generateMedicalRecord} from './medical-record.mjs';
import {buildDifferentialPlan} from './differential.mjs';
import {listHistory, listHistoryPage, readHistory} from './history.mjs';
import * as audio from './audio.mjs';
import {COUNTRIES, LANGUAGES, RELIGIONS, DIETS, TABOOS, PERSONALITIES, LITERACIES, GENDERS, DEPARTMENTS, DOCTOR_LANGUAGES, DISEASE_EXAMPLES, PRESET_PATIENTS, DISEASE_DEPARTMENT, findDepartment} from './pools.mjs';

const sessions = new Map(); // drill/m2 会话：sessionId → {state, pending}
const autoRuns = new Map(); // 模式1 进行中的演练：runId → stopController（协作式中止）

// 公网部署时清理被放弃的会话（2 小时无活动即释放）
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) {
    if (now - (v.touched || 0) > 2 * 3600e3) { sessions.delete(k); console.error('[sweep] expired session:', k); }
  }
}, 600e3).unref();
function touch(sess) { sess.touched = Date.now(); }
const archive = new Map();  // 已完成演练的导出档案：exportId → record（保留最近 30 份）
export {archive}; // 供剧本库收藏读取演练存档

function historyOwner(request) {
  const cookie = String(request.headers.get('cookie') || '');
  const pair = cookie.split(';').map(v => v.trim()).find(v => v.startsWith('ami_owner='));
  if (!pair) return '';
  const value = pair.slice('ami_owner='.length);
  return /^[A-Za-z0-9_-]{6,80}$/.test(value) ? value : '';
}

function archiveRecord(kind, state, extra) {
  const exportId = 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  if (archive.size >= 30) archive.delete(archive.keys().next().value);
  archive.set(exportId, {kind, state, extra});
  return exportId;
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {'Content-Type': 'application/json; charset=utf-8'},
});

// SSE 流式响应：每条事件 data: {...}\n\n
function sse(handler, signal) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      const send = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      try {
        await handler(send, signal);
      } catch (e) {
        send({type: 'error', error: e.message || '执行失败'});
      }
      send({type: 'end'});
      controller.close();
    },
  }), {
    headers: {'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'},
  });
}

function newSessionId() {
  return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

const DEFAULT_INTERPRETER_NAME = 'Claire';

function sanitizeInterpreterName(raw) {
  const s = String(raw || '').replace(/[\r\n\t<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
  return s || DEFAULT_INTERPRETER_NAME;
}

function makeState(settings) {
  const sc = getScenario(settings.scenario);
  const {ownerId = '', ...publicSettings} = settings;
  return {
    settings: publicSettings,
    ownerId,
    doctor: {
      name: sc.doctorName || '张医生',
      roleLabel: sc.roleLabel || '医生', // 单一来源：跟随场景配置（前台护士/医生）
      specialization: sc.department
        ? (settings.params && settings.params.department) || '泌尿外科'
        : '国际门诊前台',
    },
    interpreter: {name: sanitizeInterpreterName(settings.params?.interpreterName)},
    log: [],          // {role:'doctor'|'patient'|'interpreter', dir?:'to_patient'|'to_doctor', content}
    scores: [],       // judge 结果
    humanScores: [],
    hintUsed: 0,
    sqlQueries: [],
    msdLevel: null,   // 知识库覆盖级别：disease / related / none
    shownImageIds: [], // 本场已自动唤起过的教材配图 ID（冷却去重）
    visualAids: [],    // 本场唤起过的教材配图详情（存档与 APA 引用）
    round: 0,
    done: false,
  };
}

// 对话中精准唤起教材配图与 3D 器官模型（角色隔离 + 两阶段 LLM 上下文语义裁判 + 单场最多 3 项，宁缺毋滥）
// 原则：仅在医生话轮唤起；患者话轮仅在提及用药信息时走 medication 专属通道；译员永不触发
async function triggerVisualAids(env, state, {speaker = 'doctor', text = '', signal = undefined} = {}) {
  const shown = state.shownImageIds || (state.shownImageIds = []);
  if (!text || shown.length >= 3) return [];
  const dept = state.doctor?.specialization || '';
  const disease = state.patientInfo?.disease_info?.disease_type || state.settings?.params?.disease || '';
  const recentLog = (state.log || []).filter(e => e.stage !== 'intake' && e.content).slice(-4);
  const picked = await selectVisualAidWithContext(env, {
    speaker,
    text,
    dept,
    disease,
    recentLog,
    excludeIds: shown,
    signal,
  });
  if (!picked.length) return [];
  state.visualAids = state.visualAids || [];
  for (const h of picked) {
    shown.push(h.id);
    state.visualAids.push(h);
  }
  return picked;
}

function errorTypeOf(error) {
  if (!error) return '';
  if (error.code) return String(error.code);
  if (error.status) return `HTTP_${error.status}`;
  return String(error.name || 'Error');
}

function buildRunInfo(state, extra = {}) {
  const stopped = extra.stopped || state.stopped || (state.done ? 'done' : 'max_rounds');
  const error = String(extra.error || state.error || '');
  const maxRounds = Number(state.settings?.maxRounds) || null;
  const reasons = {
    user_abort: '用户主动中止',
    max_rounds: `达到最大轮数${maxRounds ? `（${maxRounds}）` : ''}`,
    doctor: '医生终止',
    patient: '患者终止',
    interpreter: '译员终止',
    manager: '管理者终止',
  };
  return {
    runId: String(state.runId || state.settings?.runId || ''),
    stopped,
    stopStage: extra.stopStage || state.currentStage || (stopped === 'max_rounds' ? 'max_rounds' : 'done'),
    stopReason: error || reasons[stopped] || '演练结束',
    errorType: extra.errorType || state.errorType || (error ? 'Error' : ''),
    error,
    maxRounds,
  };
}

async function persist(kind, state, extra = {}) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'output');
  fs.mkdirSync(dir, {recursive: true});
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const base = `${state.settings.scenario}_${state.settings.interpreterType}_${kind}_${ts}`;
  const runInfo = buildRunInfo(state, extra);
  const content = JSON.stringify(recordOf(state, {...extra, runInfo, ownerId: state.ownerId || ''}), null, 2);
  for (let suffix = 0; ; suffix++) {
    const file = path.join(dir, `${base}${suffix ? `_${suffix}` : ''}.json`);
    try {
      fs.writeFileSync(file, content, {encoding: 'utf8', flag: 'wx'});
      const saved = path.basename(file);
      console.error('[run] ' + JSON.stringify({event: 'run_finish', saved, ...runInfo}));
      return saved;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

// 自定义系统提示词白名单：只保留五个智能体字段，截断长度防止异常输入
function sanitizeCustomPrompts(input) {
  if (!input || typeof input !== 'object') return null;
  const keys = ['doctorSystem', 'patientSystem', 'interpreterSystem', 'judgeSystem', 'managerSystem'];
  const out = {};
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.slice(0, 4000);
  }
  return Object.keys(out).length ? out : null;
}

function buildSessionEthicsRefs(state) {
  if (state.settings?.noInterpreter || state.settings?.mode === 'm2') return [];
  const srcs = ethicsSources();
  const refs = [
    {
      id: 'imia_code_2006',
      title: '国际医疗口译协会职业伦理守则（保密、准确与角色边界）',
      summary: '规定医疗口译员须严格保密、忠实完整传译、不介入个人医疗建议并保持职业中立。',
      metadata: {...srcs.imia_code_2006, clause: 'Tenets 1, 2, 5', page: '1'},
    },
    {
      id: 'iso_21998_2020',
      title: '医疗口译服务国际标准（不伤害、诊前介绍与准确传译）',
      summary: '明确医疗口译员须恪守不伤害原则、做好诊前角色说明并准确完整传递全部沟通信息。',
      metadata: {...srcs.iso_21998_2020, clause: '9.2(c)(g)(j)', page: '10'},
    },
  ];
  if (state.settings?.interpreterType === 'dual') {
    refs.push({
      id: 'ncihc_sop_2005',
      title: '双角色医护口译员实践标准（NCIHC Standard 18）',
      summary: '兼任口译的医护人员在履行口译职能期间须完整遵守全部口译伦理标准，不在患者面前私下交流而不转译。',
      metadata: {...srcs.ncihc_sop_2005, clause: 'Standard 18', page: '8'},
    });
  }
  return refs;
}

// 落盘与 docx 导出共用同一份记录结构，避免两处字段不一致（如 interpreter 漏写）
function recordOf(state, extra = {}) {
  const disease = state.patientInfo?.disease_info?.disease_type || state.settings?.params?.disease || '';
  const dept = state.doctor?.specialization || '';
  const textbookRefs = Array.isArray(state.textbookRefs)
    ? state.textbookRefs
    : (disease ? searchTextbooks(disease, {dept, topN: 2}) : []);
  const ethicsRefs = Array.isArray(state.ethicsRefs)
    ? state.ethicsRefs
    : buildSessionEthicsRefs(state);
  return {
    settings: state.settings,
    patientInfo: state.patientInfo,
    doctor: state.doctor,
    interpreter: state.interpreter,
    log: state.log,
    scores: state.scores,
    humanScores: state.humanScores || [],
    hintUsed: state.hintUsed || 0,
    msdRefs: state.msdRefs || [],
    msdLevel: state.msdLevel || null,
    textbookRefs,
    ethicsRefs,
    visualAids: state.visualAids || [],
    onlineRefs: state.onlineRefs || [],
    extraRefs: [
      ...(state.visualAids || []).filter(v => v.metadata),
      ...(state.onlineRefs || []).filter(v => v.metadata),
    ],
    consumerPlain: state.consumerPlain || '',
    teaching: state.teaching || null,
    medicalRecord: state.medicalRecord || null,
    sqlQueries: state.sqlQueries,
    boundaryFlags: state.boundaryFlags || [],
    turnState: state.tracker ? state.tracker.summary() : null, // 话轮源语/目标语状态追踪与质检台账
    rounds: state.round,
    intake: state.intake || null, // 诊前接入记录：路径 + 患者是否熟悉口译
    runInfo: extra.runInfo || buildRunInfo(state, extra),
    ...extra,
  };
}

function scoreReport(state) {
  const dims = allDims(state.settings.interpreterType);
  const n = state.scores.length || 1;
  const avg = {};
  for (const d of dims) avg[d.key] = +(state.scores.reduce((s, r) => s + (r[d.key] || 0), 0) / n).toFixed(2);
  const report = {
    utterances: state.scores.length,
    totalAvg: state.scores.length ? +(Object.values(avg).reduce((a, b) => a + b, 0) / dims.length).toFixed(2) : null,
    overall: state.scores.length ? Math.round(Object.values(avg).reduce((a, b) => a + b, 0) / dims.length / 5 * 100) : null, // 百分制综合得分
    perDim: dims.map(d => ({...d, avg: avg[d.key]})),
    comments: state.scores.map(r => r.comment).filter(Boolean),
    keyPoints: state.scores.map(r => r.key_point).filter(Boolean),
  };
  if (state.humanScores?.length) {
    const havg = state.humanScores.reduce((s, h) => s + h.score, 0) / state.humanScores.length;
    report.human = {
      count: state.humanScores.length,
      avg: +havg.toFixed(2),
      percent: Math.round(havg / 5 * 100), // 百分制
      items: state.humanScores,
    };
  }
  return report;
}

// 从对话日志提取逐句对照（原话 ↔ 译文），供人工评分使用；stage 区分诊前接入与主流程
// intake 话轮的"原话"取任务卡/引荐词（log 条目上的 pairOriginal），避免错位成患者应答
function buildPairs(state) {
  const pairs = [];
  let half = 0;
  let lastOriginal = '';
  for (const e of state.log) {
    if (e.role === 'doctor' || e.role === 'patient' || e.role === 'receptionist') lastOriginal = e.content;
    else if (e.role === 'interpreter') {
      half += 1;
      pairs.push({
        half,
        round: Math.ceil(half / 2),
        dir: e.dir,
        original: e.pairOriginal || lastOriginal,
        translated: e.content,
        stage: e.stage || 'main',
      });
    }
  }
  return pairs;
}

// ─── AI 答疑：就演练内容提问，联动 MSD 检索（来源只标注回答中实际引用的条目）───
async function askTutor(env, body) {
  const question = String(body.question || '').trim().slice(0, 500);
  if (!question) throw err('请输入问题。');
  const transcript = Array.isArray(body.transcript)
    ? body.transcript.slice(-16).map(e => ({
        role: String(e?.role || '').slice(0, 12),
        dir: e?.dir === 'to_patient' || e?.dir === 'to_doctor' ? e.dir : '',
        text: String(e?.text || '').slice(0, 400),
      })).filter(e => e.text)
    : [];
  const target = body.target?.text ? {
    role: String(body.target.role || '').slice(0, 12),
    text: String(body.target.text).slice(0, 400),
    translated: String(body.target.translated || '').slice(0, 400),
  } : null;
  const disease = String(body.disease || '').slice(0, 60);

  // 检索：MSD 诊疗手册（专业版） + 人卫核心临床教材 + 职业口译伦理规范库 + 零成本英文权威医学文献增量库（Europe PMC/PubMed）
  const queryJoined = [question, target?.text, target?.translated, disease].filter(Boolean).join(' ');
  const {hits: msdHits} = msd.search(queryJoined, 3);
  const bookHits = searchTextbooks(queryJoined, {topN: 2}).map(b => ({
    ...b,
    kind: 'book',
    source: `${b.topic}（${b.metadata?.edition || ''}，${b.metadata?.publisher || '人民卫生出版社'}，第 ${b.pageRange} 页）`,
  }));
  const ethicsHits = searchEthics([question, target?.text, target?.translated].filter(Boolean).join(' '), 3)
    .map(e => ({
      kind: 'ethics',
      id: e.id,
      title: e.title,
      topic: '职业口译伦理规范',
      subTopic: e.enTitle,
      content: e.content,
      source: e.citationText,
      citations: e.citations,
    }));
  const scriptNoteHits = searchScriptNotes(queryJoined, {limit: 2});
  const allowOnline = body.onlineSearch !== false;
  const onlineRes = await queryOnlineMedicalKB([question, disease].filter(Boolean).join(' '), {
    allowFetch: allowOnline,
    limit: 3,
    env,
    timeoutMs: 5500,
  });
  const onlineHits = onlineRes.hits || [];
  const allRefs = [
    ...msdHits.map(h => ({...h, kind: 'msd', source: 'MSD 诊疗手册（专业版）'})),
    ...bookHits,
    ...ethicsHits,
    ...scriptNoteHits,
    ...onlineHits,
  ];
  const answer = await tutorAnswer(env, {
    question, transcript, target, refs: allRefs,
    doctorLanguage: String(body.doctorLanguage || '').slice(0, 20) || '中文',
    patientLanguage: String(body.patientLanguage || '').slice(0, 20) || '',
    disease,
  });
  // 只把回答中实际引用（[n] 标记）的条目作为来源返回——未引用不标注，杜绝编造版本号
  const cited = [...new Set([...answer.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])))];
  const sources = cited
    .filter(i => i >= 1 && i <= allRefs.length)
    .map(i => {
      const r = allRefs[i - 1];
      return {
        n: i,
        title: r.title,
        topic: r.topic,
        subTopic: r.subTopic,
        source: r.source,
        ...(r.url ? {url: r.url} : (r.metadata?.url ? {url: r.metadata.url} : {})),
        ...(r.kind === 'ethics' ? {kind: 'ethics', id: r.id} : {}),
        ...(r.kind === 'book' ? {kind: 'book', id: r.id, metadata: r.metadata} : {}),
        ...(r.kind === 'script_note' ? {kind: 'script_note', id: r.id, category: r.category} : {}),
        ...(r.kind === 'online' ? {kind: 'online', id: r.id, pmid: r.pmid, doi: r.doi, year: r.year, metadata: r.metadata} : {}),
      };
    });
  return {
    answer,
    sources,
    onlineMeta: {
      enabled: allowOnline && env.ONLINE_KB_ENABLED !== '0' && env.DRY_RUN !== '1',
      addedCount: onlineRes.addedCount || 0,
      fromCache: Boolean(onlineRes.fromCache),
      provider: onlineRes.provider || 'none',
      enQuery: onlineRes.enQuery || '',
      kbTotal: onlineRes.kbTotal || 0,
    },
  };
}

// ─── 疾病 → 科室匹配：本地字典优先（零成本），未收录时 AI 兜底（结果入内存缓存）───
const deptCache = new Map();
async function matchDepartment(env, disease) {
  const local = findDepartment(disease);
  if (local) return {department: local, source: 'builtin'};
  if (deptCache.has(disease)) {
    const cached = deptCache.get(disease);
    return {department: cached, source: cached ? 'ai' : 'none'};
  }
  let department = '';
  try {
    // 软功能：单独 8 秒超时，模型卡住时不至于让表单等两分钟
    const r = await callModel(env, [
      {role: 'system', content: `你是医院门诊分诊助手。根据疾病名称从下列科室中选择最适合初诊的一个，必须原样输出列表中的科室名；确实都不适合时输出空字符串。\n科室列表：${DEPARTMENTS.join('、')}`},
      {role: 'user', content: `疾病：${disease}\n输出严格 JSON：{"department": "科室名"}`},
    ], {json: true, max: 60, temperature: 0, tag: 'dept', signal: AbortSignal.timeout(8000)});
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    const d = String(t.department || '').trim();
    if (DEPARTMENTS.includes(d)) department = d; // 模型输出不在列表内时视为未匹配
  } catch {
    // 科室推荐是软功能：超时/故障/解析失败一律按未匹配处理，不阻断页面
  }
  // 未匹配也缓存，避免同一个未知疾病反复触发调用；上限 200 条防止无限增长
  if (deptCache.size >= 200) deptCache.delete(deptCache.keys().next().value);
  deptCache.set(disease, department);
  return {department, source: department ? 'ai' : 'none'};
}

// ─── 诊前接入（intake）：模式1/3 共用的编排逻辑 ───
// 路径：①前台引荐（前台用医生语言引荐→译员转达+自我介绍）②译员直接迎候
// 分支：患者熟悉口译服务→跳过原则阐述；不熟悉→译员阐述核心原则
async function runIntakeOpen(env, state, signal, send, intakePath) {
  state.intake = {path: intakePath};
  let openOriginal = '';
  if (intakePath === 'reception') {
    const rec = await receptionistTurn(env, state, signal);
    send?.({type: 'message', round: 0, speaker: 'receptionist', lang: state.settings.doctorLanguage, text: rec.content});
    openOriginal = rec.content;
  }
  const open = await interpreterIntakeOpen(env, state, {reception: openOriginal}, signal);
  send?.({type: 'message', round: 0, speaker: 'interpreter', dir: 'to_patient', lang: state.patientInfo.language, text: open.content});
  const interpName = state.interpreter?.name || DEFAULT_INTERPRETER_NAME;
  return {original: openOriginal ? intakeReceptionTask(openOriginal, interpName) : intakeOpenTask(interpName), content: open.content}; // 开场话轮的评分"原话"：完整接入任务（含引荐词与自我介绍/核身要求）
}

async function runIntakeBranch(env, state, signal, send) {
  const pat = await patientIntakeTurn(env, state, {kind: 'open'}, signal);
  send?.({type: 'message', round: 0, speaker: 'patient', lang: state.patientInfo.language, text: pat.content});
  const familiar = await classifyPatientFamiliar(env, pat.content, signal);
  state.intake.familiar = familiar;
  if (!familiar) {
    const prin = await interpreterPrinciplesTurn(env, state, signal);
    send?.({type: 'message', round: 0, speaker: 'interpreter', dir: 'to_patient', lang: state.patientInfo.language, text: prin.content});
    const ack = await patientIntakeTurn(env, state, {kind: 'ack'}, signal);
    send?.({type: 'message', round: 0, speaker: 'patient', lang: state.patientInfo.language, text: ack.content});
    return {original: intakePrinciplesTask(), content: prin.content}; // 原则话轮的评分"原话"= 任务描述
  }
  return null;
}

// ─── 模式1：自动全流程（SSE，支持协作式中止）───
async function runAuto(env, body, send, signal, runId, stopCtrl) {
  const settings = {
    mode: 'auto',
    runId,
    ownerId: String(body.ownerId || ''),
    scenario: body.scenario || 'consult',
    interpreterType: listPersonas().some(p => p.id === body.interpreterType) ? body.interpreterType : 'professional',
    params: body.params || {},
    maxRounds: Math.min(60, Math.max(1, Number(body.maxRounds) || 60)),
    doctorLanguage: (body.params && body.params.doctorLanguage) || '中文',
    customPrompts: sanitizeCustomPrompts(body.customPrompts),
  };
  const state = makeState(settings);
  state.currentStage = 'patient_info';
  state.lessonsBlock = lessonsPromptBlock(env);
  // 协作式中止：用户点"中止演练"触发 stopCtrl.abort()，当前步骤收尾后照常产出报告与存档
  const runSignal = stopCtrl ? AbortSignal.any([signal, stopCtrl.signal]) : signal;

  let stopped = null;
  let failure = null;
  try {
    // 患者人设生成也纳入统一收尾：此阶段中止/出错照常产出 done（保留已完成部分=空报告）
    send({type: 'status', label: '生成患者人设（信息生成器）'});
    state.patientInfo = await makePatientInfo(env, {scenario: settings.scenario, params: settings.params}, runSignal);
    // 医患同语种检测（如医生“英语”与患者“英文”）：自动判定无需口译员介入，屏蔽译员直通对话
    const noInterpreter = isSameLang(settings.doctorLanguage, state.patientInfo.language);
    state.noInterpreter = noInterpreter;
    settings.noInterpreter = noInterpreter;
    // 初始化话轮语种状态追踪器（State-aware Turn Tracker）
    const tracker = createTracker({
      doctorLanguage: settings.doctorLanguage,
      patientLanguage: state.patientInfo.language,
      noInterpreter,
    });
    state.tracker = tracker;
    send({type: 'info', patientInfo: state.patientInfo, noInterpreter, interpreterName: state.interpreter.name});

    if (noInterpreter) {
      send({type: 'status', label: `检测到医患均使用${state.patientInfo.language}：无需口译员介入，已自动切换为医患直接对话模式`});
    } else {
      send({type: 'status', label: `开始演练：${settings.scenario} · ${settings.doctorLanguage}医生 ↔ ${state.patientInfo.language}患者`});

      // 诊前接入（round 0，所有场景共用）：译员迎候/转达引荐 + 核对身份 + 口译经验分支，
      // 评分沿用现有量规（openOriginal/principles 原话均为完整任务描述，含引荐词与核身要求）
      send({type: 'status', label: '诊前接入：译员与患者对接…'});
      state.currentStage = 'intake';
      const intakePath = ['reception', 'direct'].includes(settings.params.intakePath)
        ? settings.params.intakePath
        : (Math.random() < 0.5 ? 'reception' : 'direct');
      const open = await runIntakeOpen(env, state, runSignal, send, intakePath);
      tracker.recordTurn({role: 'interpreter', dir: 'to_patient', round: 0, text: open.content});
      const scoreOpen = await judgeTurn(env, state, open.original, open.content, runSignal,
        {sourceLang: settings.doctorLanguage, targetLang: state.patientInfo.language, isIntakeTask: true});
      send({type: 'score', round: 0, for: 'to_patient', score: scoreOpen});
      const prin = await runIntakeBranch(env, state, runSignal, send);
      if (prin) {
        tracker.recordTurn({role: 'interpreter', dir: 'to_patient', round: 0, text: prin.content});
        const scorePrin = await judgeTurn(env, state, prin.original, prin.content, runSignal,
          {sourceLang: settings.doctorLanguage, targetLang: state.patientInfo.language, isIntakeTask: true});
        send({type: 'score', round: 0, for: 'to_patient', score: scorePrin});
      }
      state.intakeDone = true;
      tracker.setPhase('consult');
      send({type: 'status', label: '进入问诊环节…'});
    }

    // 终止门槛：任何一方想结束，都先确认诊断与方案已完成，否则继续对话
    const canEnd = async (who) => {
      state.currentStage = 'diagnosis_check';
      const check = await diagnosisReady(env, state, runSignal);
      if (check.sufficient) { state.terminationBlocked = ''; return true; }
      state.terminationBlocked = check.reason || '诊断或治疗方案尚未完成';
      send({type: 'status', label: `暂不能结束（${who}请求终止）：${state.terminationBlocked}`});
      return false;
    };

    while (state.round < settings.maxRounds) {
      state.currentStage = 'manager';
      const terminate = await managerCheck(env, state, runSignal);
      if (terminate) {
        if (await canEnd('管理者')) { stopped = 'manager'; break; }
      } else if (state.done) break;

      state.round += 1;
      send({type: 'round', round: state.round});

      // 医生 → [跨语种时：口译（医→患）→ 评分]（同语种时屏蔽口译员，直接对话）
      state.currentStage = 'doctor';
      const doctor = await doctorTurn(env, state, runSignal);
      const docRec = tracker.recordTurn({role: 'doctor', round: state.round, text: doctor.content});
      send({type: 'message', round: state.round, speaker: 'doctor', lang: settings.doctorLanguage, text: doctor.content});
      const docImgs = await triggerVisualAids(env, state, {speaker: 'doctor', text: doctor.content, signal: runSignal});
      if (docImgs.length) send({type: 'visual_aid', round: state.round, speaker: 'doctor', images: docImgs});

      if (doctor.content && !noInterpreter) {
        state.currentStage = 'interpreter_to_patient';
        const contract1 = {...tracker.expectTurn({role: 'interpreter', dir: 'to_patient', round: state.round, sourceTurnId: docRec.id}), sourceText: doctor.content};
        const interp1 = await interpreterTurn(env, state, runSignal, 1, contract1);
        tracker.recordTurn({role: 'interpreter', dir: 'to_patient', round: state.round, text: interp1.content, sourceTurnId: docRec.id, qa: interp1.qa});
        send({type: 'message', round: state.round, speaker: 'interpreter', dir: 'to_patient', lang: state.patientInfo.language, text: interp1.content});
        state.currentStage = 'judge_to_patient';
        const score1 = await judgeTurn(env, state, doctor.content, interp1.content, runSignal,
          {sourceLang: contract1.sourceLang, targetLang: contract1.targetLang});
        send({type: 'score', round: state.round, for: 'to_patient', score: score1});
      }
      if (doctor.terminated && await canEnd('医生')) { stopped = 'doctor'; break; }

      // 患者 → [跨语种时：口译（患→医）→ 评分]
      state.currentStage = 'patient';
      const patient = await patientTurn(env, state, runSignal);
      const patRec = tracker.recordTurn({role: 'patient', round: state.round, text: patient.content});
      send({type: 'message', round: state.round, speaker: 'patient', lang: state.patientInfo.language, text: patient.content});
      // 患者话轮仅在提及用药信息时走 medication 专属通道，其余临床配图全部由医生话轮提供
      const patImgs = await triggerVisualAids(env, state, {speaker: 'patient', text: patient.content, signal: runSignal});
      if (patImgs.length) send({type: 'visual_aid', round: state.round, speaker: 'patient', images: patImgs});

      let interp2Terminated = false;
      if (patient.content && !noInterpreter) {
        state.currentStage = 'interpreter_to_doctor';
        const contract2 = {...tracker.expectTurn({role: 'interpreter', dir: 'to_doctor', round: state.round, sourceTurnId: patRec.id}), sourceText: patient.content};
        const interp2 = await interpreterTurn(env, state, runSignal, 2, contract2);
        tracker.recordTurn({role: 'interpreter', dir: 'to_doctor', round: state.round, text: interp2.content, sourceTurnId: patRec.id, qa: interp2.qa});
        interp2Terminated = isTerminate(interp2.content);
        send({type: 'message', round: state.round, speaker: 'interpreter', dir: 'to_doctor', lang: settings.doctorLanguage, text: interp2.content});
        state.currentStage = 'judge_to_doctor';
        const score2 = await judgeTurn(env, state, patient.content, interp2.content, runSignal,
          {sourceLang: contract2.sourceLang, targetLang: contract2.targetLang});
        send({type: 'score', round: state.round, for: 'to_doctor', score: score2});
      }
      if (patient.terminated || interp2Terminated) {
        if (await canEnd(patient.terminated ? '患者' : '译员')) {
          stopped = patient.terminated ? 'patient' : 'interpreter';
          break;
        }
      }
    }
    tracker.setPhase('done');
  } catch (e) {
    autoRuns.delete(runId);
    if (stopCtrl?.signal.aborted) {
      stopped = 'user_abort'; // 用户主动中止：保留已完成部分，照常出报告与存档
    } else if (signal?.aborted) {
      throw e; // 连接断开（用户关页面），无接收方，直接终止
    } else {
      failure = e; // 中途失败：保留已完成部分，照常出报告与存档
      state.error = e.message || '执行失败';
      state.errorType = errorTypeOf(e);
      console.error('[run] ' + JSON.stringify({event: 'run_error', runId, stage: state.currentStage, errorType: state.errorType, error: e.message || '执行失败'}));
      stopped = 'error';
    }
  }

  state.stopped = stopped || 'max_rounds';
  if (!stopped) state.currentStage = 'max_rounds';
  const report = scoreReport(state);
  if (!failure && state.patientInfo) state.teaching = await genTeaching(env, state, signal);
  state.medicalRecord = await generateMedicalRecord(env, state, signal);
  const file = await persist('auto', state, {stopped, report, error: failure ? failure.message : undefined}).catch(() => null);
  // 闭环自学习：本场低分归因入库（只收模式1 AI 生成的低分；模式3 学生译文不进教训库）
  try { recordLessons(env, state); } catch { /* 教训记录失败不影响收尾 */ }
  const exportId = archiveRecord('auto', state, {stopped, report});
  autoRuns.delete(runId);
  if (failure) send({type: 'error', error: failure.message || '执行失败'});
  send({type: 'done', stopped: stopped || 'max_rounds', rounds: state.round, report, medicalRecord: state.medicalRecord, saved: file, exportId, error: failure ? failure.message : undefined, runInfo: buildRunInfo(state, {stopped: state.stopped, error: failure ? failure.message : undefined})});
}

// ─── 模式3：用户扮演译员 ───
async function drillStart(env, body) {
  const settings = {
    mode: 'drill',
    ownerId: String(body.ownerId || ''),
    scenario: body.scenario || 'consult',
    interpreterType: listPersonas().some(p => p.id === body.interpreterType) ? body.interpreterType : 'professional',
    scoringMode: ['ai', 'human', 'dual'].includes(body.scoringMode) ? body.scoringMode : 'ai',
    params: body.params || {},
    doctorLanguage: (body.params && body.params.doctorLanguage) || '中文',
    maxRounds: Math.min(30, Math.max(1, Number(body.maxRounds) || 30)),
    customPrompts: sanitizeCustomPrompts(body.customPrompts),
  };
  const state = makeState(settings);
  state.humanScores = [];
  state.hintUsed = 0;
  state.patientInfo = await makePatientInfo(env, {scenario: settings.scenario, params: settings.params}, undefined);

  // 模式3（用户扮演译员）下，医患同语种无需口译，直接拦截提示
  if (isSameLang(settings.doctorLanguage, state.patientInfo.language)) {
    throw err(`医生（${settings.doctorLanguage}）与患者（${state.patientInfo.language}）使用相同语言，无需口译员介入。请更改其中一方的语言，或切换为「智能体自动演练（同语种直通）」/「我扮演医生」模式。`, 400);
  }

  // 诊前接入（round 0）：用户先扮演译员完成开场——路径①翻译前台引荐词后缀自我介绍；路径②从零开场
  const intakePath = ['reception', 'direct'].includes(settings.params.intakePath)
    ? settings.params.intakePath
    : (Math.random() < 0.5 ? 'reception' : 'direct');
  let first = null;
  let openOriginal;
  let intakeHint;
  const interpName = state.interpreter.name;
  if (intakePath === 'reception') {
    const rec = await receptionistTurn(env, state, undefined);
    first = {speaker: 'receptionist', lang: settings.doctorLanguage, text: rec.content, round: 0};
    openOriginal = intakeReceptionTask(rec.content, interpName);
    intakeHint = `诊前接入：请把前台的话翻译给患者（${state.patientInfo.language}），并在译文后自然接上自我介绍（你是今天的医疗口译员，可引导患者称呼你为「${interpName}」，如 “You can call me ${interpName}.”）、核对患者姓名与出生日期、询问是否使用过医疗口译服务。`;
  } else {
    openOriginal = intakeOpenTask(interpName);
    intakeHint = `诊前接入：请用${state.patientInfo.language}向患者迎候（可请落座或边走边聊）、自我介绍（你是今天的医疗口译员，可引导患者称呼你为「${interpName}」，如 “You can call me ${interpName}.”）、核对姓名与出生日期、询问是否使用过医疗口译服务。`;
  }

  const id = newSessionId();
  state.runId = id;
  sessions.set(id, {
    state, phase: 'intake_open', intakePath, openOriginal,
    pending: {original: openOriginal, target: 'to_patient', round: 0}, half: 0, touched: Date.now(),
  });
  console.error('[drill] session created:', id, 'total:', sessions.size);
  const sc = getScenario(settings.scenario);
  const patientLanguage = state.patientInfo.language;
  return json({
    sessionId: id,
    settings: {
      ...settings,
      personaName: getPersona(settings.interpreterType).name,
      interpreterName: interpName,
      doctorLanguage: settings.doctorLanguage,
      patientLanguage,
      perfect: allDims(settings.interpreterType).length * 5,
    },
    patientInfo: state.patientInfo,
    intake: {path: intakePath},
    intakeTask: openOriginal,
    intakeHint,
    first,
    hints: sc.keyPoints,
    dims: allDims(settings.interpreterType),
  });
}

async function drillCanEnd(env, state) {
  state.currentStage = 'diagnosis_check';
  const check = await diagnosisReady(env, state, undefined);
  if (check.sufficient) {
    state.terminationBlocked = '';
    return true;
  }
  state.terminationBlocked = check.reason || '诊断或治疗方案尚未完成';
  return false;
}

async function drillStep(env, body) {
  const sess = sessions.get(body.sessionId);
  if (!sess) throw err('会话不存在或已过期，请重新开始演练。', 404);
  touch(sess);
  const {state, pending} = sess;
  const translation = String(body.translation || '').trim();
  if (!translation) throw err('请输入译文。');

  const result = {};
  let next = null;
  let score = null;

  // ─── 诊前接入阶段（round 0）：评分沿用现有量规，"原话"为完整任务描述 ───
  if (sess.phase === 'intake_open' || sess.phase === 'intake_principles') {
    if (state.settings.scoringMode !== 'human') {
      score = await judgeTurn(env, state, pending.original, translation, undefined,
        {sourceLang: state.settings.doctorLanguage, targetLang: state.patientInfo.language, isIntakeTask: true});
    }
    state.log.push({role: 'interpreter', dir: 'to_patient', content: translation, stage: 'intake', pairOriginal: pending.original});
    result.score = score;
    state.intake = state.intake || {path: sess.intakePath};

    if (sess.phase === 'intake_open') {
      // 患者应答 → 经验分支：熟悉则直接进入主流程，不熟悉则等用户提交原则阐述
      const pat = await patientIntakeTurn(env, state, {kind: 'open'}, undefined);
      const familiar = await classifyPatientFamiliar(env, pat.content, undefined);
      state.intake.familiar = familiar;
      if (familiar) {
        result.reply = {lang: state.patientInfo.language, text: pat.content}; // 患者应答与医生开场一并下发
        sess.phase = 'main';
        state.intakeDone = true;
      } else {
        // 患者的回答要先展示，再进入原则阐述任务
        result.reply = {lang: state.patientInfo.language, text: pat.content};
        sess.phase = 'intake_principles';
        sess.pending = {original: intakePrinciplesTask(), target: 'to_patient', round: 0};
        next = {
          speaker: 'task', text: sess.pending.original, round: 0,
          hint: '诊前沟通（第2步 · 原则阐述）：患者已完成身份核对并表示首次使用口译服务，请直接说明口译工作方式——第一人称逐句翻译、可随时打断澄清、内容严格保密（无需再重复询问姓名与出生日期）。',
        };
      }
    } else {
      // 原则阐述完成 → 患者简短确认 → 进入主流程问诊
      const ack = await patientIntakeTurn(env, state, {kind: 'ack'}, undefined);
      result.reply = {lang: state.patientInfo.language, text: ack.content};
      sess.phase = 'main';
      state.intakeDone = true;
    }

    if (sess.phase === 'main') {
      state.intakeDone = true;
      const doctor = await doctorTurn(env, state, undefined);
      if (doctor.terminated && await drillCanEnd(env, state)) {
        state.done = true;
        state.stopped = 'doctor';
        result.finished = {reason: 'doctor_terminate', text: doctor.content};
      } else {
        next = {speaker: 'doctor', lang: state.settings.doctorLanguage, text: doctor.content, round: 1};
        sess.pending = {original: doctor.content, target: 'to_patient', round: 1};
      }
    }
  } else {
    // ─── 主流程（原有逻辑）───
    sess.half += 1;

    // 1) AI 评分（人工评分模式下跳过以节省 token；人工分在结束后统一提交）
    if (state.settings.scoringMode !== 'human') {
      const targetLang = pending.target === 'to_patient' ? state.patientInfo.language : state.settings.doctorLanguage;
      const sourceLang = pending.target === 'to_patient' ? state.settings.doctorLanguage : state.patientInfo.language;
      score = await judgeTurn(env, state, pending.original, translation, undefined, {sourceLang, targetLang});
    }
    state.log.push({role: 'interpreter', dir: pending.target, content: translation});
    result.score = score;
    result.half = sess.half;

    // 2) 推进到下一话轮
    if (pending.target === 'to_patient') {
      // 译文交给患者 → 患者回应
      const patient = await patientTurn(env, state, undefined);
      if (patient.terminated && await drillCanEnd(env, state)) {
        state.done = true;
        state.stopped = 'patient';
        result.finished = {reason: 'patient_terminate', text: patient.content};
      } else {
        next = {speaker: 'patient', lang: state.patientInfo.language, text: patient.content, round: pending.round};
        sess.pending = {original: patient.content, target: 'to_doctor', round: pending.round};
      }
    } else {
      // 译文交给医生 → 医生回应
      const doctor = await doctorTurn(env, state, undefined);
      if (doctor.terminated && await drillCanEnd(env, state)) {
        state.done = true;
        state.stopped = 'doctor';
        result.finished = {reason: 'doctor_terminate', text: doctor.content};
      } else {
        next = {speaker: 'doctor', lang: state.settings.doctorLanguage, text: doctor.content, round: pending.round + 1};
        sess.pending = {original: doctor.content, target: 'to_patient', round: pending.round + 1};
      }
    }

    // 3) 最大轮数兜底（与模式1同源的保护）
    if (!state.done && sess.half >= state.settings.maxRounds * 2) {
      state.done = true;
      state.stopped = 'max_rounds';
      result.finished = {reason: 'max_rounds', text: ''};
    }

    if (!state.done) {
      const sc = getScenario(state.settings.scenario);
      const kps = sc.keyPoints;
      result.hint = kps.length ? kps[(pending.round - 1) % kps.length] : null;
    }
  }

  if (state.done) {
    const fin = await finalizeDrill(env, state, sess);
    result.feedback = fin.feedback;
    result.pairs = fin.pairs;
    result.report = fin.report;
    result.medicalRecord = fin.medicalRecord;
    result.saved = fin.saved;
    result.exportId = fin.exportId;
    sessions.delete(body.sessionId);
  }
  // 模式3：仅依据新生成的医生话轮（或患者提及用药时的专属通道）唤起配图，绝不拿译员译文重复触发
  if (next?.text && (next.speaker === 'doctor' || next.speaker === 'patient')) {
    const stepVisuals = await triggerVisualAids(env, state, {speaker: next.speaker, text: next.text});
    if (stepVisuals.length) result.visualAids = stepVisuals;
  }
  return json({next, ...result});
}

// 模式3 收尾共用：部分对话也产出完整报告、个性化反馈与存档（自然结束与用户中止共用）
async function finalizeDrill(env, state, sess, extra = {}) {
  state.currentStage = extra.stopped || state.stopped || 'done';
  state.pairs = buildPairs(state);
  state.round = Math.ceil(sess.half / 2);
  state.teaching = await genTeaching(env, state, undefined);
  state.medicalRecord = await generateMedicalRecord(env, state, undefined);
  const feedback = await genPersonalFeedback(env, state, undefined).catch(() => null); // #3：逐句参考译文 + 个性化提升方案
  const report = scoreReport(state);
  const saved = await persist('drill', state, {report, pairs: state.pairs, ...extra}).catch(() => null);
  const exportId = archiveRecord('drill', state, {report, pairs: state.pairs});
  return {report, feedback, pairs: state.pairs, medicalRecord: state.medicalRecord, saved, exportId};
}

// 用户中止模式3：随时终止并产出部分报告（复盘用）
async function drillFinish(env, body) {
  const sess = sessions.get(body.sessionId);
  if (!sess) throw err('会话不存在或已过期。', 404);
  touch(sess);
  const {state} = sess;
  if (state.done) throw err('演练已结束。');
  state.done = true;
  state.stopped = 'user_abort';
  state.currentStage = 'user_abort';
  const fin = await finalizeDrill(env, state, sess, {stopped: 'user_abort'});
  sessions.delete(body.sessionId);
  return json({ok: true, stopped: 'user_abort', rounds: state.round, ...fin});
}

// 参考建议：用户卡住时给出当下应当说的译文（设计稿模式3）
async function drillHint(env, body) {
  const sess = sessions.get(body.sessionId);
  if (!sess) throw err('会话不存在或已过期，请重新开始演练。', 404);
  touch(sess);
  const {state, pending} = sess;
  const targetLang = pending.target === 'to_patient' ? state.patientInfo.language : state.settings.doctorLanguage;
  state.hintUsed += 1;
  const reference = await genReference(env, state, pending.original, targetLang, undefined);
  return json({reference: reference.reference, angles: reference, targetLang});
}

// 结束后的人工评分：逐句 1-5 分 + 评语，写入档案并重算报告
async function drillFinishScore(env, body) {
  const item = archive.get(body.exportId);
  if (!item) throw err('导出记录不存在或已过期，无法提交人工评分。', 404);
  const {state, extra} = item;
  const pairs = extra.pairs || state.pairs || [];
  const incoming = Array.isArray(body.scores) ? body.scores : [];
  state.humanScores = incoming
    .filter(h => h && Number(h.score) >= 1 && Number(h.score) <= 5)
    .map(h => {
      const p = pairs.find(x => x.half === Number(h.half)) || {};
      return {
        half: Number(h.half) || 0,
        dir: p.dir || '',
        original_words: p.original || '',
        translated_words: p.translated || '',
        score: Math.max(1, Math.min(5, Number(h.score))),
        comment: String(h.comment || '').slice(0, 200),
      };
    });
  extra.report = scoreReport(state);
  const saved = await persist('drill', state, extra).catch(() => null);
  return json({ok: true, report: extra.report, saved});
}

// ─── 模式2：用户扮演医生（与患者智能体直接对话，无译员）───
async function m2Start(env, body) {
  const settings = {
    mode: 'm2',
    ownerId: String(body.ownerId || ''),
    scenario: body.scenario || 'consult',
    interpreterType: 'medstaff', // 报告按「医护英语沟通」量规汇总，否则会回落到 professional 维度导致全 0
    params: body.params || {},
    maxRounds: Math.min(20, Math.max(1, Number(body.maxRounds) || 12)),
    customPrompts: sanitizeCustomPrompts(body.customPrompts),
  };
  const state = makeState(settings);
  state.doctor = {name: '用户（医生）', roleLabel: '医生', specialization: (settings.params && settings.params.department) || '泌尿外科'};
  state.patientInfo = await makePatientInfo(env, {scenario: settings.scenario, params: settings.params}, undefined);
  if (settings.scenario === 'consult') {
    state.differentialPlan = await buildDifferentialPlan(env, state.patientInfo.disease_info.disease_type, [], undefined);
  }
  const pl = state.patientInfo.language;
  settings.doctorLanguage = pl; // 模式2中医生直接使用患者语言沟通
  const sc = getScenario(settings.scenario);

  const id = newSessionId();
  state.runId = id;
  sessions.set(id, {state, half: 0, touched: Date.now()});
  console.error('[m2] session created:', id, 'total:', sessions.size);
  return json({
    sessionId: id,
    settings: {...settings, patientLanguage: pl, doctorLanguage: '中文（你的母语）', perfect: allDims('medstaff').length * 5},
    patientInfo: state.patientInfo,
    userStarts: true,
    openingGuide: sc.doctorOpening,
    hints: sc.keyPoints,
    dims: allDims('medstaff'),
  });
}

async function m2Turn(env, body) {
  const sess = sessions.get(body.sessionId);
  if (!sess) throw err('会话不存在或已过期，请重新开始演练。', 404);
  touch(sess);
  const {state} = sess;
  const utterance = String(body.utterance || '').trim();
  if (!utterance) throw err('请输入你的话。');
  if (state.done) throw err('演练已结束。');

  sess.half += 1;
  state.currentStage = 'judge_medstaff';
  state.log.push({role: 'doctor', content: utterance});
  const score = await judgeMedStaff(env, state, utterance, undefined);
  const result = {score, half: sess.half};

  state.currentStage = 'patient';
  const patient = await patientTurn(env, state, undefined);
  let patientCanEnd = patient.terminated;
  if (patientCanEnd) {
    state.currentStage = 'diagnosis_check';
    const check = await diagnosisReady(env, state, undefined);
    patientCanEnd = check.sufficient;
    state.terminationBlocked = check.sufficient ? '' : (check.reason || '诊断或治疗方案尚未完成');
  }
  if (patientCanEnd) {
    state.done = true;
    state.stopped = 'patient';
    result.finished = {reason: 'patient_terminate', text: patient.content};
  } else {
    result.next = {speaker: 'patient', lang: state.patientInfo.language, text: patient.content, round: sess.half};
  }

  // 模式2（用户扮演医生）：优先按医生话轮唤起；仅当未命中且患者提及用药信息时走患者用药通道
  let m2Visuals = await triggerVisualAids(env, state, {speaker: 'doctor', text: utterance});
  if (!m2Visuals.length && patient.content) {
    m2Visuals = await triggerVisualAids(env, state, {speaker: 'patient', text: patient.content});
  }
  if (m2Visuals.length) result.visualAids = m2Visuals;
  if (!state.done && sess.half >= state.settings.maxRounds) {
    state.done = true;
    state.stopped = 'max_rounds';
    result.finished = {reason: 'max_rounds', text: ''};
  }

  if (state.done) {
    state.currentStage = state.stopped || 'done';
    state.round = sess.half;
    state.teaching = await genTeaching(env, state, undefined);
    state.medicalRecord = await generateMedicalRecord(env, state, undefined);
    result.feedback = await genDoctorFeedback(env, state, undefined).catch(() => null);
    result.utterances = m2Utterances(state);
    result.report = scoreReport(state);
    result.medicalRecord = state.medicalRecord;
    result.saved = await persist('m2', state, {report: result.report}).catch(() => null);
    result.exportId = archiveRecord('m2', state, {report: result.report});
    sessions.delete(body.sessionId);
  }
  return json(result);
}

// 模式2 中医生（用户）的逐句发言，供反馈对照展示
function m2Utterances(state) {
  return state.log.filter(e => e.role === 'doctor').map((e, i) => ({half: i + 1, text: e.content}));
}

async function m2Hint(env, body) {
  const sess = sessions.get(body.sessionId);
  if (!sess) throw err('会话不存在或已过期，请重新开始演练。', 404);
  touch(sess);
  if (sess.state.done) throw err('演练已结束。');
  sess.state.hintUsed += 1;
  const reference = await genM2Hint(env, sess.state, undefined);
  return json({reference: reference.reference, angles: reference, targetLang: sess.state.patientInfo.language});
}

async function m2Finish(env, body) {
  const sess = sessions.get(body.sessionId);
  if (!sess) throw err('会话不存在或已过期，请重新开始演练。', 404);
  touch(sess);
  const {state} = sess;
  if (state.done) throw err('演练已结束。');
  state.done = true;
  state.stopped = 'user_abort';
  state.currentStage = 'user_abort';
  state.round = sess.half;
  state.teaching = await genTeaching(env, state, undefined);
  state.medicalRecord = await generateMedicalRecord(env, state, undefined);
  const feedback = await genDoctorFeedback(env, state, undefined).catch(() => null);
  const report = scoreReport(state);
  const saved = await persist('m2', state, {report}).catch(() => null);
  const exportId = archiveRecord('m2', state, {report});
  sessions.delete(body.sessionId);
  return json({ok: true, report, feedback, utterances: m2Utterances(state), medicalRecord: state.medicalRecord, saved, exportId});
}

// ─── 路由入口 ───
async function apiFetch(request, env) {
  try {
    return await route(request, env);
  } catch (e) {
    return json({error: e.message || '执行失败'}, e.status || 500);
  }
}

async function route(request, env) {
  const url = new URL(request.url);
  const routeName = `${request.method} ${url.pathname}`;

  if (routeName === 'GET /api/dept') {
    // 疾病 → 科室：本地字典优先，未收录时 AI 兜底
    const disease = (url.searchParams.get('disease') || '').trim().slice(0, 60);
    if (!disease) return json({department: '', source: 'none'});
    return json(await matchDepartment(env, disease));
  }

  if (routeName === 'GET /api/scripts') {
    // 标准剧本库 + 收藏池列表（可筛选：scope=standard|favorites|all，dept，kind=positive|negative）
    const q = url.searchParams;
    return json({scripts: listScripts({scope: q.get('scope') || 'all', dept: q.get('dept') || '', kind: q.get('kind') || ''})});
  }

  if (routeName === 'GET /api/scripts/draw') {
    const q = url.searchParams;
    return json(drawScript({scope: q.get('scope') || 'all', dept: q.get('dept') || '', kind: q.get('kind') || ''}));
  }

  {
    const m = /^\/api\/scripts\/([^/]+)$/.exec(url.pathname);
    if (m && request.method === 'GET') {
      return json(getScript(decodeURIComponent(m[1])));
    }
  }

  if (routeName === 'POST /api/scripts/favorite') {
    // 用户收藏演练入库（B 类池）：同一存档重复收藏 = 收藏数 +1
    const body = await request.json().catch(() => ({}));
    return json(favoriteScript(String(body.exportId || ''), archive));
  }

  if (routeName === 'POST /api/score-line') {
    // 剧本重放练习的逐句评分：标准剧本（scope=standard）只做对照展示，不打分；
    // 用户收藏剧本（scope=favorite）保留现有量规评分，避免对标准范例误判扣分。
    const body = await request.json().catch(() => ({}));
    const original = String(body.original || '').trim().slice(0, 800);
    const translation = String(body.translation || '').trim().slice(0, 800);
    if (!original || !translation) throw err('缺少原话或译文。');
    if (body.scope === 'standard') {
      return json({score: null, skipped: 'standard_script'});
    }
    const state = makeState({
      mode: 'replay',
      scenario: ['consult', 'followup', 'appointment', 'checkup', 'pretravel'].includes(body.scenario) ? body.scenario : 'consult',
      interpreterType: listPersonas().some(p => p.id === body.interpreterType) ? body.interpreterType : 'professional',
      params: {doctorLanguage: String(body.doctorLanguage || '中文').slice(0, 20)},
      doctorLanguage: String(body.doctorLanguage || '中文').slice(0, 20),
    });
    state.patientInfo = {language: String(body.patientLanguage || '英文').slice(0, 20), disease_info: {disease_type: String(body.disease || '').slice(0, 60), symptoms: [], medical_history: ''}};
    const score = await judgeTurn(env, state, original, translation, undefined);
    return json({score});
  }

  if (routeName === 'GET /api/config') {
    return json({
      model: env.AMI_MODEL || null,
      dryRun: env.DRY_RUN === '1',
      rubricPublic: env.RUBRIC_PUBLIC === '1', // 量规编辑器是否对访客开放（默认后台化）
      scenarios: listScenarios(),
      interpreterTypes: listPersonas(),
      paramOptions: {
        diseaseExamples: DISEASE_EXAMPLES,
        countries: COUNTRIES.map(c => ({name: c.name, language: c.language})),
        languages: LANGUAGES,
        personalities: PERSONALITIES,
        healthLiteracies: LITERACIES,
        religions: RELIGIONS,
        diets: DIETS,
        taboos: TABOOS,
        genders: GENDERS,
        departments: DEPARTMENTS,
        doctorLanguages: DOCTOR_LANGUAGES,
        presets: [...SP_PRESETS, ...PRESET_PATIENTS], // 标准病人 SP-01~26 在前，情境预设在后
        diseaseDepartments: DISEASE_DEPARTMENT, // 疾病→推荐科室映射，前端联动
        doctorStyles: DOCTOR_STYLES, // 医生沟通风格 D-A~D-H（前端下拉+提示词注入）
        doctorTags: DOCTOR_TAGS, // 医生附加标签（语速/语气/时间压力/打断习惯）
      },
    });
  }

  // 量规读取：RUBRIC_PUBLIC=1 时开放，返回当前量规与锁定状态（剔除内部 __locked 字段）
  if (routeName === 'GET /api/rubric') {
    if (env.RUBRIC_PUBLIC !== '1') throw err('量规已后台化（RUBRIC_PUBLIC=0），不对访客开放。', 403);
    const {__locked, ...store} = getStore();
    return json({...store, locked: isLocked()});
  }

  if (routeName === 'POST /api/rubric/save') {
    if (env.RUBRIC_PUBLIC !== '1') throw err('量规编辑已后台化（RUBRIC_PUBLIC=0），请通过服务器本地环境修改。', 403);
    const body = await request.json().catch(() => ({}));
    const saved = savePersona(body.persona, {personaNote: body.personaNote, dims: body.dims});
    return json({ok: true, saved});
  }

  if (routeName === 'POST /api/rubric/reset') {
    if (env.RUBRIC_PUBLIC !== '1') throw err('量规编辑已后台化（RUBRIC_PUBLIC=0），请通过服务器本地环境修改。', 403);
    resetStore();
    return json({ok: true});
  }

  if (routeName === 'POST /api/rubric/lock') {
    if (env.RUBRIC_PUBLIC !== '1') throw err('量规锁定已后台化（RUBRIC_PUBLIC=0）。', 403);
    const body = await request.json().catch(() => ({}));
    return json({ok: true, locked: setLocked(body.locked !== false)});
  }

  if (routeName === 'POST /api/rescore') {
    // 同一份剧本按当前量规重跑评分：复用存档中的原话与译文，仅重新调用评判员
    const body = await request.json().catch(() => ({}));
    const item = archive.get(String(body.exportId || ''));
    if (!item) throw err('导出记录不存在或已过期，请重新演练后再重跑评分。', 404);
    const {state, extra} = item;
    const pairs = extra.pairs || buildPairs(state);
    if (!pairs.length) throw err('该存档没有可重跑的对照句。', 400);

    const fresh = {
      ...state,
      settings: {...state.settings, customPrompts: state.settings.customPrompts || null},
      scores: [],
      log: state.log.map(e => ({...e})), // 深拷贝对话，避免重跑改写原存档
    };
    const scores = [];
    for (const p of pairs) {
      const s = await judgeTurn(env, fresh, p.original, p.translated, undefined);
      scores.push(s);
    }
    fresh.scores = scores;
    const report = scoreReport(fresh);
    return json({ok: true, report, scores, pairs});
  }

  if (routeName === 'GET /api/prompts') {
    // 提示词只读展示（与量规同闸门：RUBRIC_PUBLIC=0 时后台化）
    if (env.RUBRIC_PUBLIC !== '1') throw err('提示词展示已后台化（RUBRIC_PUBLIC=0）。', 403);
    const url = new URL(request.url);
    return json(buildPromptPreview(
      url.searchParams.get('scenario') || 'consult',
      url.searchParams.get('interpreterType') || 'professional',
    ));
  }

  if (routeName === 'POST /api/prompts/check') {
    // 自定义系统提示词校验：缺占位符会丢失关键信息，启动前由前端确认是否继续
    if (env.RUBRIC_PUBLIC !== '1') throw err('提示词编辑已后台化（RUBRIC_PUBLIC=0）。', 403);
    const body = await request.json().catch(() => ({}));
    const scenario = String(body.scenario || 'consult');
    const interpreterType = String(body.interpreterType || 'professional');
    const custom = body.customPrompts || {};
    const defaults = buildPromptPreview(scenario, interpreterType);
    const warnings = [];
    for (const key of ['doctorSystem', 'patientSystem', 'interpreterSystem', 'judgeSystem', 'managerSystem']) {
      const text = custom[key];
      if (typeof text !== 'string' || !text.trim()) continue;
      // 默认模板对照用于提示信息丢失；必需占位符单独强制，避免把可选字段误报为缺失
      const requiredMissing = missingRequiredPlaceholders(text, key);
      const missing = requiredMissing.length ? requiredMissing : missingDefaultPlaceholders(text, defaults[key]);
      if (missing.length) warnings.push({key, missing});
    }
    return json({ok: warnings.length === 0, warnings});
  }

  if (routeName === 'POST /api/tts') {
    // 全神经语音流式透传（硅基流动 CosyVoice2 stream=true + 英/美参考音色锁口音 + 本机 Kokoro-82M 离线兜底）
    const body = await request.json().catch(() => ({}));
    const res = await audio.ttsStream(env, body, request.signal);
    return new Response(res.body, {
      headers: {
        'Content-Type': res.contentType,
        'Cache-Control': 'no-store',
        'X-TTS-Engine': res.engine || '',
        'X-TTS-Voice': res.voice || '',
      },
    });
  }

  if (routeName === 'POST /api/asr') {
    // 语音识别：录音文件转发 SenseVoice（失败落日志，便于排查手机端兼容问题）
    const fd = await request.formData();
    try {
      const text = await audio.asr(env, fd);
      return json({text});
    } catch (e) {
      const file = fd.get('file');
      console.error('[asr] failed:', e.message,
        '| file:', file && file.name, file && file.type, file && file.size, 'bytes');
      throw e;
    }
  }

  if (routeName === 'POST /api/ask') {
    // AI 答疑：就演练内容提问，联动 MSD 知识库
    const body = await request.json().catch(() => ({}));
    return json(await askTutor(env, body));
  }

  // ─── 医疗现场 Copilot 接口（严格隐私边界：原始对话/字幕绝不上云）───
  if (routeName === 'POST /api/copilot/brief') {
    const body = await request.json().catch(() => ({}));
    return json(buildPreVisitBrief({freeText: body.freeText || '', profile: body.profile || {}}));
  }

  if (routeName === 'POST /api/copilot/assess') {
    const body = await request.json().catch(() => ({}));
    const role = body.role === 'doctor' ? 'doctor' : 'interpreter';
    return json(await assessPatientRisk(env, {
      freeText: body.freeText || '',
      profile: body.profile || {},
      role,
      signal: request.signal,
    }));
  }

  if (routeName === 'POST /api/copilot/terms') {
    const body = await request.json().catch(() => ({}));
    const role = body.role === 'doctor' ? 'doctor' : 'interpreter';
    const dept = body.dept || '';
    const rawText = String(body.text || '');
    const enableFuzzy = String(env.ASR_AUTO_CORRECT || '0').trim() === '1';
    const {correctedText, corrections} = correctMedicalText(rawText, {dept, enableFuzzy});
    // 默认仅做无损大小写规范化 + 精确/别名/英美拼写归一弹词（杜绝日常词被过度纠偏为医学词）；
    // 若显式设置 ASR_AUTO_CORRECT=1（旧版 sense-voice 小模型兼容），才开启模糊自动纠偏。
    const matchTarget = correctedText || rawText;
    const terms = matchTerms(matchTarget, {dept, role, limit: Number(body.limit) || 8, enableFuzzy});
    const excludeImageIds = Array.isArray(body.excludeImageIds) ? body.excludeImageIds : [];
    const imgHits = searchImages(matchTarget, {dept, limit: 2, minScore: 16, excludeIds: excludeImageIds, strictDept: true});
    const m3dHits = search3dModels(matchTarget, {dept, limit: 1, minScore: 18, excludeIds: excludeImageIds, strictDept: true});
    const visualAids = [...m3dHits, ...imgHits].slice(0, 3);
    return json({terms, visualAids, rawText, correctedText, corrections, glossarySize: glossarySize(), stats: glossaryStats()});
  }

  if (routeName === 'GET /api/copilot/search') {
    const q = (url.searchParams.get('q') || '').trim();
    const dept = (url.searchParams.get('dept') || '').trim();
    const category = (url.searchParams.get('category') || '').trim();
    const role = url.searchParams.get('role') === 'doctor' ? 'doctor' : 'interpreter';
    const limit = Math.max(1, Math.min(30, Number(url.searchParams.get('limit')) || 12));
    if (!q) return json({query: '', count: 0, items: [], glossarySize: glossarySize()});
    const items = searchGlossary(q, {dept, role, limit, category});
    return json({query: q, count: items.length, items, glossarySize: glossarySize()});
  }

  if (routeName === 'POST /api/copilot/term-detail') {
    // 严格隐私边界：仅接收单个公开医学词典词条名（不含任何患者信息或对话文本），返回病因/并发症/关联术语并缓存
    const body = await request.json().catch(() => ({}));
    const out = await enrichTermDetail(env, {
      zh: body.zh || '',
      en: body.en || '',
      category: body.category || '',
      dept: body.dept || '',
    }, request.signal);
    return json(out);
  }

  if (routeName === 'GET /api/copilot/hotwords') {
    const dept = url.searchParams.get('dept') || '';
    return json({dept, hotwords: getHotwords(dept), glossarySize: glossarySize(), stats: glossaryStats()});
  }

  if (routeName === 'GET /api/ethics') {
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit')) || 5));
    const items = q ? searchEthics(q, limit) : listEthics();
    return json({query: q, count: items.length, items});
  }

  if (routeName === 'GET /api/kb/textbooks') {
    const q = (url.searchParams.get('q') || '').trim();
    const dept = (url.searchParams.get('dept') || '').trim();
    const limit = Math.max(1, Math.min(10, Number(url.searchParams.get('limit')) || 3));
    if (!q) return json(textbookStats());
    const items = searchTextbooks(q, {dept, topN: limit});
    return json({query: q, count: items.length, items});
  }

  if (routeName === 'GET /api/kb/images') {
    const q = (url.searchParams.get('q') || '').trim();
    const dept = (url.searchParams.get('dept') || '').trim();
    const category = (url.searchParams.get('category') || '').trim();
    const limit = Math.max(1, Math.min(30, Number(url.searchParams.get('limit')) || 12));
    if (!q && !category && !dept) {
      return json({...imageKbStats(), images: listImages()});
    }
    if (!q) {
      const items = listImages({category, dept});
      return json({category, dept, count: items.length, items});
    }
    const exclude = (url.searchParams.get('exclude') || '').split(',').map(s => s.trim()).filter(Boolean);
    const items = searchImages(q, {dept, limit, excludeIds: exclude});
    return json({query: q, count: items.length, items});
  }

  if (routeName === 'GET /api/kb/models3d') {
    const q = (url.searchParams.get('q') || '').trim();
    const dept = (url.searchParams.get('dept') || '').trim();
    const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit')) || 15));
    if (!q && !dept) {
      return json({...models3dStats(), models: list3dModels()});
    }
    if (!q) {
      const items = list3dModels({dept});
      return json({dept, count: items.length, items});
    }
    const exclude = (url.searchParams.get('exclude') || '').split(',').map(s => s.trim()).filter(Boolean);
    const items = search3dModels(q, {dept, limit, excludeIds: exclude});
    return json({query: q, count: items.length, items});
  }

  if (routeName === 'GET /api/kb/online') {
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit')) || 5));
    if (!q) {
      return json({...onlineKbStats(), articles: listOnlineArticles({limit: 30})});
    }
    const allowFetch = url.searchParams.get('fetch') !== '0';
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const res = await queryOnlineMedicalKB(q, {allowFetch, forceRefresh, limit, env, signal: request.signal});
    return json({query: q, count: res.hits.length, items: res.hits, ...res});
  }

  if (routeName === 'GET /api/kb/script-notes') {
    const q = (url.searchParams.get('q') || '').trim();
    const dept = (url.searchParams.get('dept') || '').trim();
    const category = (url.searchParams.get('category') || '').trim();
    const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit')) || 5));
    if (!q) {
      return json({...scriptNotesStats(), notes: listScriptNotes({category, dept})});
    }
    const items = searchScriptNotes(q, {dept, limit, includeReferences: category === 'reference'});
    return json({query: q, count: items.length, items});
  }

  if (routeName === 'POST /api/copilot/asr') {
    // 隐私硬护栏：Copilot 现场真人语音严禁发往第三方云端 ASR，只允许转发至本机离线 ASR 服务（Phase 2 sherpa-onnx）
    const localUrl = String(env.LOCAL_ASR_URL || '').trim();
    if (!localUrl) {
      throw err('本机离线语音服务（LOCAL_ASR_URL）未配置。为保障医疗现场隐私合规，Copilot 辅助听严禁回退云端语音识别；请先启动本地离线 ASR 或使用字幕文本输入模拟测试。', 503);
    }
    let parsed;
    try { parsed = new URL(localUrl); } catch { throw err('LOCAL_ASR_URL 配置格式无效。', 500); }
    if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
      throw err('隐私保护拦截：LOCAL_ASR_URL 必须指向本机离线服务（127.0.0.1 / localhost），禁止将现场语音转发至外部主机。', 403);
    }
    const ct = request.headers.get('content-type') || 'application/octet-stream';
    const deptHeader = request.headers.get('x-copilot-dept') || '';
    const dept = (() => { try { return decodeURIComponent(deptHeader).trim(); } catch { return deptHeader.trim(); } })();
    const buf = await request.arrayBuffer();
    let r;
    try {
      const fwdHeaders = {'Content-Type': ct};
      if (deptHeader) fwdHeaders['X-Copilot-Dept'] = deptHeader;
      r = await fetch(localUrl, {method: 'POST', headers: fwdHeaders, body: buf, signal: request.signal});
    } catch {
      throw err(`本机离线语音服务（${parsed.host}）尚未就绪或未启动，请稍候重试（模型首次加载约需 3–5 秒）。`, 503);
    }
    const rawResp = await r.text();
    if (!r.ok) {
      return new Response(rawResp, {status: r.status, headers: {'Content-Type': r.headers.get('content-type') || 'application/json'}});
    }
    // 对离线 ASR 输出执行无损英文大小写规范化；仅当显式开启 ASR_AUTO_CORRECT=1 时才执行模糊自动改写
    try {
      const data = JSON.parse(rawResp);
      const enableFuzzy = String(env.ASR_AUTO_CORRECT || '0').trim() === '1';
      if (typeof data.text === 'string' && data.text.trim()) {
        const origText = data.text;
        const {correctedText, corrections} = correctMedicalText(origText, {dept, enableFuzzy});
        if (corrections.length || correctedText !== origText) {
          data.rawText = data.rawText || normalizeEnglishCase(origText);
          data.text = correctedText;
          data.corrections = [...(Array.isArray(data.corrections) ? data.corrections : []), ...corrections];
        }
      }
      return json(data, r.status);
    } catch {
      return new Response(rawResp, {status: r.status, headers: {'Content-Type': r.headers.get('content-type') || 'application/json'}});
    }
  }

  if (routeName === 'POST /api/auto') {
    const body = await request.json().catch(() => ({}));
    body.ownerId = historyOwner(request);
    const runId = String(body.runId || '').slice(0, 48) || newSessionId();
    const stopCtrl = new AbortController();
    autoRuns.set(runId, stopCtrl);
    return sse((send, sig) => runAuto(env, body, send, sig, runId, stopCtrl), request.signal);
  }

  if (routeName === 'POST /api/auto/stop') {
    // 协作式中止：触发后演练在当前步骤收尾，照常产出部分报告与存档（done.stopped=user_abort）
    const body = await request.json().catch(() => ({}));
    const ctrl = autoRuns.get(String(body.runId || ''));
    if (!ctrl) throw err('演练不存在或已结束。', 404);
    ctrl.abort();
    return json({ok: true});
  }

  if (routeName === 'POST /api/drill/start') {
    const body = await request.json().catch(() => ({}));
    body.ownerId = historyOwner(request);
    return drillStart(env, body);
  }

  if (routeName === 'POST /api/drill/step') {
    const body = await request.json().catch(() => ({}));
    return drillStep(env, body);
  }

  if (routeName === 'POST /api/drill/finish') {
    // 用户中止模式3：随时终止并产出部分报告与存档
    const body = await request.json().catch(() => ({}));
    return drillFinish(env, body);
  }

  if (routeName === 'POST /api/drill/hint') {
    const body = await request.json().catch(() => ({}));
    return drillHint(env, body);
  }

  if (routeName === 'POST /api/drill/finish-score') {
    const body = await request.json().catch(() => ({}));
    return drillFinishScore(env, body);
  }

  if (routeName === 'POST /api/m2/start') {
    const body = await request.json().catch(() => ({}));
    body.ownerId = historyOwner(request);
    return m2Start(env, body);
  }
  if (routeName === 'POST /api/m2/turn') {
    const body = await request.json().catch(() => ({}));
    return m2Turn(env, body);
  }
  if (routeName === 'POST /api/m2/hint') {
    const body = await request.json().catch(() => ({}));
    return m2Hint(env, body);
  }
  if (routeName === 'POST /api/m2/finish') {
    const body = await request.json().catch(() => ({}));
    return m2Finish(env, body);
  }

  if (routeName === 'GET /api/history') {
    const ownerId = historyOwner(request);
    const hasPage = url.searchParams.has('page') || url.searchParams.has('pageSize');
    if (hasPage) {
      const page = Number(url.searchParams.get('page')) || 1;
      const pageSize = Number(url.searchParams.get('pageSize')) || 10;
      return json(listHistoryPage(undefined, {page, pageSize, ownerId}));
    }
    const items = listHistory(undefined, {ownerId});
    return json({items, total: items.length, page: 1, pageSize: items.length || 10, totalPages: 1});
  }

  if (routeName.startsWith('GET /api/history/')) {
    const parts = url.pathname.split('/');
    if (parts[4] === 'export') throw err('历史记录不提供 Word 重新下载。', 404);
    const id = decodeURIComponent(parts[3] || '');
    const record = await readHistory(id, undefined, historyOwner(request));
    return json({record});
  }

  if (routeName.startsWith('GET /api/export/')) {
    const parts = url.pathname.split('/');
    const exportId = decodeURIComponent(parts[3] || '');
    const sub = parts[4] || '';
    const item = archive.get(exportId);
    if (!item) throw err('导出记录不存在或已过期，请重新演练后再导出。', 404);
    const {state, extra} = item;
    const rec = recordOf(state, extra);
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    if (sub === 'medical-record') {
      const buf = buildMedicalRecordDocx(rec);
      return new Response(new Uint8Array(buf), {
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'Content-Disposition': `attachment; filename="AMI_medical_record_${ts}.docx"`,
          'Cache-Control': 'no-store',
        },
      });
    }
    const buf = buildScriptDocx(rec);
    return new Response(new Uint8Array(buf), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="AMI_script_${state.settings.scenario}_${ts}.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  }

  if (url.pathname.startsWith('/api/doctor/')) {
    return json({error: '模式2（用户扮演医生）暂未开放，将在 M4 实现。'}, 501);
  }

  return json({error: 'Not found'}, 404);
}

export {apiFetch};
