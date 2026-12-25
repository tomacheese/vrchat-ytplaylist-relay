import path from 'node:path'
import { Router } from 'express'
import type { AppConfig } from '../config'
import { DISCONNECT, sessionPlaylist, sessionSegment } from '../placeholder'

/** A player gives up on 410 at once; on 404 or 503 it re-requests the session playlist in a tight loop. */
const DISCONNECT_STATUS = 410

const SEGMENT_PATTERN = /^seg([0-9]|[1-5]\d)\.ts$/

/** Serves each placeholder session's playlist and segments (`../placeholder`). */
export function placeholderRouter(config: AppConfig): Router {
  const router = Router()

  router.get('/placeholder/:sessionId/live.m3u8', (req, res) => {
    const playlist = sessionPlaylist(req.params.sessionId, req.ip ?? '')
    if (playlist === DISCONNECT) {
      res.status(DISCONNECT_STATUS).json({ error: 'reconnect' })
      return
    }
    if (playlist === null) {
      res.status(404).json({ error: 'unknown session' })
      return
    }
    res.type('application/vnd.apple.mpegurl').send(Buffer.from(playlist))
  })

  router.get('/placeholder/:sessionId/:file', (req, res, next) => {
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
