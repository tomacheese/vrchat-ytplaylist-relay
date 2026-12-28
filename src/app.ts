import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import express, { type Express } from 'express'
import type { NextFunction, Request, Response } from 'express'
import { VIDEO_ID_PATTERN } from './config'
import type { AppConfig } from './config'
import { logger, normalizeError } from './logger'
import { adminRouter } from './routes/admin'
import { healthRouter } from './routes/health'
import { liveRouter } from './routes/live'
import { manifestRouter } from './routes/manifest'
import { mediaRouter } from './routes/media'
import { placeholderRouter } from './routes/placeholder'
import { rootRouter } from './routes/root'
import { videoRouter } from './routes/video'

const SESSION_ID_PATTERN = /^[\da-f-]{36}$/
const SEGMENT_FILE_PATTERN = /^(?:live|seg)\d*\.ts$/
/** New on every start, so a viewer tag cannot be traced back to an address or across restarts. */
const VIEWER_SALT = randomBytes(32)

/** Groups one client's requests in the logs without recording its address. */
function viewerTag(req: Request): string {
  const address = req.get('cf-connecting-ip') ?? req.socket.remoteAddress ?? ''
  return createHmac('sha256', VIEWER_SALT)
    .update(address)
    .digest('hex')
    .slice(0, 8)
}

/** Returns the Express route template, never exposing the raw request path when unresolved. */
function routeTemplate(req: Request): string {
  const matchedRoute = req.route as unknown as { path?: unknown } | undefined
  const routePath = matchedRoute?.path
  const mountedPath: unknown = req.baseUrl
  const baseUrl = typeof mountedPath === 'string' ? mountedPath : ''
  if (typeof routePath === 'string') return `${baseUrl}${routePath}`
  if (Array.isArray(routePath)) return `${baseUrl}${routePath.join('|')}`
  return 'unmatched'
}

function relayTarget(req: Request, res: Response): Record<string, string> {
  // Not set for a request that matched no route.
  const params = req.params as Record<string, string> | undefined
  // A route addressed by position puts the video it resolved in `res.locals`.
  const videoId = params?.videoId ?? String(res.locals.videoId ?? '')
  const sessionId = params?.sessionId ?? ''
  const file = params?.file ?? ''
  return {
    ...(VIDEO_ID_PATTERN.test(videoId) && { video_id: videoId }),
    ...(SESSION_ID_PATTERN.test(sessionId) && { session_id: sessionId }),
    ...(SEGMENT_FILE_PATTERN.test(file) && { segment: file }),
  }
}

export function createApp(config: AppConfig): Express {
  const app = express()
  app.set('trust proxy', config.trustProxy)
  app.disable('x-powered-by')

  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID()
    const startedAt = performance.now()
    // Taken now: a closed socket no longer has an address.
    const viewer = viewerTag(req)
    res.setHeader('X-Request-Id', requestId)

    logger.withContext({ request_id: requestId }, () => {
      res.once('finish', () => {
        const route = routeTemplate(req)
        const isHealthCheck = req.method === 'GET' && route === '/health'
        const isRelayRequest = [
          '/live/:videoId/:file',
          '/:playlistId/:position/live/:file',
          '/placeholder/:sessionId/live.m3u8',
          '/placeholder/:sessionId/:file',
        ].includes(route)
        const target = relayTarget(req, res)
        // Players poll the playlists every few seconds; the segments tell where they are.
        const isPlaylistPoll = isRelayRequest && !target.segment
        const statusCode = res.statusCode
        if ((isHealthCheck || isPlaylistPoll) && statusCode < 400) return

        const fields = {
          method: req.method,
          route,
          status_code: statusCode,
          duration_ms: Math.round(performance.now() - startedAt),
          viewer,
          // Ties a segment or a playback error to its video or session; the raw path is never logged.
          ...((isRelayRequest || statusCode >= 400) && target),
        }
        const message = 'HTTP request completed'
        if (statusCode >= 500) {
          logger.error('http.request.completed', message, fields)
        } else if (statusCode >= 400) {
          logger.warn('http.request.completed', message, fields)
        } else {
          logger.info('http.request.completed', message, fields)
        }
      })

      res.once('close', () => {
        if (res.writableFinished) return
        logger.warn('http.request.aborted', 'HTTP request was aborted', {
          method: req.method,
          route: 'incomplete',
          viewer,
          duration_ms: Math.round(performance.now() - startedAt),
        })
      })

      next()
    })
  })

  app.use(express.json())

  app.use(rootRouter(config))
  app.use(healthRouter(config))
  app.use(adminRouter(config))
  // Register manifest.json ("/:playlistId/manifest.json") and live
  // ("/:playlistId/:position/live/:file", "/live/:videoId/:file")
  // before media ("/:playlistId/:positionFile"). Media only accepts
  // "\d+" with an optional ".mp4", so it would not swallow these by mistake, but we keep the order as well,
  // following the convention of registering more specific paths first.
  // video ("/video/:videoIdParam") has the same two-segment shape as media.
  // If it were registered after media, media would take it as playlistId="video"
  // and it would be permanently unreachable.
  app.use(manifestRouter(config))
  app.use(liveRouter(config))
  app.use(placeholderRouter(config))
  app.use(videoRouter(config))
  app.use(mediaRouter(config))

  app.use(
    (
      error: unknown,
      req: Request,
      _res: Response,
      next: NextFunction
    ): void => {
      const route = routeTemplate(req)
      const errorStatus =
        typeof error === 'object' && error !== null && 'status' in error
          ? error.status
          : typeof error === 'object' && error !== null && 'statusCode' in error
            ? error.statusCode
            : 500
      const statusCode = typeof errorStatus === 'number' ? errorStatus : 500
      const fields = {
        method: req.method,
        route,
        status_code: statusCode,
        error: normalizeError(error),
      }
      if (statusCode < 500) {
        logger.warn('http.request.failed', 'HTTP request failed', fields)
      } else {
        logger.error(
          'http.request.failed',
          'HTTP request handler failed',
          fields
        )
      }
      next(error)
    }
  )

  return app
}
