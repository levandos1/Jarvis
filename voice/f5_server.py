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

DICT_LOWER: dict[str, str] = {k.lower(): v for k, v in DICT.items()}
_dict_pat = (
    re.compile(r'\b(' + '|'.join(re.escape(k) for k in sorted(DICT, key=len, reverse=True)) + r')\b', re.IGNORECASE)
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
_TIME_RE = re.compile(r'(?<!\w)([01]?\d|2[0-3]):([0-5]\d)(?!\w|:\d)')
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
    if lang == 'ru':
        if _dict_pat:
            t = _dict_pat.sub(lambda m: DICT.get(m.group(0)) or DICT_LOWER.get(m.group(0).lower(), m.group(0)), t)
        t = normalize_numbers_ru(t)
        acc = _get_accentizer()
        if acc is not None:
            try:
                t = _apply_accentizer_preserving_explicit_stress(t, acc)
            except Exception:  # noqa: BLE001
                pass
    return t


_CYR_LETTER_RE = re.compile(r'[а-яА-ЯёЁ]')
_LAT_ACRONYM_RE = re.compile(r'\b[A-Z]{2,5}\b')
_LAT_LETTER_RE = re.compile(r'[a-zA-Z]')
_DIGIT_RE = re.compile(r'\d')
_WS_RE = re.compile(r'\s+')


def phonetic_units(text: str) -> float:
    """Estimate spoken length in phonetic units, ignoring '+' stress marks and weighting Latin/acronyms fairly."""
    clean = text.replace('+', '').strip()
    if not clean:
        return 1.0
    acronym_letters = 0

    def _strip_acronym(m: re.Match[str]) -> str:
        nonlocal acronym_letters
        acronym_letters += len(m.group(0))
        return ''

    rest = _LAT_ACRONYM_RE.sub(_strip_acronym, clean)
    cyr = len(_CYR_LETTER_RE.findall(rest))
    lat = len(_LAT_LETTER_RE.findall(rest))
    digits = len(_DIGIT_RE.findall(rest))
    spaces = len(_WS_RE.findall(clean))
    return max(1.0, cyr * 1.0 + lat * 1.15 + acronym_letters * 2.1 + digits * 1.5 + spaces * 0.35)


def estimate_fix_duration(gen_text: str, speed: float, ref_sec: float, ref_units: float) -> float:
    """Compute F5-TTS fix_duration (ref_sec + gen_sec) using phonetic units with leading/trailing headroom.

    F5-TTS inserts ~0.45s pause after ref_audio and computes duration from UTF-8 byte ratio with zero
    trailing margin, which halves duration for Latin words and cuts off the last syllable.
    """
    gen_units = phonetic_units(gen_text)
    base = (ref_sec / max(1.0, ref_units)) * gen_units * 1.08 / speed
    inner = gen_text[:-1] if len(gen_text) > 1 else ''
    pause_sec = (
        inner.count(',') * 0.14
        + (inner.count(';') + inner.count(':') + inner.count('—') + inner.count(' - ')) * 0.22
        + len(re.findall(r'[.!?…]+', inner)) * 0.30
    )
    # 0.45s leading sentence-boundary pause + 0.55s trailing decay headroom = 1.00s
    gen_sec = max(1.4, base + pause_sec + 1.00)
    return ref_sec + gen_sec


def is_tail_clipped(wav, sr: int) -> tuple[bool, float, float]:
    """Detect abrupt tail truncation by checking normalized energy in the last 80ms and silence margin."""
    import numpy as np

    arr = np.asarray(wav, dtype=np.float32).squeeze()
    if arr.size == 0:
        return False, 0.0, 999.0
    peak = float(np.abs(arr).max())
    if peak <= 1e-4:
        return False, 0.0, 999.0
    wn = arr * (0.90 / peak)
    tail_n = max(1, int(sr * 0.08))
    tail_peak = float(np.abs(wn[-tail_n:]).max())
    idx = np.flatnonzero(np.abs(wn) > 0.040)
    rem_ms = (wn.size - int(idx[-1])) / sr * 1000.0 if idx.size else 999.0
    return (tail_peak > 0.045 or rem_ms < 40.0), tail_peak, rem_ms


def polish_tail(wav, sr: int, end_pause_ms: int = 300):
    """Peak-normalize, trim excessive trailing dead air (keeping 200ms tail), fade out cleanly, add natural pause."""
    import numpy as np

    wav = np.asarray(wav, dtype=np.float32).squeeze()
    if wav.size == 0:
        return wav
    peak = float(np.abs(wav).max())
    if peak > 1e-4:
        wav = wav * (0.90 / peak)
    # Trim only true dead air while keeping 200 ms of natural release for quiet final consonants (-сь, -ть, -к, -х)
    thresh = 0.006
    idx = np.flatnonzero(np.abs(wav) > thresh)
    if idx.size > 0:
        keep_end = min(wav.size, int(idx[-1]) + int(sr * 0.20))
        wav = wav[:keep_end]
    # Smooth 30 ms fade-out prevents clicks / hard cutoffs
    fade_n = min(int(sr * 0.030), wav.size)
    if fade_n > 0:
        wav = wav.copy()
        wav[-fade_n:] *= np.linspace(1.0, 0.0, fade_n, dtype=np.float32)
    # Natural breathing pause between sentences so the next one doesn't slam in immediately
    pad = np.zeros(int(sr * (end_pause_ms / 1000.0)), dtype=np.float32)
    return np.concatenate([wav, pad])


def _watch_parent(pid: int) -> None:
    import ctypes
    from ctypes import wintypes

    k32 = ctypes.windll.kernel32
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k32.WaitForSingleObject.restype = wintypes.DWORD
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    h = k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    if not h:
        os._exit(0)
    try:
        while True:
            rc = k32.WaitForSingleObject(h, 2000)
            if rc == 0 or rc == 0xFFFFFFFF:
                os._exit(0)
    finally:
        k32.CloseHandle(h)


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


def make_handler(synth_fn, auth_token: str = '', max_cache: int = 64):
    lock = threading.Lock()
    cache: dict[tuple[str, str, float], bytes] = {}

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _reply_err(self, code: int, msg: str):
            data = msg.encode('utf-8', 'replace')
            self.send_response(code)
            self.send_header('content-type', 'text/plain; charset=utf-8')
            self.send_header('content-length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path == '/health':
                self.send_response(200)
                self.send_header('content-length', '2')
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
            if auth_token and self.headers.get('authorization') != f'Bearer {auth_token}':
                self.send_response(401)
                self.end_headers()
                return
            try:
                raw_cl = self.headers.get('content-length', '0')
                n = int(raw_cl)
            except (TypeError, ValueError):
                self._reply_err(400, 'invalid content-length')
                return
            if n < 0:
                self._reply_err(400, 'invalid content-length')
                return
            if n > 1_048_576:
                self._reply_err(413, 'payload too large')
                return
            try:
                body = json.loads(self.rfile.read(n) or b'{}')
                if not isinstance(body, dict):
                    raise ValueError('expected JSON object')
                raw_text = body.get('text')
                if not isinstance(raw_text, str) or not raw_text.strip():
                    raise ValueError('empty text')
                raw_text = raw_text.strip()
                lang = body.get('lang', 'ru')
                if not isinstance(lang, str):
                    raise ValueError('invalid lang')
                speed = float(body.get('speed', 1.0))
                if not (speed == speed):  # NaN check
                    raise ValueError('invalid speed')
                speed = min(1.8, max(0.6, speed))
            except Exception as e:  # noqa: BLE001
                self._reply_err(400, str(e))
                return

            try:
                gen_text = prepare_text(raw_text, lang)
                is_clause = bool(gen_text and gen_text[-1] in ',;:—')
                if gen_text and gen_text[-1] not in '.!?…,;:—':
                    gen_text += '.'
                ckey = (raw_text, lang, round(speed, 2))
                with lock:
                    data = cache.get(ckey)
                if data is None:
                    data = synth_fn(gen_text, speed, is_clause)
                    with lock:
                        if len(cache) >= max_cache:
                            cache.pop(next(iter(cache)))
                        cache[ckey] = data
                self.send_response(200)
                self.send_header('content-type', 'audio/wav')
                self.send_header('content-length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except Exception as e:  # noqa: BLE001
                self._reply_err(500, str(e))

    return H


def main() -> None:
    configure_local_cache_env()
    install_inference_stubs()

    ap = argparse.ArgumentParser()
    ap.add_argument('--refs', required=True)
    ap.add_argument('--port', type=int, default=47900)
    ap.add_argument('--parent', type=int, default=0, help='exit when this process id disappears')
    ap.add_argument('--nfe', type=int, default=10, help='denoising steps (8 = fastest ~665ms, 10 = balanced ~688ms, 16 = high)')
    ap.add_argument('--token', default=os.environ.get('F5_AUTH_TOKEN', ''), help='optional Bearer token required for /tts')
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

    # Cache processed reference duration & phonetic unit length for accurate F5-TTS duration estimation
    import atexit

    _proc_ref_path, _proc_ref_text = preprocess_ref_audio_text(ref_file, ref_text)
    if _proc_ref_path and os.path.abspath(_proc_ref_path) != os.path.abspath(ref_file):
        atexit.register(lambda p=_proc_ref_path: os.path.isfile(p) and os.remove(p))
    _ref_wav_info = sf.info(_proc_ref_path)
    ref_sec = float(_ref_wav_info.duration)
    ref_units = phonetic_units(_proc_ref_text)

    # Warm up CUDA kernels + cache preprocessed reference audio so the first real utterance is fast
    with torch.no_grad():
        f5.infer(ref_file=ref_file, ref_text=ref_text, gen_text='Да, сэр.', nfe_step=args.nfe, speed=1.0, seed=42)

    print(
        f'f5-ru ready on {device} in {time.time() - t0:.1f}s '
        f'(nfe={args.nfe}, ref={os.path.basename(ref_file)}, ref_sec={ref_sec:.2f}s)',
        flush=True,
    )

    infer_lock = threading.Lock()

    def synth_fn(gen_text: str, speed: float, is_clause: bool) -> bytes:
        fix_dur = estimate_fix_duration(gen_text, speed, ref_sec, ref_units)
        with infer_lock, torch.no_grad():
            wav, sr, _ = f5.infer(
                ref_file=ref_file,
                ref_text=ref_text,
                gen_text=gen_text,
                nfe_step=args.nfe,
                speed=speed,
                fix_duration=fix_dur,
                seed=42,
            )
            clipped, tp, rem = is_tail_clipped(wav, sr)
            if clipped:
                gen_sec = fix_dur - ref_sec
                fix_dur_retry = fix_dur + max(0.95, gen_sec * 0.16)
                wav2, sr2, _ = f5.infer(
                    ref_file=ref_file,
                    ref_text=ref_text,
                    gen_text=gen_text,
                    nfe_step=args.nfe,
                    speed=speed,
                    fix_duration=fix_dur_retry,
                    seed=42,
                )
                _clipped2, tp2, rem2 = is_tail_clipped(wav2, sr2)
                if tp2 < tp or (abs(tp2 - tp) < 1e-6 and rem2 > rem):
                    wav, sr = wav2, sr2
        wav = polish_tail(wav, sr, end_pause_ms=160 if is_clause else 300)
        buf = io.BytesIO()
        sf.write(buf, wav, sr, format='WAV', subtype='PCM_16')
        return buf.getvalue()

    handler_cls = make_handler(synth_fn, auth_token=args.token)

    if args.parent and os.name == 'nt':
        threading.Thread(target=_watch_parent, args=(args.parent,), daemon=True).start()

    ThreadingHTTPServer(('127.0.0.1', args.port), handler_cls).serve_forever()


if __name__ == '__main__':
    main()
