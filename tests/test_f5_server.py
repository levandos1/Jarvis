import importlib.util
import os
import re
import sys
import unittest

VOICE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'voice'))
if VOICE_DIR not in sys.path:
    sys.path.insert(0, VOICE_DIR)

from f5_server import configure_local_cache_env, install_inference_stubs, normalize_numbers_ru, prepare_text  # noqa: E402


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


if __name__ == '__main__':
    unittest.main()
