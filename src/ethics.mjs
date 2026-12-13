// 医疗口译职业伦理规范知识库检索与系统设定注入模块
// 数据源：data/ethics-kb.json（整理自 IMIA / NCIHC / CHIA / ISO 21998:2020 / AUSIT / NHS / CDC / ASCO 权威文本）
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ETHICS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'ethics-kb.json');

let CACHE = null;

function loadEthicsKB() {
  if (CACHE) return CACHE;
  try {
    const raw = JSON.parse(fs.readFileSync(ETHICS_FILE, 'utf8'));
    CACHE = {
      sources: raw.sources || {},
      principles: Array.isArray(raw.principles) ? raw.principles : [],
    };
  } catch {
    CACHE = {sources: {}, principles: []};
  }
  return CACHE;
}

// 格式化单条伦理规范的权威出处摘要，如「IMIA (2006) Tenet 1, p.1；ISO 21998:2020 §9.2(j), p.10」
export function formatEthicsCitations(entry) {
  const {sources} = loadEthicsKB();
  return (entry?.citations || []).map(c => {
    const s = sources[c.srcId];
    if (!s) return '';
    const shortName = s.standardNumber
      || (c.srcId.startsWith('imia') ? 'IMIA Code of Ethics'
        : c.srcId.startsWith('ncihc_code') ? 'NCIHC Code of Ethics'
        : c.srcId.startsWith('ncihc_sop') ? 'NCIHC Standards of Practice'
        : c.srcId.startsWith('ncihc_advocacy') ? 'NCIHC Advocacy Guide'
        : c.srcId.startsWith('chia') ? 'CHIA Standards'
        : c.srcId.startsWith('ausit') ? 'AUSIT Guidelines'
        : c.srcId.startsWith('nhs') ? 'NHS England'
        : c.srcId.startsWith('cdc') ? 'CDC'
        : c.srcId.startsWith('asco') ? 'ASCO Guideline'
        : s.title);
    const clausePart = c.clause ? ` ${c.clause}` : '';
    const pagePart = c.page ? `, p.${c.page}` : '';
    return `${shortName} (${s.year})${clausePart}${pagePart}`;
  }).filter(Boolean).join('；');
}

// 注入口译员智能体底层设定的精简高密度职业伦理准则块（控制 token，避免喧宾夺主）
export function ethicsSystemBlock(interpreterType = 'professional') {
  const isDual = interpreterType === 'dual';
  const lines = [
    '\n【职业医疗口译伦理核心准则（依据 IMIA / NCIHC / CHIA / ISO 21998:2020）】',
    '1. 严格保密（Confidentiality）：对患者身份、病情与对话严格保密，不向诊疗无关方透露。',
    '2. 准确完整（Accuracy & Completeness）：忠实转达全部内容、语域与情感，不增译、不漏译、不自行过滤敏感或负面表述。',
    '3. 中立客观（Impartiality）：不夹带个人偏好、宗教/价值评判或私下劝导，平等尊重医患各方。',
    '4. 角色边界（Role Boundaries）：严守口译员身份，绝不代替医生解答病情、下诊断、给用药建议或独立视译复杂知情同意书。',
    '5. 透明与最小侵入（Transparency & Cultural Clarification）：默认第一人称直接传译；仅在文化差异/术语障碍可能引发临床误解时，以第三人称透明澄清；仅在危及患者生命安全（如致命过敏被忽视）时方审慎启动倡导（Do No Harm）。',
  ];
  if (isDual) {
    lines.push('6. 双角色规范（NCIHC Standard 18）：兼任口译的医护人员在执行口译期间须完整遵守上述全部口译伦理，严禁在患者在场时与医生私下交谈而不转译；如需切换回护理/临床角色必须显性声明。');
  }
  return lines.join('\n');
}

// 关键词/意图检索相关伦理条款（供答疑助教 / 教学讲解 / API 检索使用）
export function searchEthics(query, topN = 3) {
  const q = String(query || '').trim();
  if (!q) return [];
  const lower = q.toLowerCase();
  const {sources, principles} = loadEthicsKB();
  const tokens = q.split(/[\s,，、。？！；;:/()（）]+/).map(s => s.trim()).filter(s => s.length >= 2);

  const scored = [];
  for (const p of principles) {
    let score = 0;
    const kwList = (p.keywords || []).map(k => String(k).toLowerCase());
    for (const kw of kwList) {
      if (lower.includes(kw)) score += kw.length >= 3 ? 8 : 5;
    }
    if (lower.includes(p.title.toLowerCase()) || lower.includes(p.enTitle.toLowerCase())) score += 10;
    for (const tok of tokens) {
      const tl = tok.toLowerCase();
      if (p.title.includes(tok)) score += 6;
      if (p.summary.includes(tok)) score += 3;
      if ((p.rules || []).some(r => r.includes(tok))) score += 2;
      if (kwList.some(k => k.includes(tl) || tl.includes(k))) score += 4;
    }
    // 若明确问到「伦理/规范/准则/标准/IMIA/NCIHC/CHIA/ISO」，给予基础召回分
    if (!score && /伦理|职业规范|行为准则|行业标准|imia|ncihc|chia|21998|ethics|code of ethics|standards of practice/i.test(lower)) {
      if (['confidentiality', 'accuracy_completeness', 'role_boundaries', 'impartiality'].includes(p.id)) {
        score = 4;
      }
    }
    if (score >= 4) {
      const citationSources = (p.citations || []).map(c => ({
        ...c,
        metadata: sources[c.srcId] || null,
      }));
      scored.push({
        score,
        entry: {
          id: p.id,
          title: p.title,
          enTitle: p.enTitle,
          dimension: p.dimension,
          personaScope: p.personaScope,
          summary: p.summary,
          rules: p.rules || [],
          citationText: formatEthicsCitations(p),
          citations: citationSources,
          content: `${p.summary}\n要点：${(p.rules || []).join(' ')}\n依据：${formatEthicsCitations(p)}`,
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topN).map(s => s.entry);
}

export function listEthics() {
  const {principles} = loadEthicsKB();
  return principles.map(p => ({
    id: p.id,
    title: p.title,
    enTitle: p.enTitle,
    dimension: p.dimension,
    personaScope: p.personaScope,
    summary: p.summary,
    rules: p.rules || [],
    citationText: formatEthicsCitations(p),
  }));
}

export function ethicsSources() {
  return {...loadEthicsKB().sources};
}
