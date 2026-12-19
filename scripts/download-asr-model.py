#!/usr/bin/env python3
"""
下载开源离线多语种语音识别模型（零第三方下载库依赖，自动切换 huggingface.co / hf-mirror.com，支持断点跳过）

支持的引擎（通过 --engine 或环境变量 ASR_ENGINE 指定）：
  - qwen3-asr   : Qwen3-ASR-0.6B (INT8, ~941MB) —— 52 语种 + 强中英混说 + 原生大小写/标点 + 原生热词偏置（推荐）
  - funasr-nano : Fun-ASR-Nano (INT8, ~963MB)  —— 31 语种/方言 + 原生按句动态热词偏置（纯 CPU 备选）
  - sense-voice : SenseVoiceSmall (INT8, ~226MB) —— 极致轻量/低内存兜底（约 500MB RAM）
"""
import argparse
import os
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

ENGINES = {
    "qwen3-asr": {
        "dir": os.path.join(ROOT, "models", "qwen3-asr-0.6b-int8"),
        "repo": "csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
        "files": [
            "tokenizer/tokenizer_config.json",
            "tokenizer/vocab.json",
            "tokenizer/merges.txt",
            "conv_frontend.onnx",
            "encoder.int8.onnx",
            "decoder.int8.onnx",
        ],
        "desc": "Qwen3-ASR-0.6B (INT8, ~941MB)",
    },
    "funasr-nano": {
        "dir": os.path.join(ROOT, "models", "funasr-nano-int8"),
        "repo": "csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
        "files": [
            "Qwen3-0.6B/vocab.json",
            "Qwen3-0.6B/merges.txt",
            "Qwen3-0.6B/tokenizer.json",
            "embedding.int8.onnx",
            "encoder_adaptor.int8.onnx",
            "llm.int8.onnx",
        ],
        "desc": "Fun-ASR-Nano (INT8, ~963MB)",
    },
    "sense-voice": {
        "dir": os.path.join(ROOT, "models", "sense-voice-int8"),
        "repo": "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
        "files": [
            "tokens.txt",
            "model.int8.onnx",
        ],
        "desc": "SenseVoiceSmall (INT8, ~226MB)",
    },
}


def resolve_engine(cli_engine: str = "") -> str:
    raw = (cli_engine or os.environ.get("ASR_ENGINE") or "qwen3-asr").strip().lower()
    aliases = {
        "qwen3": "qwen3-asr",
        "qwen3-asr-0.6b": "qwen3-asr",
        "funasr": "funasr-nano",
        "sensevoice": "sense-voice",
    }
    eng = aliases.get(raw, raw)
    if eng not in ENGINES:
        print(f"[error] 不支持的 ASR 引擎：{raw}（可选：{', '.join(ENGINES.keys())}）", file=sys.stderr)
        sys.exit(1)
    return eng


def download_file(model_dir: str, repo: str, fname: str) -> bool:
    dest = os.path.join(model_dir, *fname.split("/"))
    min_bytes = 64 if fname.endswith(".json") else 1024
    if os.path.exists(dest) and os.path.getsize(dest) >= min_bytes:
        print(f"[skip] {fname} 已存在 ({os.path.getsize(dest) / 1024 / 1024:.2f} MB)")
        return True

    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    bases = [
        f"https://hf-mirror.com/{repo}/resolve/main",
        f"https://huggingface.co/{repo}/resolve/main",
    ]
    if os.environ.get("HF_ENDPOINT"):
        ep = os.environ["HF_ENDPOINT"].rstrip("/")
        bases.insert(0, f"{ep}/{repo}/resolve/main")

    for base in bases:
        url = f"{base}/{fname}"
        print(f"[download] {url} -> {dest}", flush=True)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "ami-local-asr/1.0"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                total = int(resp.headers.get("Content-Length") or 0)
                got = 0
                last_pct = -1
                with open(tmp, "wb") as f:
                    while True:
                        chunk = resp.read(1024 * 512)
                        if not chunk:
                            break
                        f.write(chunk)
                        got += len(chunk)
                        if total > 0:
                            pct = int(got * 100 / total)
                            if pct >= last_pct + 10 or pct == 100:
                                print(f"  {fname}: {pct}% ({got / 1024 / 1024:.1f} / {total / 1024 / 1024:.1f} MB)", flush=True)
                                last_pct = pct
            for attempt in range(4):
                try:
                    os.replace(tmp, dest)
                    break
                except PermissionError:
                    if attempt == 3:
                        raise
                    time.sleep(0.4)
            print(f"[done] {fname} ({os.path.getsize(dest) / 1024 / 1024:.2f} MB)", flush=True)
            return True
        except Exception as e:
            print(f"[warn] 从 {base} 下载 {fname} 失败: {e}", file=sys.stderr, flush=True)
            if os.path.exists(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass
    return False


def main():
    parser = argparse.ArgumentParser(description="下载离线 ASR 模型")
    parser.add_argument("--engine", default="", help="qwen3-asr | funasr-nano | sense-voice")
    args = parser.parse_args()

    eng = resolve_engine(args.engine)
    spec = ENGINES[eng]
    model_dir = os.environ.get("ASR_MODEL_DIR") or spec["dir"]
    print(f"[info] 准备下载离线 ASR 引擎：{eng} —— {spec['desc']}", flush=True)
    ok = True
    for fname in spec["files"]:
        if not download_file(model_dir, spec["repo"], fname):
            ok = False
    if not ok:
        print(f"[error] {eng} 模型下载失败，请检查网络或配置 HF_ENDPOINT 后重试。目标目录：{model_dir}", file=sys.stderr)
        sys.exit(1)
    print(f"[ready] 离线 ASR 模型（{eng}）就绪：{model_dir}", flush=True)


if __name__ == "__main__":
    main()
