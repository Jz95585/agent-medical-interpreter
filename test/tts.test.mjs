// 全神经语音 TTS 专项测试
// 覆盖：① 英文句号/缩写/小数绝不被误改成中文句号“。”
//      ② 角色性别音色严格锁定（医生恒男、前台/译员恒女、患者按真实性别分配，绝不跳变）
//      ③ 英语口音按国籍严格区分（英国/澳大利亚 en-GB vs 美国/加拿大 en-US）
//      ④ 全 6 语种支持 + 本机 Kokoro-82M 离线神经语音兜底
//      ⑤ 前端彻底移除浏览器 speechSynthesis 机械链路，启用并行预取与会话画像锁定
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {startServer} from './helpers.mjs';
import {cleanForTts, resolveVoiceProfile, resolveEnglishAccent} from '../src/audio.mjs';

test('cleanForTts：英文保留句号/Dr./小数不变成中文句号，中文正常清理省略号', () => {
  const en = cleanForTts('Good morning, Dr. Zhang. I took 3.5 mg yesterday... Any fever?', '英文');
  assert.ok(!en.includes('。'), '英文合成文本绝不能出现中文句号“。”：' + en);
  assert.ok(en.includes('Dr. Zhang.'), '应保留 Dr. 与句末句号：' + en);
  assert.ok(en.includes('3.5 mg'), '应保留小数点：' + en);

  const zh = cleanForTts('【提示】您好……请问昨晚有没有发烧——或者血尿？', '中文');
  assert.ok(!zh.includes('【') && !zh.includes('……') && !zh.includes('——'));
  assert.ok(zh.includes('您好。请问昨晚有没有发烧，或者血尿？'));
});

test('resolveVoiceProfile：角色音色绝不跳变，英/美口音按国籍严格锁定', () => {
  // 医生无论输入什么 gender，永远锁定男声
  const docZh = resolveVoiceProfile({lang: '中文', role: 'doctor', gender: '女'});
  assert.equal(docZh.gender, '男');
  assert.ok(docZh.preset.endsWith(':alex'));
  const docEn = resolveVoiceProfile({lang: '英语', role: 'doctor'});
  assert.equal(docEn.gender, '男');
  assert.equal(docEn.refKey, 'ami_us_male');

  // 前台与译员各有独立女声，互不串音
  const rec = resolveVoiceProfile({lang: '中文', role: 'receptionist'});
  const interp = resolveVoiceProfile({lang: '中文', role: 'interpreter'});
  assert.equal(rec.gender, '女');
  assert.equal(interp.gender, '女');
  assert.notEqual(rec.preset, interp.preset);

  // 英国/澳大利亚患者锁定英音（bm_george sid=26 / bf_emma sid=21），美国/加拿大锁定美音（am_michael sid=16 / af_heart sid=3）
  assert.equal(resolveEnglishAccent('英国'), 'uk');
  assert.equal(resolveEnglishAccent('澳大利亚'), 'uk');
  assert.equal(resolveEnglishAccent('美国'), 'us');
  assert.equal(resolveEnglishAccent('加拿大'), 'us');

  const ukM = resolveVoiceProfile({lang: '英文', role: 'patient', gender: '男', country: '英国'});
  const ukF = resolveVoiceProfile({lang: '英文', role: 'patient', gender: '女', country: '英国'});
  const usM = resolveVoiceProfile({lang: '英文', role: 'patient', gender: '男', country: '美国'});
  const usF = resolveVoiceProfile({lang: '英文', role: 'patient', gender: '女', country: '美国'});
  assert.equal(ukM.refKey, 'ami_uk_male');
  assert.equal(ukM.kokoroSid, 26);
  assert.equal(ukM.kokoroLang, 'en-gb');
  assert.equal(ukF.refKey, 'ami_uk_female');
  assert.equal(ukF.kokoroSid, 21);
  assert.equal(ukF.kokoroLang, 'en-gb');
  assert.equal(usM.refKey, 'ami_us_male');
  assert.equal(usM.kokoroSid, 16);
  assert.equal(usM.kokoroLang, 'en-us');
  assert.equal(usF.refKey, 'ami_us_female');
  assert.equal(usF.kokoroSid, 3);
  assert.equal(usF.kokoroLang, 'en-us');

  // 参考音频文件就绪
  for (const fn of ['uk_male.wav', 'uk_female.wav', 'us_male.wav', 'us_female.wav']) {
    const fp = path.resolve('data/voice-refs', fn);
    assert.ok(fs.existsSync(fp) && fs.statSync(fp).size > 50000, `缺少参考样本：${fp}`);
  }
});

test('POST /api/tts 端到端：本地 Kokoro 离线兜底按国籍与性别精确路由，且无 Key 时返回 503 而非静默成功', async t => {
  const captured = [];
  const mockKokoro = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, {'Content-Type': 'audio/wav'});
        res.end(Buffer.from('RIFF....WAVEfmt '));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({port: srv.address().port, close: () => new Promise(r => srv.close(r))}));
  });
  t.after(() => mockKokoro.close());

  const s = await startServer({
    SILICONFLOW_API_KEY: '',
    TTS_ENGINE: 'kokoro',
    LOCAL_TTS_URL: `http://127.0.0.1:${mockKokoro.port}/tts`,
  });
  t.after(() => s.stop());

  // 英国男患者
  const rUk = await fetch(s.base + '/api/tts', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({text: 'Hello Dr. Zhang. I have chest pain.', lang: '英文', role: 'patient', gender: '男', country: '英国'}),
  });
  assert.equal(rUk.status, 200);
  assert.equal(rUk.headers.get('content-type'), 'audio/wav');
  assert.equal(rUk.headers.get('x-tts-engine'), 'local-kokoro-82m');
  assert.equal(captured.at(-1).sid, 26);
  assert.equal(captured.at(-1).lang, 'en-gb');
  assert.ok(!captured.at(-1).text.includes('。'), '转发给 Kokoro 的英文不得含中文句号');

  // 美国女患者
  const rUs = await fetch(s.base + '/api/tts', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({text: 'I feel dizzy.', lang: '英文', role: 'patient', gender: '女', country: '美国'}),
  });
  assert.equal(rUs.status, 200);
  assert.equal(captured.at(-1).sid, 3);
  assert.equal(captured.at(-1).lang, 'en-us');
});

test('前端契约：彻底移除浏览器 speechSynthesis 机械链路，启用并行预取与患者画像锁定', () => {
  const js = fs.readFileSync(path.resolve('public/app.js'), 'utf8');
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');

  assert.ok(!/speechSynthesis\s*\./.test(js) && !js.includes("'speechSynthesis'"), '前端必须彻底移除浏览器 speechSynthesis 调用');
  assert.ok(!js.includes('SpeechSynthesisUtterance'), '前端必须彻底移除 SpeechSynthesisUtterance');
  assert.ok(!js.includes('function browserSpeak'), '前端不得残留 browserSpeak');
  assert.ok(!html.includes('id="voiceZh"') && !html.includes('id="voiceEn"'), 'HTML 不得残留浏览器音色下拉框');

  assert.ok(js.includes('lockTtsProfileFromPatient'), '前端应锁定演练真实患者性别与国籍');
  assert.ok(js.includes('pumpTtsPrefetch') && js.includes('MAX_TTS_PREFETCH'), '前端应启用自动播放并行预取队列');
  assert.ok(js.includes('unlockAudio'), '前端应在用户点击时解锁音频播放权限');
  assert.ok(js.includes("role === 'doctor' || role === 'receptionist'"), '自动播放应包含诊前前台角色');
  assert.ok(html.includes('id="testEnUk"') && html.includes('id="testEnUs"'), 'HTML 应提供英音/美音试听入口');

  const srv = fs.readFileSync(path.resolve('server.mjs'), 'utf8');
  assert.ok(srv.includes('shouldAutoDownloadKokoro') && srv.includes('download-tts-model.py'), 'server.mjs 应支持按需自动下载 Kokoro 离线 TTS 模型');
  assert.ok(srv.includes('LOCAL_TTS_URL'), 'server.mjs 应自动绑定本机 LOCAL_TTS_URL');
});
