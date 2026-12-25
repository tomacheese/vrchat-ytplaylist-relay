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

/** Latest observed progress by videoId. */
const progress = new Map<string, ResolveProgress>()

export function startResolveAttempt(videoId: string, cookies: boolean): void {
  progress.set(videoId, { cookies, stage: 'connect' })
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
  if (stage === null) return
  if (RESOLVE_STAGES.indexOf(stage) > RESOLVE_STAGES.indexOf(current.stage)) {
    progress.set(videoId, { ...current, stage })
  }
}

export function getResolveProgress(videoId: string): ResolveProgress {
  return progress.get(videoId) ?? { cookies: false, stage: 'connect' }
}

/** For tests: forgets all progress. */
export function clearResolveProgress(): void {
  progress.clear()
}
