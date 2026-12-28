import path from 'node:path'
import { Router } from 'express'
import type { AppConfig } from '../config'
import { sessionPlaylist, sessionSegment } from '../placeholder'

/** A player gives up on 410 at once; on 404 or 503 it re-requests the session playlist in a tight loop. */
const GONE_STATUS = 410

const SEGMENT_PATTERN = /^seg([0-9]|[1-5]\d)\.ts$/

/** Serves each placeholder session's playlist and segments (`../placeholder`). */
export function placeholderRouter(config: AppConfig): Router {
  const router = Router()

  router.get('/placeholder/:sessionId/live.m3u8', (req, res) => {
    Object.assign(res.locals, req.params)
    const playlist = sessionPlaylist(config, req.params.sessionId, req.ip ?? '')
    // A redirected player keeps polling this URL, so an unknown session must not loop it.
    if (playlist === null) {
      res.status(GONE_STATUS).json({ error: 'unknown session' })
      return
    }
    if (typeof playlist !== 'string') {
      if (playlist.redirectTo === null) {
        res.status(GONE_STATUS).json({ error: 'reconnect' })
      } else {
        res.redirect(302, playlist.redirectTo)
      }
      return
    }
    res.type('application/vnd.apple.mpegurl').send(Buffer.from(playlist))
  })

  router.get('/placeholder/:sessionId/:file', (req, res, next) => {
    Object.assign(res.locals, req.params)
    const match = SEGMENT_PATTERN.exec(req.params.file)
    if (!match) {
      res.status(404).json({ error: 'invalid file' })
      return
    }
    sessionSegment(config, req.params.sessionId, Number(match[1]))
      .then((file) => {
        if (file === null) {
          res.status(404).json({ error: 'unknown segment' })
          return
        }
        // With `root`, a dot directory above the data directory does not hide the file.
        res.sendFile(path.basename(file), { root: path.dirname(file) })
      })
      .catch(next)
  })

  return router
}
