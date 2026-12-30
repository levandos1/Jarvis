import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseStep, stepText } from '../src/shared/routine-steps.ts'
import { fromPreset, PRESETS } from '../src/shared/connectors.ts'

test('parseStep click does not misclassify Russian words containing "прав" as right-click', () => {
  assert.deepEqual(parseStep('click', 'Отправить'), { type: 'click', text: 'Отправить' })
  assert.deepEqual(parseStep('click', 'Справка'), { type: 'click', text: 'Справка' })
  assert.deepEqual(parseStep('click', '640,360 right'), { type: 'click', x: 640, y: 360, button: 'right' })
  assert.deepEqual(parseStep('click', '640,360 double'), { type: 'click', x: 640, y: 360, count: 2 })
  assert.deepEqual(parseStep('click', 'Save right double'), { type: 'click', text: 'Save', button: 'right', count: 2 })
  assert.equal(stepText(parseStep('click', 'Отправить')), 'Отправить')
})

test('parseStep wait preserves explicit 0 ms', () => {
  assert.deepEqual(parseStep('wait', '0'), { type: 'wait', ms: 0 })
  assert.deepEqual(parseStep('wait', ''), { type: 'wait', ms: 500 })
  assert.deepEqual(parseStep('wait', '.'), { type: 'wait', ms: 500 })
  assert.deepEqual(parseStep('wait', '1.2.3'), { type: 'wait', ms: 500 })
})

test('connectors fromPreset preserves $-patterns in secrets and strips quotes from args', () => {
  const gh = PRESETS.find((p) => p.id === 'github')!
  const c = fromPreset(gh, { tok: 'sec$$ret$&123' })
  assert.equal(c.headers.Authorization, 'Bearer sec$$ret$&123')

  const fsPreset = PRESETS.find((p) => p.id === 'filesystem')!
  const fc = fromPreset(fsPreset, { dir: 'C:\\My "Dir"\\Docs' })
  assert.equal(fc.command, 'npx -y @modelcontextprotocol/server-filesystem "C:\\My Dir\\Docs"')
})
