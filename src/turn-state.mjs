// 话轮语种状态追踪器（借鉴 Google AMIE State-aware 思路）+ 双层翻译质检闸门（L1 确定性规则 + L2 条件触发质检智能体）
// 目标：
// 1. 在流转过程中显式记录并校验每话轮的源语、目标语、角色与质检状态，提升多智能体编排稳定性；
// 2. 在译文写入上下文/推给前端前拦截未翻译、语种错乱、串台复读历史与严重漏译，避免错误污染后续对话；
// 3. 兼顾延迟与成本：L1 零耗时拦截绝大多数错误，仅在同书写系统跨语种（如英↔西）或 L1 标疑（如疑似漏译）
//    或开启 QA_STRICT=1 时才调用 L2 轻量质检智能体。
import {callModel, parseJSON} from './llm.mjs';

// ─── 语言归一化与书写系统检测 ───
const LANG_ALIAS = {
  '中文': '中文', '普通话': '中文', '汉语': '中文', 'chinese': '中文', 'zh': '中文',
  '英文': '英文', '英语': '英文', 'english': '英文', 'en': '英文',
  '日文': '日文', '日语': '日文', 'japanese': '日文', 'ja': '日文',
  '韩文': '韩文', '韩语': '韩文', 'korean': '韩文', 'ko': '韩文',
  '法语': '法语', '法文': '法语', 'french': '法语', 'fr': '法语',
  '西班牙语': '西班牙语', '西语': '西班牙语', 'spanish': '西班牙语', 'es': '西班牙语',
};

export function normalizeLang(lang) {
  const k = String(lang || '').trim();
  if (!k) return '';
  return LANG_ALIAS[k] || LANG_ALIAS[k.toLowerCase()] || k;
}

export function isSameLang(a, b) {
  const na = normalizeLang(a);
  const nb = normalizeLang(b);
  return Boolean(na && nb && na === nb);
}

export function isLatinLang(lang) {
  const n = normalizeLang(lang);
  return Boolean(n && !['中文', '日文', '韩文'].includes(n));
}

function cjkRatio(s) {
  const t = String(s || '').replace(/\s/g, '');
  if (!t.length) return 0;
  return (t.match(/[\u4e00-\u9fff]/g) || []).length / t.length;
}
const KANA_RE = /[぀-ヿㇰ-ㇿ]/g;
const HANGUL_RE = /[ᄀ-ᇿ㄰-㆏가-힯]/g;

function charRatio(s, re) {
  const t = String(s || '').replace(/\s/g, '');
  if (!t.length) return 0;
  return (t.match(re) || []).length / t.length;
}
const kanaRatio = s => charRatio(s, KANA_RE);
const hangulRatio = s => charRatio(s, HANGUL_RE);

export function langMismatch(text, lang) {
  const norm = normalizeLang(lang);
  const cjk = cjkRatio(text);
  const kana = kanaRatio(text);
  const hangul = hangulRatio(text);
  if (norm === '中文') return cjk < 0.3 || kana >= 0.05 || hangul >= 0.05;
  // 日文正文假名占比通常 30-60%，0.10 阈值拦住"纯中文复制混少量假名"的漏网输出
  if (norm === '日文') return kana < 0.10 || hangul >= 0.05;
  if (norm === '韩文') return hangul < 0.2;
  return cjk > 0.05 || kana >= 0.02 || hangul >= 0.02;
}

// 译文与源句/历史句的字符 bigram 重合率
export function bigramOverlap(a, b) {
  const s = String(a || '').replace(/\s/g, '');
  const t = String(b || '').replace(/\s/g, '');
  if (s.length < 4 || t.length < 4) return 0;
  const grams = new Set();
  for (let i = 0; i < s.length - 1; i++) grams.add(s.slice(i, i + 2));
  let hit = 0;
  const seen = new Set();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    if (grams.has(g) && !seen.has(g)) { hit++; seen.add(g); }
  }
  return hit / Math.max(1, grams.size);
}

// 跨语种近似信息量（用于疑似严重漏译粗筛）：中/日/韩按去空白字数，拉丁语系按词数 × 1.8
function infoUnits(text, lang) {
  const t = String(text || '').trim();
  if (!t) return 0;
  if (isLatinLang(lang)) {
    const words = t.split(/\s+/).filter(Boolean).length;
    return words * 1.8;
  }
  return t.replace(/[\s\p{P}]/gu, '').length;
}

// ─── L1 确定性翻译质检（0ms / 0 Token）───
export function checkTranslationL1({original = '', translated = '', sourceLang = '', targetLang = '', recentSameLangTexts = []}) {
  const t = String(translated || '').trim();
  const src = String(original || '').trim();
  const crossLang = Boolean(sourceLang && targetLang && !isSameLang(sourceLang, targetLang));
  const reasons = [];
  let hardFail = false;
  let needL2 = false;

  if (!t) {
    reasons.push('empty_output');
    hardFail = true;
    return {ok: false, hardFail, needL2: false, reasons};
  }
  if (targetLang && langMismatch(t, targetLang)) {
    reasons.push('lang_mismatch');
    hardFail = true;
  }
  if (crossLang && src && bigramOverlap(src, t) > 0.7) {
    reasons.push('copied_source');
    hardFail = true;
  }
  // 串台/复读历史检测（治 110803 第4轮：译员输出合法日文，但实际是复读患者上一轮的日文抱怨）
  if (t.length >= 10 && Array.isArray(recentSameLangTexts) && recentSameLangTexts.length) {
    const hit = recentSameLangTexts.some(prev => {
      const p = String(prev || '').trim();
      if (p.length < 10) return false;
      // 只有当原话本身与之前不同、但译文却与历史同语种发言高度重合时才判串台复读
      return bigramOverlap(p, t) > 0.75;
    });
    if (hit) {
      reasons.push('repeated_history');
      hardFail = true;
    }
  }
  // 疑似严重漏译粗筛：仅对较长原话（>=22 信息单位）生效，避免短寒暄误伤；交由 L2 复核确认
  if (!hardFail && crossLang && src) {
    const su = infoUnits(src, sourceLang);
    const tu = infoUnits(t, targetLang);
    if (su >= 22 && tu / su < 0.38) {
      reasons.push('suspected_omission');
      needL2 = true;
    }
  }
  // 同书写系统跨语种（如英文↔西班牙语/法语）：纯字符集无法区分，需 L2 核查
  if (!hardFail && crossLang && isLatinLang(sourceLang) && isLatinLang(targetLang)) {
    reasons.push('same_script_pair');
    needL2 = true;
  }

  return {ok: !hardFail && !needL2, hardFail, needL2, reasons};
}

// ─── L2 独立轻量质检智能体（按需触发，或 QA_STRICT=1 全量开启）───
export async function verifyTranslationQA(env, {original = '', translated = '', sourceLang = '', targetLang = '', reasons = [], signal} = {}) {
  if (!original || !translated || !targetLang) return {ok: true, skipped: true, issue: ''};
  if (env && env.DRY_RUN === '1') return {ok: true, skipped: true, issue: ''};
  try {
    const hint = reasons.includes('suspected_omission')
      ? '重点核查：译文是否遗漏了原话前半段的症状总结、医学判断或关键信息（例如只译了最后一句问句）。'
      : '重点核查：译文是否真正完成了向目标语言的转换，且忠实对应当前原话而非串台复读其他内容。';
    const r = await callModel(env, [
      {role: 'user', content: `你是医疗口译输出前质检员。请快速核查以下口译输出是否合格。
翻译方向：${sourceLang || '源语言'} → ${targetLang}
原话（${sourceLang || '源语言'}）：${original}
译文（应为${targetLang}）：${translated}
${hint}
判定不合格（ok=false）的三种情形：
1. 未完成语言转换（仍为源语言、使用了错误的目标语种、或原样复制）；
2. 内容串台（译文与当前原话无关，疑似复读了其他人的话）；
3. 严重漏译（原话有多个句子/信息点，译文漏掉了核心前半段或关键医学信息）。
轻微措辞瑕疵、自然意译或小幅简化不算不合格（ok=true）。
只输出严格 JSON：{"ok": true 或 false, "langConverted": true 或 false, "complete": true 或 false, "issue": "不合格时的简短原因（合格则空字符串）"}`},
    ], {
      json: true,
      max: 180,
      temperature: 0,
      tag: 'qa_check',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    });
    const t = typeof r.message === 'string' ? parseJSON(r.message) : r.message;
    const ok = t.ok !== false && t.langConverted !== false && t.complete !== false;
    return {
      ok,
      langConverted: t.langConverted !== false,
      complete: t.complete !== false,
      issue: String(t.issue || '').slice(0, 120),
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    return {ok: true, skipped: true, issue: ''}; // 质检服务不可用时放行，不阻塞演练
  }
}

// ─── 话轮语种状态追踪器（State-aware Turn Tracker）───
export function createTracker({doctorLanguage = '中文', patientLanguage = '英文', noInterpreter = false} = {}) {
  const dl = doctorLanguage || '中文';
  const pl = patientLanguage || '英文';
  const tracker = {
    doctorLanguage: dl,
    patientLanguage: pl,
    noInterpreter: Boolean(noInterpreter),
    phase: noInterpreter ? 'consult' : 'intake',
    nextTurnId: 1,
    turns: [],
    flags: [],
    stats: {
      totalTurns: 0,
      qaChecked: 0,
      l1Failed: 0,
      l2Called: 0,
      l2Failed: 0,
      retried: 0,
      recovered: 0,
      unresolved: 0,
    },

    setPhase(phase) {
      tracker.phase = phase;
    },

    // 计算当前话轮的源语与目标语契约
    expectTurn({role, dir = null, round = 0, sourceTurnId = null}) {
      if (role === 'doctor' || role === 'receptionist') {
        return {role, dir: null, round, sourceLang: dl, targetLang: dl, sourceTurnId};
      }
      if (role === 'patient') {
        return {role, dir: null, round, sourceLang: pl, targetLang: pl, sourceTurnId};
      }
      // interpreter
      const toPatient = dir === 'to_patient';
      return {
        role: 'interpreter',
        dir: toPatient ? 'to_patient' : 'to_doctor',
        round,
        sourceLang: toPatient ? dl : pl,
        targetLang: toPatient ? pl : dl,
        sourceTurnId,
      };
    },

    // 查询最近几条同目标语种的非当前原话文本，用于检测译员串台复读历史
    recentSameLangTexts(targetLang, {excludeTurnId = null, limit = 4} = {}) {
      const norm = normalizeLang(targetLang);
      const out = [];
      for (let i = tracker.turns.length - 1; i >= 0 && out.length < limit; i--) {
        const t = tracker.turns[i];
        if (excludeTurnId != null && t.id === excludeTurnId) continue;
        if (normalizeLang(t.targetLang) === norm && t.text) out.push(t.text);
      }
      return out;
    },

    // 记录已完成的话轮及其语种与质检状态
    recordTurn({role, dir = null, round = 0, text = '', sourceLang = '', targetLang = '', sourceTurnId = null, qa = null}) {
      const id = tracker.nextTurnId++;
      const exp = tracker.expectTurn({role, dir, round, sourceTurnId});
      const sLang = sourceLang || exp.sourceLang;
      const tLang = targetLang || exp.targetLang;
      const langOk = !text || !tLang || !langMismatch(text, tLang);
      const entry = {
        id,
        round,
        phase: tracker.phase,
        role,
        dir: exp.dir,
        sourceLang: sLang,
        targetLang: tLang,
        sourceTurnId,
        langOk,
        qaStatus: qa?.status || 'pass',
        qaReasons: qa?.reasons || [],
        text,
      };
      tracker.turns.push(entry);
      tracker.stats.totalTurns += 1;
      if (qa) {
        if (qa.checked) tracker.stats.qaChecked += 1;
        if (qa.l1Failed) tracker.stats.l1Failed += 1;
        if (qa.l2Called) tracker.stats.l2Called += 1;
        if (qa.l2Failed) tracker.stats.l2Failed += 1;
        if (qa.retried) tracker.stats.retried += 1;
        if (qa.status === 'retried') tracker.stats.recovered += 1;
        if (qa.status === 'unresolved') tracker.stats.unresolved += 1;
        if (qa.reasons?.length) {
          tracker.flags.push({turnId: id, round, role, dir: exp.dir, status: entry.qaStatus, reasons: qa.reasons, issue: qa.issue || ''});
        }
      }
      return entry;
    },

    // 导出精简摘要用于存档（去掉重复长正文，保留话轮语种状态台账与统计）
    summary() {
      return {
        doctorLanguage: tracker.doctorLanguage,
        patientLanguage: tracker.patientLanguage,
        noInterpreter: tracker.noInterpreter,
        phase: tracker.phase,
        stats: {...tracker.stats},
        flags: tracker.flags.slice(),
        turns: tracker.turns.map(({text, ...meta}) => ({...meta, chars: String(text || '').length})),
      };
    },
  };
  return tracker;
}
