const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player'
const CLIENT_VERSION = '2.20261201.00.00'
const TIMEOUT_MS = 3000

/** The parts of an Innertube player response that tell a finished, fixed-length video from the rest. */
interface PlayerResponse {
  videoDetails?: {
    isLive?: unknown
    lengthSeconds?: unknown
    title?: unknown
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

/**
 * Lightweight check (about 0.2 s, no cookies) used only to decide whether to serve the placeholder;
 * yt-dlp stays authoritative. Every failure means "undetermined", which is null like a non-VOD.
 */
export async function checkVod(
  videoId: string
): Promise<{ title: string } | null> {
  try {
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
    if (!res.ok) return null
    const body = (await res.json()) as PlayerResponse
    if (!isVodResponse(body)) return null
    const title = body.videoDetails?.title
    return { title: typeof title === 'string' ? title : '' }
  } catch {
    return null
  }
}
