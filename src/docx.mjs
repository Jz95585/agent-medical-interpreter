// 剧本导出：零依赖生成 .docx（手写最小 OOXML + 存储型 ZIP 容器）
// 结构参考 docs/1. 医学英语情景演练剧本-流感（分析案例）.docx：
// 标题 → 演练设定（含患者小传）→ 剧本正文（说话人：台词）→ 口译评估记录 → 演练报告 → 剧本讲解
import {getScenario} from './scenarios.mjs';
import {apaReference, apaReferenceParts, apaInText, apaMetaNote, sortReferences, dedupeReferences} from './apa.mjs';
import {medicalRecordRows, parseMedicalRecord, fallbackMedicalRecord, formatEpiSummary} from './medical-record.mjs';

// ─── CRC32 ───
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ─── 存储型 ZIP（不压缩，docx 体积小无需 deflate）───
function zipStore(files) {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, f.data);
    central.push({nameBuf, crc, size: f.data.length, offset});
    offset += 30 + nameBuf.length + f.data.length;
  }

  const cdStart = offset;
  for (const c of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(0, 8);
    h.writeUInt16LE(0, 10);
    h.writeUInt16LE(dosTime, 12);
    h.writeUInt16LE(dosDate, 14);
    h.writeUInt32LE(c.crc, 16);
    h.writeUInt32LE(c.size, 20);
    h.writeUInt32LE(c.size, 24);
    h.writeUInt16LE(c.nameBuf.length, 28);
    h.writeUInt32LE(c.offset, 42);
    chunks.push(h, c.nameBuf);
    offset += 46 + c.nameBuf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(offset - cdStart, 12);
  eocd.writeUInt32LE(cdStart, 16);
  chunks.push(eocd);
  return Buffer.concat(chunks);
}

// ─── OOXML 段落 ───
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function run(text, {bold = false, size = 22, color = '', underline = false} = {}) {
  const rPr = `<w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="宋体" w:hint="eastAsia"/>${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>${color ? `<w:color w:val="${color}"/>` : ''}${underline ? '<w:u w:val="single"/>' : ''}</w:rPr>`;
  return `<w:r>${rPr}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}

function makeParagraphBuilder(hyperlinks) {
  const linkId = (url) => {
    const clean = String(url || '').trim();
    const existing = hyperlinks.find(h => h.url === clean);
    if (existing) return existing.id;
    const id = `rId${hyperlinks.length + 1}`;
    hyperlinks.push({id, url: clean});
    return id;
  };
  return function para(runsOrText, {before = 0, after = 120} = {}) {
    const renderRun = (r) => {
      if (r.url && /^https?:\/\/\S+$/i.test(String(r.url).trim())) {
        const rid = linkId(r.url);
        return `<w:hyperlink r:id="${rid}" w:history="1">${run(r.text ?? r.url, {size: r.size || 22, bold: !!r.bold, color: r.color || '0563C1', underline: true})}</w:hyperlink>`;
      }
      return run(r.text, r);
    };
    const runs = Array.isArray(runsOrText) ? runsOrText.map(renderRun).join('') : run(runsOrText);
    return `<w:p><w:pPr><w:spacing w:before="${before}" w:after="${after}" w:line="312" w:lineRule="auto"/></w:pPr>${runs}</w:p>`;
  };
}

// ─── 剧本组装 ───
function buildScriptDocx(record) {
  const s = record.settings || {};
  const pi = record.patientInfo || {};
  const doc = record.doctor || {name: '张医生', specialization: ''};
  const scenarioNames = {consult: '门诊常规诊治', followup: '复诊', appointment: '预约挂号', checkup: '检查检验咨询', pretravel: '行前注意事项'};
  const scenarioName = scenarioNames[s.scenario] || s.scenario || '';
  const personaName = (record.report && record.report.perDim && s.interpreterType) ? '' : '';
  const interpreterName = record.interpreter?.name || '口译员';
  const dims = (record.report && record.report.perDim) || [];

  const ps = [];
  const hyperlinks = [];
  const para = makeParagraphBuilder(hyperlinks);

  // 标题
  ps.push(para([{text: '医疗口译情景演练剧本', bold: true, size: 36}], {after: 60}));
  ps.push(para([{text: `${scenarioName} · ${pi.disease_info?.disease_type || s.params?.disease || ''} · ${doc.specialization}`, size: 21, color: '595959'}], {after: 240}));

  // 一、演练设定
  ps.push(para([{text: '一、演练设定', bold: true, size: 28}], {before: 120}));
  // 人名与角色名相同（如"前台护士"）时不再重复显示
  const docDesc = doc.name && doc.name !== record.doctor.roleLabel
    ? `${doc.name}（${doc.specialization}）`
    : doc.specialization;
  ps.push(para([
    {text: `${record.doctor.roleLabel || '医生'}：`, bold: true}, {text: `${docDesc}，使用${s.doctorLanguage || '中文'}`},
  ]));
  ps.push(para([
    {text: '口译员：', bold: true},
    {text: s.noInterpreter
      ? `无口译员介入（医患均使用${s.doctorLanguage || pi.language || ''}，直接对话）`
      : `${interpreterName}（${personaLabelOf(s.interpreterType)}），${s.doctorLanguage || '中文'} ↔ ${pi.language || '英文'} 双向口译${s.mode === 'drill' ? '（译文由用户扮演者提供）' : ''}`},
  ]));
  ps.push(para([
    {text: '患者小传：', bold: true},
    {text: `${pi.name || ''}，${pi.gender || ''}，${pi.age || ''} 岁，出生日期 ${pi.dob || '—'}，来自${pi.country || ''}，母语${pi.language || ''}。性格${pi.personality || ''}，健康素养${pi.health_literacy || ''}，宗教信仰${pi.religion || '无特定信仰'}，饮食习惯${pi.dietary || '无特殊要求'}，文化禁忌${pi.taboos || '无特殊禁忌'}。${pi.companion ? `陪同者：${pi.companion}。` : ''}`},
  ]));
  ps.push(para([
    {text: '主诉症状：', bold: true}, {text: (pi.disease_info?.symptoms || []).join('；') || '—'},
  ]));
  ps.push(para([
    {text: '既往症：', bold: true}, {text: pi.disease_info?.medical_history || '无特殊病史'},
  ]));
  ps.push(para([
    {text: '演练模式：', bold: true}, {text: `${({auto: '模式1 · 智能体自动演练', drill: '模式3 · 用户扮演译员', m2: '模式2 · 用户扮演医生（直接用外语与患者沟通，无译员）'})[s.mode] || s.mode} · 共 ${record.rounds ?? '—'} 句${record.hintUsed ? ` · 演练中使用参考建议 ${record.hintUsed} 次` : ''} · 评分量规：${s.mode === 'm2' ? '医护英语沟通（医生）' : personaLabelOf(s.interpreterType)}`},
  ]));

  // 二、剧本正文（先诊前沟通，再正式问诊）
  ps.push(para([{text: '二、剧本正文', bold: true, size: 28}], {before: 200}));
  const intakeLogs = (record.log || []).filter(e => e.stage === 'intake');
  const mainLogs = (record.log || []).filter(e => e.stage !== 'intake');

  if (intakeLogs.length) {
    ps.push(para([{text: '（一）诊前沟通', bold: true, size: 24}], {before: 120}));
    for (const e of intakeLogs) {
      if (e.role === 'receptionist') {
        ps.push(para([{text: '前台护士：', bold: true}, {text: e.content}]));
      } else if (e.role === 'patient') {
        ps.push(para([{text: `${pi.name || '患者'}：`, bold: true}, {text: e.content}]));
      } else if (e.role === 'interpreter') {
        ps.push(para([{text: `${interpreterName}（诊前沟通）：`, bold: true}, {text: e.content}]));
      }
    }
  }

  if (mainLogs.length) {
    ps.push(para([{text: '（二）正式问诊', bold: true, size: 24}], {before: 120}));
  }
  let lastRound = 0;
  for (const e of mainLogs) {
    if (e.role === 'doctor') {
      lastRound += 1;
      ps.push(para([{text: `【第 ${lastRound} 轮】`, bold: true, size: 20, color: '808080'}], {before: 160, after: 60}));
      ps.push(para([{text: `${doc.name}：`, bold: true}, {text: e.content}]));
    } else if (e.role === 'patient') {
      ps.push(para([{text: `${pi.name || '患者'}：`, bold: true}, {text: e.content}]));
    } else if (e.role === 'interpreter') {
      ps.push(para([{text: `${interpreterName}（${e.dir === 'to_patient' ? '译给患者' : '译给医生'}）：`, bold: true}, {text: e.content}]));
    }
  }

  // 三、口译评估记录（AI 评分 + 人工评分对照；严格与正文一致，诊前沟通单列、不计入正式问诊轮数）
  if ((record.scores || []).length || (record.humanScores || []).length) {
    ps.push(para([{text: '三、口译评估记录', bold: true, size: 28}], {before: 200}));
    const humanByHalf = new Map((record.humanScores || []).map(h => [h.half, h]));
    const maxHalf = Math.max((record.scores || []).length, (record.humanScores || []).length);
    const rlShort = record.doctor.roleLabel === '前台护士' ? '前台' : (record.doctor.roleLabel || '医生');
    // 按剧本正文相同口径为每条译员话轮建索引，确保诊前沟通与正式问诊轮次 100% 对齐
    const interpSlots = [];
    let mainDocRound = 0;
    let intakeIdx = 0;
    for (const e of record.log || []) {
      if (e.stage === 'intake') {
        if (e.role === 'interpreter') {
          intakeIdx += 1;
          interpSlots.push({stage: 'intake', label: intakeIdx === 1 ? '诊前沟通（开场）' : `诊前沟通（原则说明${intakeIdx > 2 ? intakeIdx - 1 : ''}）`});
        }
      } else {
        if (e.role === 'doctor') mainDocRound += 1;
        else if (e.role === 'interpreter') {
          const dir = e.dir === 'to_doctor' ? `患→${rlShort}` : `${rlShort}→患`;
          interpSlots.push({stage: 'main', label: `第 ${Math.max(1, mainDocRound)} 轮 · ${dir}`});
        }
      }
    }
    for (let h = 1; h <= maxHalf; h++) {
      const ai = (record.scores || [])[h - 1];
      const hu = humanByHalf.get(h);
      if (!ai && !hu) continue;
      const slot = interpSlots[h - 1];
      const round = Math.ceil(h / 2);
      const fallbackDir = ai ? (h % 2 === 1 ? rlShort + '→患' : '患→' + rlShort) : (hu.dir === 'to_patient' ? rlShort + '→患' : '患→' + rlShort);
      const titleHead = slot ? slot.label : `第 ${round} 轮 · ${fallbackDir}`;
      const scoreParts = [];
      if (ai) scoreParts.push(`AI ${ai.percent ?? Math.round(ai.total / ai.perfect * 100)} / 100`);
      if (hu) scoreParts.push(`人评 ${Math.round(hu.score / 5 * 100)} / 100`);
      ps.push(para([{text: `${titleHead} · ${scoreParts.join(' · ')}`, bold: true, size: 22}], {before: 100, after: 40}));
      if (ai) {
        if (ai.comment) ps.push(para([{text: 'AI 总评：', bold: true, size: 20, color: '595959'}, {text: ai.comment, size: 20, color: '595959'}], {after: 20}));
        if (ai.revision) ps.push(para([{text: '修改意见：', bold: true, size: 20, color: '595959'}, {text: ai.revision, size: 20, color: '595959'}], {after: 20}));
        if (ai.polish) ps.push(para([{text: '润色建议：', bold: true, size: 20, color: '595959'}, {text: ai.polish, size: 20, color: '595959'}], {after: 20}));
        if (ai.key_point) ps.push(para([{text: 'AI 要点：', bold: true, size: 20, color: '595959'}, {text: ai.key_point, size: 20, color: '595959'}], {after: 40}));
      }
      if (hu) {
        if (hu.comment) ps.push(para([{text: '人工评语：', bold: true, size: 20, color: '595959'}, {text: hu.comment, size: 20, color: '595959'}], {after: 40}));
        if (ai) {
          const aiPct = ai.percent ?? Math.round(ai.total / ai.perfect * 100);
          const huPct = Math.round(hu.score / 5 * 100);
          const delta = huPct - aiPct;
          ps.push(para([{text: `分差参考：`, bold: true, size: 20, color: '595959'}, {text: `人评 ${huPct} / 100，AI ${aiPct} / 100，相差 ${delta > 0 ? '+' : ''}${delta} 分`, size: 20, color: '595959'}], {after: 80}));
        }
      }
    }
  }

  // 四、演练报告
  if (record.report) {
    ps.push(para([{text: '四、演练报告', bold: true, size: 28}], {before: 200}));
    if (record.report.totalAvg != null) {
      ps.push(para([{text: `AI 综合得分 ${record.report.overall} / 100（维度场均 ${record.report.totalAvg} / 5），共 ${record.report.utterances} 句译文`}], {after: 80}));
      for (const d of record.report.perDim || []) {
        ps.push(para([{text: `${d.group} · ${d.label}：`, size: 20}, {text: `${d.avg}`, bold: true, size: 20}], {after: 20}));
      }
    }
    if (record.report.human) {
      const hPct = record.report.human.percent ?? Math.round(record.report.human.avg / 5 * 100);
      ps.push(para([{text: `人工评分综合 ${hPct} / 100，共 ${record.report.human.count} 句（人工评分模式未启用 AI 逐维打分）`}], {before: record.report.totalAvg != null ? 60 : 0, after: 80}));
    }
    if ((record.report.keyPoints || []).length) {
      ps.push(para([{text: '关键语言服务要点', bold: true, size: 24}], {before: 120, after: 40}));
      record.report.keyPoints.forEach((k, i) => ps.push(para([{text: `${i + 1}. ${k}`, size: 21}], {after: 20})));
    }
    if ((record.report.comments || []).length) {
      ps.push(para([{text: '总评摘录', bold: true, size: 24}], {before: 120, after: 40}));
      record.report.comments.forEach((c, i) => ps.push(para([{text: `${i + 1}. ${c}`, size: 21}], {after: 20})));
    }
  }

  // 五、剧本讲解（医学知识 · 诊疗流程 · 专业术语 · 语言表达难点）
  const teaching = record.teaching || {};
  const scenarioCfg = getScenario(s.scenario);
  // 场景句型参考：优先使用按当前演练语种生成的 scenarioPatterns；
  // 仅当演练本身涉及英语时，才允许回退到内置英文默认句型 scenarioCfg.keyPoints，避免非英语剧本混入英文
  const isEnglishSession = /^(英文|英语|english|en)$/i.test(String(s.doctorLanguage || '').trim())
    || /^(英文|英语|english|en)$/i.test(String(pi.language || '').trim());
  const scenarioPatterns = (teaching.scenarioPatterns || []).length
    ? teaching.scenarioPatterns.map(p => ({title: p.title || '', expr: p.expr || p.foreign || p.en || '', zh: p.zh || ''}))
    : (isEnglishSession ? scenarioCfg.keyPoints.map(kp => ({title: kp.title, expr: kp.en, zh: kp.zh})) : []);
  const hasTeaching = teaching.medicalKnowledge || teaching.workflow || (teaching.terminology || []).length || (teaching.languagePoints || []).length || scenarioPatterns.length;
  const textbookRefs = Array.isArray(record.textbookRefs) ? record.textbookRefs : [];
  const ethicsRefs = Array.isArray(record.ethicsRefs) ? record.ethicsRefs : [];
  if (hasTeaching || (record.msdRefs || []).length || textbookRefs.length || ethicsRefs.length) {
    ps.push(para([{text: '五、剧本讲解（医学知识 · 诊疗流程 · 术语 · 语言难点）', bold: true, size: 28}], {before: 200}));

    if (teaching.medicalKnowledge) {
      ps.push(para([{text: '1. 医学知识讲解', bold: true, size: 24}], {before: 80, after: 40}));
      ps.push(para([{text: teaching.medicalKnowledge, size: 21}], {after: 80}));
    }
    if ((record.msdRefs || []).length) {
      ps.push(para([{text: '诊疗手册（专业版）参考条目：', bold: true, size: 21}], {after: 40}));
      for (const ref of record.msdRefs) {
        const cite = ref.metadata ? ` ${apaInText(ref)}` : '';
        const runs = [
          {text: `《${ref.title}》（${ref.topic} · ${ref.subTopic}）${cite}：`, bold: true, size: 20},
          {text: (ref.content || '').slice(0, 200), size: 20},
        ];
        if (ref.metadata?.url) {
          runs.push({text: '  原文链接：', size: 19, color: '595959'});
          runs.push({text: ref.metadata.url, url: ref.metadata.url, size: 19});
        }
        ps.push(para(runs, {after: 40}));
      }
    }
    if (textbookRefs.length) {
      ps.push(para([{text: '权威临床教材参考条目（人卫规划教材）：', bold: true, size: 21}], {before: 40, after: 40}));
      for (const ref of textbookRefs) {
        const cite = ref.metadata ? ` ${apaInText(ref)}` : '';
        ps.push(para([
          {text: `${ref.topic || `《${ref.bookTitle || ''}》`} · ${ref.title}${ref.pageRange ? `（第 ${ref.pageRange} 页）` : ''}${cite}：`, bold: true, size: 20},
          {text: (ref.content || '').slice(0, 220), size: 20},
        ], {after: 40}));
      }
    }
    if (ethicsRefs.length) {
      ps.push(para([{text: '职业医疗口译伦理依据：', bold: true, size: 21}], {before: 40, after: 40}));
      for (const ref of ethicsRefs) {
        const cite = ref.metadata ? ` ${apaInText(ref)}` : '';
        ps.push(para([
          {text: `${ref.title}${cite}：`, bold: true, size: 20},
          {text: (ref.summary || ref.content || '').slice(0, 200), size: 20},
        ], {after: 30}));
      }
    }
    if (record.consumerPlain) {
      ps.push(para([{text: '患者通俗版对照（consumer version，供译员参考患者能听懂的说法）：', bold: true, size: 21}], {before: 40, after: 40}));
      ps.push(para([{text: record.consumerPlain, size: 20, color: '595959'}], {after: 80}));
    }

    if (teaching.workflow) {
      ps.push(para([{text: '2. 诊疗流程讲解', bold: true, size: 24}], {before: 80, after: 40}));
      ps.push(para([{text: teaching.workflow, size: 21}], {after: 40}));
      if (scenarioCfg.doctorGoals?.length) {
        ps.push(para([{text: `本场景流程阶段：${scenarioCfg.doctorGoals.join(' → ')}`, size: 20, color: '595959'}], {after: 80}));
      }
    }

    if ((teaching.terminology || []).length) {
      ps.push(para([{text: '3. 专业术语（本对话提取）', bold: true, size: 24}], {before: 80, after: 40}));
      for (const t of teaching.terminology) {
        const expr = t.foreign || t.target || t.en || '';
        const head = expr ? `${t.term}（${expr}）：` : `${t.term}：`;
        ps.push(para([{text: head, bold: true, size: 21}, {text: t.explanation || '', size: 21}], {after: 30}));
      }
    }

    if ((teaching.languagePoints || []).length || scenarioPatterns.length) {
      ps.push(para([{text: '4. 语言表达难点与句型参考', bold: true, size: 24}], {before: 80, after: 40}));
      for (const lp of teaching.languagePoints || []) {
        ps.push(para([{text: `${lp.title}：`, bold: true, size: 21}, {text: lp.explanation, size: 21}], {after: 30}));
      }
      if (scenarioPatterns.length) {
        ps.push(para([{text: '场景句型参考：', bold: true, size: 21}], {before: 40, after: 40}));
        for (const kp of scenarioPatterns) {
          ps.push(para([{text: `${kp.title}：`, bold: true, size: 20}, {text: kp.zh ? `${kp.expr}（${kp.zh}）` : kp.expr, size: 20}], {after: 30}));
        }
      }
    }
  }

  // 六、参考文献（APA 第 7 版）：汇总 MSD 网页条目、人卫核心教材、职业口译伦理标准及扩展来源；网页条目生成真实可点击超链接
  const allRawRefs = [
    ...(record.msdRefs || []),
    ...textbookRefs,
    ...ethicsRefs,
    ...(record.extraRefs || []),
  ].filter(r => r && r.metadata);
  const citedRefs = sortReferences(dedupeReferences(allRawRefs));
  if (citedRefs.length) {
    ps.push(para([{text: '六、参考文献（APA 第 7 版）', bold: true, size: 28}], {before: 200}));
    citedRefs.forEach((ref, i) => {
      const parts = apaReferenceParts(ref);
      const runs = [{text: `[${i + 1}] ${parts.prefix}`, size: 21}];
      if (parts.url) runs.push({text: parts.url, url: parts.url, size: 21});
      if (parts.suffix) runs.push({text: parts.suffix, size: 21});
      ps.push(para(runs, {before: 60, after: 20}));
      const note = apaMetaNote(ref);
      if (note) ps.push(para([{text: note, size: 18, color: '808080'}], {after: 20}));
    });
    ps.push(para([{text: '说明：参考文献遵循 APA 第 7 版格式规范自动生成；网页与在线标准资料附有可点击跳转的真实原始链接，教材类文献标明版次、页码及出版信息。', size: 18, color: '808080'}], {before: 60}));
  }

  if (record.medicalRecord) {
    ps.push(para([{text: '七、门诊病历（教学演练）', bold: true, size: 28}], {before: 200}));
    for (const row of medicalRecordRows(record.medicalRecord)) {
      ps.push(para([{text: `${row.label}：`, bold: true, size: 21}, {text: row.value, size: 21}], {after: 40}));
    }
    ps.push(para([{text: record.medicalRecord.disclaimer || '教学演练自动生成，不构成真实医疗记录。', size: 18, color: '808080'}], {before: 60}));
  }

  if (record.runInfo) {
    const info = record.runInfo;
    const stoppedLabels = {
      error: '异常中断', user_abort: '用户主动中止', max_rounds: '达到最大轮数',
      doctor: '医生终止', patient: '患者终止', interpreter: '译员终止', manager: '管理者终止', done: '正常结束',
    };
    const rows = [
      ['演练编号', info.runId || '未记录'],
      ['结束方式', stoppedLabels[info.stopped] || info.stopped || '未记录'],
      ['停止阶段', info.stopStage || '未记录'],
      ['停止原因', info.stopReason || '未记录'],
      ['错误类型', info.errorType || '无'],
      ['错误信息', info.error || '无'],
      ['最大轮数', info.maxRounds ?? '未记录'],
    ];
    ps.push(para([{text: '八、运行记录（教学演练）', bold: true, size: 28}], {before: 200}));
    for (const [label, value] of rows) {
      ps.push(para([{text: `${label}：`, bold: true, size: 21}, {text: String(value), size: 21}], {after: 40}));
    }
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${ps.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

  const zipFiles = [
    {name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8')},
    {name: '_rels/.rels', data: Buffer.from(rels, 'utf8')},
    {name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8')},
  ];
  if (hyperlinks.length) {
    const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${hyperlinks.map(h => `<Relationship Id="${h.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(h.url)}" TargetMode="External"/>`).join('')}</Relationships>`;
    zipFiles.push({name: 'word/_rels/document.xml.rels', data: Buffer.from(docRels, 'utf8')});
  }
  return zipStore(zipFiles);
}

function buildMedicalRecordDocx(record = {}) {
  const mr = parseMedicalRecord(record.medicalRecord || fallbackMedicalRecord(record), record);
  const pi = record.patientInfo || {};
  const doc = record.doctor || {};
  const visitNo = mr.visitNo || '未记录';
  const visitTime = mr.visitTime || '未记录';
  const department = mr.department && mr.department !== '未提及'
    ? mr.department
    : (doc.specialization || record.settings?.params?.department || '未提及');
  const patientName = mr.patientName && mr.patientName !== '未提及' ? mr.patientName : (pi.name || '未提及');
  const patientGender = mr.patientGender && mr.patientGender !== '未提及' ? mr.patientGender : (pi.gender || '未提及');
  const patientAge = mr.patientAge && mr.patientAge !== '未提及'
    ? mr.patientAge
    : (pi.age != null && String(pi.age).trim() !== '' ? `${pi.age} 岁` : '未提及');
  const allergies = mr.allergies || '未提及';
  const contactInfo = mr.contactInfo || '未提及';
  const doctorName = mr.doctorName || (doc.name && doc.name !== '用户（医生）' ? doc.name : '');

  const mRun = (text, {bold = false, size = 21, color = '000000', underline = false, font = '宋体'} = {}) => {
    const rPr = `<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="${font}" w:hint="eastAsia"/>${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>${color ? `<w:color w:val="${color}"/>` : ''}${underline ? '<w:u w:val="single"/>' : ''}</w:rPr>`;
    return `<w:r>${rPr}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
  };
  const mPara = (runs, {before = 0, after = 80, line = 320, align = '', indentLeft = 0, bottomBorder = false} = {}) => {
    const pPrParts = [
      `<w:spacing w:before="${before}" w:after="${after}" w:line="${line}" w:lineRule="auto"/>`,
    ];
    if (align) pPrParts.push(`<w:jc w:val="${align}"/>`);
    if (indentLeft) pPrParts.push(`<w:ind w:left="${indentLeft}"/>`);
    if (bottomBorder) pPrParts.push('<w:pBdr><w:bottom w:val="single" w:sz="18" w:space="6" w:color="000000"/></w:pBdr>');
    const inner = Array.isArray(runs) ? runs.map(r => mRun(r.text, r)).join('') : mRun(runs);
    return `<w:p><w:pPr>${pPrParts.join('')}</w:pPr>${inner}</w:p>`;
  };
  const mCell = (contentRuns, width, span = 1, after = 60) => {
    const tcPr = `<w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}</w:tcPr>`;
    return `<w:tc>${tcPr}${mPara(contentRuns, {before: 0, after, line: 280})}</w:tc>`;
  };

  const parts = [];
  // 顶部就诊号 + 居中大标题 + 通栏黑色横线
  parts.push(mPara([{text: `就诊号：${visitNo}`, size: 21}], {before: 0, after: 40}));
  parts.push(mPara([{text: '门诊病历', bold: true, size: 40, font: '黑体'}], {before: 20, after: 120, align: 'center', bottomBorder: true}));

  // 患者与就诊基本信息（无边框四列表，精确对齐）
  const tblBorders = '<w:tblBorders><w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/><w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/></w:tblBorders>';
  const tblCellMar = '<w:tblCellMar><w:top w:w="20" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="20" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar>';
  const headerTable = `<w:tbl><w:tblPr><w:tblW w:w="9412" w:type="dxa"/>${tblBorders}${tblCellMar}</w:tblPr>` +
    '<w:tblGrid><w:gridCol w:w="2500"/><w:gridCol w:w="1600"/><w:gridCol w:w="1700"/><w:gridCol w:w="3612"/></w:tblGrid>' +
    `<w:tr>${mCell([{text: `就诊时间：${visitTime}`, size: 21}], 4100, 2, 50)}${mCell([{text: `就诊科室：${department}`, size: 21}], 5312, 2, 50)}</w:tr>` +
    `<w:tr>${mCell([{text: `姓名：${patientName}`, size: 21}], 2500, 1, 80)}${mCell([{text: `性别：${patientGender}`, size: 21}], 1600, 1, 80)}${mCell([{text: `年龄：${patientAge}`, size: 21}], 1700, 1, 80)}${mCell([{text: `过敏史：${allergies}`, size: 21}], 3612, 1, 80)}</w:tr>` +
    `<w:tr>${mCell([{text: `地址/联系电话：${contactInfo}`, size: 21}], 9412, 4, 80)}</w:tr>` +
    '</w:tbl>';
  parts.push(headerTable);

  // 就诊类型勾选栏：初诊 / 复诊 / 上转患者
  const isInitial = mr.visitType === 'initial';
  const isFollowup = mr.visitType === 'followup';
  const isReferral = mr.visitType === 'referral';
  parts.push(mPara([
    {text: `初诊 ${isInitial ? '☑' : '☐'}    复诊 ${isFollowup ? '☑' : '☐'}        ${isReferral ? '●' : '○'} 上转患者`, size: 21},
  ], {before: 40, after: 100}));

  // 临床病历主体（严格对齐标准门诊病历字段顺序）
  const fieldPara = (label, value) => mPara([
    {text: `${label}：`, bold: true, size: 21},
    {text: value || '未提及', size: 21},
  ], {before: 20, after: 90});

  parts.push(fieldPara('主诉', mr.chiefComplaint));
  parts.push(fieldPara('现病史', mr.presentIllness));
  parts.push(fieldPara('既往史', mr.pastHistory));
  parts.push(fieldPara('个人史与流行病学史', formatEpiSummary(mr.epidemiology)));
  parts.push(fieldPara('家族史', mr.familyHistory));
  parts.push(fieldPara('体格检查', mr.physicalExam));
  parts.push(fieldPara('辅助检查', mr.auxiliaryExam));
  parts.push(fieldPara('初步诊断', mr.diagnosis));

  // 处理意见（三级缩进：检查 / 药品 / 嘱托）
  const plan = mr.plan || {exams: '未提及', medications: '未提及', advice: '未提及'};
  parts.push(mPara([{text: '处理意见：', bold: true, size: 21}], {before: 40, after: 50}));
  parts.push(mPara([{text: '检查：', bold: true, size: 21}, {text: plan.exams || '未提及', size: 21}], {before: 0, after: 60, indentLeft: 420}));
  parts.push(mPara([{text: '药品：', bold: true, size: 21}, {text: plan.medications || '未提及', size: 21}], {before: 0, after: 60, indentLeft: 420}));
  parts.push(mPara([{text: '嘱托：', bold: true, size: 21}, {text: plan.advice || '未提及', size: 21}], {before: 0, after: 90, indentLeft: 420}));

  if (mr.additionalNotes && mr.additionalNotes !== '未提及') {
    parts.push(fieldPara('补充说明', mr.additionalNotes));
  }

  // 右下角医师签名栏
  const sigText = doctorName ? `　${doctorName}　　　　` : '　　　　　　　　　';
  parts.push(mPara([
    {text: '医师签名：', size: 21},
    {text: sigText, size: 21, underline: true},
  ], {before: 360, after: 120, align: 'right'}));

  // 教学用途声明
  parts.push(mPara([
    {text: mr.disclaimer || '教学演练自动生成，不构成真实医疗记录。', size: 18, color: '808080'},
  ], {before: 80, after: 0}));

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${parts.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1247" w:bottom="1134" w:left="1247"/></w:sectPr></w:body></w:document>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

  return zipStore([
    {name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8')},
    {name: '_rels/.rels', data: Buffer.from(rels, 'utf8')},
    {name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8')},
  ]);
}

function personaLabelOf(id) {
  return id === 'dual' ? '双角色护士（口译）' : '职业医疗口译员';
}

export {buildScriptDocx, buildMedicalRecordDocx};
