import http.client
import importlib.util
import json
import os
import re
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer

VOICE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'voice'))
if VOICE_DIR not in sys.path:
    sys.path.insert(0, VOICE_DIR)

from f5_server import (  # noqa: E402
    configure_local_cache_env,
    estimate_fix_duration,
    install_inference_stubs,
    is_tail_clipped,
    make_handler,
    normalize_numbers_ru,
    phonetic_units,
    polish_tail,
    prepare_text,
)


class TestNumberNormalization(unittest.TestCase):
    def test_required_integers_standalone(self):
        cases = {
            '1': 'один',
            '2': 'два',
            '56': 'пятьдесят шесть',
            '43434': 'сорок три тысячи четыреста тридцать четыре',
            '31': 'тридцать один',
            '0': 'ноль',
            '-232': 'минус двести тридцать два',
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(normalize_numbers_ru(raw), expected)

    def test_required_integers_in_sentence_with_punctuation(self):
        self.assertEqual(
            normalize_numbers_ru('Числа: 1, 2, 56, 43434, 31, 0, -232.'),
            'Числа: один, два, пятьдесят шесть, сорок три тысячи четыреста тридцать четыре, тридцать один, ноль, минус двести тридцать два.',
        )
        self.assertEqual(
            normalize_numbers_ru('Ответ: 43434.'),
            'Ответ: сорок три тысячи четыреста тридцать четыре.',
        )

    def test_decimals_and_negative_zero_integer(self):
        self.assertEqual(normalize_numbers_ru('3.14'), 'три целых четырнадцать сотых')
        self.assertEqual(normalize_numbers_ru('3,14'), 'три целых четырнадцать сотых')
        self.assertEqual(normalize_numbers_ru('-0.5'), 'минус ноль целых пять десятых')
        self.assertEqual(normalize_numbers_ru('-0,5'), 'минус ноль целых пять десятых')
        self.assertEqual(normalize_numbers_ru('+5'), 'плюс пять')

    def test_ranges(self):
        self.assertEqual(normalize_numbers_ru('10-20'), 'десять — двадцать')
        self.assertEqual(normalize_numbers_ru('1–2'), 'один — два')
        self.assertEqual(normalize_numbers_ru('-5–10'), 'минус пять — десять')
        self.assertEqual(normalize_numbers_ru('10-20%'), 'десять — двадцать процентов')

    def test_percentages(self):
        self.assertEqual(normalize_numbers_ru('1%'), 'один процент')
        self.assertEqual(normalize_numbers_ru('2%'), 'два процента')
        self.assertEqual(normalize_numbers_ru('56%'), 'пятьдесят шесть процентов')
        self.assertEqual(normalize_numbers_ru('3.5%'), 'три целых пять десятых процента')

    def test_times(self):
        self.assertEqual(normalize_numbers_ru('14:05'), 'четырнадцать ноль пять')
        self.assertEqual(normalize_numbers_ru('14:30'), 'четырнадцать тридцать')
        self.assertEqual(normalize_numbers_ru('00:00'), 'ноль ноль ноль')
        # Out-of-bounds HH:MM must not be treated as a valid clock time
        self.assertNotEqual(normalize_numbers_ru('99:99'), 'девяносто девять девяносто девять')

    def test_non_negative_hyphens_and_multidot(self):
        self.assertEqual(normalize_numbers_ru('GPT-4'), 'GPT-четыре')
        self.assertNotIn('минус', normalize_numbers_ru('10-20-30'))
        self.assertEqual(normalize_numbers_ru('версия 1.2.3'), 'версия один.два.три')

    def test_prepare_text_with_ruaccent_on_required_numbers(self):
        cases = {
            '1': 'од+ин',
            '2': 'дв+а',
            '56': 'пятьдес+ят ш+есть',
            '43434': 'с+орок тр+и т+ысячи чет+ыреста тр+идцать чет+ыре',
            '31': 'тр+идцать од+ин',
            '0': 'н+оль',
            '-232': 'м+инус дв+ести тр+идцать дв+а',
        }
        for raw, expected_plain in cases.items():
            with self.subTest(raw=raw):
                out = prepare_text(raw, 'ru')
                self.assertIsNone(re.search(r'\d', out), f'digits left in output: {out!r}')
                self.assertIn('+', out, f'missing stress mark in output: {out!r}')
                self.assertEqual(out.replace('+', ''), expected_plain.replace('+', ''))

        full = prepare_text('43434 и -232', 'ru')
        self.assertIsNone(re.search(r'\d', full))
        self.assertIn('с+орок', full)
        self.assertIn('т+ысячи', full)
        self.assertIn('м+инус', full)

    def test_explicit_stress_overrides_ruaccent(self):
        out = prepare_text('В старом з+амке на двери висит тяжёлый зам+ок.', 'ru')
        self.assertIn('з+амке', out)
        self.assertIn('зам+ок', out)
        self.assertNotIn('замк+е', out)

    def test_english_keeps_digits(self):
        self.assertEqual(prepare_text('test 42', 'en'), 'test 42')
        self.assertEqual(prepare_text('Open Word and Steam in Windows', 'en'), 'Open Word and Steam in Windows')

    def test_configure_local_cache_env_scopes_clone_dir(self):
        clone_env = configure_local_cache_env(r'C:\Users\Test\AppData\Roaming\Jarvis\clone', {})
        self.assertIn('.cache', clone_env['HF_HOME'])
        self.assertIn('.cache', clone_env['HUGGINGFACE_HUB_CACHE'])
        self.assertIn('.cache', clone_env['TORCH_HOME'])
        self.assertIn('.cache', clone_env['XDG_CACHE_HOME'])
        self.assertTrue(clone_env['HF_HOME'].startswith(r'C:\Users\Test\AppData\Roaming\Jarvis\clone'))

        dev_env = configure_local_cache_env(r'E:\Jarvis\voice', {})
        self.assertEqual(dev_env, {})

    def test_install_inference_stubs_safe_for_find_spec(self):
        install_inference_stubs()
        # Must not raise ValueError: wandb.__spec__ is None (breaks accelerate >= 1.16)
        importlib.util.find_spec('wandb')
        self.assertIsNotNone(importlib.util.find_spec('f5_tts.model.trainer'))
        self.assertIs(sys.modules['f5_tts.model.trainer'].Trainer, object)

    def test_phonetic_units_and_duration_headroom(self):
        self.assertAlmostEqual(phonetic_units('Да, сэр.'), phonetic_units('Д+а, с+эр.'))
        self.assertGreater(phonetic_units('Steam'), phonetic_units('Стим') * 0.9)
        self.assertGreater(phonetic_units('VS'), phonetic_units('ВС'))
        ref_sec = 5.24
        ref_units = phonetic_units('Добрый вечер, сэр. Все системы работают в штатном режиме, критических ошибок не обнаружено.')
        short_fd = estimate_fix_duration('Да, с+эр.', 1.0, ref_sec, ref_units)
        self.assertGreaterEqual(short_fd - ref_sec, 1.4)
        steam_fd = estimate_fix_duration('Steam зап+ущен, с+эр.', 1.0, ref_sec, ref_units)
        self.assertGreater(steam_fd - ref_sec, 2.0)

    def test_is_tail_clipped_and_polish_tail(self):
        import numpy as np

        sr = 24000
        clipped_wav = np.full(sr, 0.5, dtype=np.float32)
        clipped, tp, rem = is_tail_clipped(clipped_wav, sr)
        self.assertTrue(clipped)
        self.assertGreater(tp, 0.5)
        self.assertLess(rem, 10.0)

        # Speech decaying to a quiet final consonant (0.008) followed by 250ms silence
        clean_wav = np.zeros(sr, dtype=np.float32)
        clean_wav[: int(sr * 0.7)] = 0.8
        clean_wav[int(sr * 0.7) : int(sr * 0.75)] = 0.008
        clipped2, tp2, rem2 = is_tail_clipped(clean_wav, sr)
        self.assertFalse(clipped2)
        self.assertLess(tp2, 0.045)
        self.assertGreater(rem2, 200.0)

        # Quiet -30 dB breath/room-tone tail (0.025) to the end must not trigger false clip retry
        breath_wav = np.zeros(sr, dtype=np.float32)
        breath_wav[: int(sr * 0.7)] = 0.9
        breath_wav[int(sr * 0.7) :] = 0.025
        clipped3, tp3, _rem3 = is_tail_clipped(breath_wav, sr)
        self.assertFalse(clipped3)
        self.assertLess(tp3, 0.045)

        polished = polish_tail(clean_wav, sr, end_pause_ms=300)
        # Must preserve quiet 0.008 consonant (up to 0.75s) + 0.20s release + 0.30s pause = 1.25s
        self.assertGreaterEqual(len(polished), int(sr * 1.20))

    def test_steam_pronunciation_rule(self):
        self.assertIn('Стим', prepare_text('Steam запущен, сэр.', 'ru').replace('+', ''))
        low = prepare_text('запусти steam, windows, api и wi-fi', 'ru').replace('+', '').lower()
        self.assertIn('стим', low)
        self.assertIn('виндоус', low)
        self.assertIn('эй-пи-ай', low)
        self.assertIn('вай-фай', low)

    def test_http_handler_auth_validation_and_cache(self):
        calls = 0
        wav = b'RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\xc0\x5d\x00\x00\x80\xbb\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00'

        def fake_synth(_text, _speed, _is_clause):
            nonlocal calls
            calls += 1
            return wav

        srv = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(fake_synth, auth_token='tok-123'))
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()

        def req(method, path, body=None, headers=None):
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
            conn.request(method, path, body=body, headers=headers or {})
            r = conn.getresponse()
            data = r.read()
            conn.close()
            return r.status, data

        try:
            self.assertEqual(req('GET', '/health')[0], 200)
            self.assertEqual(req('GET', '/nope')[0], 404)
            self.assertEqual(req('POST', '/other', b'{}')[0], 404)
            self.assertEqual(req('POST', '/tts', json.dumps({'text': 'hi'}), {'Content-Type': 'application/json'})[0], 401)
            self.assertEqual(
                req('POST', '/tts', json.dumps({'text': 'hi'}), {'Content-Type': 'application/json', 'Authorization': 'Bearer wrong'})[0],
                401,
            )
            auth = {'Content-Type': 'application/json', 'Authorization': 'Bearer tok-123'}
            st, body = req('POST', '/tts', json.dumps({'text': 'привет', 'lang': 'ru'}), auth)
            self.assertEqual(st, 200)
            self.assertTrue(body.startswith(b'RIFF'))
            self.assertEqual(calls, 1)
            st2, _ = req('POST', '/tts', json.dumps({'text': 'привет', 'lang': 'ru'}), auth)
            self.assertEqual(st2, 200)
            self.assertEqual(calls, 1)  # served from cache
            self.assertEqual(req('POST', '/tts', json.dumps({'text': '   '}), auth)[0], 400)
            self.assertEqual(req('POST', '/tts', b'{bad-json', auth)[0], 400)
            self.assertEqual(req('POST', '/tts', json.dumps({'text': 'hi', 'speed': 'abc'}), auth)[0], 400)
            self.assertEqual(req('POST', '/tts', b'', {'Authorization': 'Bearer tok-123', 'Content-Length': '-5'})[0], 400)
            self.assertEqual(req('POST', '/tts', b'', {'Authorization': 'Bearer tok-123', 'Content-Length': 'abc'})[0], 400)
            self.assertEqual(req('POST', '/tts', b'x' * (1_048_576 + 10), auth)[0], 413)
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == '__main__':
    unittest.main()
