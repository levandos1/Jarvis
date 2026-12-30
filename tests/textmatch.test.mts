import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findWake, stripWake, looseWakeGate, phraseScore, normalize } from '../src/shared/textmatch.ts'
import { speakable, splitSentences, detectLang } from '../src/main/tts.ts'

const ALIASES = ['джарвис', 'jarvis', 'жарвис', 'джарви', 'джави', 'жарви', 'джарвиз', 'джервис', 'джарвес', 'джарльс', 'джаральс', 'джарис', 'джарас', 'джеарвис', 'джеарис', 'джералс']

test('wake word: accepts the common spellings', () => {
  for (const t of [
    'джарвис открой ютуб',
    'Жарвис, привет',
    'эй джарвис',
    'Jarvis, open chrome',
    'джар вис включи свет',
    'Дервис, открой калькулятор',
    'Джави, что ты умеешь',
    'Jarvis.',
    'jarvis',
    'Джеарльс, расскажи какую-нибудь историю',
    'Джеаральс, расскажи какую-нибудь историю.',
    'Джаральс',
    'Джарльз, привет',
    'Джеарис, расскажи какую-нибудь историю',
    'Джарас.'
  ]) {
    assert.ok(findWake(t, ALIASES), `should wake on: ${t}`)
  }
})

test('wake word: ignores ordinary speech', () => {
  for (const t of ['привет мир', 'сервис открой', 'чарльз открой', 'геральт открой', 'давай пока', 'что у нас на обед', 'open the door']) {
    assert.equal(findWake(t, ALIASES), null, `should NOT wake on: ${t}`)
  }
})

test('stripWake removes the name and greeting and keeps the command', () => {
  assert.equal(stripWake('Джарвис, открой браузер и найди погоду', ALIASES).command, 'открой браузер и найди погоду')
  assert.equal(stripWake('Джеарльс, расскажи какую-нибудь историю', ALIASES).command, 'расскажи какую-нибудь историю')
  assert.equal(stripWake('Jarvis, open chrome', ALIASES).command, 'open chrome')
  assert.equal(stripWake('эй джарвис', ALIASES).command, '')
  assert.equal(stripWake('Привет,Джарвис открой блокнот', ALIASES).command, 'открой блокнот')
  assert.equal(stripWake('Эй — Джарвис открой', ALIASES).command, 'открой')
})

test('loose gate is forgiving enough for the streaming recogniser', () => {
  assert.ok(looseWakeGate('джаве открой', ALIASES))
  assert.ok(looseWakeGate('жаррис', ALIASES))
  assert.ok(looseWakeGate('джерал', ALIASES))
  assert.ok(looseWakeGate('дервис открой', ALIASES))
  assert.ok(!looseWakeGate('привет как дела', ALIASES))
  assert.ok(!looseWakeGate('давай пока', ALIASES))
  assert.ok(!looseWakeGate('сервис открой', ALIASES))
  assert.ok(!looseWakeGate('джаве открой', ['пятница', 'friday']))
})

test('phrase matching for routine triggers', () => {
  assert.ok(phraseScore('доброе утро', 'Доброе утро!') >= 0.95)
  assert.ok(phraseScore('доброе утро', 'добрый вечер') < 0.7)
  assert.equal(normalize('Ёлка, ЁЖ!'), 'елка еж')
})

test('speakable strips markdown, code, URLs and emoji', () => {
  assert.equal(speakable('Готово **сэр** `rm -rf` https://x.io/a 🎉'), 'Готово сэр rm -rf')
  assert.equal(speakable('```js\nconsole.log(1)\n```ok'), 'ok')
})

test('sentence splitting keeps short fragments together', () => {
  const s = splitSentences('Да. Хорошо. Сейчас сделаю, сэр. Готово!')
  assert.ok(s.length >= 1 && s.every((x) => x.length >= 6))
  assert.equal(detectLang('Открой браузер'), 'ru')
  assert.equal(detectLang('Open the browser'), 'en')
})

test('sentence splitting keeps decimals and versions intact', () => {
  const s = splitSentences('Длина отрезка составляет ровно 3.14 метра и версия 1.7.4 готова.')
  assert.equal(s.length, 1)
  assert.equal(s[0], 'Длина отрезка составляет ровно 3.14 метра и версия 1.7.4 готова.')
})

test('sentence splitting breaks very long sentences at clause boundaries', () => {
  const long =
    'Старый смотритель маяка каждую ночь поднимался по узкой винтовой лестнице на самую вершину башни, проверял тяжёлую латунную лампу и отражатели, вслушивался в далёкий гул штормового моря, и зажигал ровный тёплый огонь, хотя большие корабли давно ходили другим путём.'
  const parts = splitSentences(long)
  assert.ok(parts.length >= 2)
  assert.ok(parts.every((p) => p.length <= 185))
  assert.equal(parts.join(' '), long)
})
