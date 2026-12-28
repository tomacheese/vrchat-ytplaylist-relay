import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AppConfig } from './config'
import { muxSource } from './dash'
import { padContinuity } from './ts-continuity'
import { ensureLiveRelay } from './live-relay'
import {
  dropResolution,
  hasFreshResolution,
  isResolutionHeld,
} from './live-resolve'
import type { ResolvedVideoInfo } from './live-resolve'
import { ResolveAbandonedError } from './resolve-queue'
import { logger } from './logger'
import { triggerBackgroundDownload } from './media-cache'
import { collectInfo } from './placeholder-info'
import type { SessionInfo, TrackRef } from './placeholder-info'
import {
  buildScreen,
  channelWidth,
  screenTitle,
  STAGE_LABELS,
  titleWidth,
} from './placeholder-screen'
import type { ScreenModel, Stage } from './placeholder-screen'
import { getResolveProgress, RESOLVE_STAGES } from './resolve-progress'
import type { ResolveSnapshot } from './resolve-progress'
import { isResolveQueued } from './resolve-queue'
import { estimate, recordPrepare } from './resolve-stats'
import { checkVod } from './vod-check'
import type { CheckResult } from './vod-check'
import {
  getVodRelayDurations,
  parseMediaPlaylist,
  TIMESTAMP_BASE_SECONDS,
} from './vod-relay'

const SEGMENT_SECONDS = 2
/** Placeholder segments published ahead of the elapsed time. */
const AHEAD_SEGMENTS = 3
/** Length of the generated placeholder (120 s). */
export const SEGMENT_COUNT = 60
/** A session still pending after this long is failed, so the placeholder never streams indefinitely. */
const PENDING_LIMIT_MS = 120_000
/**
 * How long after settling a joined client is still sent to a session whose content is not shared
 * (players re-request every 2 s).
 */
const CAPTURE_MS = 5000
/** Floor for the idle retention, so a tiny TTL cannot remove a session before its player fetched it. */
const MIN_RETENTION_MS = 60_000
/** IP addresses remembered per session; requests can come from any number of them. */
const MAX_MEMBERS = 100
// ponytail: fixed cap; make it a setting if a busy server needs more.
const MAX_SESSIONS = 20
/** Cannot change once published, so it is fixed (observed YouTube segments: 4-7.7 s). */
const TARGET_DURATION = 10
// ponytail: sized for a 2-core host.
const MAX_RENDERS = 2
/** How long a segment request waits for a new picture before reusing the previous one. */
const RENDER_WAIT_MS = 1500
/** How long a request waits for the video check before starting a provisional session. */
const CHECK_WAIT_MS = 1000
/** Segments of the notice screen listed before a disconnect (4 s). */
const NOTICE_SEGMENTS = 2
/**
 * How long the playlist with the notice stays available. Players run some segments behind the newest
 * one, so an earlier error would cut them off before the notice is shown.
 */
const NOTICE_HOLD_MS = 18_000
/** How long a client of a disconnected session is kept on it until it has been given the error. */
const NOTICE_CAPTURE_MS = 60_000
/** A player reloads its session playlist at least this often; one silent for longer has given up. */
const CLIENT_GONE_MS = 30_000
/** Upper bound of one ffmpeg run; nothing waits on a render this long. */
const FFMPEG_TIMEOUT_MS = 10_000
/** Where the segment muxer starts the common segments' timestamps. */
const MEDIA_START_SECONDS = 1.4
/** Without it the content's first DTS and audio PTS step back a few tens of milliseconds. */
const BOUNDARY_GAP_SECONDS = 0.05
/** The format of the usual content, so the player sees no change at the boundary. */
const FRAME_RATE = 60
const CLIP_FRAMES = SEGMENT_SECONDS * FRAME_RATE
/** The AAC encoder's lead-in (1024 samples at 44.1 kHz). */
const AUDIO_PRIMING_SECONDS = 1024 / 44_100

/** A session that is over for its client: redirect it there, or answer with an error when `null`. */
export interface Disconnect {
  redirectTo: string | null
}

interface Session {
  id: string
  videoId: string
  info: SessionInfo
  createdAt: number
  lastAccessedAt: number
  /** Client IPs that were redirected to this session. */
  members: Set<string>
  /** Whether every client gets this session while the content plays. */
  shared: boolean
  /** True until the video check has answered. */
  checking: boolean
  /** How long the video check took; undefined without one. */
  checkMs?: number
  /** True once the resolution was seen waiting for a slot. */
  queued: boolean
  /** The attempt that answered, copied so that a later one does not change what this session shows. */
  attempt?: ResolveSnapshot
  resolvedAt?: number
  /** True when the video turned out not to belong on the placeholder, so later requests skip it. */
  rejected: boolean
  /** Why the session ends with a notice and a disconnect instead of `ENDLIST`; null if it does not. */
  notice: 'live' | 'failure' | null
  disconnectsOnFailure: boolean
  /** True once yt-dlp has answered while the session was still pending. */
  preparing: boolean
  /** Encoded two-second pictures by what they show; failed ones are removed so they are retried. */
  clips: Map<string, Promise<string>>
  /** The newest finished picture. */
  lastClip: string | null
  /** Renders requested so far, and which of them `lastClip` came from. */
  renders: number
  lastClipRender: number
  /** Segment files by index. */
  segments: Map<number, Promise<string>>
  /** True once a playlist with the real content has been served. */
  contentListed: boolean
  /** null while pending. `lines` are the real content's playlist lines, or null on failure. */
  outcome: { at: number; lines: string[] | null } | null
}

/** Videos being played without the placeholder, until when. */
const directPlayUntil = new Map<string, number>()
const sessions = new Map<string, Session>()

/** True once the placeholder segments exist. */
let mediaReady = false

let activeRenders = 0

export function placeholderMediaDir(config: AppConfig): string {
  // Not a videoId, so the relay's orphan cleanup leaves it alone.
  return path.join(config.liveRelayOutDir, '_placeholder')
}

function runFfmpeg(
  args: string[],
  timeout: number,
  cwd?: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-loglevel', 'error', '-y', ...args], {
      stdio: 'ignore',
      timeout,
      cwd,
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited with code ${String(code)}`))
    })
  })
}

function sessionDir(config: AppConfig, sessionId: string): string {
  return path.join(placeholderMediaDir(config), sessionId)
}

/**
 * Whether the player can be redirected out of a session. It can only follow into a live HLS playlist:
 * `redirect` delivery answers with a YouTube page, and a VOD entered this way loses its beginning.
 */
function switchesByItself(config: AppConfig): boolean {
  return config.liveDelivery !== 'redirect'
}

function noticeClip(config: AppConfig, kind: 'live' | 'failure'): string {
  const name = kind === 'live' ? 'notice.ts' : 'notice-failure.ts'
  return path.resolve(placeholderMediaDir(config), name)
}

/** Without the YouTube fallback, the retry after the error would only fail again. */
function disconnectsOnFailure(config: AppConfig): boolean {
  return (
    config.placeholderFailureDisconnect && config.deliveryFallback === 'youtube'
  )
}

/** Encoder options of one two-second picture, shared by every placeholder screen. */
function clipArgs(filter: string, thumbnail: boolean, out: string): string[] {
  // Filtered once and then repeated, so the filter cost does not grow with the frame count.
  const repeat = `loop=loop=${String(CLIP_FRAMES - 1)}:size=1:start=0,setpts=N/${String(FRAME_RATE)}/TB`
  return [
    // One thread each for the filters and x264: more multiply the memory of an encode.
    '-filter_complex_threads',
    '1',
    ...(thumbnail ? ['-f', 'jpeg_pipe', '-i', 'thumb.jpg'] : []),
    '-filter_complex',
    `${filter},scale=1920:1080,format=yuv420p,${repeat}`,
    '-r',
    String(FRAME_RATE),
    '-frames:v',
    String(CLIP_FRAMES),
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-preset',
    'ultrafast',
    '-tune',
    'stillimage',
    '-pix_fmt',
    'yuv420p',
    '-g',
    String(CLIP_FRAMES),
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-f',
    'mpegts',
    out,
  ]
}

/** A screen that knows nothing about a video: the common segments and the generic notices. */
function emptyModel(notice: ScreenModel['notice']): ScreenModel {
  return {
    title: '',
    channel: '',
    stages: STAGE_LABELS.map(() => ({ state: 'waiting' })),
    status: null,
    expected: null,
    notice,
  }
}

/** Lets independently muxed segments follow each other without continuity counter jumps. */
async function padSegment(file: string): Promise<void> {
  await fs.promises.writeFile(
    file,
    padContinuity(await fs.promises.readFile(file))
  )
}

/**
 * Generates the generic notices and the common silent segments `ph0.ts` to `ph59.ts`. Never rejects.
 */
export async function generatePlaceholderMedia(
  config: AppConfig
): Promise<void> {
  const dir = placeholderMediaDir(config)
  try {
    // Also drops the session renders left by a previous process.
    await fs.promises.rm(dir, { recursive: true, force: true })
    await fs.promises.mkdir(dir, { recursive: true })
    const render = (
      notice: ScreenModel['notice'],
      out: string
    ): Promise<void> =>
      runFfmpeg(
        clipArgs(buildScreen(emptyModel(notice)).filter, false, out),
        PENDING_LIMIT_MS
      )
    await render(switchesByItself(config), noticeClip(config, 'live'))
    if (disconnectsOnFailure(config)) {
      await render('failure', noticeClip(config, 'failure'))
    }
    const commonClip = path.join(dir, 'common-clip.ts')
    await render(null, commonClip)
    const args = [
      '-stream_loop',
      String(SEGMENT_COUNT - 1),
      '-i',
      commonClip,
      '-f',
      'lavfi',
      // Keeps the lead-in from delaying the video, which would overlap the next segment's picture.
      '-itsoffset',
      AUDIO_PRIMING_SECONDS.toFixed(6),
      '-i',
      'anullsrc=r=44100:cl=stereo',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-t',
      String(SEGMENT_COUNT * SEGMENT_SECONDS),
      '-c:v',
      'copy',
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
    ]
    await runFfmpeg(args, PENDING_LIMIT_MS)
    for (let i = 0; i < SEGMENT_COUNT; i++) {
      await padSegment(path.join(dir, `ph${String(i)}.ts`))
    }
    mediaReady = true
  } catch (error) {
    logger.error(
      'placeholder.media.failed',
      'Failed to generate the placeholder; the placeholder playlist stays off',
      { error }
    )
  }
}

/** Writes what drawtext reads; renamed into place because a render may be reading the old file. */
function writeTextFiles(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.writeFileSync(`${file}.tmp`, content)
    fs.renameSync(`${file}.tmp`, file)
  }
}

/** How far content segments move so that they start right after `after` placeholder segments. */
export function contentShiftSeconds(after: number): number {
  return (
    MEDIA_START_SECONDS +
    after * SEGMENT_SECONDS +
    BOUNDARY_GAP_SECONDS -
    TIMESTAMP_BASE_SECONDS
  )
}

/** Progress segments listed so far; frozen once the session settles. */
function progressCount(session: Session): number {
  const { outcome, createdAt, notice, disconnectsOnFailure } = session
  const elapsed = (outcome?.at ?? Date.now()) - createdAt
  return Math.min(
    Math.floor(elapsed / (SEGMENT_SECONDS * 1000)) + AHEAD_SEGMENTS,
    // Room for the notice, fixed while pending so a failure cannot drop a published segment.
    notice || disconnectsOnFailure
      ? SEGMENT_COUNT - NOTICE_SEGMENTS
      : SEGMENT_COUNT
  )
}

function contentSeconds(lines: string[]): number {
  let total = 0
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) total += Number.parseFloat(line.slice(8))
  }
  return Math.round(total * 1000) / 1000
}

/** Whether viewers who started with the session can still be watching its content. */
function isPlaying({ outcome, shared }: Session): boolean {
  return Boolean(
    shared &&
    outcome?.lines &&
    Date.now() < outcome.at + contentSeconds(outcome.lines) * 1000
  )
}

/** The attempt the session may show: one that runs, or ended since the session was opened. */
function currentAttempt({
  videoId,
  createdAt,
}: Session): ResolveSnapshot | undefined {
  const attempt = getResolveProgress(videoId)
  const current =
    attempt.startedAt !== null &&
    (attempt.endedAt === null || attempt.endedAt >= createdAt)
  return current ? attempt : undefined
}

/** Settles a pending session once; later results are ignored. */
function settle(
  session: Session,
  lines: string[] | null,
  videoDurationSeconds?: number
): void {
  if (session.outcome !== null) return
  if (lines === null && session.disconnectsOnFailure) {
    session.notice ??= 'failure'
  }
  session.attempt ??= currentAttempt(session)
  session.outcome = { at: Date.now(), lines }
  const fields = {
    video_id: session.videoId,
    session_id: session.id,
    duration_ms: Date.now() - session.createdAt,
  }
  if (session.notice === 'live') {
    logger.info(
      'placeholder.session.disconnecting',
      'Placeholder session ends with a notice',
      fields
    )
  } else if (lines === null) {
    logger.warn(
      'placeholder.session.failed',
      'Placeholder session failed',
      fields
    )
  } else {
    logger.info('placeholder.session.ready', 'Placeholder session ready', {
      ...fields,
      placeholder_seconds: progressCount(session) * SEGMENT_SECONDS,
      content_seconds: contentSeconds(lines),
      video_duration_seconds: videoDurationSeconds,
    })
  }
}

/** Marks the video as not belonging on the placeholder; a session still pending gets the notice. */
function reject(session: Session): void {
  session.rejected = true
  if (session.outcome === null) session.notice = 'live'
}

function expirePending(session: Session): void {
  if (Date.now() - session.createdAt >= PENDING_LIMIT_MS) settle(session, null)
}

function removeSession(config: AppConfig, id: string): void {
  sessions.delete(id)
  fs.promises
    .rm(sessionDir(config, id), { recursive: true, force: true })
    .catch((error: unknown) => {
      logger.warn(
        'placeholder.media.failed',
        'Failed to remove placeholder session files',
        { error }
      )
    })
}

/**
 * Makes room at the session cap. A session with a live notice may still be redirecting a viewer, so it
 * stays; one with a failure notice stays while its clients are captured.
 */
function makeRoom(config: AppConfig): boolean {
  for (const [id, { outcome, notice }] of sessions) {
    if (
      outcome?.lines === null &&
      (notice === null ||
        (notice === 'failure' && Date.now() - outcome.at >= NOTICE_CAPTURE_MS))
    ) {
      removeSession(config, id)
      return true
    }
  }
  // Then a resolved one nobody has fetched lately. One still playing goes last, the one with the
  // fewest viewers first, so that requests for many videos drop their own sessions.
  const idle: Session[] = []
  for (const session of sessions.values()) {
    if (!session.outcome?.lines) continue
    if (Date.now() - session.lastAccessedAt >= MIN_RETENTION_MS) {
      idle.push(session)
    }
  }
  const victim = idle
    .toSorted(
      (a, b) =>
        Number(isPlaying(a)) - Number(isPlaying(b)) ||
        a.members.size - b.members.size
    )
    .at(0)
  if (victim) {
    removeSession(config, victim.id)
    return true
  }
  return false
}

/** Whether a player still waits for the session's content. */
export function isSessionAwaited(sessionId: string): boolean {
  const session = sessions.get(sessionId)
  if (!session) return false
  expirePending(session)
  return (
    session.outcome === null &&
    Date.now() - session.lastAccessedAt < CLIENT_GONE_MS
  )
}

/** Fails overdue pending sessions and removes idle settled ones. */
function sweep(config: AppConfig): void {
  const retention = Math.max(config.liveRelayIdleTtlMs, MIN_RETENTION_MS)
  for (const [id, session] of sessions) {
    expirePending(session)
    // Players stop fetching a finished playlist, so idleness alone does not end a playing session.
    if (session.outcome === null || isPlaying(session)) continue
    const lastUsed = Math.max(session.lastAccessedAt, session.outcome.at)
    if (Date.now() - lastUsed >= retention) removeSession(config, id)
  }
}

function join(session: Session, ip: string): void {
  if (session.members.size < MAX_MEMBERS) session.members.add(ip)
  session.lastAccessedAt = Date.now()
}

/** Records a delivery of the video without the placeholder. */
export function markDirectPlay(
  videoId: string,
  durationSeconds: number | undefined
): void {
  if (durationSeconds === undefined) return
  for (const [id, until] of directPlayUntil) {
    if (Date.now() >= until) directPlayUntil.delete(id)
  }
  directPlayUntil.set(videoId, Date.now() + durationSeconds * 1000)
}

/** The video's content stopped working, so its sessions no longer hold on to clients. */
export function stopSharing(videoId: string): void {
  for (const session of sessions.values()) {
    if (session.videoId === videoId) session.shared = false
  }
}

/**
 * The session this client must keep being sent to, if any: one whose content is playing, or one it
 * joined that is pending or has just settled.
 */
export function capturedSession(
  config: AppConfig,
  videoId: string,
  ip: string
): string | null {
  sweep(config)
  for (const [id, session] of sessions) {
    if (session.videoId !== videoId) continue
    const { outcome } = session
    const window = session.notice ? NOTICE_CAPTURE_MS : CAPTURE_MS
    // While the content plays, everyone gets the same placeholder prefix: viewers sync by playlist time.
    if (
      isPlaying(session) ||
      (session.members.has(ip) &&
        (outcome === null || Date.now() - outcome.at < window))
    ) {
      join(session, ip)
      return id
    }
  }
  return null
}

/** Joins the video's pending session, if there is one. */
function joinPending(videoId: string, ip: string): string | null {
  for (const [id, session] of sessions) {
    if (session.videoId === videoId && session.outcome === null) {
      join(session, ip)
      return id
    }
  }
  return null
}

/** A session that ended without content because resolving or preparing failed. */
function failedSession(videoId: string): Session | null {
  for (const session of sessions.values()) {
    const { outcome, rejected } = session
    if (!rejected && session.videoId === videoId && outcome?.lines === null) {
      return session
    }
  }
  return null
}

/** Whether a retained session showed that this video does not belong on the placeholder. */
function isRejected(videoId: string): boolean {
  for (const session of sessions.values()) {
    if (
      session.videoId === videoId &&
      session.rejected &&
      !session.outcome?.lines
    ) {
      return true
    }
  }
  return false
}

/**
 * Whether the latest attempt for this video failed and nothing newer is running or cached. A failure
 * that showed its notice counts even with a cached resolution.
 */
export function recentlyFailed(config: AppConfig, videoId: string): boolean {
  for (const session of sessions.values()) {
    if (session.videoId === videoId && session.outcome === null) return false
  }
  const failed = failedSession(videoId)
  // The failure notice promised YouTube, even if preparation failed after a good resolution.
  return (
    failed !== null &&
    !isRejected(videoId) &&
    (failed.notice === 'failure' ||
      !hasFreshResolution(
        videoId,
        config.manifestCacheTtlMs,
        config.vodResolveCacheTtlMs
      ))
  )
}

/** Drops the video's failed sessions that no client is still captured by. */
function removeOldFailures(config: AppConfig, videoId: string): void {
  for (const [id, { videoId: other, outcome }] of sessions) {
    if (
      other === videoId &&
      outcome?.lines === null &&
      Date.now() - outcome.at >= CAPTURE_MS
    ) {
      removeSession(config, id)
    }
  }
}

/**
 * Playlist lines for a muxed VOD relay, or for a single variant that already has audio. Null if the
 * resolution has neither.
 */
async function contentLines(
  config: AppConfig,
  videoId: string,
  info: ResolvedVideoInfo
): Promise<string[] | null> {
  const url = info.hlsMasterManifestUrl
  let segments: { duration: number; uri: string }[]
  if (muxSource(info) !== null) {
    const relay = await ensureLiveRelay(config, videoId)
    if ('error' in relay) throw new Error(relay.error)
    const durations = getVodRelayDurations(videoId)
    if (durations === null) throw new Error('VOD relay is not available')
    segments = durations.map((duration, i) => ({
      duration,
      uri: `/live/${encodeURIComponent(videoId)}/seg${String(i)}.ts`,
    }))
  } else if (url === null) {
    return null
  } else {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(config.ytdlpTimeoutMs),
    })
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) dropResolution(videoId)
      throw new Error(`HTTP ${String(res.status)} fetching playlist`)
    }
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
    // Both muxed segments and a YouTube variant are continuous after the first.
    ...(i === 0 ? ['#EXT-X-DISCONTINUITY'] : []),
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
    const resolvedAt = Date.now()
    // A session that already ended keeps showing how it ended.
    if (session.outcome === null) {
      session.preparing = true
      session.attempt = currentAttempt(session)
      session.resolvedAt = resolvedAt
    }
    // The redirect to the session skips the normal flow, so its background download starts here.
    if (!info.isLive && config.vodBackgroundCache) {
      triggerBackgroundDownload(config, videoId)
    }
    // A live stream goes to its own delivery on the next request, not to another placeholder.
    if (info.isLive) reject(session)
    const lines = info.isLive ? null : await contentLines(config, videoId, info)
    if (lines !== null && session.outcome === null) {
      recordPrepare(config.dataDir, Date.now() - resolvedAt)
    }
    settle(session, lines, info.durationSeconds)
  } catch (error) {
    if (error instanceof ResolveAbandonedError) {
      // Not a failure of the video. A settled session stays: it may still be redirecting a viewer.
      if (session.outcome === null) removeSession(config, session.id)
      return
    }
    logger.error(
      'placeholder.session.failed',
      'Failed to prepare placeholder content',
      { video_id: videoId, error }
    )
    settle(session, null)
  }
}

function noticeArgument(
  config: AppConfig,
  { notice }: Session
): boolean | 'failure' {
  return notice === 'failure' ? 'failure' : switchesByItself(config)
}

const JST_TIME = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/** What the session shows now; a settled one is judged at the time it settled. */
function screenModel(
  config: AppConfig,
  session: Session,
  notice: boolean
): ScreenModel {
  const { outcome, info, resolvedAt, preparing, checking } = session
  const at = outcome?.at ?? Date.now()
  const ready = outcome !== null && outcome.lines !== null
  const failed = outcome !== null && outcome.lines === null
  const queued =
    outcome === null && !preparing && isResolveQueued(session.videoId)
  session.queued ||= queued
  const attempt =
    session.attempt ??
    (queued || preparing || outcome !== null
      ? undefined
      : currentAttempt(session))
  const durations = attempt?.durations ?? {}
  const estimates = estimate(
    config.dataDir,
    attempt?.cookies ? 'cookies' : 'anonymous'
  )

  const reached = attempt ? RESOLVE_STAGES.indexOf(attempt.stage) : 0
  // When the running stage began.
  let stageStart = attempt?.startedAt ?? session.createdAt
  const resolveStages = RESOLVE_STAGES.map((stage, i): Stage => {
    const durationMs = durations[stage]
    if (durationMs !== undefined && (preparing || i < reached)) {
      stageStart += durationMs
      return { state: 'done', durationMs }
    }
    const estimateMs = estimates.stages[stage]
    if (preparing || queued || failed || i !== reached) {
      return {
        state: 'waiting',
        estimateMs: preparing ? undefined : estimateMs,
      }
    }
    const exceeded = estimateMs !== undefined && at - stageStart > estimateMs
    return { state: 'running', estimateMs, exceeded }
  })

  const prepareMs = estimates.prepareMs ?? undefined
  let prepare: Stage = { state: 'waiting', estimateMs: prepareMs }
  if (ready) {
    prepare = {
      state: 'done',
      durationMs:
        resolvedAt === undefined ? undefined : outcome.at - resolvedAt,
    }
  } else if (preparing && !failed && resolvedAt !== undefined) {
    const exceeded = prepareMs !== undefined && at - resolvedAt > prepareMs
    prepare = { state: 'running', estimateMs: prepareMs, exceeded }
  }

  const retried = attempt?.cookies ? attempt.firstAttemptMs : null
  let status: ScreenModel['status'] = null
  if (failed && !session.notice) status = { kind: 'failed' }
  else if (queued) status = { kind: 'queued' }
  else if (retried !== null) {
    status = { kind: 'retry', firstAttemptMs: retried, resolved: preparing }
  }

  let expected: string | null = null
  const { resolveMs } = estimates
  if (!queued && !failed && resolveMs !== null && prepareMs !== undefined) {
    // Counted from the attempt that is actually running, if it started late.
    const late = session.queued || retried !== null
    const base = (late ? attempt?.startedAt : null) ?? session.createdAt
    const time = base + resolveMs + prepareMs
    expected = at > time ? '超過' : `${JST_TIME.format(time)} JST`
  }

  return {
    videoId: session.videoId,
    title: screenTitle(info.title ?? '', titleWidth),
    channel: screenTitle(info.channel ?? '', channelWidth, undefined, 1),
    lengthSeconds: info.lengthSeconds,
    playlistNumber: info.playlistNumber,
    thumbnail: info.thumbnail,
    stages: [
      checking && !preparing && outcome === null
        ? { state: 'running' }
        : { state: 'done', durationMs: session.checkMs },
      ...resolveStages,
      prepare,
    ],
    status,
    expected,
    notice: notice && session.notice ? noticeArgument(config, session) : null,
  }
}

/** Encodes one two-second picture of the screen. */
async function renderClip(
  config: AppConfig,
  sessionId: string,
  filter: string,
  thumbnail: boolean,
  name: string
): Promise<string> {
  const dir = sessionDir(config, sessionId)
  const args = clipArgs(filter, thumbnail, `${name}.tmp`)
  await runFfmpeg(args, FFMPEG_TIMEOUT_MS, dir)
  const file = path.join(dir, name)
  await fs.promises.rename(`${file}.tmp`, file)
  return file
}

/**
 * The picture for what the session shows now, encoded only if it has not been encoded yet. Null when
 * it has to be encoded but cannot be now.
 * @param notice - Whether to draw the session's notice instead of its progress
 */
function requestClip(
  config: AppConfig,
  session: Session,
  notice = false
): Promise<string> | null {
  let filter: string
  let thumbnail: boolean
  let key: string
  try {
    const model = screenModel(config, session, notice)
    const screen = buildScreen(model)
    filter = screen.filter
    thumbnail = model.thumbnail !== undefined
    key = JSON.stringify([filter, screen.textFiles, thumbnail])
    const existing = session.clips.get(key)
    if (existing) return existing
    if (activeRenders >= MAX_RENDERS) return null
    writeTextFiles(sessionDir(config, session.id), screen.textFiles)
  } catch (error) {
    // The common segments are served instead.
    logger.warn(
      'placeholder.media.failed',
      'Failed to prepare a placeholder picture',
      { video_id: session.videoId, error }
    )
    return null
  }

  activeRenders++
  const order = ++session.renders
  const name = `clip-${randomUUID()}.ts`
  const clip = renderClip(config, session.id, filter, thumbnail, name)
    .then((file) => {
      // An older picture can finish after a newer one.
      if (!notice && order > session.lastClipRender) {
        session.lastClip = file
        session.lastClipRender = order
      }
      return file
    })
    .catch((error: unknown) => {
      // Forgotten, so the next segment tries again.
      session.clips.delete(key)
      logger.warn(
        'placeholder.media.failed',
        'Failed to render a placeholder picture',
        { video_id: session.videoId, error }
      )
      throw error
    })
    .finally(() => {
      activeRenders--
    })
  session.clips.set(key, clip)
  return clip
}

/** What a failed session hands to the one that replaces it. */
interface Previous {
  info: SessionInfo
  thumbnail: Buffer | null
}

function previousFrom(config: AppConfig, session: Session): Previous {
  let thumbnail: Buffer | null = null
  try {
    thumbnail = fs.readFileSync(
      path.join(sessionDir(config, session.id), 'thumb.jpg')
    )
  } catch {
    // Fetched again.
  }
  return { info: { ...session.info }, thumbnail }
}

interface OpenOptions {
  track?: TrackRef
  previous?: Previous
  checking?: boolean
  checkMs?: number
}

function openSession(
  config: AppConfig,
  videoId: string,
  ip: string,
  resolution: Promise<ResolvedVideoInfo>,
  { track, previous, checking = false, checkMs }: OpenOptions
): string | null {
  if (sessions.size >= MAX_SESSIONS && !makeRoom(config)) {
    logger.warn(
      'placeholder.session.limit_reached',
      'No placeholder session is free; taking the normal path',
      { video_id: videoId }
    )
    return null
  }
  const id = randomUUID()
  const dir = sessionDir(config, id)
  const initial = previous && { ...previous.info }
  try {
    fs.mkdirSync(dir, { recursive: true })
    if (previous?.thumbnail) {
      fs.writeFileSync(path.join(dir, 'thumb.jpg'), previous.thumbnail)
    } else if (initial) {
      delete initial.thumbnail
    }
  } catch (error) {
    // The thumbnail is then left out, or the common segments are served.
    logger.warn(
      'placeholder.media.failed',
      'Failed to prepare placeholder session files',
      { error }
    )
    if (initial) delete initial.thumbnail
  }
  const now = Date.now()
  const session: Session = {
    id,
    videoId,
    info: collectInfo(config, videoId, dir, track, initial),
    createdAt: now,
    lastAccessedAt: now,
    members: new Set([ip]),
    // Viewers already playing without the placeholder must not be moved to another timeline.
    shared: Date.now() >= (directPlayUntil.get(videoId) ?? 0),
    checking,
    checkMs,
    queued: false,
    rejected: false,
    notice: null,
    disconnectsOnFailure: disconnectsOnFailure(config),
    preparing: false,
    clips: new Map(),
    lastClip: null,
    renders: 0,
    lastClipRender: 0,
    segments: new Map(),
    contentListed: false,
    outcome: null,
  }
  sessions.set(id, session)
  logger.info('placeholder.session.created', 'Placeholder session created', {
    video_id: videoId,
    session_id: id,
  })
  void fill(config, session, resolution)
  // Encoded ahead of the first segment request.
  requestClip(config, session)?.catch(() => undefined)
  return id
}

/**
 * Ends a provisional session's check stage, and the session itself for a live stream. An undetermined
 * answer leaves it to yt-dlp.
 */
function confirmSession(
  sessionId: string,
  check: CheckResult | null,
  checkMs: number
): void {
  const session = sessions.get(sessionId)
  if (!session) return
  session.checking = false
  session.checkMs = checkMs
  if (check?.verdict !== 'live') return
  // Rejecting a failed session would take its YouTube fallback away.
  if (session.disconnectsOnFailure && session.outcome !== null) return
  // A resolution that has already settled the session keeps its result.
  reject(session)
  settle(session, null)
}

/**
 * Decides whether a request that would wait for `resolution` gets a placeholder session instead.
 * Returns the session ID, or null for the normal flow. A resolution that settles first wins, and so
 * does a check that says live. A check that is undetermined, or takes longer than `CHECK_WAIT_MS`,
 * starts a provisional session. A video whose last session failed gets a new one at once, unless its
 * resolution is held back after that failure.
 */
export async function choosePlaceholder(
  config: AppConfig,
  videoId: string,
  ip: string,
  resolution: Promise<ResolvedVideoInfo>,
  track?: TrackRef
): Promise<string | null> {
  // Attached before any early return: a joining request never awaits its resolution otherwise.
  resolution.catch(() => undefined)
  if (
    !mediaReady ||
    hasFreshResolution(
      videoId,
      config.manifestCacheTtlMs,
      config.vodResolveCacheTtlMs
    )
  ) {
    return null
  }
  const pending = joinPending(videoId, ip)
  if (pending !== null) return pending
  // While held back a session could not get content, so the failure policy applies at once.
  if (isResolutionHeld(videoId) || isRejected(videoId)) return null
  const failed = failedSession(videoId)
  if (failed !== null) {
    const previous = previousFrom(config, failed)
    removeOldFailures(config, videoId)
    return openSession(config, videoId, ip, resolution, { track, previous })
  }
  const checkStartedAt = Date.now()
  const check = checkVod(videoId)
  let timer: NodeJS.Timeout | undefined
  const slow = new Promise<'slow'>((resolve) => {
    timer = setTimeout(resolve, CHECK_WAIT_MS, 'slow')
  })
  const first = await Promise.race([
    resolution.then(() => 'resolved' as const).catch(() => 'resolved' as const),
    check,
    slow,
  ])
  clearTimeout(timer)
  if (first === 'resolved') return null
  if (first !== 'slow' && first?.verdict === 'live') return null
  // Concurrent requests may have created sessions while this one waited.
  const joined = joinPending(videoId, ip)
  if (joined !== null) return joined
  if (isRejected(videoId)) return null
  if (first !== 'slow') {
    const checkMs = Date.now() - checkStartedAt
    return openSession(config, videoId, ip, resolution, { track, checkMs })
  }
  const id = openSession(config, videoId, ip, resolution, {
    track,
    checking: true,
  })
  if (id !== null) {
    void check.then((result) => {
      confirmSession(id, result, Date.now() - checkStartedAt)
    })
  }
  return id
}

/** All placeholder segments listed: the progress ones, then the notice. */
function publishedCount(session: Session): number {
  const notice = session.notice ? NOTICE_SEGMENTS : 0
  return progressCount(session) + notice
}

/** When a player first got the real content, which it cannot play before. */
function logContentListed(session: Session, readyAt: number): void {
  if (session.contentListed) return
  session.contentListed = true
  logger.info(
    'placeholder.session.content_listed',
    'Placeholder session served its content',
    {
      video_id: session.videoId,
      session_id: session.id,
      duration_ms: Date.now() - session.createdAt,
      since_ready_ms: Date.now() - readyAt,
    }
  )
}

/**
 * The session's playlist: append-only placeholder, then the real content and `ENDLIST` once settled.
 * A session with a notice has no `ENDLIST`: a player would take that as the end of the video and move
 * on. It turns into a `Disconnect` instead, which also releases the client from the session.
 */
export function sessionPlaylist(
  config: AppConfig,
  sessionId: string,
  ip: string
): string | Disconnect | null {
  const session = sessions.get(sessionId)
  if (!session) return null
  expirePending(session)
  session.lastAccessedAt = Date.now()
  const { outcome, notice } = session
  if (notice && outcome !== null && Date.now() - outcome.at >= NOTICE_HOLD_MS) {
    session.members.delete(ip)
    return {
      redirectTo:
        notice === 'live' && switchesByItself(config)
          ? `/video/${session.videoId}`
          : null,
    }
  }
  if (!notice && outcome !== null && outcome.lines !== null) {
    logContentListed(session, outcome.at)
  }
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${String(TARGET_DURATION)}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    ...Array.from({ length: publishedCount(session) }, (_, i) => [
      `#EXTINF:${SEGMENT_SECONDS.toFixed(3)},`,
      `/placeholder/${sessionId}/seg${String(i)}.ts`,
    ]).flat(),
    ...(outcome === null || notice
      ? []
      : [
          // Only relayed segments can be shifted, and the count is known only once settled.
          ...(outcome.lines ?? []).map((line) =>
            line.startsWith('/live/')
              ? `${line}?after=${String(progressCount(session))}`
              : line
          ),
          '#EXT-X-ENDLIST',
        ]),
    '',
  ].join('\n')
}

/** `clip`, or null if it is not ready within `RENDER_WAIT_MS`. */
async function soon(clip: Promise<string>): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined
  const tooSlow = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, RENDER_WAIT_MS, null)
  })
  const file = await Promise.race([clip.catch(() => null), tooSlow])
  clearTimeout(timer)
  return file
}

/** The current picture, or the previous one while the current one is not available. */
async function currentClip(
  config: AppConfig,
  session: Session
): Promise<string | null> {
  const clip = requestClip(config, session)
  return (clip && (await soon(clip))) ?? session.lastClip
}

/** The session's own notice picture, or the generic one while that is not available. */
async function currentNotice(
  config: AppConfig,
  session: Session,
  kind: 'live' | 'failure'
): Promise<string> {
  const clip = requestClip(config, session, true)
  return (clip && (await soon(clip))) ?? noticeClip(config, kind)
}

/** Puts a picture at segment `index`'s timestamps with the common segment's audio, without encoding. */
async function remuxSegment(
  config: AppConfig,
  sessionId: string,
  clip: string,
  index: number
): Promise<string> {
  const dir = sessionDir(config, sessionId)
  const file = path.join(dir, `seg${String(index)}.ts`)
  const audio = path.resolve(
    placeholderMediaDir(config),
    `ph${String(index)}.ts`
  )
  const start = MEDIA_START_SECONDS + index * SEGMENT_SECONDS
  const args = [
    '-copyts',
    '-itsoffset',
    start.toFixed(3),
    '-i',
    clip,
    '-i',
    audio,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-c',
    'copy',
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-f',
    'mpegts',
    `${path.basename(file)}.tmp`,
  ]
  await runFfmpeg(args, FFMPEG_TIMEOUT_MS, dir)
  await padSegment(`${file}.tmp`)
  await fs.promises.rename(`${file}.tmp`, file)
  return file
}

/**
 * The file to serve for a listed placeholder segment. The common segment is served only while the
 * session has no picture at all or the remux fails, and is not remembered. Null for an unknown
 * session or an unlisted index.
 */
export async function sessionSegment(
  config: AppConfig,
  sessionId: string,
  index: number
): Promise<string | null> {
  const session = sessions.get(sessionId)
  if (!session || index >= publishedCount(session)) return null
  session.lastAccessedAt = Date.now()
  const common = path.resolve(
    placeholderMediaDir(config),
    `ph${String(index)}.ts`
  )
  try {
    let segment = session.segments.get(index)
    if (!segment) {
      const clip =
        session.notice && index >= progressCount(session)
          ? await currentNotice(config, session, session.notice)
          : await currentClip(config, session)
      if (clip === null) return common
      // Another request may have started it while this one waited for the picture.
      segment =
        session.segments.get(index) ??
        remuxSegment(config, session.id, clip, index)
      session.segments.set(index, segment)
    }
    return await segment
  } catch (error) {
    session.segments.delete(index)
    logger.warn(
      'placeholder.media.failed',
      'Failed to assemble a placeholder segment; serving the common one',
      { video_id: session.videoId, error }
    )
    return common
  }
}

/** For tests: drops every session and sets whether the placeholder media counts as generated. */
export function resetPlaceholderForTests(ready: boolean): void {
  sessions.clear()
  directPlayUntil.clear()
  mediaReady = ready
  activeRenders = 0
}
