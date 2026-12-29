"""Local HTTP sidecar around F5-TTS_RUSSIAN v2 + RUAccent for the Jarvis app.

  python f5_server.py --refs <folder with reference .wav clips> --port 47900 --parent <pid>

POST /tts    {"text": "...", "lang": "ru"|"en", "speed": 1.0}  ->  audio/wav (24 kHz, mono, 16-bit)
GET  /health -> "ok" once the model is loaded and warmed up

100% local on GPU (no cloud calls). RUAccent runs on CPU (0 GB VRAM) and adds '+' stress marks
so Russian homographs (з+амке / зам+ок, ст+оит / сто+ит) are pronounced accurately.
"""
import argparse
import importlib.machinery
import io
import json
import os
import re
import sys
import threading
import time
import types
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from num2words import num2words

HERE = os.path.dirname(os.path.abspath(__file__))
CKPT = os.path.join(HERE, 'f5_ru', 'model_v2.safetensors')
VOCAB = os.path.join(HERE, 'f5_ru', 'vocab.txt')
DICT_PATH = os.path.join(HERE, 'pronunciation.json')

# Load optional custom pronunciation dictionary
DICT: dict[str, str] = {}
if os.path.isfile(DICT_PATH):
    try:
        with open(DICT_PATH, encoding='utf-8') as f:
            DICT = json.load(f)
        print(f'loaded {len(DICT)} pronunciation rules', flush=True)
    except Exception as e:  # noqa: BLE001
        print(f'pronunciation dict error: {e}', flush=True)

_dict_pat = (
    re.compile(r'\b(' + '|'.join(re.escape(k) for k in sorted(DICT, key=len, reverse=True)) + r')\b')
    if DICT
    else None
)

# Lazy RUAccent singleton (CPU only, 0 GB VRAM)
_accentizer = None
_accentizer_loaded = False

_DIGITS_RU = ('ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять')
_MAX_INT_DIGITS = 15
_MAX_FRAC_DIGITS = 6

_RANGE_RE = re.compile(
    r'(?<![\w.,–—-])([+\-−]?\d+(?:[\u00a0\u202f]\d{3})*(?:[.,]\d+)?)'
    r'[–—-]'
    r'([+\-−]?\d+(?:[\u00a0\u202f]\d{3})*(?:[.,]\d+)?)(%?)(?![\w–—-]|[.,]\d)'
)
_TIME_RE = re.compile(r'(?<!\w)(\d{1,2}):(\d{2})(?!\w|:\d)')
_NUMBER_RE = re.compile(
    r'(?<!\w)(?<!\d\.)(?<!\d,)([+\-−]?)(\d+(?:[\u00a0\u202f]\d{3})*(?:[.,]\d+)?)(%?)(?!\w|[.,]\d)'
)
_PLAIN_INT_RE = re.compile(r'(?<!\w)(\d+)(?!\w)')


def _get_accentizer():
    global _accentizer, _accentizer_loaded
    if _accentizer_loaded:
        return _accentizer
    _accentizer_loaded = True
    try:
        from ruaccent import RUAccent
        t_acc = time.time()
        acc = RUAccent()
        acc.load(omograph_model_size='turbo3.1', use_dictionary=True, tiny_mode=False)
        _accentizer = acc
        print(f'RUAccent ready on CPU in {time.time() - t_acc:.1f}s', flush=True)
    except Exception as e:  # noqa: BLE001
        print(f'RUAccent disabled ({e})', flush=True)
    return _accentizer


def _percent_word(raw_num: str) -> str:
    if '.' in raw_num or ',' in raw_num:
        return 'процента'
    cleaned = raw_num.replace('\u00a0', '').replace('\u202f', '').lstrip('+-−')
    n = abs(int(cleaned))
    if 11 <= n % 100 <= 14:
        return 'процентов'
    if n % 10 == 1:
        return 'процент'
    if 2 <= n % 10 <= 4:
        return 'процента'
    return 'процентов'


def _digits_to_words(digits: str) -> str:
    return ' '.join(_DIGITS_RU[int(ch)] for ch in digits)


def _number_to_ru_words(raw: str) -> str:
    # num2words(-0.5, lang='ru') drops 'минус' when the integer part is 0, so handle the sign explicitly.
    if raw.startswith(('-', '−')):
        prefix = 'минус '
        body = raw[1:]
    elif raw.startswith('+'):
        prefix = 'плюс '
        body = raw[1:]
    else:
        prefix = ''
        body = raw

    body = body.replace('\u00a0', '').replace('\u202f', '').replace(',', '.')

    if '.' in body:
        int_part, frac_part = body.split('.', 1)
        words = None
        if len(int_part) <= _MAX_INT_DIGITS and len(frac_part) <= _MAX_FRAC_DIGITS:
            try:
                words = num2words(Decimal(body), lang='ru')
            except (OverflowError, IndexError, ValueError):
                words = None
        if words is None:
            head = (
                num2words(int(int_part), lang='ru')
                if len(int_part) <= _MAX_INT_DIGITS
                else _digits_to_words(int_part)
            )
            words = f'{head} точка {_digits_to_words(frac_part)}'
    else:
        words = None
        if len(body) <= _MAX_INT_DIGITS:
            try:
                words = num2words(int(body), lang='ru')
            except (OverflowError, IndexError, ValueError):
                words = None
        if words is None:
            words = _digits_to_words(body)

    return prefix + words


def normalize_numbers_ru(text: str) -> str:
    """Convert remaining numeric literals to Russian words before RUAccent adds stress marks."""
    def replace_range(m: re.Match[str]) -> str:
        left, right, pct = m.group(1), m.group(2), m.group(3)
        suffix = f' {_percent_word(right)}' if pct else ''
        return f'{_number_to_ru_words(left)} — {_number_to_ru_words(right)}{suffix}'

    def replace_time(m: re.Match[str]) -> str:
        hh, mm = m.group(1), m.group(2)
        h_words = _number_to_ru_words(hh)
        if mm == '00':
            m_words = 'ноль ноль'
        elif mm.startswith('0'):
            m_words = f'ноль {_number_to_ru_words(mm[1])}'
        else:
            m_words = _number_to_ru_words(mm)
        return f'{h_words} {m_words}'

    def replace_number(m: re.Match[str]) -> str:
        sign, num, pct = m.group(1), m.group(2), m.group(3)
        suffix = f' {_percent_word(num)}' if pct else ''
        return f'{_number_to_ru_words(sign + num)}{suffix}'

    t = _RANGE_RE.sub(replace_range, text)
    t = _TIME_RE.sub(replace_time, t)
    t = _NUMBER_RE.sub(replace_number, t)
    t = _PLAIN_INT_RE.sub(lambda m: _number_to_ru_words(m.group(1)), t)
    return t


_CYR_PLUS_WORD_RE = re.compile(r'[а-яА-ЯёЁ+]+')
_PLAIN_WORD_RE = re.compile(r'[а-яА-ЯёЁ]+')


def _apply_accentizer_preserving_explicit_stress(text: str, acc) -> str:
    """Run RUAccent on plain words while preserving explicit '+' marks supplied in input or pronunciation.json."""
    overrides: list[tuple[int, str]] = []
    plain_parts: list[str] = []
    word_idx = 0
    pos = 0
    for m in _CYR_PLUS_WORD_RE.finditer(text):
        plain_parts.append(text[pos:m.start()])
        tok = m.group(0)
        if '+' in tok:
            overrides.append((word_idx, tok))
            plain_parts.append(tok.replace('+', ''))
        else:
            plain_parts.append(tok)
        word_idx += 1
        pos = m.end()
    plain_parts.append(text[pos:])
    plain_text = ''.join(plain_parts)

    accented = acc.process_all(plain_text)
    if not overrides:
        return accented

    override_map = {idx: tok for idx, tok in overrides}
    out_parts: list[str] = []
    cur_idx = 0
    out_pos = 0
    for m in _CYR_PLUS_WORD_RE.finditer(accented):
        out_parts.append(accented[out_pos:m.start()])
        tok = m.group(0)
        repl = override_map.get(cur_idx)
        if repl is not None and tok.replace('+', '').lower() == repl.replace('+', '').lower():
            out_parts.append(repl)
        else:
            out_parts.append(tok)
        cur_idx += 1
        out_pos = m.end()
    out_parts.append(accented[out_pos:])
    return ''.join(out_parts)


def prepare_text(text: str, lang: str) -> str:
    t = text.strip()
    if not t:
        return t
    if _dict_pat:
        t = _dict_pat.sub(lambda m: DICT[m.group(0)], t)
    if lang == 'ru':
        t = normalize_numbers_ru(t)
        acc = _get_accentizer()
        if acc is not None:
            try:
                t = _apply_accentizer_preserving_explicit_stress(t, acc)
            except Exception:  # noqa: BLE001
                pass
    return t


def estimate_fix_duration(gen_text: str, speed: float, ref_sec: float, ref_text_bytes: int) -> float:
    """Compute F5-TTS fix_duration (ref_sec + gen_sec) with pause and tail headroom.

    F5-TTS computes duration strictly from UTF-8 byte ratio with zero trailing margin,
    so punctuation pauses or slight pacing variance cause it to cut off the last syllable.
    """
    gen_bytes = len(gen_text.encode('utf-8'))
    base = (ref_sec / ref_text_bytes) * gen_bytes / speed
    # Account for acoustic pauses on internal punctuation (excluding the final char)
    inner = gen_text[:-1] if len(gen_text) > 1 else ''
    pause_sec = (
        inner.count(',') * 0.10
        + (inner.count(';') + inner.count(':') + inner.count('—') + inner.count(' - ')) * 0.16
        + len(re.findall(r'[.!?…]+', inner)) * 0.22
    )
    # Give 0.60s tail headroom so the last word decays naturally, and 0.9s minimum speech
    gen_sec = max(0.9, base + pause_sec + 0.60)
    return ref_sec + gen_sec


def polish_tail(wav, sr: int, end_pause_ms: int = 300):
    """Peak-normalize, trim excessive trailing dead air (keeping 120ms tail), fade out cleanly, add natural pause."""
    import numpy as np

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


def _watch_parent(pid: int) -> None:
    import ctypes
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    if not h:
        os._exit(0)
    while True:
        if k32.WaitForSingleObject(h, 2000) == 0:
            os._exit(0)


def configure_local_cache_env(here: str = HERE, env: dict[str, str] | None = None) -> dict[str, str]:
    """Keep HuggingFace / Torch caches inside AppData/Jarvis/clone/.cache for installed copies."""
    target = os.environ if env is None else env
    if os.path.basename(os.path.normpath(here)).lower() == 'clone':
        cache_root = os.path.join(here, '.cache')
        hf_home = os.path.join(cache_root, 'huggingface')
        hf_hub = os.path.join(hf_home, 'hub')
        torch_home = os.path.join(cache_root, 'torch')
        target.setdefault('HF_HOME', hf_home)
        target.setdefault('HUGGINGFACE_HUB_CACHE', hf_hub)
        target.setdefault('TORCH_HOME', torch_home)
        target.setdefault('XDG_CACHE_HOME', cache_root)
        if env is None:
            for d in (hf_hub, torch_home):
                try:
                    os.makedirs(d, exist_ok=True)
                except OSError:
                    pass
    return target


def install_inference_stubs() -> None:
    """Stub unused training-only modules without breaking importlib.util.find_spec."""
    name = 'f5_tts.model.trainer'
    mod = types.ModuleType(name)
    mod.__spec__ = importlib.machinery.ModuleSpec(name, loader=None)
    mod.Trainer = object
    sys.modules[name] = mod


def main() -> None:
    configure_local_cache_env()
    install_inference_stubs()

    ap = argparse.ArgumentParser()
    ap.add_argument('--refs', required=True)
    ap.add_argument('--port', type=int, default=47900)
    ap.add_argument('--parent', type=int, default=0, help='exit when this process id disappears')
    ap.add_argument('--eq', type=float, default=0.0, help='unused; kept for CLI compatibility with xtts_server.py')
    ap.add_argument('--nfe', type=int, default=10, help='denoising steps (8 = fastest ~665ms, 10 = balanced ~688ms, 16 = high)')
    args = ap.parse_args()

    import soundfile as sf
    import torch
    from f5_tts.api import F5TTS
    from f5_tts.infer.utils_infer import preprocess_ref_audio_text

    # Eagerly load RUAccent before GPU model initialization (matches previous startup order/logs)
    _get_accentizer()

    # Pick reference clip (ref_01.wav preferred) and exact text
    ref_file = os.path.join(args.refs, 'ref_01.wav')
    ref_text = 'Д+обрый в+ечер, сэр. Все сист+емы раб+отают в шт+атном реж+име, крит+ических ош+ибок не обнар+ужено.'
    meta_path = os.path.join(args.refs, 'metadata.json')
    if os.path.isfile(meta_path):
        try:
            with open(meta_path, encoding='utf-8') as f:
                meta = json.load(f)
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
    ref_sec = float(_ref_wav_info.duration)
    ref_text_bytes = max(1, len(_proc_ref_text.encode('utf-8')))

    # Warm up CUDA kernels + cache preprocessed reference audio so the first real utterance is fast
    with torch.no_grad():
        f5.infer(ref_file=ref_file, ref_text=ref_text, gen_text='Да, сэр.', nfe_step=args.nfe, speed=1.0, seed=42)

    print(
        f'f5-ru ready on {device} in {time.time() - t0:.1f}s '
        f'(nfe={args.nfe}, ref={os.path.basename(ref_file)}, ref_sec={ref_sec:.2f}s)',
        flush=True,
    )

    lock = threading.Lock()
    cache: dict[tuple[str, str, float], bytes] = {}
    max_cache = 64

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
                data = cache.get(ckey)
                if data is None:
                    fix_dur = estimate_fix_duration(gen_text, speed, ref_sec, ref_text_bytes)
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
                    if len(cache) >= max_cache:
                        cache.pop(next(iter(cache)))
                    cache[ckey] = data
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

    if args.parent and os.name == 'nt':
        threading.Thread(target=_watch_parent, args=(args.parent,), daemon=True).start()

    ThreadingHTTPServer(('127.0.0.1', args.port), H).serve_forever()


if __name__ == '__main__':
    main()
