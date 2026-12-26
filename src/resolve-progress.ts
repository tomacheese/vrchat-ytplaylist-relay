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

interface Attempt extends ResolveProgress {
  startedAt: number
  /** When each observed stage began, in ms from the start of the attempt. */
  reachedMs: Partial<Record<ResolveStage, number>>
}

/** Latest attempt by videoId. */
const progress = new Map<string, Attempt>()

export function startResolveAttempt(videoId: string, cookies: boolean): void {
  progress.set(videoId, {
    cookies,
    stage: 'connect',
    startedAt: performance.now(),
    reachedMs: { connect: 0 },
  })
}

/** Logs how long the attempt and each of its stages took; `last_stage` is where a failure stopped. */
export function finishResolveAttempt(videoId: string, outcome: string): void {
  const attempt = progress.get(videoId)
  if (!attempt) return
  const total = Math.round(performance.now() - attempt.startedAt)
  const reached = RESOLVE_STAGES.filter(
    (stage) => attempt.reachedMs[stage] !== undefined
  )
  const stageMs = Object.fromEntries(
    reached.map((stage, i) => [
      stage,
      (attempt.reachedMs[reached[i + 1]] ?? total) -
        (attempt.reachedMs[stage] ?? 0),
    ])
  )
  logger.info('ytdlp.resolve.attempt', 'yt-dlp resolve attempt finished', {
    video_id: videoId,
    attempt: attempt.cookies ? 2 : 1,
    cookies: attempt.cookies,
    outcome,
    duration_ms: total,
    last_stage: attempt.stage,
    stage_ms: stageMs,
  })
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

export function getResolveProgress(videoId: string): ResolveProgress {
  const attempt = progress.get(videoId)
  return {
    cookies: attempt?.cookies ?? false,
    stage: attempt?.stage ?? 'connect',
  }
}

/** For tests: forgets all progress. */
export function clearResolveProgress(): void {
  progress.clear()
}
