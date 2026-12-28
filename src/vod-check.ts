const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player'
const CLIENT_VERSION = '2.20261201.00.00'
const TIMEOUT_MS = 3000
/** How long a verdict is reused; long enough for the players of one world to ask, short enough to follow changes. */
const CACHE_TTL_MS = 45_000

/** The parts of an Innertube player response that tell a finished, fixed-length video from the rest. */
interface PlayerResponse {
  videoDetails?: {
    isLive?: unknown
    lengthSeconds?: unknown
    title?: unknown
    author?: unknown
  }
  microformat?: {
    playerMicroformatRenderer?: {
      liveBroadcastDetails?: { isLiveNow?: unknown; endTimestamp?: unknown }
    }
  }
  playabilityStatus?: { status?: unknown }
}

/**
 * True only when the response positively identifies a fixed-length video, including ended premieres
 * and stream archives. `isLiveContent` is not used because it differs between those two. `status` need
 * not be `OK`: an old client version can yield `UNPLAYABLE` while `videoDetails` is still valid.
 */
function isVodResponse(body: PlayerResponse): boolean {
  const details = body.videoDetails
  const microformat = body.microformat?.playerMicroformatRenderer
  const broadcast = microformat?.liveBroadcastDetails
  const status = body.playabilityStatus?.status
  return (
    details !== undefined &&
    details.isLive !== true &&
    Number(details.lengthSeconds) > 0 &&
    microformat !== undefined &&
    (broadcast === undefined ||
      (broadcast.isLiveNow !== true &&
        typeof broadcast.endTimestamp === 'string')) &&
    typeof status === 'string' &&
    status !== 'LIVE_STREAM_OFFLINE'
  )
}

/** What one answer of the player API says. `verdict` is null when it confirms neither. */
export interface CheckResult {
  verdict: 'vod' | 'live' | null
  title?: string
  channel?: string
  lengthSeconds?: number
}

/** Running and recent checks by videoId; `expiresAt` is infinite while one is running. */
const checks = new Map<
  string,
  { result: Promise<CheckResult | null>; expiresAt: number }
>()

/** Asks the player API once. Throws when it gives no answer. */
async function fetchVerdict(videoId: string): Promise<CheckResult> {
  const res = await fetch(PLAYER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      context: {
        client: { clientName: 'WEB', clientVersion: CLIENT_VERSION },
      },
      videoId,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
  const body = (await res.json()) as PlayerResponse
  const live =
    body.videoDetails?.isLive === true ||
    body.microformat?.playerMicroformatRenderer?.liveBroadcastDetails
      ?.isLiveNow === true
  const { title, author, lengthSeconds } = body.videoDetails ?? {}
  const result: CheckResult = {
    verdict: live ? 'live' : isVodResponse(body) ? 'vod' : null,
  }
  if (typeof title === 'string' && title !== '') result.title = title
  if (typeof author === 'string' && author !== '') result.channel = author
  if (Number(lengthSeconds) > 0) result.lengthSeconds = Number(lengthSeconds)
  return result
}

/**
 * Lightweight check (about 0.2 s, no cookies) that decides whether to serve the placeholder and names
 * the video on it; yt-dlp stays authoritative. A request that gets no answer resolves null.
 * Concurrent calls share one request, and an answer is reused for `CACHE_TTL_MS`; failures are not.
 */
export function checkVod(videoId: string): Promise<CheckResult | null> {
  const now = Date.now()
  for (const [id, { expiresAt }] of checks) {
    if (expiresAt <= now) checks.delete(id)
  }
  const existing = checks.get(videoId)
  if (existing) return existing.result

  const check = {
    result: Promise.resolve<CheckResult | null>(null),
    expiresAt: Infinity,
  }
  checks.set(videoId, check)
  check.result = fetchVerdict(videoId)
    .then((verdict) => {
      check.expiresAt = Date.now() + CACHE_TTL_MS
      return verdict
    })
    .catch(() => {
      checks.delete(videoId)
      return null
    })
  return check.result
}

/** For tests: forgets every check. */
export function clearVodChecks(): void {
  checks.clear()
}
