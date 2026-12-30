import test from 'node:test'
import assert from 'node:assert/strict'
import { SpeechQueue } from '../src/main/speech-queue.ts'

test('SpeechQueue reports interrupted=false when a new say() completes after cancel()', async () => {
  const drainEnds: Array<{ spokeAny: boolean; interrupted: boolean }> = []
  let releaseFirst!: () => void
  let synthCount = 0

  const q = new SpeechQueue({
    tts: {
      isF5Voice: () => false,
      available: () => true,
      synth: async () => {
        synthCount++
        if (synthCount === 1) {
          await new Promise<void>((r) => { releaseFirst = r })
        }
        return Buffer.alloc(64)
      }
    } as any,
    f5: { state: 'ready', ensure: async () => {} } as any,
    uid: () => 'id',
    showVoiceLoading: () => {},
    clearVoiceLoading: () => {},
    onSubtitle: () => {},
    onShowHighlights: () => {},
    onClearHighlights: () => {},
    onSpoken: () => {},
    onPlay: async () => {},
    onMuteWait: async () => {},
    onDrainStart: () => {},
    onDrainEnd: (spokeAny, interrupted) => drainEnds.push({ spokeAny, interrupted })
  })

  const opts = { lang: 'ru' as const, voice: 'ru_RU-jarvis-medium', speed: 1, fx: false, volume: 1, ok: true, highlights: [] }
  const p1 = q.enqueue(['First'], opts)
  q.cancel()
  const p2 = q.enqueue(['Second'], opts)
  releaseFirst()
  await Promise.all([p1, p2])

  assert.equal(drainEnds.length, 1)
  assert.equal(drainEnds[0].spokeAny, true)
  assert.equal(drainEnds[0].interrupted, false)
})

test('SpeechQueue pause saves remaining sentences and resume finishes them', async () => {
  const played: string[] = []
  const resumed: string[] = []
  const drainEnds: Array<{ spokeAny: boolean; interrupted: boolean; paused: boolean }> = []
  const ducks: number[] = []
  let pauseCount = 0
  let releaseFirstPlay!: () => void

  const q = new SpeechQueue({
    tts: {
      isF5Voice: () => false,
      available: () => true,
      synth: async (txt: string) => Buffer.from(txt)
    } as any,
    f5: { state: 'ready', ensure: async () => {} } as any,
    uid: () => 'u' + played.length + resumed.length,
    showVoiceLoading: () => {},
    clearVoiceLoading: () => {},
    onSubtitle: () => {},
    onShowHighlights: () => {},
    onClearHighlights: () => {},
    onSpoken: () => {},
    onPlay: async (wav) => {
      const label = wav.toString()
      played.push(label)
      if (label === 'One') {
        await new Promise<void>((r) => { releaseFirstPlay = r })
      }
    },
    onPausePlayback: () => {
      pauseCount++
      releaseFirstPlay?.()
    },
    onResumePlayback: async (id) => {
      resumed.push(id)
    },
    onDuckPlayback: (g) => ducks.push(g),
    onMuteWait: async () => {},
    onDrainStart: () => {},
    onDrainEnd: (spokeAny, interrupted, paused) => drainEnds.push({ spokeAny, interrupted, paused })
  })

  const opts = { lang: 'ru' as const, voice: 'ru_RU-jarvis-medium', speed: 1, fx: false, volume: 1, ok: true, highlights: [] }
  const first = q.enqueue(['One', 'Two', 'Three'], opts)
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(q.pause('maybe'), true)
  await first
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(pauseCount, 1)
  assert.equal(q.hasPaused(), true)
  assert.equal(drainEnds[0].paused, true)
  assert.deepEqual(played, ['One'])

  assert.equal(q.resume(), true)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(resumed.length, 1)
  assert.deepEqual(played, ['One', 'Two', 'Three'])
  assert.equal(q.hasPaused(), false)

  // Expired pause clears cleanly
  assert.equal(q.hasPaused(0), false)
  q.cancel()
  assert.equal(ducks[ducks.length - 1], 1)
})
