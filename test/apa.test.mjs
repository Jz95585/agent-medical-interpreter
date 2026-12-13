import test from 'node:test';
import assert from 'node:assert/strict';
import {formatAuthor, apaReference, apaInText, sortReferences, apaMetaNote} from '../src/apa.mjs';
import {search} from '../src/msd.mjs';

const hypertension = {
  title: '高血压',
  metadata: {
    source: 'MSD Manual Professional Edition',
    url: 'https://www.msdmanuals.com/professional/cardiovascular-disorders/hypertension/hypertension',
    retrieved: '2026-12-13',
    title_en: 'Hypertension',
    authors: ['Matthew R. Weir'],
    reviewers: ['Jonathan G. Howlett'],
    published: '2025-02-05',
    modified: '2026-02-12',
  },
};

test('作者名转换为 APA 姓在前，缩写加句点', () => {
  assert.equal(formatAuthor('Victor E. Ortega'), 'Ortega, V. E.');
  assert.equal(formatAuthor('Sophie Katz'), 'Katz, S.');
  assert.equal(formatAuthor('L. Brent Mitchell'), 'Mitchell, L. B.');
  assert.equal(formatAuthor('柏拉图'), '柏拉图');
});

test('APA 参考条目包含作者、年、标题、站点、检索日期与链接', () => {
  const s = apaReference(hypertension);
  assert.match(s, /^Weir, M\. R\. \(2026, February 12\)\. Hypertension\. /);
  assert.match(s, /MSD Manual Professional Edition\./);
  assert.match(s, /Retrieved December 13, 2026, from https:\/\/www\.msdmanuals\.com\/professional\//);
});

test('两位作者使用 & 连接，三位以上正文引用用 et al.', () => {
  const ref = {title: '哮喘', metadata: {
    title_en: 'Asthma', url: 'https://x', retrieved: '2026-12-13', modified: '2026-05-07',
    authors: ['Victor E. Ortega', 'Sergio E. Chiarella'],
  }};
  assert.match(apaReference(ref), /^Ortega, V\. E\., & Chiarella, S\. E\./);
  assert.equal(apaInText(ref), '(Ortega & Chiarella, 2026)');

  const three = {...ref, metadata: {...ref.metadata, authors: ['A A', 'B B', 'C C']}};
  assert.equal(apaInText(three), '(A et al., 2026)');
});

test('缺元数据时回退为标题，不编造作者与年份', () => {
  const s = apaReference({title: '某种病', metadata: null});
  assert.equal(s, '某种病.');
});

test('参考文献按第一作者姓氏排序', () => {
  const refs = [
    {metadata: {authors: ['Victor E. Ortega'], title_en: 'Asthma'}},
    {metadata: {authors: ['Matthew R. Weir'], title_en: 'Hypertension'}},
    {metadata: {authors: ['Parswa Ansari'], title_en: 'Appendicitis'}},
  ];
  assert.deepEqual(sortReferences(refs).map(r => r.metadata.title_en), ['Appendicitis', 'Asthma', 'Hypertension']);
});

test('元数据附注给出审阅人、更新日期与 DOI 状态', () => {
  const note = apaMetaNote(hypertension);
  assert.match(note, /审阅：Jonathan G\. Howlett/);
  assert.match(note, /最后更新：2026-02-12/);
  assert.match(note, /无 DOI/);
});

test('检索命中携带引用元数据', () => {
  const {hits} = search('高血压', 2);
  const h = hits.find(x => x.title === '高血压');
  assert.ok(h, '应命中高血压条目');
  assert.ok(h.metadata, '高血压条目应带元数据');
  assert.equal(h.metadata.title_en, 'Hypertension');
  assert.ok(h.metadata.url.startsWith('https://www.msdmanuals.com/professional/'));
});
