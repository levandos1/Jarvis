import test from 'node:test'
import assert from 'node:assert/strict'
import { intToRussianWords, normalizeNumbersRu, preparePiperRuText } from '../src/main/tts-ru.ts'

test('intToRussianWords converts required integers and scales', () => {
  assert.equal(intToRussianWords(0), 'ноль')
  assert.equal(intToRussianWords(1), 'один')
  assert.equal(intToRussianWords(2), 'два')
  assert.equal(intToRussianWords(31), 'тридцать один')
  assert.equal(intToRussianWords(56), 'пятьдесят шесть')
  assert.equal(intToRussianWords(43434), 'сорок три тысячи четыреста тридцать четыре')
  assert.equal(intToRussianWords(-232), 'минус двести тридцать два')
  assert.equal(intToRussianWords(1000), 'одна тысяча')
  assert.equal(intToRussianWords(2000), 'две тысячи')
  assert.equal(intToRussianWords(5000), 'пять тысяч')
  assert.equal(intToRussianWords(1000000), 'один миллион')
})

test('normalizeNumbersRu handles decimals including negative zero', () => {
  assert.equal(normalizeNumbersRu('-0.5'), 'минус ноль целых пять десятых')
  assert.equal(normalizeNumbersRu('+5'), 'плюс пять')
  assert.equal(normalizeNumbersRu('3.14'), 'три целых четырнадцать сотых')
  assert.equal(normalizeNumbersRu('0,75'), 'ноль целых семьдесят пять сотых')
  assert.equal(normalizeNumbersRu('1.5'), 'одна целая пять десятых')
  assert.equal(normalizeNumbersRu('версия 1.2.3'), 'версия один.два.три')
})

test('normalizeNumbersRu handles percents, ranges, and time', () => {
  assert.equal(normalizeNumbersRu('56%'), 'пятьдесят шесть процентов')
  assert.equal(normalizeNumbersRu('1%'), 'один процент')
  assert.equal(normalizeNumbersRu('2%'), 'два процента')
  assert.equal(normalizeNumbersRu('3.5%'), 'три целых пять десятых процента')
  assert.equal(normalizeNumbersRu('10-20%'), 'десять — двадцать процентов')

  assert.equal(normalizeNumbersRu('5-10'), 'пять — десять')
  assert.equal(normalizeNumbersRu('-5–10'), 'минус пять — десять')
  assert.equal(normalizeNumbersRu('0.5-1.5'), 'ноль целых пять десятых-одна целая пять десятых')

  assert.equal(normalizeNumbersRu('14:30'), 'четырнадцать часов тридцать минут')
  assert.equal(normalizeNumbersRu('09:05'), 'девять часов пять минут')
  assert.equal(normalizeNumbersRu('00:00'), 'ноль часов')
})

test('preparePiperRuText applies pronunciation rules without plus and strips stray stress marks', () => {
  const out = preparePiperRuText('Jarvis, Python, VRAM, API, Wi-Fi, RAM, GitHub, Steam, VS Code, Bluetooth, VPN')
  assert.equal(out, 'Джарвис, Пайтон, видеопамять, эй-пи-ай, вай-фай, оперативная память, ГитХаб, Стим, Ви-Эс Код, Блютуз, ви-пи-эн')
  assert.equal(out.includes('+'), false)

  const stripped = preparePiperRuText('В старом з+амке висит зам+ок, +очень тихо')
  assert.equal(stripped, 'В старом замке висит замок, очень тихо')
  assert.equal(stripped.includes('+'), false)

  assert.equal(preparePiperRuText('steam, windows, api'), 'Стим, Виндоус, эй-пи-ай')
  assert.equal(preparePiperRuText('.'), '.')
})
