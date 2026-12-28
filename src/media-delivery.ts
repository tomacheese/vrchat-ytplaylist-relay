import path from 'node:path'
import type { Response } from 'express'
import type { AppConfig, DeliveryMechanism } from './config'
import { muxSource } from './dash'
import { ensureLiveRelay } from './live-relay'
import { resolveVideoInfo } from './live-resolve'
import type { ResolvedVideoInfo } from './live-resolve'
import {
  getFreshOrStale,
  getOrDownload,
  triggerBackgroundDownload,
} from './media-cache'
import { logger } from './logger'
import {
  capturedSession,
  choosePlaceholder,
  markDirectPlay,
  isSessionAwaited,
  recentlyFailed,
} from './placeholder'
import type { TrackRef } from './placeholder-info'
import { ResolveAbandonedError } from './resolve-queue'

/**
 * Info for building the redirect URL to the republished-file route in Live proxy mode.
 * `buildRedirectPath` may return `null` if it cannot build one (e.g. `media.ts` revalidation of
 * `PLAYLIST_ID_PATTERN` failed).
 * In that case `resolveAndServe` responds 404 (`{ error: 'unknown playlistId' }`).
 */
export interface LiveProxyTarget {
  /** The Playlist slot the request came through, shown on the placeholder. */
  track?: TrackRef
  buildRedirectPath: (playlistFileName: string) => string | null
}

/**
 * 302-redirects to the YouTube watch URL for the resolved videoId.
 * Used by the "redirect" mechanism and by the `DELIVERY_FALLBACK=youtube` failure policy.
 */
function redirectToYoutube(res: Response, videoId: string): void {
  res.redirect(
    302,
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
  )
}

/** 302-redirects to a placeholder session's playlist. */
function redirectToSession(res: Response, sessionId: string): void {
  res.redirect(302, `/placeholder/${sessionId}/live.m3u8`)
}

/** Resolves a videoId using the yt-dlp options from `config` (thin wrapper over `resolveVideoInfo`). */
export function resolveVideoInfoFor(
  config: AppConfig,
  videoId: string,
  wanted: () => boolean,
  background = false
): Promise<ResolvedVideoInfo> {
  return resolveVideoInfo(videoId, {
    ytdlpPath: config.ytdlpPath,
    potBaseUrl: config.ytdlpPotBaseUrl,
    trackProgress: config.placeholderPlaylist && config.vodDelivery === 'relay',
    statsDir: config.dataDir,
    cookiesFile: config.ytdlpCookiesFile,
    cookiesTimeoutMs: config.ytdlpCookiesTimeoutMs,
    timeoutMs: config.ytdlpTimeoutMs,
    cacheTtlMs: config.manifestCacheTtlMs,
    vodCacheTtlMs: config.vodResolveCacheTtlMs,
    maxConcurrent: config.ytdlpMaxResolves,
    background,
    wanted,
  })
}

/**
 * The single failure policy: with `DELIVERY_FALLBACK=youtube` redirect to YouTube, otherwise respond 502.
 * `message` is the 502 body text and the log message; `mode` is the mechanism that failed.
 */
function fail(
  config: AppConfig,
  videoId: string,
  res: Response,
  mode: DeliveryMechanism,
  message: string,
  err?: Error
): void {
  if (config.deliveryFallback === 'youtube') {
    logger.warn(
      'media.delivery.fallback',
      `${message}; redirecting to YouTube`,
      { video_id: videoId, mode, fallback: 'youtube', error: err }
    )
    redirectToYoutube(res, videoId)
    return
  }
  res.status(502).json({ error: message })
  logger.error('media.delivery.failed', message, {
    video_id: videoId,
    mode,
    error: err,
  })
}

/** VOD "proxy" delivery: download (or reuse) the cached file and serve it. */
function serveVodProxy(
  config: AppConfig,
  videoId: string,
  res: Response
): void {
  getOrDownload(config, videoId)
    .then((filePath) => {
      res.sendFile(path.resolve(filePath))
    })
    .catch((err: unknown) => {
      fail(
        config,
        videoId,
        res,
        'proxy',
        `failed to fetch video: ${(err as Error).message}`,
        err instanceof Error ? err : new Error(String(err))
      )
    })
}

/**
 * Starts the republish (live ffmpeg, or the VOD mux session) via ensureLiveRelay() and 302s to the
 * republished-file route built by `liveProxyTarget`. If `buildRedirectPath` returns `null` (e.g. the
 * caller's playlistId revalidation failed), respond 404. A start failure calls `onFailure`.
 */
function serveRepublish(
  config: AppConfig,
  videoId: string,
  liveProxyTarget: LiveProxyTarget,
  res: Response,
  onFailure: (message: string, error?: Error) => void
): void {
  ensureLiveRelay(config, videoId)
    .then((result) => {
      if ('error' in result) {
        onFailure(result.error)
        return
      }
      const redirectPath = liveProxyTarget.buildRedirectPath(
        result.playlistFileName
      )
      if (redirectPath === null) {
        res.status(404).json({ error: 'unknown playlistId' })
        return
      }
      res.redirect(302, redirectPath)
    })
    .catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err))
      onFailure(`failed to start live relay: ${error.message}`, error)
    })
}

/**
 * "relay" delivery. Without an HLS manifest or DASH streams the failure policy applies.
 * If a single AVC1 variant with audio was found, 302 to its URL.
 * Otherwise (YouTube VOD keeps audio in a separate rendition and the AVC1 variant is video-only,
 * so AVPro would play silently) mux segments with audio into MPEG-TS via ffmpeg and serve them
 * (same route as Live "proxy"; see `vod-relay.ts`). A VOD with only DASH streams is muxed the same way.
 */
function serveRelay(
  config: AppConfig,
  videoId: string,
  liveProxyTarget: LiveProxyTarget,
  info: ResolvedVideoInfo,
  res: Response
): void {
  if (muxSource(info) !== null) {
    serveRepublish(config, videoId, liveProxyTarget, res, (message, error) => {
      fail(config, videoId, res, 'relay', message, error)
    })
    return
  }
  if (!info.hlsMasterManifestUrl) {
    fail(config, videoId, res, 'relay', 'failed to resolve HLS manifest')
    return
  }
  res.redirect(302, info.hlsMasterManifestUrl)
}

/**
 * Live "proxy" delivery. If the local republish cannot start, falls back to "relay" (302 to the resolved
 * manifest) when one exists, and only then applies the failure policy.
 */
function serveLiveProxy(
  config: AppConfig,
  videoId: string,
  liveProxyTarget: LiveProxyTarget,
  info: ResolvedVideoInfo,
  res: Response
): void {
  serveRepublish(config, videoId, liveProxyTarget, res, (message, error) => {
    if (info.hlsMasterManifestUrl) {
      logger.warn(
        'media.delivery.fallback',
        `${message}; redirecting to the resolved manifest`,
        {
          video_id: videoId,
          mode: 'proxy',
          fallback: 'relay',
          error,
        }
      )
      res.redirect(302, info.hlsMasterManifestUrl)
      return
    }
    fail(config, videoId, res, 'proxy', message, error)
  })
}

/**
 * Picks the delivery mechanism for a videoId (VOD vs Live, `redirect`/`relay`/`proxy`) and writes the
 * response directly. Shared by `src/routes/media.ts` (via playlist/position) and `src/routes/video.ts`
 * (direct videoId).
 *
 * Mechanisms:
 * - "redirect": serve no bytes; just 302-redirect to the YouTube video.
 *   VRChat's AVProVideoPlayer understands youtube.com URLs natively, but the restricted yt-dlp
 *   bundled with VRChat sometimes fails to resolve direct googlevideo.com links and cannot play.
 * - "relay": 302-redirect to the HLS manifest URL resolved by yt-dlp (a single AVC1 variant with audio).
 *   Without a single variant, Live redirects to YouTube's raw master manifest URL.
 *   For VOD the audio is a separate rendition and AVPro would play silently, so segments are muxed
 *   into MPEG-TS with audio and served (same republish route as Live "proxy"). A VOD without HLS
 *   is muxed the same way from its DASH streams.
 * - "proxy" (VOD): the backend downloads and caches the video with yt-dlp (media-cache.ts)
 *   and serves the bytes itself. The response blocks until the download finishes,
 *   so it may exceed the client timeout.
 * - "proxy" (Live): the backend republishes the HLS locally with ffmpeg (live-relay.ts) and
 *   302-redirects to the route built by `liveProxyTarget`; on failure it falls back to "relay".
 *
 * `VOD_BACKGROUND_CACHE` (VOD "relay" only): serve a cached file when present, otherwise start the
 * download in the background and answer with the "relay" response.
 *
 * `PLACEHOLDER_PLAYLIST` (VOD "relay" only): a slow resolution of a confirmed VOD is answered with a
 * placeholder session instead (`placeholder.ts`).
 *
 * Failures (resolve error, no usable stream, relay setup, VOD download) follow `DELIVERY_FALLBACK`, whatever
 * the video kind, so the policy never depends on knowing the kind first.
 *
 * For VOD "proxy" and the background cache, while a TTL-expired file is being re-downloaded, the previously
 * valid completed cache file keeps being served ("stale-while-revalidate", `getFreshOrStale`),
 * with no blocking or redirect fallback. Once the re-download finishes, later requests get the new file.
 *
 * @param liveProxyTarget How to build the redirect URL to the republished-file route (Live "proxy", and
 *   "relay" for VOD whose audio is a separate rendition). The redirect path differs by caller
 *   (playlist/position vs direct videoId), so the caller injects it.
 */
export function resolveAndServe(
  config: AppConfig,
  videoId: string,
  liveProxyTarget: LiveProxyTarget,
  res: Response
): void {
  logger.withContext(
    {
      operation: 'media.delivery',
      operation_id: logger.newOperationId(),
    },
    () => {
      const startedAt = performance.now()
      let mode: DeliveryMechanism = config.vodDelivery
      let isLive: boolean | undefined
      let videoDurationSeconds: number | undefined
      let sessionId: string | undefined
      res.once('finish', () => {
        // A session redirect has the placeholder prefix; any other success plays without it.
        if (sessionId === undefined && res.statusCode < 400) {
          markDirectPlay(videoId, videoDurationSeconds)
        }
        const fields = {
          video_id: videoId,
          mode,
          is_live: isLive,
          status_code: res.statusCode,
          session_id: sessionId,
          video_duration_seconds: videoDurationSeconds,
          duration_ms: Math.round(performance.now() - startedAt),
        }
        if (res.statusCode >= 500) {
          logger.error(
            'media.delivery.completed',
            'Media delivery failed',
            fields
          )
        } else {
          logger.info(
            'media.delivery.completed',
            'Media delivery completed',
            fields
          )
        }
      })

      const placeholder =
        config.placeholderPlaylist && config.vodDelivery === 'relay'
      const clientIp = res.req.ip ?? ''
      // Before the cached file: a download finishing mid-session must not switch a captured player.
      if (placeholder) {
        const captured = capturedSession(config, videoId, clientIp)
        if (captured !== null) {
          sessionId = captured
          redirectToSession(res, captured)
          return
        }
      }

      if (
        config.vodDelivery === 'proxy' ||
        (config.vodDelivery === 'relay' && config.vodBackgroundCache)
      ) {
        const cachedPath = getFreshOrStale(config, videoId)
        if (cachedPath) {
          isLive = false
          res.sendFile(path.resolve(cachedPath))
          return
        }
      }

      if (
        config.vodDelivery === 'redirect' &&
        config.liveDelivery === 'redirect'
      ) {
        redirectToYoutube(res, videoId)
        return
      }

      // The placeholder already failed for this video, so answer with the fallback without waiting.
      if (
        placeholder &&
        config.deliveryFallback === 'youtube' &&
        recentlyFailed(config, videoId)
      ) {
        redirectToYoutube(res, videoId)
        return
      }

      // Once redirected to a session, the player waits there instead of on this response.
      const resolution = resolveVideoInfoFor(config, videoId, () =>
        sessionId === undefined ? !res.closed : isSessionAwaited(sessionId)
      )
      // null: already answered with a placeholder session.
      const pending: Promise<ResolvedVideoInfo | null> = placeholder
        ? choosePlaceholder(
            config,
            videoId,
            clientIp,
            resolution,
            liveProxyTarget.track
          ).then((id) => {
            if (id === null) return resolution
            sessionId = id
            redirectToSession(res, id)
            return null
          })
        : resolution

      pending
        .then((info) => {
          if (info === null) return
          isLive = info.isLive
          videoDurationSeconds = info.durationSeconds
          mode = info.isLive ? config.liveDelivery : config.vodDelivery

          switch (mode) {
            case 'redirect': {
              redirectToYoutube(res, videoId)
              return
            }
            case 'relay': {
              if (!info.isLive && config.vodBackgroundCache) {
                triggerBackgroundDownload(config, videoId)
              }
              serveRelay(config, videoId, liveProxyTarget, info, res)
              return
            }
            case 'proxy': {
              if (info.isLive) {
                serveLiveProxy(config, videoId, liveProxyTarget, info, res)
              } else {
                serveVodProxy(config, videoId, res)
              }
            }
          }
        })
        .catch((err: unknown) => {
          // The client is gone, so there is nothing to answer.
          if (err instanceof ResolveAbandonedError) return
          fail(
            config,
            videoId,
            res,
            mode,
            `failed to resolve position: ${(err as Error).message}`,
            err instanceof Error ? err : new Error(String(err))
          )
        })
    }
  )
}
