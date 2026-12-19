import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {list3dModels, search3dModels, get3dModelById, models3dStats} from '../src/image-kb.mjs';
import {publicAssets, mimeTypes} from '../src/static.mjs';
import {apiFetch} from '../src/api.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

test('本地 model-viewer 与 15 个 NIH HuBMAP GLB 2.0 3D 器官模型全部就绪且文件头合法', () => {
  const mvPath = path.join(PUBLIC_DIR, 'vendor', 'model-viewer.min.js');
  assert.ok(fs.existsSync(mvPath), '缺少本地 public/vendor/model-viewer.min.js');
  assert.ok(fs.statSync(mvPath).size > 200_000, 'model-viewer.min.js 体积异常');

  const st = models3dStats();
  assert.ok(st.total >= 15, `期望至少 15 个 3D 器官模型，实际 ${st.total}`);
  assert.ok(st.totalMB > 5 && st.totalMB < 40, `模型总大小应在合理范围内，实际 ${st.totalMB} MB`);

  const models = list3dModels();
  assert.equal(models.length, st.total);
  for (const m of models) {
    assert.ok(m.id.startsWith('3d_'), `id 应以 3d_ 开头: ${m.id}`);
    assert.ok(m.modelUrl.startsWith('/kb-models/') && m.modelUrl.endsWith('.glb'), `非法 modelUrl: ${m.modelUrl}`);
    assert.ok(m.patientExplainZh && m.patientExplainEn && m.interpreterTip, `缺少双语解说或译员提示: ${m.id}`);
    assert.match(m.license || '', /CC-BY/i, `应包含 CC-BY 开源署名: ${m.id}`);
    const abs = path.join(PUBLIC_DIR, m.modelUrl.replace(/^\//, ''));
    assert.ok(fs.existsSync(abs), `GLB 文件不存在: ${abs}`);
    const fd = fs.openSync(abs, 'r');
    const hdr = Buffer.alloc(12);
    fs.readSync(fd, hdr, 0, 12, 0);
    fs.closeSync(fd);
    assert.equal(hdr.subarray(0, 4).toString('ascii'), 'glTF', `${m.id} 不是合法的 glTF binary 文件`);
    assert.equal(hdr.readUInt32LE(4), 2, `${m.id} 应为 glTF 2.0 版本`);
  }
  assert.ok(get3dModelById('3d_heart'));
});

test('3D 器官模型语义与临床症状桥接检索精准召回，且无关寒暄不误触发', () => {
  const heartHits = search3dModels('房颤 心肌梗死 需要放支架');
  assert.equal(heartHits[0]?.id, '3d_heart');

  const stoneHits = search3dModels('患者右侧肾结石伴输尿管梗阻');
  const stoneIds = stoneHits.map(x => x.id);
  assert.ok(stoneIds.includes('3d_kidney'), '肾结石应召回肾脏 3D 模型');
  assert.ok(stoneIds.includes('3d_ureter'), '输尿管梗阻应召回输尿管 3D 模型');

  assert.equal(search3dModels('老年男性夜尿多前列腺增生')[0]?.id, '3d_prostate');
  assert.equal(search3dModels('做完肠镜发现大肠结肠息肉')[0]?.id, '3d_large_intestine');
  assert.equal(search3dModels('膝关节骨关节炎半月板损伤')[0]?.id, '3d_knee');
  assert.equal(search3dModels('子宫肌瘤复查')[0]?.id, '3d_uterus');
  assert.equal(search3dModels('声音嘶哑做喉镜看声带')[0]?.id, '3d_larynx');
  assert.equal(search3dModels('pancreatitis and insulin')[0]?.id, '3d_pancreas');

  const chitchat = search3dModels('你好请问今天挂号窗口几点下班');
  assert.equal(chitchat.length, 0, '非医学寒暄不应误召回 3D 模型');
});

test('静态资源映射正确支持 .glb/.gltf MIME 与本地 model-viewer 索引', () => {
  assert.equal(mimeTypes.glb, 'model/gltf-binary');
  assert.equal(mimeTypes.gltf, 'model/gltf+json');
  const assets = publicAssets(PUBLIC_DIR);
  assert.equal(assets.get('/vendor/model-viewer.min.js'), 'vendor/model-viewer.min.js');
  assert.equal(assets.get('/kb-models/heart.glb'), 'kb-models/heart.glb');
  assert.equal(assets.get('/kb-models/kidney.glb'), 'kb-models/kidney.glb');
});

test('GET /api/kb/models3d 接口支持全量列表、科室筛选与关键词检索，且 Copilot 术语接口可联动唤起 3D 模型', async () => {
  const listRes = await apiFetch(new Request('http://127.0.0.1/api/kb/models3d'), {});
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.ok(listData.total >= 15);
  assert.equal(listData.models.length, listData.total);

  const searchRes = await apiFetch(new Request('http://127.0.0.1/api/kb/models3d?q=' + encodeURIComponent('肝脏胆管')), {});
  assert.equal(searchRes.status, 200);
  const searchData = await searchRes.json();
  assert.equal(searchData.items[0]?.id, '3d_liver');

  const deptRes = await apiFetch(new Request('http://127.0.0.1/api/kb/models3d?dept=' + encodeURIComponent('泌尿外科')), {});
  assert.equal(deptRes.status, 200);
  const deptData = await deptRes.json();
  assert.ok(deptData.count >= 4, `泌尿外科应至少命中 4 个 3D 器官（肾/输尿管/膀胱/前列腺），实际 ${deptData.count}`);

  const copilotRes = await apiFetch(new Request('http://127.0.0.1/api/copilot/terms', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({text: '医生说您的冠状动脉有狭窄，心梗风险高，可能需要心脏支架', dept: '心血管内科'}),
  }), {});
  assert.equal(copilotRes.status, 200);
  const copilotData = await copilotRes.json();
  assert.ok(copilotData.visualAids.some(v => v.id === '3d_heart' && v.modelUrl === '/kb-models/heart.glb'), 'Copilot 应同步唤起心脏 3D 模型');
});

test('前端共享图鉴已集成 3D 器官模型 Tab、model-viewer 与交互控制契约', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  assert.ok(html.includes('vendor/model-viewer.min.js'));
  assert.ok(html.includes('<model-viewer id="vm3dViewer"'));
  assert.ok(html.includes('data-vmmode="models3d"'));
  assert.ok(html.includes('id="vm3dRotateBtn"'));
  assert.ok(html.includes('id="vm3dResetBtn"'));
  assert.ok(js.includes('/api/kb/models3d'));
  assert.ok(js.includes('ensure3dModels'));
  assert.ok(js.includes('renderVisualThumb'));
});
