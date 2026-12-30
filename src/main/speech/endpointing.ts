// Pure speech endpointing policy shared by the speech worker and unit tests.
export type SpeechMode = 'wake' | 'command'

export const VAD_MIN_SILENCE_SEC = 1.5

export const COMMAND_END_BASE_MS = 1150
export const COMMAND_END_MAX_MS = 1500
export const COMMAND_END_SLOPE = 0.05

export const WAKE_END_BASE_MS = 850
export const WAKE_END_MAX_MS = 1100
export const WAKE_END_SLOPE = 0.04

export const WAKE_HIT_END_BASE_MS = 950
export const WAKE_HIT_END_MAX_MS = 1250
export const WAKE_HIT_END_SLOPE = 0.04

export const BARGE_END_BASE_MS = 750
export const BARGE_END_MAX_MS = 1050
export const BARGE_END_SLOPE = 0.04
export const BARGE_MIN_RMS = 0.015
export const BARGE_MIN_SPEECH_MS = 320

export const MIN_UTTERANCE_MS = 450
export const QUIET_PEAK_MIN = 0.008
export const QUIET_FLOOR = 0.003
export const QUIET_PEAK_RATIO = 0.14
export const PEAK_DECAY = 0.997

export const COMMAND_CAP_MS = 70_000
export const WAKE_CAP_MS = 12_000
export const ECHO_GUARD_MS = 300

export const SMART_TURN_TRIGGER_MS = 380
export const SMART_TURN_COMPLETE_PROB = 0.65
export const SMART_TURN_INCOMPLETE_PROB = 0.35
export const SMART_TURN_EXTRA_PATIENCE_MS = 1200
export const SMART_TURN_MAX_END_MS = 2800

export function computeEndMs(mode: SpeechMode, uttMs: number, wakeHit: boolean, bargeHit = false): number {
  if (mode === 'command') {
    return Math.min(COMMAND_END_MAX_MS, COMMAND_END_BASE_MS + uttMs * COMMAND_END_SLOPE)
  }
  if (bargeHit) {
    return Math.min(BARGE_END_MAX_MS, BARGE_END_BASE_MS + uttMs * BARGE_END_SLOPE)
  }
  if (wakeHit) {
    return Math.min(WAKE_HIT_END_MAX_MS, WAKE_HIT_END_BASE_MS + uttMs * WAKE_HIT_END_SLOPE)
  }
  return Math.min(WAKE_END_MAX_MS, WAKE_END_BASE_MS + uttMs * WAKE_END_SLOPE)
}

export function utteranceCapMs(mode: SpeechMode, wakeHit: boolean): number {
  return mode === 'command' || wakeHit ? COMMAND_CAP_MS : WAKE_CAP_MS
}

export function isQuietFrame(detected: boolean, rmsValue: number, peak: number): boolean {
  return !detected || (peak > QUIET_PEAK_MIN && rmsValue < Math.max(QUIET_FLOOR, peak * QUIET_PEAK_RATIO))
}

export interface EndpointerInput {
  rms: number
  detected: boolean
  mode: SpeechMode
  wakeHit: boolean
  bargeHit?: boolean
  chunkMs: number
  uttDurationMs: number
}

export interface EndpointerStep {
  shouldEnd: boolean
  endMs: number
  quietMs: number
}

/** Tracks adaptive energy + VAD silence per utterance so natural breaths do not cut speech off. */
export class UtteranceEndpointer {
  peak = 0
  quietRun = 0
  speechChunks = 0
  extraPatienceMs = 0

  reset(): void {
    this.peak = 0
    this.quietRun = 0
    this.speechChunks = 0
    this.extraPatienceMs = 0
  }

  setExtraPatience(ms: number): void {
    this.extraPatienceMs = Math.max(0, ms)
  }

  clearExtraPatience(): void {
    this.extraPatienceMs = 0
  }

  step(input: EndpointerInput): EndpointerStep {
    this.peak = Math.max(this.peak * PEAK_DECAY, input.rms)
    this.speechChunks++
    const quiet = isQuietFrame(input.detected, input.rms, this.peak)
    if (quiet) {
      this.quietRun++
    } else {
      this.quietRun = 0
      this.extraPatienceMs = 0
    }
    const uttMs = this.speechChunks * input.chunkMs
    const baseEndMs = computeEndMs(input.mode, uttMs, input.wakeHit, !!input.bargeHit)
    const endMs = this.extraPatienceMs > 0 ? Math.min(SMART_TURN_MAX_END_MS, baseEndMs + this.extraPatienceMs) : baseEndMs
    const quietMs = this.quietRun * input.chunkMs
    const capMs = utteranceCapMs(input.mode, input.wakeHit)
    const shouldEnd = (quietMs >= endMs && uttMs > MIN_UTTERANCE_MS) || input.uttDurationMs > capMs
    return { shouldEnd, endMs, quietMs }
  }
}
