import { Router } from 'express'
import { PLAYLIST_ID_PATTERN, isPlaylistAllowed } from '../config'
import type { AppConfig } from '../config'
import { isResolutionHeld } from '../live-resolve'
import { resolveAndServe } from '../media-delivery'
import { recentlyFailed } from '../placeholder'
import { getManifestForClient, resolveVideoIdForPosition } from '../refresh'
import type { ManifestTrack } from '../types'

const POSITION_PATTERN = /^(\d+)(?:\.mp4)?$/
/** How long a track of unknown length, such as a live stream, stays the pick. */
const UNKNOWN_DURATION_HOLD_MS = 10 * 60_000

interface Pick {
  position: number
  until: number
}

async function isBroken(
  config: AppConfig,
  playlistId: string,
  position: number
): Promise<boolean> {
  const resolved = await resolveVideoIdForPosition(config, playlistId, position)
  return (
    'videoId' in resolved &&
    (isResolutionHeld(resolved.videoId) ||
      recentlyFailed(config, resolved.videoId))
  )
}

/**
 * The track all viewers of the Playlist get until it has run its length, so that a retry, a reload or
 * a late joiner does not split them. A track that cannot be played is replaced at once.
 */
async function pickTrack(
  config: AppConfig,
  picks: Map<string, Pick>,
  playlistId: string,
  tracks: ManifestTrack[]
): Promise<number> {
  const previous = picks.get(playlistId)
  const broken =
    previous && (await isBroken(config, playlistId, previous.position))
  // Another request may have replaced it while this one waited.
  if (broken && picks.get(playlistId) === previous) picks.delete(playlistId)
  const pick = picks.get(playlistId)
  if (
    pick &&
    Date.now() < pick.until &&
    tracks.some((track) => track.position === pick.position)
  ) {
    return pick.position
  }
  const { position, duration } =
    tracks[Math.floor(Math.random() * tracks.length)]
  picks.set(playlistId, {
    position,
    until: Date.now() + (duration ? duration * 1000 : UNKNOWN_DURATION_HOLD_MS),
  })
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
        if (picks.get(playlistId)?.position !== position) {
          picks.delete(playlistId)
        }

        resolveAndServe(
          config,
          videoId,
          {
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
