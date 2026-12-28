import type { DashSource } from './dash'
import { toHttpsUrl } from './hls-filter'
import { logger } from './logger'
import { promoteResolve, withResolveSlot } from './resolve-queue'
import type { RunYtdlpOptions } from './ytdlp'
import {
  YtdlpError,
  isBotDetectionError,
  isPermanentVideoError,
  resolveVideoJson,
} from './ytdlp'

/** Minimal info extracted from `yt-dlp -j` needed to choose the delivery method. */
export interface ResolvedVideoInfo {
  isLive: boolean
  /**
   * HLS manifest URL to serve: the highest-quality AVC1 (H.264) legacy TS variant that has audio,
   * else the raw YouTube HLS master manifest URL (see `extractHlsMasterManifestUrl`). Null if none.
   */
  hlsMasterManifestUrl: string | null
  /**
   * True when `hlsMasterManifestUrl` is the master manifest itself (no single variant with audio
   * could be chosen). In relay mode, VOD then muxes the master's AVC1 variant and audio rendition
   * into MPEG-TS per segment with ffmpeg (`vod-relay.ts`); see `muxSource` for DASH.
   */
  hlsIsMaster: boolean
  /** Length of the video as yt-dlp reports it; absent for live streams. */
  durationSeconds?: number
  /** Set for a VOD that offers AVC1 and AAC as DASH files; used when it has no HLS. */
  dash?: DashSource
}

/** Cache entry for `resolveVideoInfo`. */
interface CacheEntry {
  info: ResolvedVideoInfo
  fetchedAt: number
}

/**
 * Per-videoId resolve cache, same shape as `manifestCache` in `refresh.ts` (Map + fetchedAt).
 * Within the TTL yt-dlp is not re-run, limiting yt-dlp load from frequently hit positions in mixed modes.
 */
const resolveCache = new Map<string, CacheEntry>()

/** googlevideo URLs expire after 6 hours, so nothing older is ever worth keeping. */
const MAX_CACHE_AGE_MS = 6 * 60 * 60_000
const MAX_CACHE_ENTRIES = 200
const MIN_DROP_AGE_MS = 5 * 60_000

/** The cached resolution, unless it is older than the TTL for its kind. */
function freshResolution(
  videoId: string,
  liveTtlMs: number,
  vodTtlMs: number
): ResolvedVideoInfo | null {
  const cached = resolveCache.get(videoId)
  if (cached === undefined) return null
  const ttlMs = cached.info.isLive ? liveTtlMs : vodTtlMs
  return Date.now() - cached.fetchedAt < ttlMs ? cached.info : null
}

/** Stores a resolution, dropping expired entries and then the oldest ones over the limit. */
function cacheResolution(videoId: string, info: ResolvedVideoInfo): void {
  const now = Date.now()
  // Re-inserted so that the Map stays ordered oldest first.
  resolveCache.delete(videoId)
  resolveCache.set(videoId, { info, fetchedAt: now })
  for (const [id, { fetchedAt }] of resolveCache) {
    if (
      resolveCache.size <= MAX_CACHE_ENTRIES &&
      now - fetchedAt < MAX_CACHE_AGE_MS
    ) {
      break
    }
    resolveCache.delete(id)
  }
}

/**
 * Call when a resolution cannot be used: a source URL was refused, or it lacks the kind of source a
 * relay has to be rebuilt from. The next call then runs yt-dlp again. A resolution younger than 5
 * minutes is kept, so that a lasting refusal or mismatch cannot run yt-dlp on every request.
 */
export function dropResolution(videoId: string): void {
  const cached = resolveCache.get(videoId)
  if (cached && Date.now() - cached.fetchedAt >= MIN_DROP_AGE_MS) {
    resolveCache.delete(videoId)
  }
}
interface Callers {
  /** One per caller; the run is given up once all of them answer false while it is queued. */
  interest: (() => boolean)[]
  /** True once a caller is not a background one. */
  viewer: boolean
}
interface InFlight extends Callers {
  promise: Promise<ResolvedVideoInfo>
}
const inFlightResolutions = new Map<string, InFlight>()
/** Failures that running yt-dlp again soon would repeat, so requests get them without a slot. */
const heldFailures = new Map<string, { until: number; error: unknown }>()
const PERMANENT_FAILURE_HOLD_MS = 10 * 60 * 1000
const TEMPORARY_FAILURE_HOLD_MS = 3 * 60 * 1000

/** How long `error` is answered again instead of running yt-dlp; 0 to run it for the next request. */
function failureHoldMs(error: unknown): number {
  if (isPermanentVideoError(error)) return PERMANENT_FAILURE_HOLD_MS
  const timedOut = error instanceof YtdlpError && error.code === 'ETIMEDOUT'
  return timedOut || isBotDetectionError(error) ? TEMPORARY_FAILURE_HOLD_MS : 0
}

/** Only the fields of the `yt-dlp -j` JSON needed to detect live. */
interface YtdlpVideoJson {
  is_live?: unknown
  formats?: unknown
  duration?: unknown
}

/**
 * Picks, from `formats[]`, the highest-quality AVC1 (H.264) legacy TS variant URL that plays
 * reliably in VRChat (AVPro Video / Windows MediaFoundation). Handing over the raw YouTube HLS
 * master manifest (a multivariant playlist) leaves variant selection to VRChat's bundled yt-dlp /
 * AVPro, which can pick a VP9 + fMP4/CMAF variant that fails to play (a known bug reported on
 * the VRChat feedback board). Pinning a single variant server-side bypasses that fragile logic.
 *
 * Some legacy TS variants are video-only, so candidates with `acodec === 'none'` (yt-dlp's value
 * for formats without audio) are excluded. Otherwise the quality comparison could pick a silent
 * variant and relay playback would have no audio.
 *
 * With no candidate, falls back to the first `manifest_url` found (a master manifest that includes
 * non-AVC1 variants) and returns `{ url, isMaster: true }`. If the master has no AVC1 variant at
 * all, `isMaster` is false and the caller 302s to the URL as before (nothing to narrow down).
 * For VOD with AVC1 variants but none with audio, `isMaster` is true and the caller narrows to
 * AVC1 + audio and muxes per segment (`hls-filter.ts` / `vod-relay.ts`).
 * When falling back without muxing (no AVC1, or live), logs a warning with `videoId`, since the
 * known playback bug may be hit and operators should be able to detect it.
 */
function extractHlsMasterManifestUrl(
  videoId: string,
  formats: unknown,
  isLive: boolean
): { url: string | null; isMaster: boolean } {
  if (!Array.isArray(formats)) return { url: null, isMaster: false }

  let bestAvc1Url: string | null = null
  let bestAvc1Height = -1
  let fallbackManifestUrl: string | null = null
  let hasAvc1 = false

  for (const format of formats) {
    if (typeof format !== 'object' || format === null) continue
    const {
      protocol,
      manifest_url: manifestUrl,
      vcodec,
      acodec,
      url,
      height,
    } = format as {
      protocol?: unknown
      manifest_url?: unknown
      vcodec?: unknown
      acodec?: unknown
      url?: unknown
      height?: unknown
    }
    if (protocol !== 'm3u8_native') continue

    if (typeof manifestUrl === 'string' && fallbackManifestUrl === null) {
      fallbackManifestUrl = manifestUrl
    }

    if (typeof vcodec === 'string' && vcodec.startsWith('avc1')) hasAvc1 = true

    if (
      acodec === 'none' ||
      typeof url !== 'string' ||
      typeof height !== 'number' ||
      typeof vcodec !== 'string' ||
      !vcodec.startsWith('avc1') ||
      height <= bestAvc1Height
    ) {
      continue
    }
    bestAvc1Url = url
    bestAvc1Height = height
  }

  if (
    bestAvc1Url === null &&
    fallbackManifestUrl !== null &&
    (!hasAvc1 || isLive)
  ) {
    logger.warn(
      'media.hls_variant.fallback',
      'No AVC1 HLS variant was found; using the master manifest URL',
      { video_id: videoId, fallback: 'master_manifest' }
    )
  }

  return bestAvc1Url === null
    ? {
        url: fallbackManifestUrl,
        isMaster: fallbackManifestUrl !== null && hasAvc1,
      }
    : { url: bestAvc1Url, isMaster: false }
}

/**
 * The highest AVC1 video-only DASH format and the best AAC one. Original-language audio comes
 * before dubs, and dynamic-range-compressed variants are skipped.
 */
function extractDash(formats: unknown): DashSource | null {
  if (!Array.isArray(formats)) return null
  let video: { url: string; rank: number[] } | null = null
  let audio: { url: string; rank: number[] } | null = null
  const better = (rank: number[], than: number[]): boolean => {
    const i = rank.findIndex((value, n) => value !== than[n])
    return i !== -1 && rank[i] > than[i]
  }
  const number = (value: unknown): number =>
    typeof value === 'number' ? value : 0

  for (const format of formats) {
    if (typeof format !== 'object' || format === null) continue
    const f = format as Record<string, unknown>
    if (f.protocol !== 'https' || typeof f.url !== 'string') continue
    const url = toHttpsUrl(f.url, f.url)
    if (url === null) continue
    const vcodec = typeof f.vcodec === 'string' ? f.vcodec : 'none'
    const acodec = typeof f.acodec === 'string' ? f.acodec : 'none'
    if (
      acodec === 'none' &&
      f.container === 'mp4_dash' &&
      vcodec.startsWith('avc1')
    ) {
      const rank = [number(f.height), number(f.tbr)]
      if (!video || better(rank, video.rank)) video = { url, rank }
    } else if (
      vcodec === 'none' &&
      f.container === 'm4a_dash' &&
      acodec.startsWith('mp4a') &&
      !(typeof f.format_id === 'string' && f.format_id.endsWith('-drc'))
    ) {
      const rank = [number(f.language_preference), number(f.abr)]
      if (!audio || better(rank, audio.rank)) audio = { url, rank }
    }
  }
  return video && audio ? { videoUrl: video.url, audioUrl: audio.url } : null
}

/**
 * Resolves videoId with yt-dlp (`-j`, `--no-playlist`) to get the live flag and the HLS master
 * manifest URL. Called wherever the live flag or the HLS manifest is needed.
 *
 * Repeated calls for one videoId within the TTL run yt-dlp once, except for a non-live video
 * with neither an HLS manifest nor DASH streams, which is not cached. If yt-dlp fails, the error
 * propagates and nothing is cached, so a transient error doesn't keep returning 502 for long. The
 * exceptions fail again without running yt-dlp: a removed or private video for 10 minutes, and for 3
 * a bot check or a timeout that a viewer (not only a background caller) was waiting on.
 *
 * The TTL is `cacheTtlMs` for a live stream and `vodCacheTtlMs` (default `cacheTtlMs`) otherwise.
 *
 * At most `maxConcurrent` runs happen at once; further calls wait. Pass `background` when no viewer
 * is waiting for the result, and `wanted` when the caller can stop waiting: a queued run that no
 * caller wants any more rejects with `ResolveAbandonedError`.
 */
export async function resolveVideoInfo(
  videoId: string,
  options: RunYtdlpOptions & {
    cacheTtlMs: number
    vodCacheTtlMs?: number
    maxConcurrent: number
    background?: boolean
    wanted?: () => boolean
  }
): Promise<ResolvedVideoInfo> {
  const cached = freshResolution(
    videoId,
    options.cacheTtlMs,
    options.vodCacheTtlMs ?? options.cacheTtlMs
  )
  if (cached) return cached

  const held = heldFailures.get(videoId)
  if (held && Date.now() < held.until) throw held.error

  const { maxConcurrent: limit, background = false } = options
  const wanted = options.wanted ?? (() => true)
  const inFlight = inFlightResolutions.get(videoId)
  if (inFlight) {
    inFlight.interest.push(wanted)
    if (!background) {
      inFlight.viewer = true
      promoteResolve(videoId)
    }
    return inFlight.promise
  }

  const callers: Callers = { interest: [wanted], viewer: !background }
  const slot = {
    limit,
    background,
    wanted: () => callers.interest.some((isWanted) => isWanted()),
    // At once, so that a caller arriving next starts a new run instead of joining this one.
    onDrop: () => {
      inFlightResolutions.delete(videoId)
    },
  }

  const promise = (async () => {
    // One slot covers the anonymous run and the cookie retry, which never overlap.
    const raw = (await withResolveSlot(videoId, slot, () =>
      resolveVideoJson(videoId, options)
    )) as YtdlpVideoJson
    const isLive = raw.is_live === true
    const hls = extractHlsMasterManifestUrl(videoId, raw.formats, isLive)
    const dash = isLive ? null : extractDash(raw.formats)
    const info: ResolvedVideoInfo = {
      isLive,
      hlsMasterManifestUrl: hls.url,
      hlsIsMaster: hls.isMaster,
      ...(typeof raw.duration === 'number' && {
        durationSeconds: raw.duration,
      }),
      ...(dash && { dash }),
    }
    if (!isLive && hls.url === null) {
      logger.warn(
        'media.hls_manifest.missing',
        'yt-dlp succeeded but returned no HLS manifest',
        { video_id: videoId, fallback: dash ? 'dash' : 'none' }
      )
    }
    // A later run may get one: yt-dlp can succeed without any format the relay can serve.
    if (dash || isLive || info.hlsMasterManifestUrl !== null) {
      cacheResolution(videoId, info)
    } else {
      resolveCache.delete(videoId)
    }
    return info
  })()
  // The same object, so that callers joining later are seen.
  const entry: InFlight = Object.assign(callers, { promise })
  inFlightResolutions.set(videoId, entry)
  try {
    return await promise
  } catch (error) {
    const holdMs = failureHoldMs(error)
    // A warm-up's trouble must not keep a viewer from trying; a removed video is gone for both.
    if (holdMs > 0 && (callers.viewer || isPermanentVideoError(error))) {
      heldFailures.set(videoId, { until: Date.now() + holdMs, error })
    }
    throw error
  } finally {
    if (inFlightResolutions.get(videoId)?.promise === promise) {
      inFlightResolutions.delete(videoId)
    }
  }
}

/** Whether the video was found removed or private, so that nobody can play it from anywhere. */
export function isVideoUnplayable(videoId: string): boolean {
  const held = heldFailures.get(videoId)
  return (
    held !== undefined &&
    Date.now() < held.until &&
    isPermanentVideoError(held.error)
  )
}

/** Whether `resolveVideoInfo` would answer from its cache without running yt-dlp. */
export function hasFreshResolution(
  videoId: string,
  liveTtlMs: number,
  vodTtlMs: number
): boolean {
  return freshResolution(videoId, liveTtlMs, vodTtlMs) !== null
}

/** Whether `resolveVideoInfo` would fail with an earlier error without running yt-dlp. */
export function isResolutionHeld(videoId: string): boolean {
  const held = heldFailures.get(videoId)
  return held !== undefined && Date.now() < held.until
}

/** For tests: clears the cache. */
export function clearResolveCache(): void {
  resolveCache.clear()
  inFlightResolutions.clear()
  heldFailures.clear()
}
