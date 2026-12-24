import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {apiFetch} from './src/api.mjs';
import {publicAssets, mimeTypes, parseRange} from './src/static.mjs';

const base = path.dirname(fileURLToPath(import.meta.url));

// 加载 .env（键只存在服务端，不随前端分发）
if (fs.existsSync(path.join(base, '.env'))) {
  for (const line of fs.readFileSync(path.join(base, '.env'), 'utf8').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i < 1) continue;
    const k = line.slice(0, i).trim();
    if (!/^[A-Z_]+$/.test(k) || process.env[k] !== undefined) continue;
    let v = line.slice(i + 1).trim();
    // 容错：剥掉手写的成对引号
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    process.env[k] = v;
  }
}

const port = Number(process.env.PORT || 8790);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('PORT 必须在 1024-65535 之间');
// 公网部署：设置 BIND=0.0.0.0，并通过 ALLOWED_HOSTS 声明允许的 Host 头（逗号分隔，如 yourdomain.com,1.2.3.4:8790）
const bindHost = process.env.BIND || '127.0.0.1';
// ALLOWED_HOSTS 三种写法：精确匹配（host[:port]）、后缀通配（以 . 开头，如 .cpolar.top）、* 全放行
// * 仅建议在"本机服务 + 内网穿透"场景使用（服务只监听 127.0.0.1，外网流量必须经过你自己的隧道客户端）
const hostEntries = (process.env.ALLOWED_HOSTS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const allowAll = hostEntries.includes('*');
const hostExact = new Set(hostEntries.filter(h => !h.startsWith('.') && h !== '*')
  .concat([`${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${port}`, `localhost:${port}`, `[::1]:${port}`]));
const hostSuffix = hostEntries.filter(h => h.startsWith('.'));
const hostAllowed = (host) => allowAll || hostExact.has(host) || hostSuffix.some(sfx => host.endsWith(sfx));
const assets = publicAssets(path.join(base, 'public'));

http.createServer(async (req, res) => {
  if (!hostAllowed(req.headers.host || '')) { res.writeHead(403); res.end('Forbidden'); return; }
  const ctrl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
  try {
    const url = new URL(req.url, 'http://' + req.headers.host);

    // API 路由
    if (url.pathname.startsWith('/api/')) {
      let bytes = 0; const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 2000000) { res.writeHead(413); res.end('{"error":"请求过大"}'); return; }
        chunks.push(chunk);
      }
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        signal: ctrl.signal,
      });
      const response = await apiFetch(request, process.env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) { if (res.destroyed) break; res.write(chunk); }
      res.end();
      return;
    }

    // 静态资源
    const filename = assets.get(url.pathname);
    if (!filename) { res.writeHead(404); res.end('Not found'); return; }
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, {Allow: 'GET, HEAD'}); res.end(); return; }
    const file = path.join(base, 'public', filename);
    const size = fs.statSync(file).size;
    const cacheable = filename.startsWith('kb-models/') || filename.startsWith('vendor/');
    const headers = {
      'Content-Type': mimeTypes[filename.split('.').at(-1)] || 'application/octet-stream',
      'Cache-Control': cacheable ? 'public, max-age=86400' : 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD' || size === 0) { res.end(); return; }
    const stream = fs.createReadStream(file);
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch (e) {
    // 客户端主动取消/切页/停播或代理断连触发的 AbortError 属正常流控，不记为服务端崩溃
    if (ctrl.signal.aborted || e?.name === 'AbortError' || res.destroyed) return;
    console.error('[server]', req.method, req.url, e);
    if (!res.headersSent) res.writeHead(500, {'Content-Type': 'application/json'});
    if (!res.writableEnded) res.end(res.headersSent ? undefined : '{"error":"请求未完成"}');
  }
}).listen(port, bindHost, () => {
  console.log('Agent Medical Interpreter Demo  http://127.0.0.1:' + port + `（监听 ${bindHost}）`);
  console.log('模型: ' + (process.env.AMI_MODEL || '未配置') + (process.env.DRY_RUN === '1' ? '（DRY_RUN 干跑模式）' : ''));
  startManagedAsr();
});

// ─── 离线 ASR 边车一键托管（npm start 自动检测/下载模型并拉起 scripts/local-asr.py）───
// 对外仅需开放主服务 PORT（默认 8790），浏览器通过 /api/copilot/asr 访问；
// 本机内部端口由 LOCAL_ASR_PORT（默认 8791）或 LOCAL_ASR_URL 控制；DRY_RUN=1 或 AUTO_START_ASR=0 时跳过。
let managedAsrProc = null;

function stopManagedAsr() {
  if (!managedAsrProc) return;
  try { managedAsrProc.kill(); } catch {}
  managedAsrProc = null;
}
process.on('exit', stopManagedAsr);
process.on('SIGINT', () => { stopManagedAsr(); process.exit(0); });
process.on('SIGTERM', () => { stopManagedAsr(); process.exit(0); });

function resolveAsrPort() {
  const rawUrl = String(process.env.LOCAL_ASR_URL || '').trim();
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (['127.0.0.1', 'localhost', '::1'].includes(u.hostname) && u.port) return Number(u.port);
    } catch { /* ignore invalid URL, handled by api.mjs */ }
  }
  const p = Number(process.env.LOCAL_ASR_PORT || 8791);
  return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 8791;
}

async function isAsrAlive(asrPort) {
  try {
    const r = await fetch(`http://127.0.0.1:${asrPort}/health`, {signal: AbortSignal.timeout(1200)});
    return r.ok;
  } catch {
    return false;
  }
}

function runPython(pyBin, scriptPath, extraEnv = {}, scriptArgs = []) {
  return new Promise(resolve => {
    const p = spawn(pyBin, [scriptPath, ...scriptArgs], {cwd: base, env: {...process.env, ...extraEnv}, stdio: 'inherit'});
    p.on('error', err => resolve({ok: false, error: err.message}));
    p.on('close', code => resolve({ok: code === 0, code}));
  });
}

const ASR_ENGINE_FILES = {
  'qwen3-asr': {
    dir: path.join(base, 'models', 'qwen3-asr-0.6b-int8'),
    files: ['conv_frontend.onnx', 'encoder.int8.onnx', 'decoder.int8.onnx', path.join('tokenizer', 'vocab.json')],
    desc: 'Qwen3-ASR-0.6B (INT8, ~941MB)',
  },
  'funasr-nano': {
    dir: path.join(base, 'models', 'funasr-nano-int8'),
    files: ['encoder_adaptor.int8.onnx', 'llm.int8.onnx', 'embedding.int8.onnx', path.join('Qwen3-0.6B', 'vocab.json')],
    desc: 'Fun-ASR-Nano (INT8, ~963MB)',
  },
  'sense-voice': {
    dir: path.join(base, 'models', 'sense-voice-int8'),
    files: ['model.int8.onnx', 'tokens.txt'],
    desc: 'SenseVoiceSmall (INT8, ~226MB)',
  },
};

function isEngineReady(eng, customDir = '') {
  const spec = ASR_ENGINE_FILES[eng];
  if (!spec) return false;
  const dir = customDir || spec.dir;
  return spec.files.every(rel => fs.existsSync(path.join(dir, rel)));
}

function resolveDesiredAsrEngine() {
  const raw = String(process.env.ASR_ENGINE || 'auto').trim().toLowerCase();
  const aliases = {'qwen3': 'qwen3-asr', 'qwen3-asr-0.6b': 'qwen3-asr', 'funasr': 'funasr-nano', 'sensevoice': 'sense-voice'};
  const eng = aliases[raw] || raw;
  const customDir = String(process.env.ASR_MODEL_DIR || '').trim();
  if (eng === 'auto') {
    for (const cand of ['qwen3-asr', 'funasr-nano', 'sense-voice']) {
      if (isEngineReady(cand, customDir)) return cand;
    }
    return 'qwen3-asr';
  }
  return ASR_ENGINE_FILES[eng] ? eng : 'qwen3-asr';
}

const KOKORO_TTS_FILES = [
  'model.int8.onnx', 'voices.bin', 'tokens.txt',
  'lexicon-us-en.txt', 'lexicon-gb-en.txt', 'lexicon-zh.txt',
  path.join('espeak-ng-data', 'phontab'),
];

function isKokoroTtsReady() {
  const dir = String(process.env.TTS_MODEL_DIR || '').trim() || path.join(base, 'models', 'kokoro-int8-multi-lang-v1_0');
  return KOKORO_TTS_FILES.every(rel => fs.existsSync(path.join(dir, rel)));
}

function shouldAutoDownloadKokoro() {
  const ttsEngine = String(process.env.TTS_ENGINE || 'auto').trim().toLowerCase();
  const hasSfKey = Boolean(String(process.env.SILICONFLOW_API_KEY || '').trim());
  return ttsEngine === 'kokoro' || !hasSfKey || process.env.AUTO_DOWNLOAD_TTS === '1';
}

async function startManagedAsr() {
  if (process.env.DRY_RUN === '1' || process.env.AUTO_START_ASR === '0') return;
  const asrPort = resolveAsrPort();
  // 若未显式配置 LOCAL_ASR_URL / LOCAL_TTS_URL，自动绑定到本机内部端口（外部仅需开放主服务 8790 端口）
  if (!process.env.LOCAL_ASR_URL) {
    process.env.LOCAL_ASR_URL = `http://127.0.0.1:${asrPort}/asr`;
  }
  if (!process.env.LOCAL_TTS_URL) {
    process.env.LOCAL_TTS_URL = `http://127.0.0.1:${asrPort}/tts`;
  }
  const pyBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');

  // 按需自动下载离线神经 TTS（Kokoro-82M INT8, ~140MB）：
  // 当显式指定 TTS_ENGINE=kokoro、未配置 SILICONFLOW_API_KEY、或设 AUTO_DOWNLOAD_TTS=1 时自动准备
  if (shouldAutoDownloadKokoro() && !isKokoroTtsReady()) {
    console.log('[tts-host] 需要本机离线神经 TTS，正在自动下载 Kokoro-82M (INT8, ~140MB，优先走 hf-mirror.com)…');
    const dlTts = await runPython(pyBin, path.join(base, 'scripts', 'download-tts-model.py'));
    if (!dlTts.ok) {
      console.error('[tts-host] 自动下载离线 TTS 模型失败（不影响主演练台运行），可稍后手动执行：npm run tts:download');
    }
  }

  if (await isAsrAlive(asrPort)) {
    console.log(`[asr-host] 检测到本机离线语音边车已在 127.0.0.1:${asrPort} 运行，直接复用。`);
    return;
  }

  const desiredEngine = resolveDesiredAsrEngine();
  const spec = ASR_ENGINE_FILES[desiredEngine];
  const customDir = String(process.env.ASR_MODEL_DIR || '').trim();
  const modelReady = isEngineReady(desiredEngine, customDir);

  if (!modelReady) {
    console.log(`[asr-host] 未检测到本地离线 ASR 模型，正在自动下载 ${spec.desc}（优先走 hf-mirror.com）…`);
    const dl = await runPython(pyBin, path.join(base, 'scripts', 'download-asr-model.py'), {}, ['--engine', desiredEngine]);
    if (!dl.ok) {
      console.error(`[asr-host] 自动下载离线 ASR 模型失败（不影响主演练台运行），可稍后手动执行：npm run asr:download`);
      return;
    }
  }

  const child = spawn(pyBin, [path.join(base, 'scripts', 'local-asr.py')], {
    cwd: base,
    env: {...process.env, LOCAL_ASR_PORT: String(asrPort), ASR_ENGINE: desiredEngine},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  managedAsrProc = child;
  child.stdout.on('data', d => process.stdout.write(d));
  child.stderr.on('data', d => process.stderr.write(d));
  child.on('error', err => {
    console.error(`[asr-host] 无法启动离线 ASR（请确认已安装 Python 与 sherpa-onnx：pip install sherpa-onnx numpy）：${err.message}`);
    managedAsrProc = null;
  });
  child.on('exit', code => {
    if (managedAsrProc === child) managedAsrProc = null;
    if (code && code !== 0) console.error(`[asr-host] 离线 ASR 进程退出（code=${code}），不影响主演练台服务。`);
  });
}
