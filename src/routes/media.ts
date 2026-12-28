import { Router } from 'express'
import { PLAYLIST_ID_PATTERN, isPlaylistAllowed } from '../config'
import type { AppConfig } from '../config'
import { isVideoUnplayable } from '../live-resolve'
import { resolveAndServe, resolveVideoInfoFor } from '../media-delivery'
import {
  getManifestForClient,
  pauseWarmups,
  resolveVideoIdForPosition,
  warmupsPaused,
} from '../refresh'
import type { ManifestTrack } from '../types'
import { isBotDetectionError, isPermanentVideoError } from '../ytdlp'

const POSITION_PATTERN = /^(\d+)(?:\.mp4)?$/
/** How long a track of unknown length, such as a live stream, stays the pick. */
const UNKNOWN_DURATION_HOLD_MS = 10 * 60_000
/** How long after a new pick a request for the previous one still counts as left over from it. */
const LEFTOVER_REQUEST_MS = 30_000
/** Lets the current track's own requests arrive first, and costs nothing for a quickly skipped pick. */
const PREFETCH_DELAY_MS = 30_000

interface Pick {
  position: number
  pickedAt: number
  until: number
  previous?: number
  /** Drawn ahead, so that it is already resolved when it starts. */
  next?: number
}

async function isUnplayable(
  config: AppConfig,
  playlistId: string,
  position: number
): Promise<boolean> {
  const resolved = await resolveVideoIdForPosition(config, playlistId, position)
  return 'videoId' in resolved && isVideoUnplayable(resolved.videoId)
}

function randomTrack(tracks: ManifestTrack[]): ManifestTrack {
  return tracks[Math.floor(Math.random() * tracks.length)]
}

/** Draws the track after `pick` and resolves it at background priority. */
function prefetchNext(
  config: AppConfig,
  picks: Map<string, Pick>,
  playlistId: string,
  tracks: ManifestTrack[],
  pick: Pick
): void {
  const isCurrent = (): boolean => picks.get(playlistId) === pick
  if (!isCurrent() || warmupsPaused()) return
  pick.next = randomTrack(tracks).position
  resolveVideoIdForPosition(config, playlistId, pick.next)
    .then(async (resolved) => {
      if ('videoId' in resolved) {
        await resolveVideoInfoFor(config, resolved.videoId, isCurrent, true)
      }
    })
    // The viewer's own request reports the failure.
    .catch((err: unknown) => {
      if (isBotDetectionError(err)) pauseWarmups()
      // The failure hold is shorter than a long track, so it cannot be relied on at the draw.
      if (isPermanentVideoError(err)) pick.next = undefined
    })
}

/**
 * The track all viewers of the Playlist get until it has run its length, so that a retry, a reload or
 * a late joiner does not split them. Only a track nobody can play is replaced early: after any other
 * failure some viewers may still be playing it through the fallback.
 */
async function pickTrack(
  config: AppConfig,
  picks: Map<string, Pick>,
  playlistId: string,
  tracks: ManifestTrack[]
): Promise<number> {
  const seen = picks.get(playlistId)
  const gone = seen && (await isUnplayable(config, playlistId, seen.position))
  const nextGone =
    seen?.next !== undefined &&
    (await isUnplayable(config, playlistId, seen.next))
  // Another request may have replaced it while this one waited.
  const pick = picks.get(playlistId)
  if (
    pick &&
    !(gone && pick === seen) &&
    Date.now() < pick.until &&
    tracks.some((track) => track.position === pick.position)
  ) {
    return pick.position
  }
  const ahead =
    nextGone && pick === seen
      ? undefined
      : tracks.find((track) => track.position === pick?.next)
  const { position, duration } = ahead ?? randomTrack(tracks)
  const drawn: Pick = {
    position,
    previous: pick?.position,
    pickedAt: Date.now(),
    until: Date.now() + (duration ? duration * 1000 : UNKNOWN_DURATION_HOLD_MS),
  }
  picks.set(playlistId, drawn)
  // With both on "redirect" nothing is ever resolved.
  if (config.vodDelivery !== 'redirect' || config.liveDelivery !== 'redirect') {
    setTimeout(() => {
      prefetchNext(config, picks, playlistId, tracks, drawn)
    }, PREFETCH_DELAY_MS).unref()
  }
  return position
}

/**
 * GET /{playlistId}/{position}
 * GET /{playlistId}/{position}.mp4
 *
 * If the Position Pool state has no entry for the position (e.g. first request), a yt-dlp Refresh is
 * attempted automatically, as in the Manifest Endpoint, before resolving again (`resolveVideoIdForPosition`).
 *
 * Delivery mode selection (Live/VOD detection, switching among `redirect`/`relay`/`proxy`) is
 * factored out as shared logic in `resolveAndServe` (`../media-delivery`).
 * The only difference from the direct-videoId endpoint (`../routes/video`) is how the Redirect URL
 * is built (`buildRedirectPath`), which points to the route serving republished files in Live "proxy" mode.
 */
export function mediaRouter(config: AppConfig): Router {
  const router = Router()
  // Viewers of a synced URL each request /random themselves.
  const picks = new Map<string, Pick>()

  // Must precede "/:playlistId/:positionFile", which would reject "random" as an invalid position.
  router.get('/:playlistId/random', (req, res, next) => {
    const { playlistId } = req.params
    if (!isPlaylistAllowed(config, playlistId)) {
      res.status(404).json({ error: 'unknown playlistId' })
      return
    }

    getManifestForClient(config, playlistId)
      .then(async ({ manifest, error = 'manifest not available yet' }) => {
        if (!manifest) {
          res.status(503).json({ error })
          return
        }
        const { tracks } = manifest
        if (tracks.length === 0) {
          res.status(404).json({ error: 'playlist has no tracks' })
          return
        }
        const position = await pickTrack(config, picks, playlistId, tracks)
        res.redirect(302, `/${encodeURIComponent(playlistId)}/${position}`)
      })
      .catch(next)
  })

  router.get('/:playlistId/:positionFile', (req, res) => {
    const { playlistId, positionFile } = req.params
    if (!isPlaylistAllowed(config, playlistId)) {
      res.status(404).json({ error: 'unknown playlistId' })
      return
    }

    const match = POSITION_PATTERN.exec(positionFile)
    if (!match) {
      res.status(404).json({ error: 'invalid position' })
      return
    }
    const position = Number(match[1])

    // The function passed to the Router is not async; errors are handled by .catch() at the end of the
    // Promise chain (Express 4 handlers are expected to return void; avoids no-misused-promises).
    resolveVideoIdForPosition(config, playlistId, position)
      .then((resolved) => {
        if ('error' in resolved) {
          // A transient Refresh failure (e.g. yt-dlp error) is 502; only a position that truly
          // does not exist is 404 (consistent with the 502 on `getOrDownload` failure).
          const status = resolved.reason === 'refresh_failed' ? 502 : 404
          res.status(status).json({ error: resolved.error })
          return
        }
        const { videoId } = resolved
        // A track chosen by hand is what the viewers watch now.
        const pick = picks.get(playlistId)
        if (
          pick &&
          position !== pick.position &&
          (position !== pick.previous ||
            Date.now() - pick.pickedAt >= LEFTOVER_REQUEST_MS)
        ) {
          picks.delete(playlistId)
        }

        resolveAndServe(
          config,
          videoId,
          {
            track: { playlistId, position },
            // playlistId is already allowlisted by the caller (isPlaylistAllowed).
            // Static analysis tools cannot track that safety across the function boundary,
            // so re-validate the format explicitly right before building the Redirect target,
            // then encode it.
            buildRedirectPath: (file) =>
              PLAYLIST_ID_PATTERN.test(playlistId)
                ? `/${encodeURIComponent(playlistId)}/${position}/live/${encodeURIComponent(file)}`
                : null,
          },
          res
        )
      })
      .catch((err: unknown) => {
        res.status(502).json({
          error: `failed to resolve position: ${(err as Error).message}`,
        })
      })
  })

  return router
}
