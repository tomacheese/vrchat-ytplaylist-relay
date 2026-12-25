import { Router } from 'express'
import type { AppConfig } from '../config'
import { placeholderMediaDir, sessionPlaylist } from '../placeholder'

const SEGMENT_PATTERN = /^ph([0-9]|[1-5]\d)\.ts$/

/** Serves the placeholder segments and the per-session playlists (`../placeholder`). */
export function placeholderRouter(config: AppConfig): Router {
  const router = Router()

  router.get('/placeholder/segments/:file', (req, res) => {
    const { file } = req.params
    if (!SEGMENT_PATTERN.test(file)) {
      res.status(404).json({ error: 'invalid file' })
      return
    }
    res.sendFile(file, { root: placeholderMediaDir(config) })
  })

  router.get('/placeholder/:sessionId/live.m3u8', (req, res) => {
    const playlist = sessionPlaylist(req.params.sessionId)
    if (playlist === null) {
      res.status(404).json({ error: 'unknown session' })
      return
    }
    res.type('application/vnd.apple.mpegurl').send(Buffer.from(playlist))
  })

  return router
}
