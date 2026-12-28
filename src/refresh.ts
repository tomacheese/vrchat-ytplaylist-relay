import type { AppConfig } from './config'
import { isPlaylistAllowed, maxSlotsFor } from './config'
import { logger } from './logger'
import { KeyedMutex } from './lock'
import { resolveVideoInfo } from './live-resolve'
import { prefetchAll } from './media-cache'
import {
  buildManifest,
  listKnownPlaylistIds,
  loadManifest,
  loadSlotState,
  persistManifest,
  persistSlotState,
  recordFailure,
  withSlotStateLock,
} from './manifest-store'
import type { Manifest } from './types'
import {
  BOT_DETECTION_COOLDOWN_MS,
  fetchPlaylistEntries,
  isBotDetectionError,
} from './ytdlp'

const refreshMutex = new KeyedMutex()
const relayWarmupMinDurationSeconds = 30 * 60
// Background resolutions run one at a time (`resolve-queue.ts`).
const relayWarmupConcurrency = 1
const relayWarmupLimitPerPlaylist = 8
const relayWarmupQueueLimit = 32
const relayWarmupQueue: {
  playlistId: string
  videoId: string
  requestId?: string
}[] = []
const scheduledRelayWarmups = new Set<string>()
let warmupsPausedUntil = 0
let activeRelayWarmups = 0

/**
 * In-flight refreshes per playlistId, making Refresh single-flight.
 * `KeyedMutex` only serializes runs for the same playlistId and does not deduplicate them,
 * so without this, N concurrent requests (e.g. for an unresolved position) would run yt-dlp N times in sequence.
 */
const inFlightRefreshes = new Map<string, Promise<RefreshResult>>()

/** Most recently fetched Manifest per playlistId, also saved to disk to survive restarts. */
interface CacheEntry {
  manifest: Manifest
  fetchedAt: number
}

/** In-memory Manifest cache; refilled from disk after a restart. */
const manifestCache = new Map<string, CacheEntry>()

function cachedEntry(
  config: AppConfig,
  playlistId: string
): CacheEntry | undefined {
  const entry = manifestCache.get(playlistId)
  if (entry) return entry
  const manifest = loadManifest(config.dataDir, playlistId)
  if (!manifest) return undefined
  const restored = { manifest, fetchedAt: manifest.updatedAt }
  manifestCache.set(playlistId, restored)
  return restored
}

const recentFailures = new Map<string, { retryAt: number; error: string }>()
const recentFailureLimit = 256

function failureKey(config: AppConfig, playlistId: string): string {
  return `${config.dataDir}\0${playlistId}`
}

/** Bounds recentFailures so failures for invalid playlists requested only once are not kept forever. */
function pruneRecentFailures(): void {
  const now = Date.now()
  for (const [key, failure] of recentFailures) {
    if (failure.retryAt <= now) recentFailures.delete(key)
  }
  while (recentFailures.size > recentFailureLimit) {
    const oldest = recentFailures.keys().next().value
    if (oldest === undefined) break
    recentFailures.delete(oldest)
  }
}

/** Whether background resolutions are on hold after bot detection. */
export function warmupsPaused(): boolean {
  return Date.now() < warmupsPausedUntil
}

/** Drops the queued warm-ups too; a later Playlist refresh schedules them again. */
export function pauseWarmups(): void {
  warmupsPausedUntil = Date.now() + BOT_DETECTION_COOLDOWN_MS
  for (const { videoId } of relayWarmupQueue.splice(0)) {
    scheduledRelayWarmups.delete(videoId)
  }
  logger.warn(
    'relay.warmup.paused',
    'Relay warm-ups paused after bot detection',
    { duration_ms: BOT_DETECTION_COOLDOWN_MS }
  )
}

function startRelayWarmups(config: AppConfig): void {
  while (
    activeRelayWarmups < relayWarmupConcurrency &&
    relayWarmupQueue.length > 0
  ) {
    const warmup = relayWarmupQueue.shift()
    if (!warmup) return
    activeRelayWarmups += 1
    const finishWarmup = () => {
      scheduledRelayWarmups.delete(warmup.videoId)
      activeRelayWarmups -= 1
      startRelayWarmups(config)
    }
    const operationId = logger.newOperationId()
    logger.withContext(
      {
        request_id: warmup.requestId,
        operation: 'relay.warmup',
        operation_id: operationId,
      },
      () => {
        const startedAt = performance.now()
        resolveVideoInfo(warmup.videoId, {
          ytdlpPath: config.ytdlpPath,
          potBaseUrl: config.ytdlpPotBaseUrl,
          cookiesFile: config.ytdlpCookiesFile,
          cookiesTimeoutMs: config.ytdlpCookiesTimeoutMs,
          timeoutMs: config.ytdlpTimeoutMs,
          cacheTtlMs: config.manifestCacheTtlMs,
          vodCacheTtlMs: config.vodResolveCacheTtlMs,
          maxConcurrent: config.ytdlpMaxResolves,
          background: true,
        })
          .then(() => {
            logger.info('relay.warmup.completed', 'Relay warm-up completed', {
              playlist_id: warmup.playlistId,
              video_id: warmup.videoId,
              duration_ms: Math.round(performance.now() - startedAt),
            })
          })
          .catch((err: unknown) => {
            if (isBotDetectionError(err)) pauseWarmups()
            logger.warn('relay.warmup.failed', 'Relay warm-up failed', {
              playlist_id: warmup.playlistId,
              video_id: warmup.videoId,
              duration_ms: Math.round(performance.now() - startedAt),
              error: err instanceof Error ? err : new Error(String(err)),
            })
          })
          .finally(finishWarmup)
      }
    )
  }
}

function scheduleRelayWarmups(
  config: AppConfig,
  playlistId: string,
  entries: Awaited<ReturnType<typeof fetchPlaylistEntries>>
): void {
  if (warmupsPaused()) return
  const longEntries = entries
    .filter(
      (entry) =>
        typeof entry.duration === 'number' &&
        Number.isFinite(entry.duration) &&
        entry.duration >= relayWarmupMinDurationSeconds
    )
    .toSorted((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
    .slice(0, relayWarmupLimitPerPlaylist)

  for (const entry of longEntries) {
    if (scheduledRelayWarmups.has(entry.id)) continue
    if (relayWarmupQueue.length >= relayWarmupQueueLimit) {
      logger.warn('relay.warmup.skipped', 'Relay warm-up queue is full', {
        playlist_id: playlistId,
        video_id: entry.id,
      })
      continue
    }
    scheduledRelayWarmups.add(entry.id)
    relayWarmupQueue.push({
      playlistId,
      videoId: entry.id,
      requestId: logger.getContext().request_id,
    })
  }

  startRelayWarmups(config)
}

/** Refresh result for one Playlist. `error` holds the failure reason when `ok` is false. */
export interface RefreshResult {
  playlistId: string
  ok: boolean
  generation?: number
  trackCount?: number
  error?: string
}

/** Actual work of {@link refreshPlaylist}, separated from the single-flight Map handling. */
function runRefresh(
  config: AppConfig,
  playlistId: string,
  warmRelayVideos: boolean
): Promise<RefreshResult> {
  return refreshMutex.run(playlistId, async () =>
    logger.withContext(
      {
        operation: 'playlist.refresh',
        operation_id: logger.newOperationId(),
      },
      async () => {
        const startedAt = performance.now()
        const maxSlots = maxSlotsFor(config, playlistId)
        const now = Date.now()
        try {
          const entries = await fetchPlaylistEntries(playlistId, {
            ytdlpPath: config.ytdlpPath,
            potBaseUrl: config.ytdlpPotBaseUrl,
            cookiesFile: config.ytdlpCookiesFile,
            cookiesTimeoutMs: config.ytdlpCookiesTimeoutMs,
            timeoutMs: config.ytdlpTimeoutMs,
          })
          const { state, manifest } = await withSlotStateLock(
            config.dataDir,
            playlistId,
            () => {
              const previous = loadSlotState(config.dataDir, playlistId)
              const built = buildManifest(
                previous,
                playlistId,
                maxSlots,
                entries,
                now
              )
              persistSlotState(config.dataDir, built.state)
              persistManifest(config.dataDir, built.manifest)
              return built
            }
          )
          manifestCache.set(playlistId, { manifest, fetchedAt: now })
          recentFailures.delete(failureKey(config, playlistId))
          logger.info(
            'playlist.refresh.completed',
            'Playlist refresh completed',
            {
              playlist_id: playlistId,
              generation: state.generation,
              track_count: entries.length,
              duration_ms: Math.round(performance.now() - startedAt),
            }
          )

          if (
            config.vodDelivery === 'proxy' ||
            (config.vodDelivery === 'relay' && config.vodBackgroundCache)
          ) {
            // Not awaited, to avoid blocking the response. A failure is only logged; on a cold cache
            // the Media Endpoint (getOrDownload / background cache) downloads the file again,
            // so functionality is unaffected.
            // The trailing .catch() handles rejections, so no-floating-promises does not flag it.
            prefetchAll(
              config,
              entries.map((entry) => entry.id)
            ).catch((err: unknown) => {
              logger.error(
                'media.prefetch.failed',
                'Playlist media prefetch failed',
                {
                  playlist_id: playlistId,
                  error: err instanceof Error ? err : new Error(String(err)),
                }
              )
            })
          } else if (warmRelayVideos && config.vodDelivery === 'relay') {
            scheduleRelayWarmups(config, playlistId, entries)
          }

          return {
            playlistId,
            ok: true,
            generation: state.generation,
            trackCount: entries.length,
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          logger.error('playlist.refresh.failed', 'Playlist refresh failed', {
            playlist_id: playlistId,
            duration_ms: Math.round(performance.now() - startedAt),
            error: err instanceof Error ? err : new Error(message),
          })
          const failedAt = Date.now()
          recentFailures.set(failureKey(config, playlistId), {
            retryAt: failedAt + config.manifestRetryDelayMs,
            error: message,
          })
          pruneRecentFailures()
          try {
            await recordFailure(
              config.dataDir,
              playlistId,
              maxSlots,
              message,
              failedAt
            )
          } catch (recordError) {
            logger.warn(
              'playlist.refresh.failure_record_failed',
              'Failed to persist playlist refresh failure',
              { playlist_id: playlistId, error: recordError }
            )
          }
          return { playlistId, ok: false, error: message }
        }
      }
    )
  )
}

/**
 * Runs yt-dlp to fetch one Playlist and updates the Position Pool (slots.json) and the in-memory cache.
 * Always runs yt-dlp regardless of TTL, so it serves both on-demand fetches for clients
 * ({@link getManifestForClient}) and forced refreshes by an admin (`/admin/refresh`, CLI).
 * Runs for the same playlistId are serialized by KeyedMutex and made single-flight via
 * `inFlightRefreshes` (later callers get the already-running Promise).
 * On failure the Position Pool state and memory cache are left unchanged; only the failure is recorded.
 */
export async function refreshPlaylist(
  config: AppConfig,
  playlistId: string,
  options: { warmRelayVideos?: boolean } = {}
): Promise<RefreshResult> {
  if (!isPlaylistAllowed(config, playlistId)) {
    return { playlistId, ok: false, error: `Unknown playlistId: ${playlistId}` }
  }

  const inFlight = inFlightRefreshes.get(playlistId)
  if (inFlight) return inFlight

  const promise = runRefresh(
    config,
    playlistId,
    options.warmRelayVideos ?? true
  ).finally(() => {
    inFlightRefreshes.delete(playlistId)
  })
  inFlightRefreshes.set(playlistId, promise)
  return promise
}

/**
 * Returns the playlistIds targeted by a bulk Refresh.
 * Uses the allowlist (`config.playlists`) when set; when it is disabled (empty) there is no
 * pre-registered list, so it falls back to playlistIds whose Position Pool state is persisted
 * (i.e. refreshed successfully at least once). It reads on-disk state rather than `manifestCache`
 * because the `pnpm refresh` CLI runs in a separate process from the server and shares no memory.
 */
function refreshAllTargets(config: AppConfig): string[] {
  return config.playlists.length > 0
    ? config.playlists.map((entry) => entry.playlistId)
    : listKnownPlaylistIds(config.dataDir)
}

/**
 * Refreshes each target from {@link refreshAllTargets} in turn.
 * A failure for one Playlist does not prevent the others from being refreshed.
 * Used by `/admin/refresh` (forced cache invalidation and refetch) and the CLI.
 */
export async function refreshAll(
  config: AppConfig,
  options: { warmRelayVideos?: boolean } = {}
): Promise<RefreshResult[]> {
  // Run sequentially to avoid spawning many yt-dlp processes at once and hitting YouTube rate limits.
  // Array.fromAsync is not in the ES2024 `lib` typings, so it cannot be used here.
  const results: RefreshResult[] = []
  // eslint-disable-next-line unicorn/prefer-array-from-async
  for (const playlistId of refreshAllTargets(config)) {
    results.push(await refreshPlaylist(config, playlistId, options))
  }
  return results
}

/**
 * Returns the Manifest for a client's request (`manifest.json`, `random`).
 *
 * - A cached Manifest is returned at once. Past its TTL, yt-dlp also runs in the background and the
 *   result applies to later requests; a failure leaves the cached one in place.
 * - Without any cached Manifest, waits for yt-dlp. On failure returns manifest: null (the caller
 *   should respond 503).
 *
 * @param playlistId must already be verified against config.playlists by the caller
 */
export async function getManifestForClient(
  config: AppConfig,
  playlistId: string
): Promise<{ manifest: Manifest | null; error?: string }> {
  const cached = cachedEntry(config, playlistId)
  if (cached && Date.now() - cached.fetchedAt < config.manifestCacheTtlMs) {
    return { manifest: cached.manifest }
  }

  pruneRecentFailures()
  const failure = recentFailures.get(failureKey(config, playlistId))
  if (failure) {
    return { manifest: cached?.manifest ?? null, error: failure.error }
  }

  const refresh = refreshPlaylist(config, playlistId)
  if (cached) {
    void refresh.then((result) => {
      if (result.ok) return
      logger.warn(
        'playlist.refresh.cache_served',
        'Serving stale cached manifest after refresh failed',
        { playlist_id: playlistId, stale: true, refresh_error: result.error }
      )
    })
    return { manifest: cached.manifest }
  }

  const result = await refresh
  return result.ok
    ? { manifest: manifestCache.get(playlistId)?.manifest ?? null }
    : { manifest: null, error: result.error }
}

/**
 * Resolves a videoId from a position for the Media Endpoint (`GET /:playlistId/:position`).
 * If it is not yet in the persisted Position Pool state (first request, lost state, etc.),
 * it tries a Refresh (running yt-dlp) like the Manifest Endpoint and resolves again.
 * If a Refresh within the last `manifestCacheTtlMs` already failed to resolve it, Refresh is not
 * retried, so repeated requests for an invalid position do not hammer yt-dlp.
 * `reason` lets the caller (Router) tell a transient failure caused by a failed `refreshPlaylist`
 * (`refresh_failed`) from a position that truly does not exist in the Playlist (`not_found`).
 */
export async function resolveVideoIdForPosition(
  config: AppConfig,
  playlistId: string,
  position: number
): Promise<
  | { videoId: string }
  | { error: string; reason: 'not_found' | 'refresh_failed' }
> {
  const state = loadSlotState(config.dataDir, playlistId)
  const videoId = state?.slotToVideoId[String(position)]
  if (videoId) return { videoId }

  const recentlyRefreshed =
    state?.lastRefreshAt !== null &&
    state?.lastRefreshAt !== undefined &&
    Date.now() - state.lastRefreshAt < config.manifestCacheTtlMs
  if (recentlyRefreshed) {
    return !state.lastRefreshOk && state.lastError
      ? { error: state.lastError, reason: 'refresh_failed' }
      : { error: 'unknown position', reason: 'not_found' }
  }

  const result = await refreshPlaylist(config, playlistId)
  if (!result.ok) {
    return { error: result.error ?? 'refresh failed', reason: 'refresh_failed' }
  }

  const refreshed = loadSlotState(config.dataDir, playlistId)
  const refreshedVideoId = refreshed?.slotToVideoId[String(position)]
  return refreshedVideoId
    ? { videoId: refreshedVideoId }
    : { error: 'unknown position', reason: 'not_found' }
}

/** Peeks at the cached Manifest without running yt-dlp (for `/health` trackCount). */
export function peekCachedManifest(
  config: AppConfig,
  playlistId: string
): Manifest | null {
  return cachedEntry(config, playlistId)?.manifest ?? null
}

/** For tests: drops the memory cache, as a restart would. */
export function resetManifestCacheForTests(): void {
  manifestCache.clear()
}

/** For tests: seeds the memory cache with a Manifest directly, bypassing yt-dlp. */
export function primeManifestCacheForTests(
  playlistId: string,
  manifest: Manifest,
  fetchedAt: number = Date.now()
): void {
  manifestCache.set(playlistId, { manifest, fetchedAt })
}
