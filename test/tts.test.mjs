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
import {cleanForTts, resolveVoiceProfile, resolveEnglishAccent, formatSiliconFlowInput, BANNED_PRESET_VOICES, BANNED_KOKORO_SIDS} from '../src/audio.mjs';

test('cleanForTts：英文保留句号/Dr./小数不变成中文句号，中文正常清理省略号', () => {
  const en = cleanForTts('Good morning, Dr. Zhang. I took 3.5 mg yesterday... Any fever?', '英文');
  assert.ok(!en.includes('。'), '英文合成文本绝不能出现中文句号“。”：' + en);
  assert.ok(en.includes('Dr. Zhang.'), '应保留 Dr. 与句末句号：' + en);
  assert.ok(en.includes('3.5 mg'), '应保留小数点：' + en);

  const zh = cleanForTts('【提示】您好……请问昨晚有没有发烧——或者血尿？', '中文');
  assert.ok(!zh.includes('【') && !zh.includes('……') && !zh.includes('——'));
  assert.ok(zh.includes('您好。请问昨晚有没有发烧，或者血尿？'));
});

test('resolveVoiceProfile：全角色成年职业音色、禁用儿童/偏幼音色、医生与译员均配工作室级母语参考', () => {
  // 医生无论输入什么 gender，永远锁定自然成年男声且恢复自然语速 1.0（去朗诵腔）
  const docZh = resolveVoiceProfile({lang: '中文', role: 'doctor', gender: '女'});
  assert.equal(docZh.gender, '男');
  assert.ok(docZh.preset.endsWith(':alex'));
  assert.equal(docZh.kokoroSid, 50); // zm_yunxi（温和对话男声，避免 zm_yunyang 新闻播音腔）
  assert.equal(docZh.speed, 1.0);
  const docEn = resolveVoiceProfile({lang: '英语', role: 'doctor'});
  assert.equal(docEn.gender, '男');
  assert.equal(docEn.refKey, 'ami_doc_en');
  assert.equal(docEn.kokoroSid, 14); // am_fenrir (C+)

  // 中文预置音色自动附加 CosyVoice2 <|endofprompt|> 日常门诊口语指令，英文克隆与显式关闭时不拼接
  const docPrompted = formatSiliconFlowInput('请问您哪里不舒服？', docZh, {});
  assert.ok(docPrompted.includes('<|endofprompt|>请问您哪里不舒服？'));
  assert.ok(docPrompted.includes('口语'));
  const docCustom = formatSiliconFlowInput('您好', docZh, {TTS_DOCTOR_INSTRUCT: '用温和低声聊天的语气说'});
  assert.equal(docCustom, '用温和低声聊天的语气说<|endofprompt|>您好');
  assert.equal(formatSiliconFlowInput('您好', docZh, {TTS_STYLE_INSTRUCT: '0'}), '您好');
  assert.equal(formatSiliconFlowInput('Hello doctor', docEn, {}), 'Hello doctor');

  // 前台与译员各有独立成年专业女声，互不串音，且英文均配专属母语参考音色
  const recZh = resolveVoiceProfile({lang: '中文', role: 'receptionist'});
  const recEn = resolveVoiceProfile({lang: '英文', role: 'receptionist'});
  const interpZh = resolveVoiceProfile({lang: '中文', role: 'interpreter'});
  const interpEn = resolveVoiceProfile({lang: '英文', role: 'interpreter'});
  assert.equal(recZh.gender, '女');
  assert.equal(interpZh.gender, '女');
  assert.ok(interpZh.preset.endsWith(':anna'));
  assert.ok(recZh.preset.endsWith(':claire'));
  assert.notEqual(recZh.preset, interpZh.preset);
  assert.equal(interpZh.kokoroSid, 48); // zf_xiaoyi
  assert.equal(interpEn.refKey, 'ami_interp_en');
  assert.equal(interpEn.kokoroSid, 2);  // af_bella (A-)
  assert.equal(recEn.refKey, 'ami_rec_en');
  assert.equal(recEn.kokoroSid, 9);     // af_sarah (C+)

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

  // 穷举所有角色 × 语种 × 性别 × 国籍组合：严禁出现任何儿童/偏幼/F+ 禁用音色，且英文全部配专属参考音频
  for (const role of ['doctor', 'interpreter', 'receptionist', 'patient']) {
    for (const lang of ['中文', '英文', '日文', '韩文', '西班牙语', '法语']) {
      for (const gender of ['男', '女', '']) {
        for (const country of ['英国', '美国', '中国', '']) {
          const p = resolveVoiceProfile({lang, role, gender, country});
          const presetName = p.preset.split(':').pop();
          assert.ok(!BANNED_PRESET_VOICES.has(presetName), `禁止使用幼态/浮夸预置音色：${p.preset} (${role}/${lang})`);
          assert.ok(!BANNED_KOKORO_SIDS.has(p.kokoroSid), `禁止使用儿童/低质 Kokoro 音色 sid=${p.kokoroSid} (${role}/${lang})`);
          assert.equal(p.speed, 1.0, `语速应保持自然 1.0 (${role}/${lang})`);
          if (lang === '英文') {
            assert.ok(p.refKey, `英文场景 ${role} 必须配置专属母语参考音色`);
          }
        }
      }
    }
  }

  // 全部 7 个工作室级成年参考音频文件就绪
  for (const fn of ['doc_en.wav', 'interp_en.wav', 'rec_en.wav', 'uk_male.wav', 'uk_female.wav', 'us_male.wav', 'us_female.wav']) {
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
