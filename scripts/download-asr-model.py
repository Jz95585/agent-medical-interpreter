#!/usr/bin/env python3
"""
下载开源离线多语种语音识别模型 SenseVoiceSmall (INT8 量化版, ~230MB)
来源：HuggingFace csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09
支持自动切换 hf-mirror.com 与 huggingface.co，支持断点跳过，零第三方下载库依赖。
"""
import os
import sys
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_DIR = os.path.join(ROOT, "models", "sense-voice-int8")
REPO = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09"
FILES = ["tokens.txt", "model.int8.onnx"]
BASES = [
    f"https://huggingface.co/{REPO}/resolve/main",
    f"https://hf-mirror.com/{REPO}/resolve/main",
]

def download_file(fname):
    dest = os.path.join(MODEL_DIR, fname)
    if os.path.exists(dest) and os.path.getsize(dest) > 1024:
        print(f"[skip] {fname} 已存在 ({os.path.getsize(dest) / 1024 / 1024:.1f} MB)")
        return True

    os.makedirs(MODEL_DIR, exist_ok=True)
    tmp = dest + ".part"
    for base in BASES:
        url = f"{base}/{fname}"
        print(f"[download] {url} -> {dest}")
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "ami-local-asr/1.0"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                total = int(resp.headers.get("Content-Length") or 0)
                got = 0
                last_pct = -1
                with open(tmp, "wb") as f:
                    while True:
                        chunk = resp.read(1024 * 256)
                        if not chunk:
                            break
                        f.write(chunk)
                        got += len(chunk)
                        if total > 0:
                            pct = int(got * 100 / total)
                            if pct >= last_pct + 10 or pct == 100:
                                print(f"  {fname}: {pct}% ({got / 1024 / 1024:.1f} / {total / 1024 / 1024:.1f} MB)", flush=True)
                                last_pct = pct
            os.replace(tmp, dest)
            print(f"[done] {fname} ({os.path.getsize(dest) / 1024 / 1024:.1f} MB)")
            return True
        except Exception as e:
            print(f"[warn] 从 {base} 下载 {fname} 失败: {e}", file=sys.stderr)
            if os.path.exists(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass
    return False

def main():
    ok = True
    for fname in FILES:
        if not download_file(fname):
            ok = False
    if not ok:
        print("[error] 模型下载失败，请检查网络或手动将 model.int8.onnx 与 tokens.txt 放入:", MODEL_DIR, file=sys.stderr)
        sys.exit(1)
    print(f"[ready] 离线 ASR 模型就绪：{MODEL_DIR}")

if __name__ == "__main__":
    main()
