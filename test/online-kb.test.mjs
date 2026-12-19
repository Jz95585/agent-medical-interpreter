import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  buildEnglishMedicalQuery,
  queryOnlineMedicalKB,
  searchLocalOnlineKB,
  onlineKbStats,
  clearOnlineKbCache,
} from '../src/online-kb.mjs';
import {apaReferenceParts, apaReference} from '../src/apa.mjs';
import {apiFetch} from '../src/api.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempKbPath(name) {
  return path.join(os.tmpdir(), `ami-online-kb-${name}-${process.pid}-${Date.now()}.json`);
}

test('buildEnglishMedicalQuery 零成本将中英文临床问题转换为精准英文检索词', () => {
  const q1 = buildEnglishMedicalQuery('请问房颤最新抗凝临床指南有哪些更新？');
  assert.match(q1.enQuery, /atrial fibrillation/i);
  assert.match(q1.enQuery, /anticoagulation/i);

  const q2 = buildEnglishMedicalQuery('肾结石最新治疗论文');
  assert.match(q2.enQuery, /nephrolithiasis|kidney stone/i);

  const q3 = buildEnglishMedicalQuery('SGLT2 inhibitors heart failure 2025 guideline');
  assert.match(q3.enQuery, /SGLT2/i);
  assert.match(q3.enQuery, /heart/i);
});

test('查询触发式增量更新：首次查 Europe PMC 落盘，重复查复用缓存，新主题累加不覆盖旧库，并输出 APA 第7版格式', async () => {
  const kbPath = makeTempKbPath('incremental');
  try {
    let calls = 0;
    const mockFetch = async (url) => {
      calls += 1;
      const u = String(url);
      if (u.includes('atrial') || u.includes('fibrillation')) {
        return new Response(JSON.stringify({
          resultList: {
            result: [
              {
                id: '39000001',
                pmid: '39000001',
                doi: '10.1093/eurheartj/ehae176',
                title: '2024 ESC Guidelines for the management of atrial fibrillation.',
                authorString: 'Van Gelder IC, Rienstra M, Bunting KV',
                journalTitle: 'European Heart Journal',
                pubYear: '2024',
                journalVolume: '45',
                issue: '36',
                pageInfo: '3314-3414',
                pubTypeList: {pubType: ['Practice Guideline', 'Journal Article']},
                abstractText: '<p>Updated European clinical guideline for <b>atrial fibrillation</b> anticoagulation and rhythm control.</p>',
              },
              {
                id: '39000002',
                pmid: '39000002',
                doi: '10.1161/CIR.0000000000001193',
                title: '2023 ACC/AHA/ACCP/HRS Guideline for the Diagnosis and Management of Atrial Fibrillation.',
                authorString: 'Joglar JA, Chung MK',
                journalTitle: 'Circulation',
                pubYear: '2024',
                journalVolume: '149',
                issue: '1',
                pageInfo: 'e1-e156',
                pubTypeList: {pubType: ['Guideline']},
                abstractText: 'Comprehensive US guideline covering stroke prevention and anticoagulation in atrial fibrillation.',
              },
            ],
          },
        }), {status: 200, headers: {'Content-Type': 'application/json'}});
      }
      return new Response(JSON.stringify({
        resultList: {
          result: [
            {
              id: '39000099',
              pmid: '39000099',
              doi: '10.1016/j.eururo.2025.01.001',
              title: 'EAU Guidelines on Urolithiasis: 2025 Update.',
              authorString: 'Skolarikos A, Jung H',
              journalTitle: 'European Urology',
              pubYear: '2025',
              pubTypeList: {pubType: ['Practice Guideline']},
              abstractText: 'Updated recommendations for nephrolithiasis and kidney stone surgical and medical management.',
            },
          ],
        },
      }), {status: 200, headers: {'Content-Type': 'application/json'}});
    };

    const env = {ONLINE_KB_ENABLED: '1', DRY_RUN: '0'};

    // 第 1 次查询：触发联网并增量落盘 2 篇
    const r1 = await queryOnlineMedicalKB('房颤抗凝最新指南', {env, kbPath, fetchImpl: mockFetch, limit: 2});
    assert.equal(r1.provider, 'Europe PMC');
    assert.equal(r1.addedCount, 2);
    assert.equal(r1.kbTotal, 2);
    assert.equal(r1.hits.length, 2);
    assert.equal(r1.hits[0].url, 'https://doi.org/10.1093/eurheartj/ehae176');
    assert.ok(fs.existsSync(kbPath), '应持久化写入增量知识库文件');
    const callsAfterFirst = calls;

    // 校验 APA 第 7 版引用格式与可点击 DOI 链接
    const apaParts = apaReferenceParts(r1.hits[0]);
    assert.equal(apaParts.url, 'https://doi.org/10.1093/eurheartj/ehae176');
    assert.match(apaReference(r1.hits[0]), /European Heart Journal, 45\(36\), 3314-3414/);

    // 第 2 次相同查询：TTL 内直接命中本地增量库，0 次额外外网调用
    const r2 = await queryOnlineMedicalKB('房颤抗凝最新指南', {env, kbPath, fetchImpl: mockFetch, limit: 2});
    assert.equal(r2.fromCache, true);
    assert.equal(r2.addedCount, 0);
    assert.equal(calls, callsAfterFirst, 'TTL 有效期内不应重复请求外网');
    assert.ok(r2.hits.length >= 2);

    // 第 3 次新疾病查询（肾结石）：增量追加到同一本地库，累计 3 篇且不丢失旧文献
    const r3 = await queryOnlineMedicalKB('肾结石最新指南', {env, kbPath, fetchImpl: mockFetch, limit: 2});
    assert.equal(r3.addedCount, 1);
    assert.equal(r3.kbTotal, 3);
    assert.equal(onlineKbStats(kbPath).total, 3);

    // 重新从磁盘加载也能命中历史沉淀条目
    clearOnlineKbCache(kbPath);
    const localAf = searchLocalOnlineKB('房颤', {kbPath, limit: 2});
    assert.ok(localAf.some(x => x.pmid === '39000001'), '磁盘持久化的旧条目应能被后续检索召回');
  } finally {
    clearOnlineKbCache(kbPath);
    try { fs.unlinkSync(kbPath); } catch {}
  }
});

test('Europe PMC 不可用时自动降级到 NCBI PubMed，全部断网时安全回退不抛异常', async () => {
  const kbPath = makeTempKbPath('fallback');
  try {
    const mockFallbackFetch = async (url) => {
      const u = String(url);
      if (u.includes('europepmc')) return new Response('Service Unavailable', {status: 503});
      if (u.includes('esearch.fcgi')) {
        return new Response(JSON.stringify({esearchresult: {idlist: ['38123456']}}), {status: 200});
      }
      if (u.includes('esummary.fcgi')) {
        return new Response(JSON.stringify({
          result: {
            '38123456': {
              title: 'Sepsis management international guideline update.',
              authors: [{name: 'Evans L'}, {name: 'Rhodes A'}],
              pubdate: '2024 Mar',
              fulljournalname: 'Intensive Care Medicine',
              volume: '50',
              issue: '3',
              pages: '321-345',
              pubtype: ['Practice Guideline'],
              articleids: [{idtype: 'doi', value: '10.1007/s00134-024-00001-x'}],
            },
          },
        }), {status: 200});
      }
      return new Response('Not found', {status: 404});
    };

    const env = {ONLINE_KB_ENABLED: '1', DRY_RUN: '0'};
    const res = await queryOnlineMedicalKB('脓毒症最新指南', {env, kbPath, fetchImpl: mockFallbackFetch, limit: 2});
    assert.equal(res.provider, 'PubMed');
    assert.equal(res.addedCount, 1);
    assert.equal(res.hits[0].pmid, '38123456');
    assert.equal(res.hits[0].url, 'https://doi.org/10.1007/s00134-024-00001-x');

    // 完全断网场景：不抛错，且仍返回本地已沉淀文献
    const offlineFetch = async () => { throw new Error('network down'); };
    const offRes = await queryOnlineMedicalKB('脓毒症最新指南', {env, kbPath, fetchImpl: offlineFetch, forceRefresh: true, limit: 2});
    assert.equal(offRes.hits.length, 1);
    assert.equal(offRes.fromCache, true);
  } finally {
    clearOnlineKbCache(kbPath);
    try { fs.unlinkSync(kbPath); } catch {}
  }
});

test('GET /api/kb/online、POST /api/ask 联网元数据与前端开关契约完整', async () => {
  const statsRes = await apiFetch(new Request('http://127.0.0.1/api/kb/online'), {DRY_RUN: '1'});
  assert.equal(statsRes.status, 200);
  const statsData = await statsRes.json();
  assert.equal(typeof statsData.total, 'number');
  assert.ok(Array.isArray(statsData.articles));

  const askRes = await apiFetch(new Request('http://127.0.0.1/api/ask', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({question: '房颤如何抗凝？', onlineSearch: true}),
  }), {DRY_RUN: '1'});
  assert.equal(askRes.status, 200);
  const askData = await askRes.json();
  assert.ok(askData.onlineMeta && typeof askData.onlineMeta.kbTotal === 'number');

  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(html.includes('id="askOnlineCheck"'));
  assert.ok(js.includes('onlineSearch'));
  assert.ok(js.includes('askOnlineBadge'));
  assert.ok(js.includes('原文↗'));
});
