import { logger } from './logger'

/** The steps of a yt-dlp video resolution, in order. `auth` and `signature` only occur with cookies. */
export const RESOLVE_STAGES = [
  'connect',
  'playerInfo',
  'auth',
  'signature',
  'format',
] as const

export type ResolveStage = (typeof RESOLVE_STAGES)[number]

export interface ResolveProgress {
  /** True for the retry with cookies. */
  cookies: boolean
  stage: ResolveStage
}

/** Everything known about the latest attempt. */
export interface ResolveSnapshot extends ResolveProgress {
  /** Epoch ms; null while there is no attempt. */
  startedAt: number | null
  /** Finished stages, in ms; the last one reached finishes with the attempt. */
  durations: Partial<Record<ResolveStage, number>>
  /** How long the attempt without cookies took; null unless this is the retry. */
  firstAttemptMs: number | null
  /** Epoch ms; null while running. */
  endedAt: number | null
}

interface Attempt extends ResolveProgress {
  startedAt: number
  startedAtEpoch: number
  totalMs: number | null
  firstAttemptMs: number | null
  /** When each observed stage began, in ms from the start of the attempt. */
  reachedMs: Partial<Record<ResolveStage, number>>
}

/** Latest attempt by videoId. */
const progress = new Map<string, Attempt>()

export function startResolveAttempt(videoId: string, cookies: boolean): void {
  const previous = progress.get(videoId)
  progress.set(videoId, {
    cookies,
    stage: 'connect',
    startedAt: performance.now(),
    startedAtEpoch: Date.now(),
    totalMs: null,
    firstAttemptMs: cookies ? (previous?.totalMs ?? null) : null,
    reachedMs: { connect: 0 },
  })
}

/** Durations of the reached stages; the last one only once `totalMs` is known. */
function stageDurations(
  { reachedMs }: Attempt,
  totalMs: number | null
): Partial<Record<ResolveStage, number>> {
  const reached = RESOLVE_STAGES.filter(
    (stage) => reachedMs[stage] !== undefined
  )
  return Object.fromEntries(
    reached.flatMap((stage, i) => {
      const end = reachedMs[reached[i + 1]] ?? totalMs
      return end === null ? [] : [[stage, end - (reachedMs[stage] ?? 0)]]
    })
  )
}

/** Logs how long the attempt and each of its stages took; `last_stage` is where a failure stopped. */
export function finishResolveAttempt(
  videoId: string,
  outcome: string
):
  | { cookies: boolean; stageMs: Partial<Record<ResolveStage, number>> }
  | undefined {
  const attempt = progress.get(videoId)
  if (!attempt) return undefined
  const total = Math.round(performance.now() - attempt.startedAt)
  attempt.totalMs = total
  const stageMs = stageDurations(attempt, total)
  logger.info('ytdlp.resolve.attempt', 'yt-dlp resolve attempt finished', {
    video_id: videoId,
    attempt: attempt.cookies ? 2 : 1,
    cookies: attempt.cookies,
    outcome,
    duration_ms: total,
    last_stage: attempt.stage,
    stage_ms: stageMs,
  })
  return { cookies: attempt.cookies, stageMs }
}

/** The stage that a line of `yt-dlp -v` output announces, if any. */
function announcedStage(line: string, cookies: boolean): ResolveStage | null {
  if (line.includes('Downloading webpage')) return 'connect'
  if (line.includes('Solving JS challenges')) {
    return cookies ? 'signature' : null
  }
  if (
    line.includes('Downloading m3u8 information') ||
    line.startsWith('[info]')
  )
    return 'format'
  if (/Downloading .*client config/.test(line)) return 'playerInfo'
  if (/Downloading .*player API JSON/.test(line)) {
    // With cookies, this authenticated call is where the session gets checked.
    return cookies ? 'auth' : 'playerInfo'
  }
  return null
}

/** Advances the stage from one output line; a stage never moves backwards within an attempt. */
export function observeResolveLine(videoId: string, line: string): void {
  const current = progress.get(videoId)
  if (!current) return
  const stage = announcedStage(line, current.cookies)
  if (
    stage === null ||
    !(RESOLVE_STAGES.indexOf(stage) > RESOLVE_STAGES.indexOf(current.stage))
  ) {
    return
  }

  current.stage = stage
  current.reachedMs[stage] = Math.round(performance.now() - current.startedAt)
}

export function getResolveProgress(videoId: string): ResolveSnapshot {
  const attempt = progress.get(videoId)
  const totalMs = attempt?.totalMs ?? null
  return {
    cookies: attempt?.cookies ?? false,
    stage: attempt?.stage ?? 'connect',
    startedAt: attempt?.startedAtEpoch ?? null,
    durations: attempt ? stageDurations(attempt, totalMs) : {},
    firstAttemptMs: attempt?.firstAttemptMs ?? null,
    endedAt:
      attempt && totalMs !== null ? attempt.startedAtEpoch + totalMs : null,
  }
}

/** For tests: forgets all progress. */
export function clearResolveProgress(): void {
  progress.clear()
}
