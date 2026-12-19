import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startServer} from './helpers.mjs';
import {searchTextbooks, textbookStats} from '../src/textbook-kb.mjs';
import {apaReference, apaReferenceParts, apaInText, apaMetaNote, dedupeReferences, sortReferences} from '../src/apa.mjs';
import {buildScriptDocx} from '../src/docx.mjs';

// 从存储型 ZIP（.docx）中按文件名读取 UTF-8 文本，校验真实 OOXML 结构
function readZipEntry(buf, targetName) {
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const dataLen = buf.readUInt32LE(off + 18);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    if (name === targetName) return buf.subarray(dataStart, dataStart + dataLen).toString('utf8');
    off = dataStart + dataLen;
  }
  return null;
}

test('人卫核心教材知识库：26 本书 CIP 溯源元数据完整，常见疾病精准命中章节与印刷页码', () => {
  const st = textbookStats();
  assert.ok(st.books >= 26, '应收录 26+ 本临床人卫教材，实际：' + st.books);
  assert.ok(st.entries >= 2900, '应包含 2900+ 条跨页章节知识，实际：' + st.entries);
  for (const b of st.bookList) {
    assert.ok(b.title && b.publisher === '人民卫生出版社' && b.year >= 2020, `出版信息完整: ${b.title}`);
    assert.ok(b.authors.length >= 1, `主编字段非空: ${b.title}`);
  }

  for (const disease of ['肾结石', '支气管哮喘', '急性阑尾炎', '偏头痛', '心房颤动']) {
    const hits = searchTextbooks(disease, {topN: 2});
    assert.ok(hits.length >= 1, `应命中教材章节：${disease}`);
    const top = hits[0];
    assert.ok(top.bookTitle && top.pageStart >= 1 && top.metadata?.publisher === '人民卫生出版社');
    assert.ok(top.metadata?.isbn, `应包含真实 ISBN：${top.bookTitle}`);
  }
});

test('APA 第 7 版多文献类型格式化：教材书籍、国际标准、期刊论文与网页超链接拆分', () => {
  // 1) 中文人卫教材
  const bookRef = {
    title: '支气管哮喘',
    metadata: {
      type: 'book',
      title: '内科学',
      authors: ['葛均波', '王辰', '王建安'],
      authorRole: '主编',
      edition: '第10版',
      publisher: '人民卫生出版社',
      place: '北京',
      year: 2024,
      isbn: '978-7-117-36571-0',
      chapter: '第四章 支气管哮喘',
      pageStart: 31,
      pageEnd: 39,
      pageRange: '31–39',
    },
  };
  const bookApa = apaReference(bookRef);
  assert.ok(bookApa.includes('葛均波, 王辰, & 王建安 (主编). (2024). 内科学 (第10版, pp. 31–39). 人民卫生出版社.'));
  assert.equal(apaInText(bookRef), '(葛均波等, 2024, pp. 31–39)');
  assert.ok(apaMetaNote(bookRef).includes('ISBN：978-7-117-36571-0'));

  // 2) 国际标准（机构名不得倒装为个人姓氏缩写）
  const isoRef = {
    title: 'ISO 21998:2020',
    metadata: {
      type: 'standard',
      authors: ['International Organization for Standardization'],
      year: 2020,
      standardNumber: 'ISO 21998:2020',
      title: 'Interpreting services — Healthcare interpreting — Requirements and recommendations',
      publisher: 'ISO',
      clause: '9.2(j)',
      page: '10',
    },
  };
  const isoApa = apaReference(isoRef);
  assert.ok(isoApa.startsWith('International Organization for Standardization. (2020).'));
  assert.ok(isoApa.includes('ISO 21998:2020'));
  assert.equal(apaInText(isoRef), '(International Organization for Standardization, 2020, p. 10)');

  // 3) 期刊论文
  const artRef = {
    title: 'Diagnostic accuracy of clinical AI',
    metadata: {
      type: 'article',
      authors: ['John A. Smith', 'Mary B. Lee'],
      year: 2025,
      title: 'Diagnostic accuracy of clinical AI',
      journal: 'New England Journal of Medicine',
      volume: '392',
      issue: '4',
      pages: '301–312',
      doi: '10.1056/NEJMoa2400001',
    },
  };
  const artParts = apaReferenceParts(artRef);
  assert.ok(artParts.prefix.includes('Smith, J. A., & Lee, M. B. (2025).'));
  assert.equal(artParts.url, 'https://doi.org/10.1056/NEJMoa2400001');

  // 4) 去重与排序
  const deduped = sortReferences(dedupeReferences([bookRef, bookRef, isoRef, artRef]));
  assert.equal(deduped.length, 3);
});

test('Word(.docx) 导出：讲解部分带 APA 文内引用，文末汇总多源参考文献，网页资料生成原生可点击超链接', () => {
  const msdUrl = 'https://www.msdmanuals.com/professional/cardiovascular-disorders/hypertension/hypertension';
  const imiaUrl = 'https://www.imiaweb.org/code/';
  const bookHits = searchTextbooks('支气管哮喘', {topN: 1});
  assert.ok(bookHits.length === 1);

  const buf = buildScriptDocx({
    settings: {scenario: 'consult', interpreterType: 'professional', doctorLanguage: '中文', mode: 'auto'},
    patientInfo: {name: 'Alice', gender: '女', age: 34, country: '美国', language: '英文', disease_info: {disease_type: '支气管哮喘', symptoms: ['喘息']}},
    doctor: {name: '张医生', roleLabel: '医生', specialization: '呼吸内科'},
    interpreter: {name: '林译员'},
    log: [{role: 'doctor', content: '您好'}, {role: 'interpreter', dir: 'to_patient', content: 'Hello'}],
    rounds: 1,
    teaching: {medicalKnowledge: '支气管哮喘是一种慢性气道炎症性疾病。', workflow: '采集病史并评估触发因素。'},
    msdRefs: [{
      title: '哮喘',
      topic: '肺部疾病',
      subTopic: '哮喘',
      content: '哮喘是由多种刺激因素引起气道狭窄的疾病。',
      metadata: {
        title_en: 'Asthma',
        authors: ['Victor E. Ortega'],
        modified: '2026-04-01',
        source: 'MSD Manual Professional Edition',
        retrieved: '2026-12-13',
        url: msdUrl,
      },
    }],
    textbookRefs: bookHits,
    ethicsRefs: [{
      title: '国际医疗口译协会职业伦理守则',
      summary: '严格保密、准确完整与严守角色边界。',
      metadata: {
        type: 'standard',
        authors: ['International Medical Interpreters Association'],
        year: 2006,
        title: 'Code of Ethics for Medical Interpreters',
        publisher: 'IMIA',
        url: imiaUrl,
        clause: 'Tenets 1, 2, 5',
        page: '1',
      },
    }],
  });

  const docXml = readZipEntry(buf, 'word/document.xml');
  const docRels = readZipEntry(buf, 'word/_rels/document.xml.rels');
  assert.ok(docXml, '应包含 word/document.xml');
  assert.ok(docRels, '包含网页链接时应生成 word/_rels/document.xml.rels');
  assert.ok(docXml.includes('xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'));
  assert.ok(docXml.includes('权威临床教材参考条目（人卫规划教材）'));
  assert.ok(docXml.includes('职业医疗口译伦理依据'));
  assert.ok(docXml.includes('六、参考文献（APA 第 7 版）'));
  assert.ok(docXml.includes('(Ortega, 2026)'), '讲解区应包含 MSD 文内 APA 引用');
  assert.ok(docXml.includes('人民卫生出版社'), '参考文献应包含人卫教材出版信息');

  // 校验真实可点击超链接 XML 与外部关系映射
  assert.ok(docXml.includes('<w:hyperlink r:id="rId1"'), '网页资料应渲染为 Word 原生 <w:hyperlink>');
  assert.ok(docRels.includes(`Target="${msdUrl}" TargetMode="External"`), 'rels 应映射 MSD 真实原始链接');
  assert.ok(docRels.includes(`Target="${imiaUrl}" TargetMode="External"`), 'rels 应映射 IMIA 真实原始链接');
});

test('GET /api/kb/textbooks 返回教材清单与按疾病检索结果', async t => {
  const s = await startServer();
  t.after(() => s.stop());

  const r1 = await fetch(s.base + '/api/kb/textbooks');
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.ok(d1.books >= 26);
  assert.ok(d1.entries >= 2900);

  const r2 = await fetch(s.base + '/api/kb/textbooks?q=' + encodeURIComponent('肾结石'));
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.ok(d2.count >= 1);
  assert.ok(d2.items[0].metadata?.publisher === '人民卫生出版社');
});
