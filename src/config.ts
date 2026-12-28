import fs from 'node:fs'
import path from 'node:path'
import 'dotenv/config'
import { logger } from './logger'
import type { PlaylistConfigEntry, ServerConfig } from './types'

export type DeliveryMechanism = 'redirect' | 'relay' | 'proxy'

export interface AppConfig {
  port: number
  configPath: string
  dataDir: string
  adminToken: string | null
  ytdlpPath: string
  defaultMaxSlots: number
  ytdlpTimeoutMs: number
  /** yt-dlp video resolutions allowed to run at once. */
  ytdlpMaxResolves: number
  /** Base URL of the bgutil PO Token provider passed to yt-dlp, without a trailing slash; `null` disables it. */
  ytdlpPotBaseUrl: string | null
  /** Netscape cookies file for yt-dlp; used only while it exists and is non-empty. */
  ytdlpCookiesFile: string | null
  /** Upper bound (ms) for the yt-dlp run with cookies that follows a failed anonymous resolve or playlist fetch. */
  ytdlpCookiesTimeoutMs: number
  /** Serve GET /:playlistId/manifest.json from the in-memory cache for this long (ms) without re-running yt-dlp. */
  manifestCacheTtlMs: number
  /** How long a VOD resolution is reused; live ones use `manifestCacheTtlMs`. */
  vodResolveCacheTtlMs: number
  /** How long (ms) to wait after a failed manifest fetch before a public request may retry. */
  manifestRetryDelayMs: number
  /**
   * How VOD videos are delivered.
   * - "redirect": 302 to the YouTube watch URL.
   * - "relay": 302 to the HLS manifest resolved by yt-dlp; VOD whose audio is a separate rendition, or
   *   that has only DASH streams, is muxed per segment with ffmpeg and served by this server.
   * - "proxy": download and cache the video, then serve the file. The response blocks until the first
   *   download finishes, so it may exceed the client timeout.
   */
  vodDelivery: DeliveryMechanism
  /**
   * How live streams are delivered. "proxy" republishes the HLS locally with ffmpeg; on failure it falls back
   * to "relay" (302 to the resolved manifest) before `deliveryFallback` applies.
   */
  liveDelivery: DeliveryMechanism
  /** What to do when the chosen delivery cannot be served: 302 to YouTube, or respond 502. */
  deliveryFallback: 'none' | 'youtube'
  /**
   * With `vodDelivery === 'relay'`: serve a cached file when present, else start a background download
   * while answering with the relay response. Ignored for the other VOD mechanisms.
   */
  vodBackgroundCache: boolean
  /**
   * With `vodDelivery === 'relay'`: answer a media request for a confirmed VOD that still needs resolution
   * with a placeholder live playlist instead of waiting.
   */
  placeholderPlaylist: boolean
  /**
   * With `deliveryFallback` "youtube": a failed placeholder session shows a notice and answers 410
   * instead of ending its playlist, so the player retries and gets the fallback.
   */
  placeholderFailureDisconnect: boolean
  /** Directory where ffmpeg writes the republished HLS files (playlist + segments) in Live `proxy` mode. */
  liveRelayOutDir: string
  /**
   * Grace period (ms) after the last access to a Live republish route before the ffmpeg process is stopped.
   * The constraint is the number of resident ffmpeg processes rather than disk space,
   * so this should be much shorter than `mediaCacheTtlMs`.
   */
  liveRelayIdleTtlMs: number
  /**
   * Maximum total size (bytes) of muxed VOD segments under `liveRelayOutDir`. They are kept until the idle TTL,
   * so when starting a new VOD republish or during the periodic sweep, entries are evicted oldest-access-first
   * while this limit is exceeded. Live republishes are not counted.
   */
  liveRelayMaxBytes: number
  /**
   * How many segments after a requested VOD relay segment are produced in the background (0 disables prefetch).
   * One segment takes longer to produce than to play at 1080p, so a single-segment lookahead drains the player buffer.
   */
  vodPrefetchWindow: number
  /**
   * Maximum number of prefetch productions in flight per VOD relay. The explicitly requested segment is not
   * counted against this limit and never waits for a slot.
   */
  vodPrefetchConcurrency: number
  /** Maximum video height (px) downloaded in VOD "proxy" delivery; the best YouTube format at or below this is chosen. */
  mediaMaxHeight: number
  /** Directory for downloaded video files and metadata in VOD "proxy" delivery. */
  mediaCacheDir: string
  /** Total cache size limit (bytes) in VOD "proxy" delivery; the excess is evicted LRU, oldest access first. */
  mediaCacheMaxBytes: number
  /** How long (ms) a downloaded file counts as fresh in VOD "proxy" delivery; after that it is re-downloaded on next access. */
  mediaCacheTtlMs: number
  /** Per-download yt-dlp timeout (ms) in VOD "proxy" delivery; separate from the playlist listing timeout because downloads take longer. */
  mediaDownloadTimeoutMs: number
  /**
   * Number of trusted reverse-proxy hops, passed to Express's `trust proxy`.
   * When resolving `req.ip` from `X-Forwarded-For`, this many entries counted from the socket peer are trusted.
   * Unconditional trust (`true`) is never used.
   */
  trustProxy: number
  playlists: PlaylistConfigEntry[]
}

/**
 * Reads `config/playlists.json`. A missing file means the allowlist is disabled
 * (`playlists: []`), so any playlistId can be requested without prior registration.
 * Any other read/parse failure (e.g. corrupt JSON) is still an error.
 */
function readServerConfig(configPath: string): ServerConfig {
  let raw: string
  try {
    raw = fs.readFileSync(configPath, 'utf8')
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      logger.warn(
        'config.playlist_file.missing',
        'Playlist allowlist is disabled because its config file was not found',
        { config_path: configPath }
      )
      return { playlists: [] }
    }
    throw err
  }
  const parsed = JSON.parse(raw) as ServerConfig
  if (!Array.isArray(parsed.playlists)) {
    throw new TypeError(
      `Config at ${configPath} must contain a "playlists" array`
    )
  }
  for (const entry of parsed.playlists) {
    if (!entry.playlistId || typeof entry.playlistId !== 'string') {
      throw new Error(
        `Config at ${configPath} contains a playlist entry without a valid "playlistId"`
      )
    }
  }
  if (parsed.playlists.length === 0) {
    logger.warn(
      'config.playlist_allowlist.empty',
      'Playlist allowlist is disabled because no playlists are configured',
      { config_path: configPath }
    )
  }
  return parsed
}

/** Type guard: whether `value` is one of `allowed` (keeps the literal-union narrowing that `.includes()` loses). */
function isOneOf<T extends string>(
  allowed: readonly T[],
  value: string
): value is T {
  return (allowed as readonly string[]).includes(value)
}

function readChoice<T extends string>(
  name: string,
  allowed: readonly T[],
  override: T | undefined,
  fallback: T
): T {
  const raw =
    override ??
    // An empty string (e.g. "VOD_DELIVERY=") also falls back to the default, hence ||.
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    (process.env[name]?.trim() || fallback)
  if (!isOneOf(allowed, raw)) {
    throw new Error(
      `${name} must be ${allowed.map((value) => `"${value}"`).join(', ')} (got: ${raw})`
    )
  }
  return raw
}

/** Reads a `true` / `false` setting that defaults to `false`. */
function readBoolean(name: string, override: boolean | undefined): boolean {
  if (override !== undefined) return override
  // An empty string also falls back to the default, hence ||.
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  const raw = process.env[name]?.trim() || 'false'
  if (raw !== 'true' && raw !== 'false') {
    throw new Error(`${name} must be "true" or "false" (got: ${raw})`)
  }
  return raw === 'true'
}

/** Removed variables fail loudly instead of being ignored, so a leftover setting cannot silently change delivery. */
function rejectRemovedVariables(): void {
  for (const name of ['MEDIA_DELIVERY_MODE', 'LIVE_DELIVERY_MODE']) {
    if (process.env[name]?.trim()) {
      throw new Error(
        `${name} was removed; use VOD_DELIVERY, LIVE_DELIVERY and DELIVERY_FALLBACK (see README)`
      )
    }
  }
}

/** `,` and `;` would split the value of yt-dlp's `--extractor-args`, so they are rejected. */
function readPotBaseUrl(overrides: Partial<AppConfig>): string | null {
  const raw = (
    overrides.ytdlpPotBaseUrl ?? process.env.YTDLP_POT_BASE_URL
  )?.trim()
  if (!raw) return null
  let protocol: string | undefined
  try {
    protocol = new URL(raw).protocol
  } catch {
    // Reported below together with the other invalid cases.
  }
  if ((protocol !== 'http:' && protocol !== 'https:') || /[,;]/.test(raw)) {
    throw new Error(
      `YTDLP_POT_BASE_URL must be an http(s) URL without "," or ";" (got: ${raw})`
    )
  }
  return raw.replace(/\/+$/, '')
}

function readCookiesFile(overrides: Partial<AppConfig>): string | null {
  const raw = (
    overrides.ytdlpCookiesFile ?? process.env.YTDLP_COOKIES_FILE
  )?.trim()
  return raw === undefined || raw === '' ? null : raw
}

/** Numeric settings are range-checked before being compared or passed to timers. */
function readInteger(
  name: string,
  value: string | number | undefined,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER
): number {
  const raw = value ?? fallback
  const parsed =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return parsed
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const configPath =
    overrides.configPath ?? process.env.CONFIG_PATH ?? './config/playlists.json'
  const resolvedConfigPath = path.resolve(configPath)
  const serverConfig = readServerConfig(resolvedConfigPath)
  rejectRemovedVariables()

  const playlists = overrides.playlists ?? serverConfig.playlists
  for (const [index, entry] of playlists.entries()) {
    if (entry.maxSlots === undefined) {
      continue
    }

    if (typeof entry.maxSlots !== 'number') {
      throw new TypeError(`playlists[${index}].maxSlots must be a number`)
    }
    readInteger(`playlists[${index}].maxSlots`, entry.maxSlots, 1000, 1)
  }

  return {
    port: readInteger(
      'PORT',
      overrides.port ?? process.env.PORT,
      8787,
      0,
      65_535
    ),
    configPath: resolvedConfigPath,
    dataDir: path.resolve(
      overrides.dataDir ?? process.env.DATA_DIR ?? './data'
    ),
    adminToken:
      overrides.adminToken ??
      // An empty string (e.g. "ADMIN_TOKEN=") also means auth disabled (null), hence ||.
      // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
      (process.env.ADMIN_TOKEN?.trim() || null),
    ytdlpPath: overrides.ytdlpPath ?? process.env.YTDLP_PATH ?? 'yt-dlp',
    defaultMaxSlots: readInteger(
      'DEFAULT_MAX_SLOTS',
      overrides.defaultMaxSlots ?? process.env.DEFAULT_MAX_SLOTS,
      1000,
      1
    ),
    ytdlpTimeoutMs: readInteger(
      'YTDLP_TIMEOUT_MS',
      overrides.ytdlpTimeoutMs ?? process.env.YTDLP_TIMEOUT_MS,
      60_000,
      1,
      2_147_483_647
    ),
    // A running resolve loaded a 2-core host by about 0.7, so three keep it near two.
    ytdlpMaxResolves: readInteger(
      'YTDLP_MAX_CONCURRENT_RESOLVES',
      overrides.ytdlpMaxResolves ?? process.env.YTDLP_MAX_CONCURRENT_RESOLVES,
      3,
      1
    ),
    ytdlpPotBaseUrl: readPotBaseUrl(overrides),
    ytdlpCookiesFile: readCookiesFile(overrides),
    ytdlpCookiesTimeoutMs: readInteger(
      'YTDLP_COOKIES_TIMEOUT_MS',
      overrides.ytdlpCookiesTimeoutMs ?? process.env.YTDLP_COOKIES_TIMEOUT_MS,
      35_000,
      1,
      2_147_483_647
    ),
    manifestCacheTtlMs: readInteger(
      'MANIFEST_CACHE_TTL_MS',
      overrides.manifestCacheTtlMs ?? process.env.MANIFEST_CACHE_TTL_MS,
      300_000,
      0
    ),
    vodResolveCacheTtlMs: readInteger(
      'VOD_RESOLVE_CACHE_TTL_MS',
      overrides.vodResolveCacheTtlMs ?? process.env.VOD_RESOLVE_CACHE_TTL_MS,
      10_800_000,
      0,
      21_600_000
    ),
    manifestRetryDelayMs: readInteger(
      'MANIFEST_RETRY_DELAY_MS',
      overrides.manifestRetryDelayMs ?? process.env.MANIFEST_RETRY_DELAY_MS,
      30_000,
      0
    ),
    vodDelivery: readChoice(
      'VOD_DELIVERY',
      ['redirect', 'relay', 'proxy'],
      overrides.vodDelivery,
      'redirect'
    ),
    liveDelivery: readChoice(
      'LIVE_DELIVERY',
      ['redirect', 'relay', 'proxy'],
      overrides.liveDelivery,
      'redirect'
    ),
    deliveryFallback: readChoice(
      'DELIVERY_FALLBACK',
      ['none', 'youtube'],
      overrides.deliveryFallback,
      'none'
    ),
    vodBackgroundCache: readBoolean(
      'VOD_BACKGROUND_CACHE',
      overrides.vodBackgroundCache
    ),
    placeholderPlaylist: readBoolean(
      'PLACEHOLDER_PLAYLIST',
      overrides.placeholderPlaylist
    ),
    placeholderFailureDisconnect: readBoolean(
      'PLACEHOLDER_FAILURE_DISCONNECT',
      overrides.placeholderFailureDisconnect
    ),
    liveRelayOutDir: path.resolve(
      overrides.liveRelayOutDir ??
        process.env.LIVE_RELAY_OUT_DIR ??
        './data/live'
    ),
    liveRelayIdleTtlMs: readInteger(
      'LIVE_RELAY_IDLE_TTL_MS',
      overrides.liveRelayIdleTtlMs ?? process.env.LIVE_RELAY_IDLE_TTL_MS,
      5 * 60 * 1000,
      0
    ),
    liveRelayMaxBytes: readInteger(
      'LIVE_RELAY_MAX_BYTES',
      overrides.liveRelayMaxBytes ?? process.env.LIVE_RELAY_MAX_BYTES,
      10 * 1024 * 1024 * 1024,
      0
    ),
    vodPrefetchWindow: readInteger(
      'VOD_PREFETCH_WINDOW',
      overrides.vodPrefetchWindow ?? process.env.VOD_PREFETCH_WINDOW,
      4,
      0,
      32
    ),
    vodPrefetchConcurrency: readInteger(
      'VOD_PREFETCH_CONCURRENCY',
      overrides.vodPrefetchConcurrency ?? process.env.VOD_PREFETCH_CONCURRENCY,
      3,
      1,
      8
    ),
    mediaMaxHeight: readInteger(
      'MEDIA_MAX_HEIGHT',
      overrides.mediaMaxHeight ?? process.env.MEDIA_MAX_HEIGHT,
      1080,
      1
    ),
    mediaCacheDir: path.resolve(
      overrides.mediaCacheDir ?? process.env.MEDIA_CACHE_DIR ?? './data/cache'
    ),
    mediaCacheMaxBytes: readInteger(
      'MEDIA_CACHE_MAX_BYTES',
      overrides.mediaCacheMaxBytes ?? process.env.MEDIA_CACHE_MAX_BYTES,
      10 * 1024 * 1024 * 1024,
      0
    ),
    mediaCacheTtlMs: readInteger(
      'MEDIA_CACHE_TTL_MS',
      overrides.mediaCacheTtlMs ?? process.env.MEDIA_CACHE_TTL_MS,
      6 * 60 * 60 * 1000,
      0
    ),
    mediaDownloadTimeoutMs: readInteger(
      'MEDIA_DOWNLOAD_TIMEOUT_MS',
      overrides.mediaDownloadTimeoutMs ?? process.env.MEDIA_DOWNLOAD_TIMEOUT_MS,
      600_000,
      1,
      2_147_483_647
    ),
    trustProxy: readInteger(
      'TRUST_PROXY',
      overrides.trustProxy ?? process.env.TRUST_PROXY,
      1,
      0
    ),
    playlists,
  }
}

export function maxSlotsFor(config: AppConfig, playlistId: string): number {
  const entry = config.playlists.find((p) => p.playlistId === playlistId)
  return entry?.maxSlots ?? config.defaultMaxSlots
}

// A YouTube playlistId (e.g. "PLxxxxxxxx") consists only of alphanumerics, `_` and `-`.
// With the allowlist disabled, any string reaches the Position Pool directory name
// (`encodeURIComponent(playlistId)`) and yt-dlp arguments. A playlistId of just "." is unchanged by
// `encodeURIComponent` and would turn `path.join(dataDir, '..')` into a path outside dataDir
// (path traversal), so reject it here.
export const PLAYLIST_ID_PATTERN = /^[\w-]+$/

// A YouTube videoId (11 chars, alphanumerics, `_` and `-`) must be format-checked because
// `encodeURIComponent` leaves `.` unchanged, so a videoId of '..' would escape to the parent
// directory via path.join (path traversal).
export const VIDEO_ID_PATTERN = /^[\w-]{11}$/

/**
 * Whether playlistId may be requested.
 * Always false if it does not match `PLAYLIST_ID_PATTERN`.
 * Otherwise true when `config.playlists` is empty (allowlist disabled), or when the playlistId is listed.
 */
export function isPlaylistAllowed(
  config: AppConfig,
  playlistId: string
): boolean {
  return (
    PLAYLIST_ID_PATTERN.test(playlistId) &&
    (config.playlists.length === 0 ||
      config.playlists.some((p) => p.playlistId === playlistId))
  )
}
