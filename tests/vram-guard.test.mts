import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { CANNED_VOICE_CATALOG, CannedVoiceLibrary } from '../src/main/canned-voice.ts'
import { VramGuardPolicy, parseNvidiaSmiOutput } from '../src/main/vram-guard.ts'

test('parseNvidiaSmiOutput picks largest GPU and skips malformed lines', () => {
  assert.equal(parseNvidiaSmiOutput(''), null)
  assert.equal(parseNvidiaSmiOutput('N/A, N/A, N/A'), null)
  assert.deepEqual(
    parseNvidiaSmiOutput('4096, 1200, 2896\n8151, 3706, 4191\nbad line'),
    { totalMB: 8151, usedMB: 3706, freeMB: 4191 }
  )
})

test('VramGuardPolicy ignores brief spikes, unloads on sustained pressure, learns footprint, and auto-reloads', () => {
  const p = new VramGuardPolicy({ unloadSamples: 2, reloadSamples: 3, manualGraceMs: 60_000 })

  // Single spike does not unload
  assert.equal(p.step({ totalMB: 8151, usedMB: 7200, freeMB: 951 }, { f5Loaded: true, paused: false }, 1000), 'none')
  assert.equal(p.step({ totalMB: 8151, usedMB: 5200, freeMB: 2951 }, { f5Loaded: true, paused: false }, 6000), 'none')

  // Two consecutive high samples trigger unload
  assert.equal(p.step({ totalMB: 8151, usedMB: 7250, freeMB: 901 }, { f5Loaded: true, paused: false }, 11000), 'none')
  assert.equal(p.step({ totalMB: 8151, usedMB: 7300, freeMB: 851 }, { f5Loaded: true, paused: false }, 16000), 'unload')

  // Learn real F5 footprint (e.g. 2600 MB freed)
  p.recordFreed(7300, 4700)
  assert.equal(p.f5FootprintMB, 2600)

  // While paused, moderate VRAM stays paused
  assert.equal(p.step({ totalMB: 8151, usedMB: 5600, freeMB: 2551 }, { f5Loaded: false, paused: true }, 21000), 'none')

  // Three comfortable samples trigger reload
  assert.equal(p.step({ totalMB: 8151, usedMB: 3400, freeMB: 4751 }, { f5Loaded: false, paused: true }, 26000), 'none')
  assert.equal(p.step({ totalMB: 8151, usedMB: 3300, freeMB: 4851 }, { f5Loaded: false, paused: true }, 31000), 'none')
  assert.equal(p.step({ totalMB: 8151, usedMB: 3200, freeMB: 4951 }, { f5Loaded: false, paused: true }, 36000), 'reload')
})

test('VramGuardPolicy respects manual reload grace except under critical OOM pressure', () => {
  const p = new VramGuardPolicy({ unloadSamples: 2, manualGraceMs: 60_000 })
  p.grantManualGrace(10_000)

  // Moderate pressure ignored during grace window
  assert.equal(p.step({ totalMB: 8151, usedMB: 7100, freeMB: 1051 }, { f5Loaded: true, paused: false }, 20_000), 'none')
  assert.equal(p.step({ totalMB: 8151, usedMB: 7100, freeMB: 1051 }, { f5Loaded: true, paused: false }, 25_000), 'none')

  // Critical pressure overrides grace window
  assert.equal(p.step({ totalMB: 8151, usedMB: 7800, freeMB: 351 }, { f5Loaded: true, paused: false }, 30_000), 'none')
  assert.equal(p.step({ totalMB: 8151, usedMB: 7850, freeMB: 301 }, { f5Loaded: true, paused: false }, 35_000), 'unload')
})

test('VramGuardPolicy works on 6 GB GPU without requiring impossible headroom', () => {
  const p = new VramGuardPolicy({ reloadSamples: 2, initialFootprintMB: 3000 })
  // requiredFreeMB capped to 6144 * 0.58 = 3563.52 (instead of 4000)
  assert.equal(p.step({ totalMB: 6144, usedMB: 2500, freeMB: 3644 }, { f5Loaded: false, paused: true }, 1000), 'none')
  assert.equal(p.step({ totalMB: 6144, usedMB: 2500, freeMB: 3644 }, { f5Loaded: false, paused: true }, 6000), 'reload')
})

test('CannedVoiceLibrary loads real bundled WAV clips and rotates without repeating', () => {
  const dir = join(process.cwd(), 'resources', 'voice', 'canned')
  const lib = new CannedVoiceLibrary((file) => join(dir, file))

  for (const kind of ['loading', 'vram_off', 'vram_on'] as const) {
    const first = lib.pick(kind)
    const second = lib.pick(kind)
    assert.ok(first && first.wav.length > 10_000, `missing ${kind} first clip`)
    assert.ok(second && second.wav.length > 10_000, `missing ${kind} second clip`)
    if (CANNED_VOICE_CATALOG[kind].length > 1) {
      assert.notEqual(first.text, second.text, `${kind} should rotate`)
    }
  }
})
