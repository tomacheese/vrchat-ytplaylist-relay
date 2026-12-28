import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AppConfig } from './config'
import { muxSource } from './dash'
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
import { drawArt } from './placeholder-art'
import {
  artFilter,
  noticeFilter,
  screenTitle,
  sessionFilter,
  STEPS,
} from './placeholder-screen'
import type { Phase } from './placeholder-screen'
import { getResolveProgress } from './resolve-progress'
import { checkVod } from './vod-check'
import type { Verdict } from './vod-check'
import {
  getVodRelayDurations,
  parseMediaPlaylist,
  TIMESTAMP_BASE_SECONDS,
} from './vod-relay'

const SEGMENT_SECONDS = 2
/** Placeholder segments published ahead of the elapsed time. */
const AHEAD_SEGMENTS = 3
/** Length of the generated placeholder (120 s). */
const SEGMENT_COUNT = 60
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
/** The elapsed time advances in these steps, so one picture serves several segments. */
const ELAPSED_STEP_SECONDS = 10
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
  title: string
  createdAt: number
  lastAccessedAt: number
  /** Client IPs that were redirected to this session. */
  members: Set<string>
  /** Whether every client gets this session while the content plays. */
  shared: boolean
  /** True until the video check has confirmed a VOD; the session is provisional meanwhile. */
  checking: boolean
  /** True when the video turned out not to belong on the placeholder, so later requests skip it. */
  rejected: boolean
  /** Why the session ends with a notice and a disconnect instead of `ENDLIST`; null if it does not. */
  notice: 'live' | 'failure' | null
  disconnectsOnFailure: boolean
  /** True once yt-dlp has answered. */
  preparing: boolean
  /** Encoded two-second pictures by what they show; failed ones are removed so they are retried. */
  clips: Map<string, Promise<string>>
  /** The newest finished picture. */
  lastClip: string | null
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
function clipArgs(art: string, filter: string, out: string): string[] {
  // Filtered once and then repeated, so the cost does not grow with the frame count.
  const repeat = `loop=loop=${String(CLIP_FRAMES - 1)}:size=1:start=0,setpts=N/${String(FRAME_RATE)}/TB`
  return [
    '-i',
    art,
    '-vf',
    `${filter},scale=1920:1080,format=yuv420p,${repeat}`,
    '-r',
    String(FRAME_RATE),
    '-frames:v',
    String(CLIP_FRAMES),
    '-c:v',
    'libx264',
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

/** The background with everything that does not differ between sessions; `null` is the common one. */
async function generateArt(dir: string, phase: Phase | null): Promise<string> {
  const name = phase ?? 'common'
  const source = path.join(dir, `${name}.ppm`)
  const image = path.join(dir, `${name}.png`)
  await fs.promises.writeFile(source, drawArt(phase && STEPS[phase]))
  await runFfmpeg(
    ['-i', source, '-vf', artFilter(phase), '-frames:v', '1', image],
    PENDING_LIMIT_MS
  )
  return image
}

/**
 * Generates the art of each phase and the common silent segments `ph0.ts` to `ph59.ts`, which show
 * the heading only. Never rejects.
 */
export async function generatePlaceholderMedia(
  config: AppConfig
): Promise<void> {
  const dir = placeholderMediaDir(config)
  try {
    // Also drops the session renders left by a previous process.
    await fs.promises.rm(dir, { recursive: true, force: true })
    await fs.promises.mkdir(dir, { recursive: true })
    for (const phase of Object.keys(STEPS) as Phase[]) {
      await generateArt(dir, phase)
    }
    const common = await generateArt(dir, null)
    // Over the plain background: the common art already carries the loading heading.
    const renderNotice = (
      kind: 'live' | 'failure',
      filter: string
    ): Promise<void> =>
      runFfmpeg(
        clipArgs(
          path.join(dir, 'common.ppm'),
          filter,
          noticeClip(config, kind)
        ),
        PENDING_LIMIT_MS
      )
    await renderNotice('live', noticeFilter(switchesByItself(config)))
    if (disconnectsOnFailure(config)) {
      await renderNotice('failure', noticeFilter('failure'))
    }
    const commonClip = path.join(dir, 'common-clip.ts')
    await runFfmpeg(clipArgs(common, 'null', commonClip), PENDING_LIMIT_MS)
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
    mediaReady = true
  } catch (error) {
    logger.error(
      'placeholder.media.failed',
      'Failed to generate the placeholder; the placeholder playlist stays off',
      { error }
    )
  }
}

/** drawtext reads the title from a file, so untrusted text never enters the filter syntax. */
function writeTitle(config: AppConfig, sessionId: string, title: string): void {
  try {
    const dir = sessionDir(config, sessionId)
    fs.mkdirSync(dir, { recursive: true })
    // drawtext rejects an empty file, and the title is unknown while the video is being checked.
    fs.writeFileSync(path.join(dir, 'title.txt'), screenTitle(title) || ' ')
  } catch (error) {
    // Rendering then fails, and the common segments are served.
    logger.warn(
      'placeholder.media.failed',
      'Failed to prepare placeholder session files',
      { error }
    )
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
    session.preparing = true
    // The redirect to the session skips the normal flow, so its background download starts here.
    if (!info.isLive && config.vodBackgroundCache) {
      triggerBackgroundDownload(config, videoId)
    }
    // A live stream goes to its own delivery on the next request, not to another placeholder.
    if (info.isLive) reject(session)
    settle(
      session,
      info.isLive ? null : await contentLines(config, videoId, info),
      info.durationSeconds
    )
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

/** Encodes one two-second picture of the screen. */
async function renderClip(
  config: AppConfig,
  sessionId: string,
  phase: Phase,
  text: string,
  name: string
): Promise<string> {
  const dir = sessionDir(config, sessionId)
  const art = path.resolve(placeholderMediaDir(config), `${phase}.png`)
  const args = clipArgs(art, text, `${name}.tmp`)
  await runFfmpeg(args, FFMPEG_TIMEOUT_MS, dir)
  const file = path.join(dir, name)
  await fs.promises.rename(`${file}.tmp`, file)
  return file
}

/**
 * The picture for what the session shows now, encoded only if no segment has needed it yet.
 * Null when it has to be encoded but no render slot is free.
 */
function requestClip(
  config: AppConfig,
  sessionId: string,
  session: Session,
  index: number
): Promise<string> | null {
  const ready = session.outcome !== null && session.outcome.lines !== null
  let phase: Phase = session.checking ? 'checking' : 'resolving'
  if (session.preparing) phase = 'preparing'
  if (ready) phase = 'ready'
  const elapsed = index * SEGMENT_SECONDS
  const text = sessionFilter(
    { progress: getResolveProgress(session.videoId), phase },
    elapsed - (elapsed % ELAPSED_STEP_SECONDS)
  )
  const key = `${phase}:${session.title}:${text}`
  const existing = session.clips.get(key)
  if (existing) return existing
  if (activeRenders >= MAX_RENDERS) return null

  activeRenders++
  const name = `clip-${randomUUID()}.ts`
  const clip = renderClip(config, sessionId, phase, text, name)
    .then((file) => {
      session.lastClip = file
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

function openSession(
  config: AppConfig,
  videoId: string,
  ip: string,
  title: string,
  resolution: Promise<ResolvedVideoInfo>,
  checking = false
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
  const now = Date.now()
  const session: Session = {
    id,
    videoId,
    title,
    createdAt: now,
    lastAccessedAt: now,
    members: new Set([ip]),
    // Viewers already playing without the placeholder must not be moved to another timeline.
    shared: Date.now() >= (directPlayUntil.get(videoId) ?? 0),
    checking,
    rejected: false,
    notice: null,
    disconnectsOnFailure: disconnectsOnFailure(config),
    preparing: false,
    clips: new Map(),
    lastClip: null,
    segments: new Map(),
    contentListed: false,
    outcome: null,
  }
  sessions.set(id, session)
  writeTitle(config, id, title)
  logger.info('placeholder.session.created', 'Placeholder session created', {
    video_id: videoId,
    session_id: id,
  })
  void fill(config, session, resolution)
  // Encoded ahead of the first segment request.
  requestClip(config, id, session, 0)?.catch(() => undefined)
  return id
}

/**
 * Confirms a provisional session, or ends it for a live stream. An undetermined answer leaves it to
 * yt-dlp.
 */
function confirmSession(
  config: AppConfig,
  sessionId: string,
  video: Verdict
): void {
  const session = sessions.get(sessionId)
  if (!session || video === null) return
  if (video === 'live') {
    // Rejecting a failed session would take its YouTube fallback away.
    if (session.disconnectsOnFailure && session.outcome !== null) return
    // A resolution that has already settled the session keeps its result.
    reject(session)
    settle(session, null)
    return
  }
  session.checking = false
  session.title = video.title
  writeTitle(config, sessionId, video.title)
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
  resolution: Promise<ResolvedVideoInfo>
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
    removeOldFailures(config, videoId)
    return openSession(config, videoId, ip, failed.title, resolution)
  }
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
  if (first === 'resolved' || first === 'live') return null
  // Concurrent requests may have created sessions while this one waited.
  const joined = joinPending(videoId, ip)
  if (joined !== null) return joined
  if (isRejected(videoId)) return null
  if (first !== 'slow' && first !== null) {
    return openSession(config, videoId, ip, first.title, resolution)
  }
  const id = openSession(config, videoId, ip, '', resolution, true)
  if (id !== null) {
    void check.then((video) => {
      confirmSession(config, id, video)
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

/** The current picture, or the previous one while the current one is not available. */
async function currentClip(
  config: AppConfig,
  sessionId: string,
  session: Session,
  index: number
): Promise<string | null> {
  const clip = requestClip(config, sessionId, session, index)
  if (clip === null) return session.lastClip
  let timer: NodeJS.Timeout | undefined
  const tooSlow = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, RENDER_WAIT_MS, null)
  })
  const file = await Promise.race([clip.catch(() => null), tooSlow])
  clearTimeout(timer)
  return file ?? session.lastClip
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
          ? noticeClip(config, session.notice)
          : await currentClip(config, sessionId, session, index)
      if (clip === null) return common
      // Another request may have started it while this one waited for the picture.
      segment =
        session.segments.get(index) ??
        remuxSegment(config, sessionId, clip, index)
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
