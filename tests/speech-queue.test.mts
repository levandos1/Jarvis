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
