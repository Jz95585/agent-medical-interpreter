// APA 第 7 版引用格式化：统一支持网页（MSD）、教材/书籍（人卫版）、国际标准/规范（IMIA/NCIHC/CHIA/ISO）与期刊论文
// 输出：完整参考文献条目 apaReference / 拆分超链接段落 apaReferenceParts / 正文引用 apaInText / 元数据附注 apaMetaNote

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const CJK_RE = /[\u4e00-\u9fff]/;
const ORG_RE = /\b(association|organization|council|institute|center|centers|nhs|england|health|ministry|department|committee|society|commission|university|press|who|iso|cdc|asco|imia|ncihc|chia|ausit)\b/i;

function isOrgName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  if (ORG_RE.test(s)) return true;
  if (!CJK_RE.test(s) && s.split(/\s+/).length >= 4) return true;
  return false;
}

// "Victor E. Ortega" → "Ortega, V. E."；"Jean-Luc Picard" → "Picard, J.-L."
// 中文姓名与机构名保持原貌不倒装；已是 "Surname, I." 格式的直接规范返回
export function formatAuthor(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  if (CJK_RE.test(raw) || isOrgName(raw)) return raw;
  if (raw.includes(',')) return raw;
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] || '';
  const surname = parts[parts.length - 1];
  const initials = parts.slice(0, -1).map(p => p.split('-').map(s => (s[0] ? s[0].toUpperCase() + '.' : '')).join('-'));
  return `${surname}, ${initials.join(' ')}`;
}

function authorList(names) {
  const list = (names || []).map(formatAuthor).filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  const isZh = list.some(n => CJK_RE.test(n));
  if (list.length === 2) return isZh ? `${list[0]} & ${list[1]}` : `${list[0]}, & ${list[1]}`;
  if (list.length > 20) {
    return `${list.slice(0, 19).join(', ')}, ... ${list[list.length - 1]}`;
  }
  return isZh
    ? `${list.slice(0, -1).join(', ')}, & ${list[list.length - 1]}`
    : `${list.slice(0, -1).join(', ')}, & ${list[list.length - 1]}`;
}

function parseDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return null;
  return {year: Number(m[1]), month: Number(m[2]), day: Number(m[3])};
}

function dateLabel(d, yearFallback) {
  if (d) return `${d.year}, ${MONTHS[d.month - 1]} ${d.day}`;
  if (yearFallback) return String(yearFallback);
  return 'n.d.';
}

function retrievalLabel(iso) {
  const d = parseDate(iso);
  return d ? `${MONTHS[d.month - 1]} ${d.day}, ${d.year}` : '';
}

function formatPages(meta) {
  if (!meta) return '';
  if (meta.pageRange) {
    const r = String(meta.pageRange).trim();
    return /[–-]/.test(r) ? `pp. ${r}` : `p. ${r}`;
  }
  if (meta.pageStart && meta.pageEnd && meta.pageEnd > meta.pageStart) {
    return `pp. ${meta.pageStart}–${meta.pageEnd}`;
  }
  if (meta.pageStart) return `p. ${meta.pageStart}`;
  if (meta.page) {
    const p = String(meta.page).trim();
    return /[–,-]/.test(p) ? `pp. ${p}` : `p. ${p}`;
  }
  return '';
}

function isHttpUrl(u) {
  return /^https?:\/\/\S+$/i.test(String(u || '').trim());
}

// 引用年份：优先最后更新日期，其次发布日期或显式 year 字段
export function referenceYear(ref) {
  const m = ref?.metadata || {};
  const d = parseDate(m.modified) || parseDate(m.published);
  if (d) return d.year;
  if (m.year) return Number(m.year);
  return null;
}

// 将参考文献拆为 {prefix, url, suffix}，便于 docx 端把真实网页 URL 渲染为可点击超链接
export function apaReferenceParts(ref) {
  const m = ref?.metadata;
  const title = (m && (m.title_en || m.title)) || ref?.title || '';
  if (!m) return {prefix: `${title}.`, url: '', suffix: ''};

  const type = m.type || (m.bookTitle || m.isbn ? 'book' : (m.standardNumber ? 'standard' : 'web'));
  const url = isHttpUrl(m.url) ? String(m.url).trim() : '';

  // 1. 教材 / 书籍（APA 7th Book）
  if (type === 'book') {
    const bookTitle = m.title || m.bookTitle || title;
    const isZh = CJK_RE.test(bookTitle) || (m.authors || []).some(a => CJK_RE.test(a));
    const authors = authorList(m.authors);
    const roleTag = m.authorRole
      ? (isZh ? ` (${m.authorRole})` : ` (${(m.authors || []).length > 1 ? 'Eds.' : 'Ed.'})`)
      : '';
    const authorPart = authors ? `${authors}${roleTag}${roleTag || !authors.endsWith('.') ? '. ' : ' '}` : '';
    const yearStr = m.year ? String(m.year) : 'n.d.';
    const parenBits = [];
    if (m.edition) parenBits.push(m.edition);
    const pages = formatPages(m);
    if (pages) parenBits.push(pages);
    const paren = parenBits.length ? ` (${parenBits.join(', ')})` : '';
    const publisher = m.publisher ? ` ${m.publisher}.` : '';
    const prefix = `${authorPart}(${yearStr}). ${bookTitle}${paren}.${publisher}`;
    return {prefix: url ? `${prefix} ` : prefix, url, suffix: ''};
  }

  // 2. 国际/国家标准与行业指南（APA 7th Standard / Report）
  if (type === 'standard' || type === 'guideline') {
    const authors = authorList(m.authors);
    const authorPart = authors ? `${authors}${authors.endsWith('.') ? ' ' : '. '}` : '';
    const yearStr = m.year ? String(m.year) : 'n.d.';
    const stdBits = [];
    if (m.standardNumber) stdBits.push(m.standardNumber);
    const pages = formatPages(m);
    if (pages) stdBits.push(pages);
    const paren = stdBits.length ? ` (${stdBits.join(', ')})` : '';
    const pub = m.publisher && m.publisher !== authors ? ` ${m.publisher}.` : '';
    const prefix = `${authorPart}(${yearStr}). ${title}${paren}.${pub}`;
    return {prefix: url ? `${prefix} ` : prefix, url, suffix: ''};
  }

  // 3. 期刊论文（APA 7th Journal Article）
  if (type === 'article') {
    const authors = authorList(m.authors);
    const authorPart = authors ? `${authors}${authors.endsWith('.') ? ' ' : '. '}` : '';
    const yearStr = m.year ? String(m.year) : 'n.d.';
    const volIssue = m.volume ? (m.issue ? `, ${m.volume}(${m.issue})` : `, ${m.volume}`) : '';
    const pages = m.pages ? `, ${m.pages}` : '';
    const journalPart = m.journal ? ` ${m.journal}${volIssue}${pages}.` : '';
    const doiUrl = m.doi ? (isHttpUrl(m.doi) ? m.doi : `https://doi.org/${String(m.doi).replace(/^doi:\s*/i, '')}`) : url;
    const prefix = `${authorPart}(${yearStr}). ${title}.${journalPart}`;
    return {prefix: doiUrl ? `${prefix} ` : prefix, url: doiUrl, suffix: ''};
  }

  // 4. 网页 / 在线参考条目（如 MSD 专业版，严格兼容原有格式）
  const d = parseDate(m.modified) || parseDate(m.published);
  const authors = authorList(m.authors);
  const authorPart = authors ? `${authors}${authors.endsWith('.') ? ' ' : '. '}` : '';
  const head = `${authorPart}(${dateLabel(d, m.year)}). ${title}.`;
  const site = m.source || 'MSD Manual Professional Edition';
  const retrieved = retrievalLabel(m.retrieved);
  if (url) {
    const lead = retrieved ? `${head} ${site}. Retrieved ${retrieved}, from ` : `${head} ${site}. `;
    return {prefix: lead, url, suffix: ''};
  }
  const tail = m.url ? (retrieved ? `Retrieved ${retrieved}, from ${m.url}` : m.url) : '';
  return {prefix: tail ? `${head} ${site}. ${tail}` : `${head} ${site}.`, url: '', suffix: ''};
}

// 完整参考文献条目纯文本
export function apaReference(ref) {
  const {prefix, url, suffix} = apaReferenceParts(ref);
  return `${prefix}${url}${suffix}`.trim();
}

// 正文引用，如 (Weir, 2026)、(葛均波等, 2024, pp. 495–502)、(IMIA, 2006)
export function apaInText(ref) {
  const m = ref?.metadata || {};
  const year = referenceYear(ref);
  const names = m.authors || [];
  const pages = formatPages(m);
  const pagePart = pages ? `, ${pages}` : '';
  if (!names.length) return `(${m.title_en || m.title || ref?.title || ''}, ${year ?? 'n.d.'}${pagePart})`;

  const isZh = names.some(n => CJK_RE.test(n));
  const surnameOf = (n) => {
    const f = formatAuthor(n);
    if (CJK_RE.test(f) || isOrgName(f)) return f;
    return f.split(',')[0];
  };
  const first = surnameOf(names[0]);
  let who;
  if (names.length >= 3) {
    who = isZh ? `${first}等` : `${first} et al.`;
  } else if (names.length === 2) {
    who = `${first} & ${surnameOf(names[1])}`;
  } else {
    who = first;
  }
  return `(${who}, ${year ?? 'n.d.'}${pagePart})`;
}

// 去重：避免同一本书相同页码或同一网址/标准重复出现在文末参考文献
export function dedupeReferences(refs) {
  const out = [];
  const seen = new Set();
  for (const r of refs || []) {
    if (!r?.metadata) continue;
    const m = r.metadata;
    const key = m.url
      ? `url:${m.url}`
      : (m.type === 'book'
        ? `book:${m.title || m.bookTitle}:${m.edition || ''}:${m.pageStart || m.pageRange || ''}`
        : `other:${m.standardNumber || ''}:${m.title_en || m.title || r.title || ''}`);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

// 参考文献按第一作者姓氏字母/拼音序排列，无作者时按标题
export function sortReferences(refs) {
  const sortKey = r => {
    const first = r.metadata?.authors?.[0];
    return first ? formatAuthor(first).split(',')[0] : (r.metadata?.title_en || r.metadata?.title || r.title || '');
  };
  return [...(refs || [])].sort((a, b) => sortKey(a).localeCompare(sortKey(b), 'en'));
}

// 元数据附注行：按文献类型输出清晰溯源信息
export function apaMetaNote(ref) {
  const m = ref?.metadata || {};
  const bits = [];
  if (m.type === 'book') {
    if (m.publisher) bits.push(`出版：${m.publisher}${m.place ? `（${m.place}）` : ''}`);
    if (m.edition) bits.push(`版次：${m.edition}`);
    if (m.chapter) bits.push(`章节：${m.chapter}`);
    if (m.pageRange || m.pageStart) bits.push(`页码：第 ${m.pageRange || m.pageStart} 页`);
    if (m.isbn) bits.push(`ISBN：${m.isbn}`);
    return bits.join('｜');
  }
  if (m.type === 'standard' || m.type === 'guideline') {
    if (m.publisher) bits.push(`发布机构：${m.publisher}`);
    if (m.standardNumber) bits.push(`标准号：${m.standardNumber}`);
    if (m.clause) bits.push(`条款：${m.clause}`);
    if (m.page) bits.push(`页码：第 ${m.page} 页`);
    return bits.join('｜');
  }
  if ((m.reviewers || []).length) bits.push(`审阅：${m.reviewers.join('、')}`);
  if (m.modified) bits.push(`最后更新：${m.modified}`);
  else if (m.published) bits.push(`发布：${m.published}`);
  bits.push('MSD 条目无 DOI');
  return bits.join('｜');
}
