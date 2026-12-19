// 零成本权威英文医学联网检索与增量知识库（Europe PMC 主通道 + NCBI PubMed 备用）
// 设计原则：
// 1. 仅查询公开临床指南/学术论文元数据与摘要，绝不发送任何患者个人对话或生物识别信息；
// 2. 只做“查询触发式增量更新”（不做后台定时全量抓取）：每次联网命中自动去重并增量沉淀到 data/online-kb.json；
// 3. 返回完整 APA 第 7 版期刊/指南溯源字段（authors/year/journal/volume/issue/pages/doi/url），直通答疑与 Word 导出。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {matchTerms, searchGlossary} from './glossary.mjs';

const DEFAULT_KB_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'online-kb.json');
const EUROPE_PMC_BASE = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search';
const PUBMED_BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const TTL_MS = 14 * 24 * 3600 * 1000; // 同检索词 14 天内复用增量库，不重复打外网
const MAX_ARTICLES = 1500;

const CJK_RE = /[\u4e00-\u9fff]/;
const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'how', 'why', 'when', 'where',
  'does', 'are', 'was', 'were', 'been', 'have', 'has', 'had', 'can', 'could', 'should', 'would',
  'about', 'into', 'over', 'after', 'before', 'between', 'under', 'latest', 'recent', 'new',
  'update', 'updated', 'guideline', 'guidelines', 'paper', 'papers', 'study', 'studies',
  'review', 'clinical', 'treatment', 'management', 'diagnosis', 'therapy', 'patient', 'patients',
  'translate', 'translation', 'english', 'chinese', 'mean', 'meaning',
]);

// 常见中文疾病/临床高频词兜底映射（当词库返回偏长或未命中时确保英文检索精准）
const ZH_FALLBACK_MAP = [
  [/肾结石|尿路结石|泌尿系结石/, 'nephrolithiasis kidney stone'],
  [/心房颤动|房颤/, 'atrial fibrillation'],
  [/心肌梗死|心梗/, 'myocardial infarction'],
  [/冠心病|冠状动脉/, 'coronary artery disease'],
  [/高血压/, 'hypertension'],
  [/糖尿病/, 'diabetes mellitus'],
  [/脑卒中|中风|脑梗/, 'ischemic stroke'],
  [/哮喘/, 'asthma'],
  [/慢阻肺|慢性阻塞性肺/, 'COPD'],
  [/阿尔茨海默|老年痴呆/, 'Alzheimer disease'],
  [/帕金森/, 'Parkinson disease'],
  [/胃食管反流|反流性食管炎/, 'gastroesophageal reflux disease'],
  [/消化性溃疡|胃溃疡/, 'peptic ulcer'],
  [/胰腺炎/, 'pancreatitis'],
  [/阑尾炎/, 'appendicitis'],
  [/前列腺增生/, 'benign prostatic hyperplasia'],
  [/膝骨关节炎|骨关节炎/, 'osteoarthritis'],
  [/甲状腺功能亢进|甲亢/, 'hyperthyroidism'],
  [/甲状腺功能减退|甲减/, 'hypothyroidism'],
  [/子宫肌瘤/, 'uterine fibroids'],
  [/多囊卵巢/, 'polycystic ovary syndrome'],
  [/抑郁症/, 'major depressive disorder'],
  [/败血症|脓毒症/, 'sepsis'],
  [/肺炎/, 'pneumonia'],
  [/肺结核|结核病/, 'tuberculosis'],
  [/乙型肝炎|乙肝/, 'hepatitis B'],
  [/抗凝/, 'anticoagulation'],
  [/免疫治疗/, 'immunotherapy'],
  [/靶向治疗/, 'targeted therapy'],
];

const MEM_CACHE = new Map(); // kbPath -> store object

function emptyStore() {
  return {
    version: '1.0',
    updatedAt: null,
    sources: ['Europe PMC', 'PubMed'],
    articles: [],
    queryLog: {},
  };
}

function loadStore(kbPath = DEFAULT_KB_PATH) {
  if (MEM_CACHE.has(kbPath)) return MEM_CACHE.get(kbPath);
  let store = emptyStore();
  try {
    if (fs.existsSync(kbPath)) {
      const raw = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
      store = {
        version: raw.version || '1.0',
        updatedAt: raw.updatedAt || null,
        sources: Array.isArray(raw.sources) ? raw.sources : ['Europe PMC', 'PubMed'],
        articles: Array.isArray(raw.articles) ? raw.articles : [],
        queryLog: raw.queryLog && typeof raw.queryLog === 'object' ? raw.queryLog : {},
      };
    }
  } catch {
    store = emptyStore();
  }
  MEM_CACHE.set(kbPath, store);
  return store;
}

function saveStore(store, kbPath = DEFAULT_KB_PATH) {
  try {
    const dir = path.dirname(kbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    const tmp = `${kbPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, kbPath);
  } catch { /* 只读环境安全降级 */ }
}

export function clearOnlineKbCache(kbPath = DEFAULT_KB_PATH) {
  MEM_CACHE.delete(kbPath);
}

// 剥离抽象摘要中的 HTML 标签（如 <i>, <h4>）并压缩空白
function stripHtml(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

// 将中英文混合医疗问题规范化为精准的英文检索词（零 LLM 成本，复用本地 22,828 词库）
export function buildEnglishMedicalQuery(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return {enQuery: '', terms: [], hasChinese: false};

  const hasChinese = CJK_RE.test(q);
  const picked = [];
  const seen = new Set();
  const addTerm = (t) => {
    const clean = String(t || '')
      .replace(/[()（）【】[\]「」"'“”]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 3 || CJK_RE.test(clean)) return;
    const key = clean.toLowerCase();
    if (EN_STOPWORDS.has(key) || seen.has(key)) return;
    seen.add(key);
    picked.push(clean);
  };

  // 1) 提取原文中已有的英文专业词/短语
  const enTokens = q.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) || [];
  for (const tok of enTokens) {
    if (!EN_STOPWORDS.has(tok.toLowerCase())) addTerm(tok);
  }

  // 2) 若含中文，先通过本地双语医学词库精确命中术语并取其英文对照
  if (hasChinese) {
    for (const [re, en] of ZH_FALLBACK_MAP) {
      if (re.test(q)) addTerm(en);
    }
    try {
      const matched = matchTerms(q, {limit: 5});
      for (const m of matched) {
        if (m.en) addTerm(m.en.split(/[;；/]/)[0]);
      }
      if (!picked.length) {
        const cleanedZh = q
          .replace(/最新|临床|指南|共识|学术|论文|文献|研究|进展|治疗|方案|怎么|如何|什么|请问|一下|翻译|英文|中文|为什么|不能|可以/g, ' ')
          .split(/[\s,，。？！、；;:：()（）【】「」]+/)
          .map(s => s.trim())
          .filter(s => s.length >= 2);
        for (const seg of cleanedZh.slice(0, 3)) {
          const hits = searchGlossary(seg, {limit: 2});
          for (const h of hits) {
            if (h.en) addTerm(h.en.split(/[;；/]/)[0]);
          }
        }
      }
    } catch { /* ignore glossary lookup errors */ }
  }

  const terms = picked.slice(0, 4);
  const enQuery = terms.join(' ').trim();
  return {enQuery, terms, hasChinese};
}

function parseAuthors(authorString, authorListObj) {
  if (Array.isArray(authorListObj?.author) && authorListObj.author.length) {
    const out = authorListObj.author
      .map(a => a.fullName || [a.firstName, a.lastName].filter(Boolean).join(' ') || a.collectiveName || '')
      .map(s => String(s || '').trim())
      .filter(Boolean);
    if (out.length) return out.slice(0, 6);
  }
  return String(authorString || '')
    .split(/,\s*/)
    .map(s => s.replace(/\.$/, '').trim())
    .filter(Boolean)
    .slice(0, 6);
}

function normalizeEuropePmcItem(it, queryTerms = []) {
  const title = stripHtml(it.title || '').replace(/\.$/, '');
  if (!title) return null;
  const pmid = it.pmid ? String(it.pmid).trim() : '';
  const pmcid = it.pmcid ? String(it.pmcid).trim() : '';
  const doi = it.doi ? String(it.doi).trim() : '';
  const id = pmid ? `pmid_${pmid}` : (doi ? `doi_${doi.toLowerCase()}` : `epmc_${String(it.id || title.slice(0, 24))}`);
  const year = Number(it.pubYear) || null;
  const authors = parseAuthors(it.authorString, it.authorList);
  const journal = String(it.journalTitle || it.journalInfo?.journal?.title || it.bookOrReportDetails?.publisher || '').trim();
  const volume = String(it.journalVolume || it.journalInfo?.volume || '').trim();
  const issue = String(it.issue || it.journalInfo?.issue || '').trim();
  const pages = String(it.pageInfo || '').trim();
  const pubTypes = Array.isArray(it.pubTypeList?.pubType) ? it.pubTypeList.pubType.map(String) : [];
  const isGuideline = pubTypes.some(t => /guideline|consensus|practice/i.test(t)) || /\bguideline|consensus\b/i.test(title);
  const pubType = isGuideline
    ? 'Clinical Guideline'
    : (pubTypes.find(t => /systematic review|meta-analysis|review/i.test(t)) || pubTypes[0] || 'Journal Article');
  const url = doi
    ? `https://doi.org/${doi.replace(/^doi:\s*/i, '')}`
    : (pmid
        ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`
        : (pmcid ? `https://europepmc.org/article/PMC/${pmcid}` : `https://europepmc.org/article/MED/${it.id || ''}`));
  const abstract = stripHtml(it.abstractText || '').slice(0, 700);
  const nowIso = new Date().toISOString();

  return {
    id,
    pmid,
    pmcid,
    doi,
    title,
    authors,
    journal,
    year,
    volume,
    issue,
    pages,
    pubType,
    isGuideline,
    abstract,
    url,
    provider: 'Europe PMC',
    queryTerms: [...new Set(queryTerms.filter(Boolean))],
    fetchedAt: nowIso,
    metadata: {
      type: 'article',
      authors,
      year,
      title,
      journal: journal || 'Europe PMC',
      volume,
      issue,
      pages,
      doi,
      url,
      source: 'Europe PMC / PubMed',
      retrieved: nowIso.slice(0, 10),
    },
  };
}

async function fetchFromEuropePmc(enQuery, {limit = 3, fetchImpl = fetch, baseUrl = EUROPE_PMC_BASE, timeoutMs = 6000, signal} = {}) {
  const curYear = new Date().getFullYear();
  const safeQ = enQuery.replace(/["()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!safeQ) return [];

  const runSearch = async (queryExpr) => {
    const u = `${baseUrl}?query=${encodeURIComponent(queryExpr)}&format=json&resultType=core&pageSize=${Math.max(limit * 2, 6)}&sort=CITED%20desc`;
    const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const resp = await fetchImpl(u, {
      headers: {Accept: 'application/json', 'User-Agent': 'AgentMedicalInterpreter/1.0 (clinical-education)'},
      signal: reqSignal,
    });
    if (!resp.ok) throw new Error(`Europe PMC HTTP ${resp.status}`);
    const data = await resp.json();
    return Array.isArray(data?.resultList?.result) ? data.resultList.result : [];
  };

  // 第 1 轮优先筛选近 6 年权威指南/系统综述；结果不足时自动放宽到近 8 年同行评审文献
  const guidelineExpr = `(${safeQ}) AND (PUB_TYPE:"Practice Guideline" OR PUB_TYPE:"Guideline" OR PUB_TYPE:"Systematic Review" OR TITLE:"guideline") AND (PUB_YEAR:[${curYear - 6} TO ${curYear + 1}])`;
  let rows = await runSearch(guidelineExpr);
  if (rows.length < limit) {
    const broadExpr = `(${safeQ}) AND (PUB_YEAR:[${curYear - 8} TO ${curYear + 1}])`;
    const extra = await runSearch(broadExpr);
    const seen = new Set(rows.map(r => r.pmid || r.doi || r.id));
    for (const r of extra) {
      const k = r.pmid || r.doi || r.id;
      if (k && !seen.has(k)) { seen.add(k); rows.push(r); }
    }
  }
  return rows.slice(0, Math.max(limit, 5));
}

async function fetchFromPubMed(enQuery, {limit = 3, fetchImpl = fetch, baseUrl = PUBMED_BASE, timeoutMs = 6000, signal} = {}) {
  const safeQ = enQuery.replace(/["()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!safeQ) return [];
  const reqSignal = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));
  const searchUrl = `${baseUrl}/esearch.fcgi?db=pubmed&retmode=json&retmax=${Math.max(limit * 2, 5)}&sort=relevance&term=${encodeURIComponent(`${safeQ} AND (guideline[pt] OR practice guideline[pt] OR systematic review[pt] OR review[pt])`)}`;
  const r1 = await fetchImpl(searchUrl, {signal: reqSignal()});
  if (!r1.ok) throw new Error(`PubMed esearch HTTP ${r1.status}`);
  const d1 = await r1.json();
  let ids = Array.isArray(d1?.esearchresult?.idlist) ? d1.esearchresult.idlist : [];
  if (!ids.length) {
    const broadUrl = `${baseUrl}/esearch.fcgi?db=pubmed&retmode=json&retmax=${Math.max(limit, 4)}&sort=relevance&term=${encodeURIComponent(safeQ)}`;
    const rBroad = await fetchImpl(broadUrl, {signal: reqSignal()});
    if (rBroad.ok) {
      const dBroad = await rBroad.json();
      ids = Array.isArray(dBroad?.esearchresult?.idlist) ? dBroad.esearchresult.idlist : [];
    }
  }
  if (!ids.length) return [];
  const sumUrl = `${baseUrl}/esummary.fcgi?db=pubmed&retmode=json&id=${ids.slice(0, limit).join(',')}`;
  const r2 = await fetchImpl(sumUrl, {signal: reqSignal()});
  if (!r2.ok) throw new Error(`PubMed esummary HTTP ${r2.status}`);
  const d2 = await r2.json();
  const resultObj = d2?.result || {};
  const nowIso = new Date().toISOString();
  const out = [];
  for (const pmid of ids.slice(0, limit)) {
    const it = resultObj[pmid];
    if (!it || !it.title) continue;
    const title = stripHtml(it.title).replace(/\.$/, '');
    const authors = (it.authors || []).map(a => a.name).filter(Boolean).slice(0, 6);
    const yearMatch = /\b(19|20)\d{2}\b/.exec(String(it.pubdate || ''));
    const year = yearMatch ? Number(yearMatch[0]) : null;
    const doiObj = (it.articleids || []).find(a => a.idtype === 'doi');
    const doi = doiObj?.value || '';
    const journal = String(it.fulljournalname || it.source || '').trim();
    const pubTypes = Array.isArray(it.pubtype) ? it.pubtype.map(String) : [];
    const isGuideline = pubTypes.some(t => /guideline|consensus/i.test(t)) || /\bguideline|consensus\b/i.test(title);
    const url = doi ? `https://doi.org/${doi}` : `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
    out.push({
      id: `pmid_${pmid}`,
      pmid: String(pmid),
      pmcid: '',
      doi,
      title,
      authors,
      journal,
      year,
      volume: String(it.volume || ''),
      issue: String(it.issue || ''),
      pages: String(it.pages || ''),
      pubType: isGuideline ? 'Clinical Guideline' : (pubTypes[0] || 'Journal Article'),
      isGuideline,
      abstract: '',
      url,
      provider: 'PubMed',
      queryTerms: [],
      fetchedAt: nowIso,
      metadata: {
        type: 'article',
        authors,
        year,
        title,
        journal: journal || 'PubMed',
        volume: String(it.volume || ''),
        issue: String(it.issue || ''),
        pages: String(it.pages || ''),
        doi,
        url,
        source: 'PubMed (NCBI)',
        retrieved: nowIso.slice(0, 10),
      },
    });
  }
  return out;
}

// 增量合并新文献到本地知识库（按 id/pmid/doi 去重，保留并扩充历史条目）
function mergeIncremental(store, incoming, queryKey, provider) {
  let addedCount = 0;
  const byId = new Map();
  const byDoi = new Map();
  for (const a of store.articles) {
    byId.set(a.id, a);
    if (a.doi) byDoi.set(a.doi.toLowerCase(), a);
  }
  const nowIso = new Date().toISOString();
  for (const item of incoming) {
    if (!item || !item.id || !item.title) continue;
    const existing = byId.get(item.id) || (item.doi ? byDoi.get(item.doi.toLowerCase()) : null);
    if (existing) {
      // 增量补充缺失摘要与关联检索词，不覆盖旧有效数据
      if (!existing.abstract && item.abstract) existing.abstract = item.abstract;
      existing.queryTerms = [...new Set([...(existing.queryTerms || []), ...(item.queryTerms || []), queryKey].filter(Boolean))].slice(0, 20);
      existing.fetchedAt = nowIso;
    } else {
      item.queryTerms = [...new Set([...(item.queryTerms || []), queryKey].filter(Boolean))].slice(0, 20);
      store.articles.unshift(item);
      byId.set(item.id, item);
      if (item.doi) byDoi.set(item.doi.toLowerCase(), item);
      addedCount += 1;
    }
  }
  if (store.articles.length > MAX_ARTICLES) {
    store.articles = store.articles.slice(0, MAX_ARTICLES);
  }
  store.updatedAt = nowIso;
  if (queryKey) {
    store.queryLog[queryKey] = {fetchedAt: nowIso, count: incoming.length, provider};
  }
  return addedCount;
}

// 检索已沉淀的本地增量知识库
export function searchLocalOnlineKB(rawQuery, {limit = 3, kbPath = DEFAULT_KB_PATH} = {}) {
  const store = loadStore(kbPath);
  if (!store.articles.length) return [];
  const q = String(rawQuery || '').trim();
  if (!q) return [];
  const {enQuery, terms} = buildEnglishMedicalQuery(q);
  const tokens = [
    ...terms.flatMap(t => t.toLowerCase().split(/\s+/)),
    ...q.toLowerCase().split(/[\s,，。？！、；;:/()（）]+/),
  ].filter(t => t.length >= 2 && !EN_STOPWORDS.has(t));
  const uniqTokens = [...new Set(tokens)];
  if (!uniqTokens.length) return [];

  const scored = [];
  for (const a of store.articles) {
    const titleLow = `${a.title || ''}`.toLowerCase();
    const absLow = `${a.abstract || ''}`.toLowerCase();
    const qtLow = (a.queryTerms || []).join(' ').toLowerCase();
    let score = 0;
    if (enQuery && qtLow.includes(enQuery.toLowerCase())) score += 16;
    for (const tok of uniqTokens) {
      if (titleLow.includes(tok)) score += 10;
      else if (qtLow.includes(tok)) score += 6;
      else if (absLow.includes(tok)) score += 3;
    }
    if (score < 8) continue;
    if (a.isGuideline) score += 4;
    if (a.year && a.year >= new Date().getFullYear() - 3) score += 3;
    scored.push({score, a});
  }
  scored.sort((x, y) => y.score - x.score || (y.a.year || 0) - (x.a.year || 0));
  return scored.slice(0, limit).map(x => formatRefHit(x.a));
}

function formatRefHit(a) {
  const authorHead = a.authors?.length ? `${a.authors[0]}${a.authors.length > 1 ? ' et al.' : ''}` : '';
  const yearTag = a.year ? `${a.year}` : '';
  const contentParts = [
    `[${a.pubType || 'Journal Article'}${yearTag ? ', ' + yearTag : ''}${a.journal ? ', ' + a.journal : ''}]`,
    a.abstract || a.title,
    a.url ? `Source URL: ${a.url}` : '',
  ].filter(Boolean);
  return {
    kind: 'online',
    id: a.id,
    pmid: a.pmid || '',
    doi: a.doi || '',
    title: a.title,
    topic: a.pubType || 'Clinical Guideline / Literature',
    subTopic: [a.journal, yearTag].filter(Boolean).join(' · '),
    content: contentParts.join('\n'),
    source: `${a.provider || 'Europe PMC'}${a.journal ? ` · ${a.journal}` : ''}${yearTag ? ` (${yearTag})` : ''}${authorHead ? ` · ${authorHead}` : ''}`,
    url: a.url || '',
    year: a.year || null,
    isGuideline: Boolean(a.isGuideline),
    metadata: a.metadata,
  };
}

// 统一入口：先查本地增量库；若开启联网且该主题尚未入库或已过 TTL，则实时查 Europe PMC/PubMed 并增量落盘
export async function queryOnlineMedicalKB(rawQuery, {
  allowFetch = true,
  forceRefresh = false,
  limit = 3,
  env = process.env,
  kbPath = DEFAULT_KB_PATH,
  fetchImpl = fetch,
  europePmcUrl = EUROPE_PMC_BASE,
  pubmedUrl = PUBMED_BASE,
  timeoutMs = 6000,
  signal,
} = {}) {
  const store = loadStore(kbPath);
  const {enQuery, terms} = buildEnglishMedicalQuery(rawQuery);
  const localHits = searchLocalOnlineKB(rawQuery, {limit, kbPath});
  const queryKey = enQuery.toLowerCase();

  const onlineAllowed = allowFetch
    && env?.ONLINE_KB_ENABLED !== '0'
    && env?.DRY_RUN !== '1'
    && Boolean(queryKey);

  if (!onlineAllowed) {
    return {
      hits: localHits,
      addedCount: 0,
      fromCache: true,
      provider: localHits.length ? 'local-online-kb' : 'none',
      enQuery,
      kbTotal: store.articles.length,
    };
  }

  const logEntry = store.queryLog[queryKey];
  const isFresh = logEntry && logEntry.fetchedAt && (Date.now() - Date.parse(logEntry.fetchedAt)) < TTL_MS;
  if (!forceRefresh && isFresh && localHits.length >= Math.min(limit, 2)) {
    return {
      hits: localHits,
      addedCount: 0,
      fromCache: true,
      provider: logEntry.provider || 'local-online-kb',
      enQuery,
      kbTotal: store.articles.length,
    };
  }

  let fetched = [];
  let provider = 'none';
  let error = '';
  const rawTerms = [...terms, String(rawQuery || '').trim().slice(0, 40)];

  try {
    const rawRows = await fetchFromEuropePmc(enQuery, {limit, fetchImpl, baseUrl: europePmcUrl, timeoutMs, signal});
    fetched = rawRows.map(r => normalizeEuropePmcItem(r, rawTerms)).filter(Boolean);
    if (fetched.length) provider = 'Europe PMC';
  } catch (e) {
    error = e?.message || 'Europe PMC unavailable';
  }

  if (!fetched.length) {
    try {
      fetched = await fetchFromPubMed(enQuery, {limit, fetchImpl, baseUrl: pubmedUrl, timeoutMs, signal});
      for (const f of fetched) f.queryTerms = [...new Set([...(f.queryTerms || []), ...rawTerms])];
      if (fetched.length) { provider = 'PubMed'; error = ''; }
    } catch (e) {
      error = error ? `${error}; ${e?.message || 'PubMed unavailable'}` : (e?.message || 'PubMed unavailable');
    }
  }

  let addedCount = 0;
  if (fetched.length) {
    addedCount = mergeIncremental(store, fetched, queryKey, provider);
    saveStore(store, kbPath);
  }

  const hits = fetched.length
    ? fetched.slice(0, limit).map(formatRefHit)
    : localHits;

  return {
    hits,
    addedCount,
    fromCache: !fetched.length && localHits.length > 0,
    provider: fetched.length ? provider : (localHits.length ? 'local-online-kb' : 'none'),
    enQuery,
    kbTotal: store.articles.length,
    ...(error ? {error} : {}),
  };
}

export function onlineKbStats(kbPath = DEFAULT_KB_PATH) {
  const store = loadStore(kbPath);
  return {
    total: store.articles.length,
    updatedAt: store.updatedAt,
    sources: store.sources,
    cachedQueries: Object.keys(store.queryLog || {}).length,
  };
}

export function listOnlineArticles({limit = 50, kbPath = DEFAULT_KB_PATH} = {}) {
  const store = loadStore(kbPath);
  return store.articles.slice(0, limit).map(formatRefHit);
}
