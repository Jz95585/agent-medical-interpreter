// 语音服务：全神经拟真 TTS（硅基流动 CosyVoice2 流式 + Kokoro 英/美参考音色锁口音 + 本机 Kokoro-82M 离线兜底）与 ASR 转发
// - 严格按 (role, lang, gender, country) 锁定音色与英/美口音，彻底杜绝音色跳变与口音漂移
// - 全程使用 stream: true 流式返回，首包延迟从 ~2.2s 降至 ~0.3s
// - 不再回退浏览器 speechSynthesis 机械引擎
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {err} from './llm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VOICE_REF_DIR = path.resolve(__dirname, '../data/voice-refs');
const BASE = 'https://api.siliconflow.cn/v1';

// 支持全部演练语种（CosyVoice2 实测原生支持中/英/日/韩/西/法）
const SUPPORTED_LANGS = new Set(['中文', '英文', '日文', '韩文', '西班牙语', '法语']);

// 明确禁用的儿童/幼态/浮夸/低质量音色（严格符合成年医护职业身份）
// - CosyVoice2 禁用：diana（欢快高音偏幼女声）、david（欢快少年感男声）、bella（戏剧化亢奋女声）
// - Kokoro-82M 禁用：51(zm_yunxia 男童音色)、45(zf_xiaobei 少女高音)、46(zf_xiaoni 偏年轻高音)、
//                   11(am_adam 官方 F+ 低质量男声)、18(am_puck 搞怪少年)、19(am_santa 戏剧角色)
export const BANNED_PRESET_VOICES = new Set(['diana', 'david', 'bella']);
export const BANNED_KOKORO_SIDS = new Set([51, 45, 46, 11, 18, 19]);

// 角色固定预置音色（中文及其他非英语语种；全部为沉稳自然的成年人声线，彻底禁用幼态/儿童音色）
// 注：charles 偏广告/朗诵腔，中文医生改用平实自然的 alex + CosyVoice2 口语指令消除播音腔
const PRESET_VOICES = {
  doctor: 'FunAudioLLM/CosyVoice2-0.5B:alex',          // 平实温和成年男声（配合门诊口语指令消除朗诵腔）
  receptionist: 'FunAudioLLM/CosyVoice2-0.5B:claire',  // 温和礼貌成年女声（替换原偏幼高音 diana）
  interpreter: 'FunAudioLLM/CosyVoice2-0.5B:anna',     // 沉稳干练成年职业女声（替换原软糯 claire）
  patient_m: 'FunAudioLLM/CosyVoice2-0.5B:benjamin',   // 低沉自然成年男声（与医生 alex 清晰区分）
  patient_f: 'FunAudioLLM/CosyVoice2-0.5B:claire',     // 自然温和成年女声（与译员 anna 清晰区分）
};

// CosyVoice2 原生风格控制指令（官方 <|endofprompt|> 协议，用于打破中文预置音色默认的“字正腔圆朗诵腔”）
const DEFAULT_ZH_INSTRUCT = {
  doctor: '用医院门诊医生和患者面对面轻松聊天、温和自然的日常口语说',
  interpreter: '用专业平和、自然流畅的日常口语交谈语气说',
  receptionist: '用亲切礼貌、轻松自然的日常接待口语说',
  patient: '用普通人日常聊天的自然口语说',
};

// 英音/美音成年母语工作室参考样本元数据（由 Kokoro-82M 高评级成年声线生成的 16kHz 样本）
// 医生、译员、前台与患者在英文场景下全部走专属母语参考克隆，彻底拉齐听感自然度
const VOICE_REFS = {
  ami_doc_en: {
    file: 'doc_en.wav',
    text: 'Good morning. I am your attending physician today. Please tell me when these symptoms started and how they feel.',
    kokoroSid: 14, // am_fenrir (Grade C+, 成熟沉稳医师男声，替代 F+ 的 am_adam)
    kokoroLang: 'en-us',
    fallbackPreset: PRESET_VOICES.doctor,
  },
  ami_interp_en: {
    file: 'interp_en.wav',
    text: 'Hello, I will be your medical interpreter today. Everything we discuss will remain strictly confidential, and I will interpret accurately.',
    kokoroSid: 2, // af_bella (Grade A-, 专业清晰成年职业女声)
    kokoroLang: 'en-us',
    fallbackPreset: PRESET_VOICES.interpreter,
  },
  ami_rec_en: {
    file: 'rec_en.wav',
    text: 'Good morning, welcome to the outpatient clinic. Please take a seat, and the doctor will see you shortly.',
    kokoroSid: 9, // af_sarah (Grade C+, 礼貌亲切成年女声)
    kokoroLang: 'en-us',
    fallbackPreset: PRESET_VOICES.receptionist,
  },
  ami_uk_male: {
    file: 'uk_male.wav',
    text: 'Good morning, doctor. I have been rather worried about this persistent ache in my chest since Tuesday.',
    kokoroSid: 26, // bm_george
    kokoroLang: 'en-gb',
    fallbackPreset: PRESET_VOICES.patient_m,
  },
  ami_uk_female: {
    file: 'uk_female.wav',
    text: 'Good morning, doctor. I have been rather worried about this persistent ache in my chest since Tuesday.',
    kokoroSid: 21, // bf_emma
    kokoroLang: 'en-gb',
    fallbackPreset: PRESET_VOICES.patient_f,
  },
  ami_us_male: {
    file: 'us_male.wav',
    text: 'Good morning, doctor. I have been feeling pretty worried about this dull ache in my lower back since yesterday.',
    kokoroSid: 16, // am_michael
    kokoroLang: 'en-us',
    fallbackPreset: PRESET_VOICES.patient_m,
  },
  ami_us_female: {
    file: 'us_female.wav',
    text: 'Good morning, doctor. I have been feeling pretty worried about this dull ache in my lower back since yesterday.',
    kokoroSid: 3, // af_heart (Grade A 旗舰成年女声)
    kokoroLang: 'en-us',
    fallbackPreset: PRESET_VOICES.patient_f,
  },
};

const UK_ACCENT_COUNTRIES = new Set(['英国', 'UK', 'United Kingdom', '英格兰', '苏格兰', '澳大利亚', '澳洲', '新西兰', '爱尔兰']);

// 按 API Key 缓存持久音色 URI（customName -> speech:...）避免重复上传
const sfUriCache = new Map();
const sfUriInflight = new Map();
const refDataUriCache = new Map();

function requireKey(env) {
  if (!env.SILICONFLOW_API_KEY) throw err('语音服务未配置：请在 .env 中填写 SILICONFLOW_API_KEY（硅基流动）。', 503);
  return env.SILICONFLOW_API_KEY;
}

export function normalizeTtsLang(lang) {
  const s = String(lang || '').trim();
  if (s === '英语' || /^en/i.test(s)) return '英文';
  if (s === '汉语' || s === '普通话' || /^zh/i.test(s)) return '中文';
  if (s === '日语' || /^ja/i.test(s)) return '日文';
  if (s === '韩语' || /^ko/i.test(s)) return '韩文';
  if (s === '西班牙文' || /^es/i.test(s)) return '西班牙语';
  if (s === '法文' || /^fr/i.test(s)) return '法语';
  return s || '中文';
}

export function normalizeGender(gender) {
  const s = String(gender || '').trim().toLowerCase();
  if (s === '男' || s === 'male' || s === 'm') return '男';
  if (s === '女' || s === 'female' || s === 'f') return '女';
  return '';
}

export function resolveEnglishAccent(country) {
  const c = String(country || '').trim();
  if (!c) return 'us';
  for (const k of UK_ACCENT_COUNTRIES) {
    if (c.toLowerCase() === k.toLowerCase() || c.includes(k)) return 'uk';
  }
  return 'us';
}

// 确定性成年职业音色与口音路由表：同一会话中每个角色音色与口音 100% 锁定，禁用一切儿童/偏幼音色
export function resolveVoiceProfile({lang, role, gender, country} = {}) {
  const normLang = normalizeTtsLang(lang);
  const normRole = ['doctor', 'receptionist', 'interpreter', 'patient'].includes(role) ? role : 'interpreter';
  const normGender = normalizeGender(gender);
  const isEn = normLang === '英文';
  const accent = isEn ? resolveEnglishAccent(country) : '';

  if (normRole === 'doctor') {
    return {
      lang: normLang,
      role: normRole,
      gender: '男',
      accent: isEn ? 'us' : '',
      preset: PRESET_VOICES.doctor,
      refKey: isEn ? 'ami_doc_en' : '',
      kokoroSid: isEn ? 14 : 50, // am_fenrir (C+) / zm_yunxi (温和自然日常对话男声，避免 zm_yunyang 新闻播音腔)
      kokoroLang: isEn ? 'en-us' : 'zh',
      speed: 1.0,
    };
  }
  if (normRole === 'receptionist') {
    return {
      lang: normLang,
      role: normRole,
      gender: '女',
      accent: isEn ? 'us' : '',
      preset: PRESET_VOICES.receptionist,
      refKey: isEn ? 'ami_rec_en' : '',
      kokoroSid: isEn ? 9 : 47, // af_sarah (C+) / zf_xiaoxiao (温和成年女声，禁用偏幼 zf_xiaoni)
      kokoroLang: isEn ? 'en-us' : 'zh',
      speed: 1.0,
    };
  }
  if (normRole === 'interpreter') {
    return {
      lang: normLang,
      role: normRole,
      gender: '女',
      accent: isEn ? 'us' : '',
      preset: PRESET_VOICES.interpreter,
      refKey: isEn ? 'ami_interp_en' : '',
      kokoroSid: isEn ? 2 : 48, // af_bella (A-) / zf_xiaoyi (专业知性成年女声)
      kokoroLang: isEn ? 'en-us' : 'zh',
      speed: 1.0,
    };
  }

  // patient：严格按真实性别与国籍（英音/美音）锁定成熟自然成年人声线
  const isMale = normGender === '男';
  if (isEn) {
    const refKey = accent === 'uk'
      ? (isMale ? 'ami_uk_male' : 'ami_uk_female')
      : (isMale ? 'ami_us_male' : 'ami_us_female');
    const ref = VOICE_REFS[refKey];
    return {
      lang: normLang,
      role: normRole,
      gender: isMale ? '男' : '女',
      accent,
      preset: isMale ? PRESET_VOICES.patient_m : PRESET_VOICES.patient_f,
      refKey,
      kokoroSid: ref.kokoroSid,
      kokoroLang: ref.kokoroLang,
      speed: 1.0,
    };
  }

  return {
    lang: normLang,
    role: normRole,
    gender: isMale ? '男' : '女',
    accent: '',
    preset: isMale ? PRESET_VOICES.patient_m : PRESET_VOICES.patient_f,
    refKey: '',
    kokoroSid: isMale ? 52 : 47, // zm_yunyang / zf_xiaoxiao（与医生 zm_yunxi 区分，且禁用偏幼 zf_xiaobei 与男童 zm_yunxia）
    kokoroLang: 'zh',
    speed: 1.0,
  };
}

// 合成前文本规范化（按语种区分！绝不再把英文句号/Dr./小数替换成中文句号“。”）
export function cleanForTts(t, lang = '中文') {
  const normLang = normalizeTtsLang(lang);
  const isCjk = ['中文', '日文', '韩文'].includes(normLang);
  let s = String(t || '')
    .replace(/[[\]【】{}<>"'`*#~|｜\\]/g, '')
    .replace(/\r?\n+/g, isCjk ? '。' : ' ');

  if (isCjk) {
    s = s
      .replace(/…+|\.{2,}/g, '。')
      .replace(/[—–]+/g, '，')
      .replace(/([。！？；])\s*[，,、]+/g, '$1')
      .replace(/。{2,}/g, '。');
  } else {
    // 保留英文/西语/法语单句号（如 Dr. Zhang、3.5 mg、句尾 .），仅清理省略号与长破折号
    s = s
      .replace(/…+|\.{3,}/g, ', ')
      .replace(/[—–]+/g, ', ')
      .replace(/\s+([,.;!?])/g, '$1');
  }
  return s.replace(/\s{2,}/g, ' ').trim();
}

function getLocalRefWav(refKey) {
  const spec = VOICE_REFS[refKey];
  if (!spec) return null;
  const fp = path.join(VOICE_REF_DIR, spec.file);
  if (!fs.existsSync(fp)) return null;
  return {path: fp, text: spec.text, file: spec.file};
}

function getRefDataUri(refKey) {
  if (refDataUriCache.has(refKey)) return refDataUriCache.get(refKey);
  const info = getLocalRefWav(refKey);
  if (!info) return '';
  const uri = 'data:audio/wav;base64,' + fs.readFileSync(info.path).toString('base64');
  refDataUriCache.set(refKey, uri);
  return uri;
}

// 懒加载并缓存硅基流动持久音色 URI（同一账号只上传一次，重启后自动复用 /v1/audio/voice/list）
async function ensureSiliconFlowVoiceUri(key, refKey, signal) {
  const info = getLocalRefWav(refKey);
  if (!info) return '';
  const cacheKey = `${key.slice(-8)}:${refKey}`;
  if (sfUriCache.has(cacheKey)) return sfUriCache.get(cacheKey);
  if (sfUriInflight.has(cacheKey)) return sfUriInflight.get(cacheKey);

  const task = (async () => {
    try {
      // 1. 先查账号已有音色列表，命中则直接复用
      const rList = await fetch(BASE + '/audio/voice/list', {
        headers: {Authorization: 'Bearer ' + key},
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
      });
      if (rList.ok) {
        const d = await rList.json().catch(() => ({}));
        const list = Array.isArray(d.result) ? d.result : [];
        for (const item of list) {
          const cname = item.customName || '';
          if (cname && item.uri) sfUriCache.set(`${key.slice(-8)}:${cname}`, item.uri);
        }
        if (sfUriCache.has(cacheKey)) return sfUriCache.get(cacheKey);
      }
      // 2. 未上传过则上传一次
      const fd = new FormData();
      fd.append('model', 'FunAudioLLM/CosyVoice2-0.5B');
      fd.append('customName', refKey);
      fd.append('text', info.text);
      fd.append('file', new Blob([fs.readFileSync(info.path)], {type: 'audio/wav'}), info.file);
      const rUp = await fetch(BASE + '/uploads/audio/voice', {
        method: 'POST',
        headers: {Authorization: 'Bearer ' + key},
        body: fd,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      });
      if (rUp.ok) {
        const up = await rUp.json().catch(() => ({}));
        if (up.uri) {
          sfUriCache.set(cacheKey, up.uri);
          return up.uri;
        }
      }
    } catch { /* 上传失败时由调用方回退到 inline references */ }
    return '';
  })();

  sfUriInflight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    sfUriInflight.delete(cacheKey);
  }
}

function resolveLocalTtsUrl(env) {
  const explicit = String(env.LOCAL_TTS_URL || '').trim();
  if (explicit) return explicit;
  const asrUrl = String(env.LOCAL_ASR_URL || '').trim();
  if (asrUrl) {
    try {
      const u = new URL(asrUrl);
      if (['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
        return `${u.protocol}//${u.host}/tts`;
      }
    } catch { /* ignore */ }
  }
  return '';
}

async function callLocalKokoroTts(env, cleanedText, profile, signal) {
  const url = resolveLocalTtsUrl(env);
  if (!url) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) return null;

  const r = await fetch(url, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      text: cleanedText,
      sid: profile.kokoroSid,
      lang: profile.kokoroLang,
      speed: profile.speed,
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  });
  if (!r.ok || !r.body) return null;
  return {
    body: r.body,
    contentType: r.headers.get('content-type') || 'audio/wav',
    engine: 'local-kokoro-82m',
    voice: `kokoro:${profile.kokoroLang}:sid${profile.kokoroSid}`,
    profile,
  };
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const e = new Error('Aborted');
      e.name = 'AbortError';
      reject(e);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

// 组装硅基流动 CosyVoice2 输入文本：中文预置音色自动附加官方 <|endofprompt|> 日常口语风格指令，消除朗诵腔
export function formatSiliconFlowInput(cleanedText, profile, env = {}, {usingCustomRef = false} = {}) {
  const body = String(cleanedText || '').slice(0, 1900);
  if (!body) return '';
  if (String(env.TTS_STYLE_INSTRUCT || '1').trim() === '0') return body;
  if (profile?.lang !== '中文') return body;
  const explicitDoctorInstruct = profile.role === 'doctor' ? String(env.TTS_DOCTOR_INSTRUCT || '').trim() : '';
  if (usingCustomRef && !explicitDoctorInstruct) return body;
  const instruct = explicitDoctorInstruct || DEFAULT_ZH_INSTRUCT[profile.role] || '';
  if (!instruct) return body;
  return `${instruct}<|endofprompt|>${body}`;
}

async function callSiliconFlowTtsStream(key, cleanedText, profile, signal, env = {}) {
  let voice = profile.preset;
  let references = null;
  let usingCustomRef = false;

  // 允许通过 .env 的 TTS_DOCTOR_VOICE 指定硅基流动自定义克隆音色 URI（speech:...）或预置名，灵活定制医生声线
  const customDoctorVoice = profile.role === 'doctor' && !profile.refKey
    ? String(env.TTS_DOCTOR_VOICE || '').trim()
    : '';
  if (customDoctorVoice) {
    voice = customDoctorVoice.includes(':') ? customDoctorVoice : `FunAudioLLM/CosyVoice2-0.5B:${customDoctorVoice}`;
    usingCustomRef = customDoctorVoice.startsWith('speech:');
  }

  if (profile.refKey) {
    const uri = await ensureSiliconFlowVoiceUri(key, profile.refKey, signal);
    if (uri) {
      voice = uri;
      usingCustomRef = true;
    } else {
      const dataUri = getRefDataUri(profile.refKey);
      const spec = VOICE_REFS[profile.refKey];
      if (dataUri && spec) {
        voice = '';
        references = [{audio: dataUri, text: spec.text}];
        usingCustomRef = true;
      }
    }
  }

  const payload = {
    model: 'FunAudioLLM/CosyVoice2-0.5B',
    input: formatSiliconFlowInput(cleanedText, profile, env, {usingCustomRef}),
    voice,
    response_format: 'mp3',
    stream: true,
    speed: profile.speed,
  };
  if (references) payload.references = references;

  let lastErr = null;
  const retryDelays = [500, 1400]; // 429/5xx 渐进退避，避免短时间二次撞限流
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(BASE + '/audio/speech', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
        body: JSON.stringify(payload),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000),
      });
      if (r.ok && r.body) {
        return {
          body: r.body,
          contentType: 'audio/mpeg',
          engine: profile.refKey ? `siliconflow-cosyvoice2:${profile.refKey}` : 'siliconflow-cosyvoice2',
          voice: profile.refKey || voice,
          profile,
        };
      }
      const errTxt = await r.text().catch(() => '');
      lastErr = err('语音合成失败（' + r.status + '）' + (errTxt ? '：' + errTxt.slice(0, 200) : ''), r.status === 429 ? 429 : 502);
      // 429 或 5xx 瞬时抖动时自动用完全相同的音色退避重试，杜绝音色跳变与漏播
      if (attempt < retryDelays.length && (r.status === 429 || r.status >= 500)) {
        const retryAfter = Number(r.headers.get('retry-after'));
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(4000, Math.max(500, retryAfter * 1000))
          : retryDelays[attempt];
        await sleepWithSignal(delayMs, signal);
        continue;
      }
      throw lastErr;
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      lastErr = e.status ? e : err('语音合成服务暂时未响应，请稍后重试。', 502);
      if (attempt < retryDelays.length) {
        await sleepWithSignal(retryDelays[attempt], signal);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || err('语音合成失败。', 502);
}

// 流式 TTS 主入口：优先硅基流动 CosyVoice2 流式（带英/美参考音色锁口音）；异常或显式指定 TTS_ENGINE=kokoro 时无缝切本机 Kokoro-82M
async function ttsStream(env, {text, lang, role, gender, country} = {}, signal = null) {
  const profile = resolveVoiceProfile({lang, role, gender, country});
  if (!SUPPORTED_LANGS.has(profile.lang)) {
    throw err(`暂不支持${lang || '该语言'}的神经语音合成。`, 400);
  }
  const cleaned = cleanForTts(text, profile.lang);
  if (!cleaned) throw err('朗读内容为空。', 400);

  const enginePref = String(env.TTS_ENGINE || 'auto').trim().toLowerCase();
  if (enginePref === 'kokoro') {
    const local = await callLocalKokoroTts(env, cleaned, profile, signal);
    if (local) return local;
    throw err('本机 Kokoro 离线语音合成未就绪（请先运行 python scripts/download-tts-model.py 并启动边车服务）。', 503);
  }

  const key = String(env.SILICONFLOW_API_KEY || '').trim();
  if (key) {
    try {
      return await callSiliconFlowTtsStream(key, cleaned, profile, signal, env);
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      // 云端不可用时，尝试本机同性别同口音 Kokoro-82M 神经语音接管（绝不回退浏览器机械合成）
      if (['中文', '英文'].includes(profile.lang)) {
        const local = await callLocalKokoroTts(env, cleaned, profile, signal).catch(() => null);
        if (local) return local;
      }
      throw e;
    }
  }

  // 未配置硅基流动 Key 时尝试本机 Kokoro 离线神经语音
  if (['中文', '英文'].includes(profile.lang)) {
    const local = await callLocalKokoroTts(env, cleaned, profile, signal).catch(() => null);
    if (local) return local;
  }
  throw err('语音服务未配置：请在 .env 中填写 SILICONFLOW_API_KEY（硅基流动），或启动本机 Kokoro 离线语音服务。', 503);
}

// 兼容旧调用：返回完整 Buffer
async function tts(env, opts, signal = null) {
  const res = await ttsStream(env, opts, signal);
  const chunks = [];
  for await (const c of res.body) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

// 语音转文字：formData 中的 file 转发 SenseVoice
async function asr(env, formData) {
  const key = requireKey(env);
  const file = formData.get('file');
  if (!file || typeof file === 'string') throw err('缺少录音文件。');
  const fd = new FormData();
  fd.append('file', file, file.name || 'audio.webm');
  fd.append('model', 'FunAudioLLM/SenseVoiceSmall');
  let r;
  try {
    r = await fetch(BASE + '/audio/transcriptions', {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + key},
      body: fd,
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw err('语音识别服务暂时未响应，请稍后重试。', 502);
  }
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw err('语音识别失败（' + r.status + '）' + (t ? '：' + t.slice(0, 200) : ''), 502);
  }
  const data = await r.json();
  // SenseVoice 会输出情感符号（如 😊），剥离后返回纯文本
  return String(data.text || '').replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim();
}

export {tts, ttsStream, asr};
