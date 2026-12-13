// APA 第 7 版引用格式化：MSD 条目元数据 → 参考文献条目 + 正文引用
// MSD 页面无 DOI，按网页/参考条目格式：作者. (年, 月 日). 页面标题. 站点名. 检索日期, from URL

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

// "Victor E. Ortega" → "Ortega, V. E."；"Jean-Luc Picard" → "Picard, J.-L."
export function formatAuthor(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0];
  const surname = parts[parts.length - 1];
  const initials = parts.slice(0, -1).map(p => p.split('-').map(s => (s[0] ? s[0].toUpperCase() + '.' : '')).join('-'));
  return `${surname}, ${initials.join(' ')}`;
}

function authorList(names) {
  const list = (names || []).map(formatAuthor).filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  if (list.length === 2) return `${list[0]}, & ${list[1]}`;
  return `${list.slice(0, -1).join(', ')}, & ${list[list.length - 1]}`;
}

function parseDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return null;
  return {year: Number(m[1]), month: Number(m[2]), day: Number(m[3])};
}

function dateLabel(d) {
  return d ? `${d.year}, ${MONTHS[d.month - 1]} ${d.day}` : 'n.d.';
}

function retrievalLabel(iso) {
  const d = parseDate(iso);
  return d ? `${MONTHS[d.month - 1]} ${d.day}, ${d.year}` : '';
}

// 引用年份：优先最后更新日期（APA 网页条目以最新版本为准），回退发布日期
export function referenceYear(ref) {
  const m = ref?.metadata || {};
  const d = parseDate(m.modified) || parseDate(m.published);
  return d ? d.year : null;
}

// 完整参考文献条目（不含缩进，docx 端自行处理）
export function apaReference(ref) {
  const m = ref?.metadata;
  const title = (m && m.title_en) || ref?.title || '';
  if (!m) return `${title}.`;
  const d = parseDate(m.modified) || parseDate(m.published);
  const authors = authorList(m.authors);
  // 缩写已以句点结尾（Weir, M. R.）时不再补句点，避免出现 "R.."
  const authorPart = authors ? `${authors}${authors.endsWith('.') ? ' ' : '. '}` : '';
  const head = `${authorPart}(${dateLabel(d)}). ${title}.`;
  const site = m.source || 'MSD Manual Professional Edition';
  const retrieved = retrievalLabel(m.retrieved);
  const tail = retrieved ? `Retrieved ${retrieved}, from ${m.url}` : m.url;
  return `${head} ${site}. ${tail}`;
}

// 正文引用，如 (Weir, 2026)；三位以上作者用 et al.
export function apaInText(ref) {
  const m = ref?.metadata || {};
  const year = referenceYear(ref);
  const names = m.authors || [];
  if (!names.length) return `(${m.title_en || ref?.title || ''}, ${year ?? 'n.d.'})`;
  const first = formatAuthor(names[0]).split(',')[0];
  const who = names.length >= 3 ? `${first} et al.` : names.length === 2
    ? `${first} & ${formatAuthor(names[1]).split(',')[0]}`
    : first;
  return `(${who}, ${year ?? 'n.d.'})`;
}

// 参考文献按第一作者姓氏字母序排列，无作者时按标题
export function sortReferences(refs) {
  const sortKey = r => {
    const first = r.metadata?.authors?.[0];
    return first ? formatAuthor(first).split(',')[0] : (r.metadata?.title_en || r.title || '');
  };
  return [...(refs || [])].sort((a, b) => sortKey(a).localeCompare(sortKey(b), 'en'));
}

// 元数据附注行：审阅人 / 更新日期 / DOI 状态
export function apaMetaNote(ref) {
  const m = ref?.metadata || {};
  const bits = [];
  if ((m.reviewers || []).length) bits.push(`审阅：${m.reviewers.join('、')}`);
  if (m.modified) bits.push(`最后更新：${m.modified}`);
  else if (m.published) bits.push(`发布：${m.published}`);
  bits.push('MSD 条目无 DOI');
  return bits.join('｜');
}
