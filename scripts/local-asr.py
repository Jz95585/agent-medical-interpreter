#!/usr/bin/env python3
"""
本机离线语音识别边车服务（Local Offline ASR Sidecar）
- 仅监听 127.0.0.1（默认端口 8791），音频 0 字节离开本机，满足医疗现场伦理合规；
- 基于 sherpa-onnx + SenseVoiceSmall (INT8)，普通电脑 CPU 即可实时转写中/英/日/韩/粤语；
- 直接接收 16kHz 单声道 16-bit WAV（由前端 Web Audio API 录制），零 ffmpeg 依赖；
- 提供 GET /health 与 POST /asr 接口。
"""
import io
import json
import os
import re
import sys
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import sherpa_onnx

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_DIR = os.environ.get("ASR_MODEL_DIR") or os.path.join(ROOT, "models", "sense-voice-int8")
PORT = int(os.environ.get("LOCAL_ASR_PORT") or 8791)
NUM_THREADS = int(os.environ.get("ASR_THREADS") or max(2, min(4, os.cpu_count() or 2)))

def load_recognizer():
    model_path = os.path.join(MODEL_DIR, "model.int8.onnx")
    tokens_path = os.path.join(MODEL_DIR, "tokens.txt")
    if not os.path.exists(model_path) or not os.path.exists(tokens_path):
        print(f"[error] 未找到离线 ASR 模型文件：{model_path}", file=sys.stderr)
        print("请先运行：python scripts/download-asr-model.py", file=sys.stderr)
        sys.exit(1)
    print(f"[asr] 正在加载离线 SenseVoice 模型（threads={NUM_THREADS}）：{MODEL_DIR}", flush=True)
    rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=model_path,
        tokens=tokens_path,
        num_threads=NUM_THREADS,
        use_itn=True,
        debug=False,
    )
    print("[asr] 模型加载完成，就绪。", flush=True)
    return rec

def decode_wav_bytes(data: bytes):
    """解码标准 WAV（支持 16-bit PCM，自动转单声道 float32）"""
    with wave.open(io.BytesIO(data), "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if sw != 2:
        raise ValueError(f"仅支持 16-bit PCM WAV（收到 sampwidth={sw}）")
    samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        samples = samples.reshape(-1, nch).mean(axis=1)
    return samples, sr

# SenseVoice 输出可能带情感/语种元标签（如 <|zh|><|NEUTRAL|><|Speech|>），清洗为纯文本
TAG_RE = re.compile(r"<\|[^|]+\|>")

def clean_text(raw: str) -> str:
    return TAG_RE.sub("", raw or "").strip()

RECOGNIZER = None

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write(f"[local-asr] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            return self._send_json({"ok": True, "engine": "sherpa-onnx-sense-voice-int8", "modelDir": MODEL_DIR})
        return self._send_json({"error": "Not found"}, 404)

    def do_POST(self):
        if self.path.split("?")[0] != "/asr":
            return self._send_json({"error": "Not found"}, 404)
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 44 or length > 10 * 1024 * 1024:
            return self._send_json({"error": "音频数据为空或超过 10MB 上限"}, 400)
        raw = self.rfile.read(length)
        try:
            samples, sr = decode_wav_bytes(raw)
            if len(samples) < sr * 0.15:
                return self._send_json({"text": "", "duration": round(len(samples) / sr, 2)})
            stream = RECOGNIZER.create_stream()
            stream.accept_waveform(sr, samples)
            RECOGNIZER.decode_stream(stream)
            text = clean_text(stream.result.text)
            return self._send_json({
                "text": text,
                "duration": round(len(samples) / sr, 2),
                "engine": "sherpa-onnx-sense-voice-int8",
            })
        except Exception as e:
            return self._send_json({"error": f"本地语音识别失败：{e}"}, 500)

def main():
    global RECOGNIZER
    RECOGNIZER = load_recognizer()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[asr] 本机离线语音服务已启动：http://127.0.0.1:{PORT}/asr （仅限本机访问）", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()

if __name__ == "__main__":
    main()
