#!/usr/bin/env python3
"""
下载开源多语种离线神经语音合成模型 Kokoro-82M (INT8 量化版, ~150MB)
来源：HuggingFace csukuangfj/kokoro-int8-multi-lang-v1_0（优先走 hf-mirror.com 国内镜像）
支持：英式英语 (bf_*/bm_*)、美式英语 (af_*/am_*)、中文 (zf_*/zm_*)、日语、西班牙语、法语，共 53–54 个固定说话人。
纯 CPU 推理 RTF < 0.1，零第三方下载库依赖，支持并发下载与断点跳过。
"""
import concurrent.futures
import json
import os
import sys
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_DIR = os.environ.get("TTS_MODEL_DIR") or os.path.join(ROOT, "models", "kokoro-int8-multi-lang-v1_0")
REPO = "csukuangfj/kokoro-int8-multi-lang-v1_0"
REQUIRED_FILES = ["model.int8.onnx", "voices.bin", "tokens.txt", "lexicon-us-en.txt", "lexicon-gb-en.txt", "lexicon-zh.txt"]


def is_ready(model_dir: str) -> bool:
    return (
        all(os.path.exists(os.path.join(model_dir, f)) for f in REQUIRED_FILES)
        and os.path.isdir(os.path.join(model_dir, "espeak-ng-data"))
        and os.path.exists(os.path.join(model_dir, "espeak-ng-data", "phontab"))
    )


def get_bases() -> list[str]:
    bases = ["https://hf-mirror.com", "https://huggingface.co"]
    if os.environ.get("HF_ENDPOINT"):
        ep = os.environ["HF_ENDPOINT"].rstrip("/")
        bases.insert(0, ep)
    return bases


def fetch_file_list() -> list[str]:
    last_err = None
    for base in get_bases():
        url = f"{base}/api/models/{REPO}"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "ami-local-tts/1.0"})
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            files = [
                s["rfilename"]
                for s in data.get("siblings") or []
                if s.get("rfilename") and not s["rfilename"].startswith(".")
            ]
            if files:
                return files
        except Exception as e:
            last_err = e
            print(f"[warn] 从 {base} 获取模型文件清单失败: {e}", file=sys.stderr, flush=True)
    raise RuntimeError(f"无法获取 Kokoro 模型文件清单：{last_err}")


def download_one(fname: str, verbose: bool = False) -> bool:
    dest = os.path.join(MODEL_DIR, *fname.split("/"))
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        if verbose:
            print(f"[skip] {fname} 已存在 ({os.path.getsize(dest) / 1024 / 1024:.2f} MB)", flush=True)
        return True

    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    encoded_fname = urllib.parse.quote(fname, safe="/")
    for base in get_bases():
        url = f"{base}/{REPO}/resolve/main/{encoded_fname}"
        if verbose:
            print(f"[download] {url}", flush=True)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "ami-local-tts/1.0"})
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
                        if verbose and total > 1024 * 1024:
                            pct = int(got * 100 / total)
                            if pct >= last_pct + 20 or pct == 100:
                                print(f"  {fname}: {pct}% ({got / 1024 / 1024:.1f} / {total / 1024 / 1024:.1f} MB)", flush=True)
                                last_pct = pct
            for attempt in range(4):
                try:
                    os.replace(tmp, dest)
                    break
                except PermissionError:
                    if attempt == 3:
                        raise
                    time.sleep(0.3)
            if verbose:
                print(f"[done] {fname} ({os.path.getsize(dest) / 1024 / 1024:.2f} MB)", flush=True)
            return True
        except Exception as e:
            if verbose:
                print(f"[warn] 从 {base} 下载 {fname} 失败: {e}", file=sys.stderr, flush=True)
            if os.path.exists(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass
    return False


def main():
    if is_ready(MODEL_DIR):
        print(f"[skip] 离线 TTS 模型已就绪：{MODEL_DIR}", flush=True)
        return

    print(f"[info] 准备下载离线 TTS 模型：Kokoro-82M INT8 多语种版 ({REPO})", flush=True)
    files = fetch_file_list()
    big_files = [f for f in files if "/" not in f]
    small_files = [f for f in files if "/" in f]

    # 1. 先下载顶层大文件（model.int8.onnx, voices.bin, lexicons, fsts）
    for f in big_files:
        if not download_one(f, verbose=True):
            print(f"[error] 核心文件下载失败：{f}", file=sys.stderr)
            sys.exit(1)

    # 2. 并发下载 dict/ 与 espeak-ng-data/ 小文件
    print(f"[download] 正在并发下载音素字典文件（共 {len(small_files)} 个小文件）…", flush=True)
    failed = []
    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        futs = {ex.submit(download_one, f, False): f for f in small_files}
        for fut in concurrent.futures.as_completed(futs):
            f = futs[fut]
            ok = fut.result()
            if not ok:
                failed.append(f)
            done += 1
            if done % 100 == 0 or done == len(small_files):
                print(f"  音素字典进度：{done} / {len(small_files)}", flush=True)

    # 失败项串行重试一次
    still_failed = []
    for f in failed:
        if not download_one(f, verbose=True):
            still_failed.append(f)

    if still_failed or not is_ready(MODEL_DIR):
        print(f"[error] Kokoro TTS 模型下载不完整（失败 {len(still_failed)} 项）：{still_failed[:5]}", file=sys.stderr)
        sys.exit(1)
    print(f"[ready] 离线 TTS 模型（Kokoro-82M INT8）就绪：{MODEL_DIR}", flush=True)


if __name__ == "__main__":
    main()
