import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AppConfig } from './config'
import { ensureLiveRelay } from './live-relay'
import { hasFreshResolution } from './live-resolve'
import type { ResolvedVideoInfo } from './live-resolve'
import { logger } from './logger'
import { triggerBackgroundDownload } from './media-cache'
import { isConfirmedVod } from './vod-check'
import { getVodRelayDurations, parseMediaPlaylist } from './vod-relay'

const SEGMENT_SECONDS = 2
/** Placeholder segments published ahead of the elapsed time. */
const AHEAD_SEGMENTS = 3
/** Length of the generated placeholder (120 s). */
const SEGMENT_COUNT = 60
/** A session still pending after this long is failed, so the placeholder never streams indefinitely. */
const PENDING_LIMIT_MS = 120_000
/** How long after settling a joined client is still sent to the session (players re-request every 2 s). */
const CAPTURE_MS = 5000
/** Floor for the idle retention, so a tiny TTL cannot remove a session before its player fetched it. */
const MIN_RETENTION_MS = 60_000
// ponytail: fixed cap; make it a setting if a busy server needs more.
const MAX_SESSIONS = 20
/** Cannot change once published, so it is fixed (observed YouTube segments: 4-7.7 s). */
const TARGET_DURATION = 10

interface Session {
  videoId: string
  createdAt: number
  lastAccessedAt: number
  /** Client IPs that were redirected to this session. */
  members: Set<string>
  /** null while pending. `lines` are the real content's playlist lines, or null on failure. */
  outcome: { at: number; lines: string[] | null } | null
}

const sessions = new Map<string, Session>()

/** True once the placeholder segments exist. */
let mediaReady = false

export function placeholderMediaDir(config: AppConfig): string {
  // Not a videoId, so the relay's orphan cleanup leaves it alone.
  return path.join(config.liveRelayOutDir, '_placeholder')
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-loglevel', 'error', '-y', ...args], {
      stdio: 'ignore',
      timeout: PENDING_LIMIT_MS,
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited with code ${String(code)}`))
    })
  })
}

/** Generates the black, silent placeholder segments `ph0.ts` to `ph59.ts`. Never rejects. */
export async function generatePlaceholderMedia(
  config: AppConfig
): Promise<void> {
  const dir = placeholderMediaDir(config)
  try {
    await fs.promises.mkdir(dir, { recursive: true })
    await runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=1280x720:r=30',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=44100:cl=stereo',
      '-t',
      String(SEGMENT_COUNT * SEGMENT_SECONDS),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '60',
      '-keyint_min',
      '60',
      '-sc_threshold',
      '0',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-f',
      'segment',
      '-segment_time',
      String(SEGMENT_SECONDS),
      '-segment_format',
      'mpegts',
      path.join(dir, 'ph%d.ts'),
    ])
    mediaReady = true
  } catch (error) {
    logger.error(
      'placeholder.media.failed',
      'Failed to generate the placeholder; the placeholder playlist stays off',
      { error }
    )
  }
}

/** Settles a pending session once; later results are ignored. */
function settle(session: Session, lines: string[] | null): void {
  if (session.outcome !== null) return
  session.outcome = { at: Date.now(), lines }
  if (lines === null) {
    logger.warn('placeholder.session.failed', 'Placeholder session failed', {
      video_id: session.videoId,
    })
  } else {
    logger.info('placeholder.session.ready', 'Placeholder session ready', {
      video_id: session.videoId,
    })
  }
}

function expirePending(session: Session): void {
  if (Date.now() - session.createdAt >= PENDING_LIMIT_MS) settle(session, null)
}

/** Fails overdue pending sessions and removes idle settled ones. */
function sweep(config: AppConfig): void {
  const retention = Math.max(config.liveRelayIdleTtlMs, MIN_RETENTION_MS)
  for (const [id, session] of sessions) {
    expirePending(session)
    if (session.outcome === null) continue
    const lastUsed = Math.max(session.lastAccessedAt, session.outcome.at)
    if (Date.now() - lastUsed >= retention) sessions.delete(id)
  }
}

function join(session: Session, ip: string): void {
  session.members.add(ip)
  session.lastAccessedAt = Date.now()
}

/** The session this client must keep being sent to, if any. */
export function capturedSession(
  config: AppConfig,
  videoId: string,
  ip: string
): string | null {
  sweep(config)
  for (const [id, session] of sessions) {
    const { outcome } = session
    if (
      session.videoId === videoId &&
      session.members.has(ip) &&
      (outcome === null || Date.now() - outcome.at < CAPTURE_MS)
    ) {
      join(session, ip)
      return id
    }
  }
  return null
}

/**
 * Joins the video's pending session. Returns null when a new session may be created, and `{ id: null }`
 * when a recent failure forbids one.
 */
function joinPending(
  videoId: string,
  ip: string
): { id: string | null } | null {
  for (const [id, session] of sessions) {
    if (session.videoId !== videoId) continue
    if (session.outcome === null) {
      join(session, ip)
      return { id }
    }
    if (session.outcome.lines === null) return { id: null }
  }
  return null
}

/** Playlist lines for a muxed VOD relay, or for a single variant that already has audio. */
async function contentLines(
  config: AppConfig,
  videoId: string,
  info: ResolvedVideoInfo,
  url: string
): Promise<string[]> {
  let segments: { duration: number; uri: string }[]
  if (info.hlsIsMaster) {
    const relay = await ensureLiveRelay(config, videoId)
    if ('error' in relay) throw new Error(relay.error)
    const durations = getVodRelayDurations(videoId)
    if (durations === null) throw new Error('VOD relay is not available')
    segments = durations.map((duration, i) => ({
      duration,
      uri: `/live/${encodeURIComponent(videoId)}/seg${String(i)}.ts`,
    }))
  } else {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(config.ytdlpTimeoutMs),
    })
    if (!res.ok) throw new Error(`HTTP ${String(res.status)} fetching playlist`)
    const playlist = parseMediaPlaylist(await res.text(), url)
    // fMP4 after a TS placeholder is unverified.
    if (playlist.init !== null) throw new Error('EXT-X-MAP is not supported')
    segments = playlist.segments.map((s) => ({
      duration: s.duration,
      uri: s.url,
    }))
  }
  if (segments.some((s) => Math.round(s.duration) > TARGET_DURATION)) {
    throw new Error('segment exceeds the target duration')
  }
  return segments.flatMap((s, i) => [
    // Muxed segments are independent files; a YouTube variant is continuous after the first.
    ...(i === 0 || info.hlsIsMaster ? ['#EXT-X-DISCONTINUITY'] : []),
    `#EXTINF:${s.duration.toFixed(3)},`,
    s.uri,
  ])
}

async function fill(
  config: AppConfig,
  session: Session,
  resolution: Promise<ResolvedVideoInfo>
): Promise<void> {
  const { videoId } = session
  try {
    const info = await resolution
    // The redirect to the session skips the normal flow, so its background download starts here.
    if (!info.isLive && config.vodBackgroundCache) {
      triggerBackgroundDownload(config, videoId)
    }
    const url = info.isLive ? null : info.hlsMasterManifestUrl
    settle(
      session,
      url === null ? null : await contentLines(config, videoId, info, url)
    )
  } catch (error) {
    logger.error(
      'placeholder.session.failed',
      'Failed to prepare placeholder content',
      { video_id: videoId, error }
    )
    settle(session, null)
  }
}

/**
 * Decides whether a request that would wait for `resolution` gets a placeholder session instead.
 * Returns the session ID, or null for the normal flow. A resolution that settles before the VOD check
 * wins.
 */
export async function choosePlaceholder(
  config: AppConfig,
  videoId: string,
  ip: string,
  resolution: Promise<ResolvedVideoInfo>
): Promise<string | null> {
  // Attached before any early return: a joining request never awaits its resolution otherwise.
  resolution.catch(() => undefined)
  if (!mediaReady || hasFreshResolution(videoId, config.manifestCacheTtlMs)) {
    return null
  }
  const before = joinPending(videoId, ip)
  if (before !== null) return before.id
  if (sessions.size >= MAX_SESSIONS) return null

  const confirmed = await Promise.race([
    resolution.then(() => false).catch(() => false),
    isConfirmedVod(videoId),
  ])
  if (!confirmed) return null
  // Concurrent requests may have created sessions during the check.
  const after = joinPending(videoId, ip)
  if (after !== null) return after.id
  if (sessions.size >= MAX_SESSIONS) return null

  const id = randomUUID()
  const now = Date.now()
  const session: Session = {
    videoId,
    createdAt: now,
    lastAccessedAt: now,
    members: new Set([ip]),
    outcome: null,
  }
  sessions.set(id, session)
  logger.info('placeholder.session.created', 'Placeholder session created', {
    video_id: videoId,
  })
  void fill(config, session, resolution)
  return id
}

/** The session's playlist: append-only placeholder, then the real content and `ENDLIST` once settled. */
export function sessionPlaylist(sessionId: string): string | null {
  const session = sessions.get(sessionId)
  if (!session) return null
  expirePending(session)
  session.lastAccessedAt = Date.now()
  const { outcome, createdAt } = session
  const elapsed = (outcome?.at ?? Date.now()) - createdAt
  const count = Math.min(
    Math.floor(elapsed / (SEGMENT_SECONDS * 1000)) + AHEAD_SEGMENTS,
    SEGMENT_COUNT
  )
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${String(TARGET_DURATION)}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    ...Array.from({ length: count }, (_, i) => [
      `#EXTINF:${SEGMENT_SECONDS.toFixed(3)},`,
      `/placeholder/segments/ph${String(i)}.ts`,
    ]).flat(),
    ...(outcome === null ? [] : [...(outcome.lines ?? []), '#EXT-X-ENDLIST']),
    '',
  ].join('\n')
}

/** For tests: drops every session and sets whether the placeholder media counts as generated. */
export function resetPlaceholderForTests(ready: boolean): void {
  sessions.clear()
  mediaReady = ready
}
