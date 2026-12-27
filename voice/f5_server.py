"""Local HTTP sidecar around F5-TTS_RUSSIAN v2 + RUAccent for the Jarvis app.

  python f5_server.py --refs <folder with reference .wav clips> --port 47900 --parent <pid>

POST /tts    {"text": "...", "lang": "ru"|"en", "speed": 1.0}  ->  audio/wav (24 kHz, mono, 16-bit)
GET  /health -> "ok" once the model is loaded and warmed up

100% local on GPU (no cloud calls). RUAccent runs on CPU (0 GB VRAM) and adds '+' stress marks
so Russian homographs (з+амке / зам+ок, ст+оит / сто+ит) are pronounced accurately.
"""
import argparse
import io
import json
import os
import re
import sys
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Stub unused training/logging imports so inference requires zero cloud packages
for _m in ('wandb', 'f5_tts.model.trainer'):
    _mod = types.ModuleType(_m)
    if _m == 'f5_tts.model.trainer':
        _mod.Trainer = object
    sys.modules[_m] = _mod

ap = argparse.ArgumentParser()
ap.add_argument('--refs', required=True)
ap.add_argument('--port', type=int, default=47900)
ap.add_argument('--parent', type=int, default=0, help='exit when this process id disappears')
ap.add_argument('--eq', type=float, default=0.0, help='unused; kept for CLI compatibility with xtts_server.py')
ap.add_argument('--nfe', type=int, default=10, help='denoising steps (8 = fastest ~665ms, 10 = balanced ~688ms, 16 = high)')
args = ap.parse_args()

import numpy as np
import soundfile as sf
import torch
from f5_tts.api import F5TTS
from f5_tts.infer.utils_infer import preprocess_ref_audio_text

HERE = os.path.dirname(os.path.abspath(__file__))
CKPT = os.path.join(HERE, 'f5_ru', 'model_v2.safetensors')
VOCAB = os.path.join(HERE, 'f5_ru', 'vocab.txt')
DICT_PATH = os.path.join(HERE, 'pronunciation.json')

# Load optional custom pronunciation dictionary
DICT: dict[str, str] = {}
if os.path.isfile(DICT_PATH):
    try:
        DICT = json.load(open(DICT_PATH, encoding='utf-8'))
        print(f'loaded {len(DICT)} pronunciation rules', flush=True)
    except Exception as e:  # noqa: BLE001
        print(f'pronunciation dict error: {e}', flush=True)

_dict_pat = (
    re.compile(r'\b(' + '|'.join(re.escape(k) for k in sorted(DICT, key=len, reverse=True)) + r')\b')
    if DICT
    else None
)

# Load RUAccent on CPU (0 GB VRAM)
accentizer = None
try:
    from ruaccent import RUAccent
    t_acc = time.time()
    acc = RUAccent()
    acc.load(omograph_model_size='turbo3.1', use_dictionary=True, tiny_mode=False)
    accentizer = acc
    print(f'RUAccent ready on CPU in {time.time() - t_acc:.1f}s', flush=True)
except Exception as e:  # noqa: BLE001
    print(f'RUAccent disabled ({e})', flush=True)


def prepare_text(text: str, lang: str) -> str:
    t = text.strip()
    if not t:
        return t
    if _dict_pat:
        t = _dict_pat.sub(lambda m: DICT[m.group(0)], t)
    if lang == 'ru' and accentizer is not None:
        try:
            t = accentizer.process_all(t)
        except Exception:  # noqa: BLE001
            pass
    return t


# Pick reference clip (ref_01.wav preferred) and exact text
ref_file = os.path.join(args.refs, 'ref_01.wav')
ref_text = 'Д+обрый в+ечер, сэр. Все сист+емы раб+отают в шт+атном реж+име, крит+ических ош+ибок не обнар+ужено.'
meta_path = os.path.join(args.refs, 'metadata.json')
if os.path.isfile(meta_path):
    try:
        meta = json.load(open(meta_path, encoding='utf-8'))
        for m in meta:
            cand = os.path.join(args.refs, m['file'])
            if os.path.isfile(cand) and 3.0 <= m.get('sec', 0) <= 12.0:
                ref_file = cand
                ref_text = prepare_text(m['text'], 'ru')
                break
    except Exception:  # noqa: BLE001
        pass

if not os.path.isfile(ref_file):
    wavs = sorted(f for f in os.listdir(args.refs) if f.endswith('.wav'))
    if not wavs:
        print('no reference clips in', args.refs, file=sys.stderr)
        sys.exit(2)
    ref_file = os.path.join(args.refs, wavs[0])

device = 'cuda' if torch.cuda.is_available() else 'cpu'
t0 = time.time()
f5 = F5TTS(model='F5TTS_v1_Base', ckpt_file=CKPT, vocab_file=VOCAB, device=device)

# Cache processed reference duration & text byte length for accurate F5-TTS duration estimation
_proc_ref_path, _proc_ref_text = preprocess_ref_audio_text(ref_file, ref_text)
_ref_wav_info = sf.info(_proc_ref_path)
REF_SEC = float(_ref_wav_info.duration)
REF_TEXT_BYTES = max(1, len(_proc_ref_text.encode('utf-8')))


def estimate_fix_duration(gen_text: str, speed: float) -> float:
    """Compute F5-TTS fix_duration (ref_sec + gen_sec) with pause and tail headroom.

    F5-TTS computes duration strictly from UTF-8 byte ratio with zero trailing margin,
    so punctuation pauses or slight pacing variance cause it to cut off the last syllable.
    """
    gen_bytes = len(gen_text.encode('utf-8'))
    base = (REF_SEC / REF_TEXT_BYTES) * gen_bytes / speed
    # Account for acoustic pauses on internal punctuation (excluding the final char)
    inner = gen_text[:-1] if len(gen_text) > 1 else ''
    pause_sec = (
        inner.count(',') * 0.10
        + (inner.count(';') + inner.count(':') + inner.count('—') + inner.count(' - ')) * 0.16
        + len(re.findall(r'[.!?…]+', inner)) * 0.22
    )
    # Give 0.60s tail headroom so the last word decays naturally, and 0.9s minimum speech
    gen_sec = max(0.9, base + pause_sec + 0.60)
    return REF_SEC + gen_sec


def polish_tail(wav: np.ndarray, sr: int, end_pause_ms: int = 300) -> np.ndarray:
    """Peak-normalize, trim excessive trailing dead air (keeping 120ms tail), fade out cleanly, add natural pause."""
    wav = np.asarray(wav, dtype=np.float32).squeeze()
    if wav.size == 0:
        return wav
    peak = float(np.abs(wav).max())
    if peak > 1e-4:
        wav = wav * (0.90 / peak)
    # Trim only true dead air at the tail while keeping 120 ms of natural release after the last sound
    thresh = 0.012
    idx = np.flatnonzero(np.abs(wav) > thresh)
    if idx.size > 0:
        keep_end = min(wav.size, int(idx[-1]) + int(sr * 0.12))
        wav = wav[:keep_end]
    # Short 25 ms fade-out prevents clicks / hard cutoffs
    fade_n = min(int(sr * 0.025), wav.size)
    if fade_n > 0:
        wav = wav.copy()
        wav[-fade_n:] *= np.linspace(1.0, 0.0, fade_n, dtype=np.float32)
    # Natural breathing pause between sentences so the next one doesn't slam in immediately
    pad = np.zeros(int(sr * (end_pause_ms / 1000.0)), dtype=np.float32)
    return np.concatenate([wav, pad])


# Warm up CUDA kernels + cache preprocessed reference audio so the first real utterance is fast
with torch.no_grad():
    f5.infer(ref_file=ref_file, ref_text=ref_text, gen_text='Да, сэр.', nfe_step=args.nfe, speed=1.0, seed=42)

print(f'f5-ru ready on {device} in {time.time() - t0:.1f}s (nfe={args.nfe}, ref={os.path.basename(ref_file)}, ref_sec={REF_SEC:.2f}s)', flush=True)

lock = threading.Lock()
CACHE: dict[tuple[str, str, float], bytes] = {}
MAX_CACHE = 64


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path == '/health':
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'ok')
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path != '/tts':
            self.send_response(404)
            self.end_headers()
            return
        try:
            n = int(self.headers.get('content-length', 0))
            body = json.loads(self.rfile.read(n) or b'{}')
            raw_text = (body.get('text') or '').strip()
            lang = body.get('lang', 'ru')
            speed = float(body.get('speed', 1.0))
            speed = min(1.8, max(0.6, speed))
            if not raw_text:
                raise ValueError('empty text')
            gen_text = prepare_text(raw_text, lang)
            is_clause = bool(gen_text and gen_text[-1] in ',;:—')
            if gen_text and gen_text[-1] not in '.!?…,;:—':
                gen_text += '.'
            ckey = (raw_text, lang, round(speed, 2))
            data = CACHE.get(ckey)
            if data is None:
                fix_dur = estimate_fix_duration(gen_text, speed)
                with lock, torch.no_grad():
                    wav, sr, _ = f5.infer(
                        ref_file=ref_file,
                        ref_text=ref_text,
                        gen_text=gen_text,
                        nfe_step=args.nfe,
                        speed=speed,
                        fix_duration=fix_dur,
                        seed=42,
                    )
                wav = polish_tail(wav, sr, end_pause_ms=160 if is_clause else 300)
                buf = io.BytesIO()
                sf.write(buf, wav, sr, format='WAV', subtype='PCM_16')
                data = buf.getvalue()
                if len(CACHE) >= MAX_CACHE:
                    CACHE.pop(next(iter(CACHE)))
                CACHE[ckey] = data
            self.send_response(200)
            self.send_header('content-type', 'audio/wav')
            self.send_header('content-length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:  # noqa: BLE001
            msg = str(e).encode('utf-8', 'replace')
            self.send_response(500)
            self.send_header('content-length', str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)


def _watch_parent(pid):
    import ctypes
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    if not h:
        os._exit(0)
    while True:
        if k32.WaitForSingleObject(h, 2000) == 0:
            os._exit(0)


if args.parent and os.name == 'nt':
    threading.Thread(target=_watch_parent, args=(args.parent,), daemon=True).start()

ThreadingHTTPServer(('127.0.0.1', args.port), H).serve_forever()
