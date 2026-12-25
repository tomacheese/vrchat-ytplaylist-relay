const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player'
const CLIENT_VERSION = '2.20261201.00.00'
const TIMEOUT_MS = 3000

/** The parts of an Innertube player response that tell a plain VOD from live / upcoming / archive. */
interface PlayerResponse {
  videoDetails?: { isLive?: unknown; isLiveContent?: unknown }
  microformat?: {
    playerMicroformatRenderer?: { liveBroadcastDetails?: unknown }
  }
  playabilityStatus?: { status?: unknown; liveStreamability?: unknown }
}

/**
 * True only when the response positively identifies a plain VOD. `status` need not be `OK`: an old
 * client version can yield `UNPLAYABLE` while `videoDetails` is still valid.
 */
function isVodResponse(body: PlayerResponse): boolean {
  const details = body.videoDetails
  const microformat = body.microformat?.playerMicroformatRenderer
  const playability = body.playabilityStatus
  return (
    details?.isLiveContent === false &&
    details.isLive !== true &&
    microformat !== undefined &&
    microformat.liveBroadcastDetails === undefined &&
    typeof playability?.status === 'string' &&
    playability.status !== 'LIVE_STREAM_OFFLINE' &&
    playability.liveStreamability === undefined
  )
}

/**
 * Lightweight check (about 0.2 s, no cookies) used only to decide whether to serve the placeholder;
 * yt-dlp stays authoritative. Every failure means "undetermined", which is false.
 */
export async function isConfirmedVod(videoId: string): Promise<boolean> {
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
    return res.ok && isVodResponse((await res.json()) as PlayerResponse)
  } catch {
    return false
  }
}
