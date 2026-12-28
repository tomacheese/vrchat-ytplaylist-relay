import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { logger } from './logger'
import {
  finishResolveAttempt,
  observeResolveLine,
  startResolveAttempt,
} from './resolve-progress'
import { recordResolve } from './resolve-stats'
import type { YtdlpFlatEntry } from './types'
import { probeVideoCodec } from './video-probe'

/** Thrown when launching yt-dlp, running it, or parsing its output fails. `stderr` keeps yt-dlp's raw output. */
export class YtdlpError extends Error {
  constructor(
    message: string,
    public readonly stderr: string,
    public readonly code?: string | number
  ) {
    super(message)
    this.name = 'YtdlpError'
  }
}

/** Options shared by {@link fetchPlaylistEntries}, {@link downloadVideo} and {@link resolveVideoJson}. */
export interface RunYtdlpOptions {
  ytdlpPath: string
  timeoutMs: number
  /** Base URL of the bgutil PO Token provider; when set, yt-dlp is told to use it for PO Tokens. */
  potBaseUrl?: string | null
  /**
   * For video resolution: record its progress (`resolve-progress.ts`). Such a run also gives the
   * cookie retry `timeoutMs` instead of `cookiesTimeoutMs`.
   */
  trackProgress?: boolean
  /** Where a successful tracked attempt's stage durations are kept (`resolve-stats.ts`). */
  statsDir?: string
  /**
   * Netscape cookies file. While it exists and is non-empty, a failed run is retried once with `--cookies`.
   */
  cookiesFile?: string | null
  /** Upper bound (ms) for the run with cookies; capped at `timeoutMs`. Ignored with `trackProgress`. */
  cookiesTimeoutMs?: number
}

interface SpawnResult {
  stdout: string
  stderr: string
}

interface OutputLimit {
  directory: string
  maxBytes: number
}

function directorySize(directory: string): number {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .reduce((size, entry) => {
      if (!entry.isFile()) return size
      try {
        return size + fs.statSync(path.join(directory, entry.name)).size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return size
        throw error
      }
    }, 0)
}

/** Also terminates the ffmpeg / JS runtime processes that yt-dlp spawned. */
function killProcessTree(
  child: ChildProcess,
  complete: (error?: Error) => void
): void {
  if (child.pid === undefined) {
    complete()
    return
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
    })
    let completed = false
    const timer = setTimeout(() => {
      if (completed) return
      completed = true
      killer.kill('SIGKILL')
      complete(new Error('Timed out terminating yt-dlp process tree'))
    }, 5000)
    const finish = (error?: Error): void => {
      if (completed) return
      completed = true
      clearTimeout(timer)
      complete(error)
    }
    killer.once('error', finish)
    killer.once('close', (code) => {
      if (code === 0) finish()
      else finish(new Error('Failed to terminate yt-dlp process tree'))
    })
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
    complete()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') complete()
    else complete(error instanceof Error ? error : new Error(String(error)))
  }
}

const activeChildren = new Set<ChildProcess>()
const terminationSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
let terminationSignal: NodeJS.Signals | null = null
let pendingTerminations = 0

function terminateProcessTree(
  child: ChildProcess,
  details: Record<string, unknown>
): void {
  pendingTerminations += 1
  killProcessTree(child, (error) => {
    if (error) {
      logger.error(
        'ytdlp.operation.failed',
        'Failed to terminate yt-dlp process tree',
        { operation: 'ytdlp.run', ...details, error }
      )
      child.kill('SIGKILL')
    }
    pendingTerminations -= 1
  })
}

function handleTermination(signal: NodeJS.Signals): void {
  terminationSignal ??= signal
  for (const child of activeChildren) {
    terminateProcessTree(child, {})
  }
}

function finishTermination(): void {
  if (terminationSignal === null || activeChildren.size > 0) return
  if (pendingTerminations > 0) {
    setTimeout(finishTermination, 10)
    return
  }
  const signal = terminationSignal
  for (const terminationSignalName of terminationSignals) {
    process.removeListener(terminationSignalName, handleTermination)
  }
  setImmediate(() => {
    terminationSignal = null
    process.kill(process.pid, signal)
  })
}

function trackChild(child: ChildProcess): void {
  if (activeChildren.size === 0) {
    for (const signal of terminationSignals) {
      process.on(signal, handleTermination)
    }
  }
  activeChildren.add(child)
  child.once('close', () => {
    activeChildren.delete(child)
    if (activeChildren.size === 0) {
      if (terminationSignal === null) {
        for (const signal of terminationSignals) {
          process.removeListener(signal, handleTermination)
        }
      } else {
        finishTermination()
      }
    }
  })
}

/**
 * Spawns yt-dlp once with exactly `finalArgs` and collects stdout/stderr with a timeout.
 * `contextLabel` describes the target in error messages (e.g. "playlist xxx", "video yyy").
 */
function spawnYtdlp(
  finalArgs: string[],
  options: RunYtdlpOptions,
  contextLabel: string,
  operationId: string,
  outputLimit?: OutputLimit,
  onStderrLine?: (line: string) => void
): Promise<SpawnResult> {
  const startedAt = performance.now()
  const [targetType, targetId] = contextLabel.split(' ', 2)
  return new Promise((resolve, reject) => {
    if (terminationSignal !== null) {
      reject(
        new YtdlpError(
          `Cannot start yt-dlp during ${terminationSignal}`,
          '',
          'ESHUTDOWN'
        )
      )
      return
    }
    const child = spawn(options.ytdlpPath, finalArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    trackChild(child)

    let stdout = ''
    let stderr = ''
    let settled = false
    let operationError: YtdlpError | undefined

    const timer = setTimeout(() => {
      if (settled) return
      operationError = new YtdlpError(
        `yt-dlp timed out after ${options.timeoutMs}ms for ${contextLabel}`,
        stderr,
        'ETIMEDOUT'
      )
      terminateProcessTree(child, {
        operation_id: operationId,
        target_type: targetType,
        target_id: targetId,
      })
    }, options.timeoutMs)

    const sizeMonitor = outputLimit
      ? setInterval(() => {
          if (settled || operationError) return
          let size: number
          try {
            size = directorySize(outputLimit.directory)
          } catch (error) {
            operationError = new YtdlpError(
              'Failed to inspect yt-dlp temporary output',
              stderr,
              'EIO'
            )
            operationError.cause = error
            terminateProcessTree(child, {
              operation_id: operationId,
              target_type: targetType,
              target_id: targetId,
            })
            return
          }
          if (size <= outputLimit.maxBytes) return
          operationError = new YtdlpError(
            `Video exceeds the cache size limit (${outputLimit.maxBytes} bytes)`,
            stderr,
            'EFBIG'
          )
          terminateProcessTree(child, {
            operation_id: operationId,
            target_type: targetType,
            target_id: targetId,
          })
        }, 25)
      : undefined

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    let partialLine = ''
    child.stderr.on('data', (chunk: Buffer) => {
      if (!onStderrLine) {
        stderr += chunk.toString('utf8')
        return
      }
      const lines = (partialLine + chunk.toString('utf8')).split('\n')
      partialLine = lines.pop() ?? ''
      for (const line of lines) {
        onStderrLine(line)
        // `-v` debug lines would bury the real error in logs.
        if (!line.startsWith('[debug]')) stderr += `${line}\n`
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (sizeMonitor) clearInterval(sizeMonitor)
      const errorCode = (err as NodeJS.ErrnoException).code
      const error = new YtdlpError(
        `Failed to spawn yt-dlp (${options.ytdlpPath}): ${err.message}`,
        stderr,
        typeof errorCode === 'string' ? errorCode : undefined
      )
      logger.error('ytdlp.operation.failed', 'yt-dlp operation failed', {
        operation: 'ytdlp.run',
        operation_id: operationId,
        target_type: targetType,
        target_id: targetId,
        duration_ms: Math.round(performance.now() - startedAt),
        error,
      })
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      stderr += partialLine
      clearTimeout(timer)
      if (sizeMonitor) clearInterval(sizeMonitor)

      if (operationError) {
        logger.error('ytdlp.operation.failed', 'yt-dlp operation failed', {
          operation: 'ytdlp.run',
          operation_id: operationId,
          target_type: targetType,
          target_id: targetId,
          duration_ms: Math.round(performance.now() - startedAt),
          error: operationError,
        })
        reject(operationError)
        return
      }

      if (code !== 0) {
        const error = new YtdlpError(
          `yt-dlp exited with code ${code} for ${contextLabel}`,
          stderr,
          code ?? 'unknown'
        )
        logger.error('ytdlp.operation.failed', 'yt-dlp operation failed', {
          operation: 'ytdlp.run',
          operation_id: operationId,
          target_type: targetType,
          target_id: targetId,
          duration_ms: Math.round(performance.now() - startedAt),
          error,
        })
        reject(error)
        return
      }

      resolve({ stdout, stderr })
    })
  })
}

function usesCookies(cookiesFile: string): boolean {
  try {
    const stat = fs.statSync(cookiesFile)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

function emptyDirectory(directory: string): void {
  for (const entry of fs.readdirSync(directory)) {
    fs.rmSync(path.join(directory, entry), { recursive: true, force: true })
  }
}

/**
 * Runs yt-dlp with the extractor args (player client selection, PO Token provider) without cookies.
 * If that fails and `options.cookiesFile` is a non-empty file, retries once with `--cookies`; the retry's outcome is final.
 * A failed retry's error also carries the first run's stderr, so callers can still classify the anonymous failure.
 */
async function runYtdlp(
  args: string[],
  options: RunYtdlpOptions,
  contextLabel: string,
  outputLimit?: OutputLimit,
  progressVideoId?: string
): Promise<SpawnResult> {
  // With `-j`, `-v` sends the step messages to stderr and leaves stdout as JSON.
  if (progressVideoId !== undefined) args = ['-v', ...args]
  const observer = (cookies: boolean): ((line: string) => void) | undefined => {
    if (progressVideoId === undefined) return undefined
    startResolveAttempt(progressVideoId, cookies)
    return (line) => {
      observeResolveLine(progressVideoId, line)
    }
  }
  /** Logs the timing of a tracked attempt once it ends, however it ends. */
  const timed = async (run: Promise<SpawnResult>): Promise<SpawnResult> => {
    if (progressVideoId === undefined) return run
    try {
      const result = await run
      const done = finishResolveAttempt(progressVideoId, 'ok')
      if (done && options.statsDir !== undefined) {
        const group = done.cookies ? 'cookies' : 'anonymous'
        recordResolve(options.statsDir, group, done.stageMs)
      }
      return result
    } catch (error) {
      const timedOut = error instanceof YtdlpError && error.code === 'ETIMEDOUT'
      finishResolveAttempt(progressVideoId, timedOut ? 'timeout' : 'failed')
      throw error
    }
  }
  // tv_samsung makes resolution slow enough to hit the timeout.
  // yt-dlp keeps only the last `youtube:` value, so all youtube args share one.
  const extractorArgs = (playerClients: string): string[] => {
    let youtubeArgs = `youtube:player_client=${playerClients}`
    const result: string[] = []
    if (options.potBaseUrl) {
      result.push(
        '--extractor-args',
        `youtubepot-bgutilhttp:base_url=${options.potBaseUrl}`
      )
      youtubeArgs += ';fetch_pot=always'
    }
    result.push('--extractor-args', youtubeArgs)
    return result
  }
  const operationId = logger.newOperationId()
  try {
    return await timed(
      spawnYtdlp(
        [...extractorArgs('default,-tv_samsung'), ...args],
        options,
        contextLabel,
        operationId,
        outputLimit,
        observer(false)
      )
    )
  } catch (error) {
    const { cookiesFile } = options
    if (
      terminationSignal !== null ||
      !cookiesFile ||
      !usesCookies(cookiesFile)
    ) {
      throw error
    }
    const [targetType, targetId] = contextLabel.split(' ', 2)
    if (outputLimit) {
      try {
        emptyDirectory(outputLimit.directory)
      } catch (cleanupError) {
        logger.error(
          'ytdlp.operation.failed',
          'Failed to clear yt-dlp temporary output before the cookie retry',
          {
            operation: 'ytdlp.run',
            operation_id: operationId,
            target_type: targetType,
            target_id: targetId,
            error: cleanupError,
          }
        )
        throw error
      }
    }
    logger.warn(
      'ytdlp.cookies.fallback',
      'yt-dlp failed without cookies; retrying with cookies',
      {
        operation: 'ytdlp.run',
        operation_id: operationId,
        target_type: targetType,
        target_id: targetId,
        error,
      }
    )
    return await timed(
      spawnYtdlp(
        // The signed-in default clients return no HLS; web_embedded does, for videos that allow embedding.
        [
          ...extractorArgs('default,-tv_samsung,web_embedded'),
          '--cookies',
          cookiesFile,
          ...args,
        ],
        {
          ...options,
          // Where a placeholder can cover the wait, the retry may outlast a slow PO Token or JavaScript challenge.
          timeoutMs:
            progressVideoId === undefined
              ? Math.min(
                  options.cookiesTimeoutMs ?? options.timeoutMs,
                  options.timeoutMs
                )
              : options.timeoutMs,
        },
        contextLabel,
        logger.newOperationId(),
        outputLimit,
        observer(true)
      )
    ).catch((cookieError: unknown) => {
      if (cookieError instanceof YtdlpError && error instanceof YtdlpError) {
        throw new YtdlpError(
          cookieError.message,
          `${cookieError.stderr}\n${error.stderr}`,
          cookieError.code
        )
      }
      throw cookieError
    })
  }
}

/**
 * Fetches the order, Video IDs and Titles of a YouTube Playlist with `yt-dlp --flat-playlist -J`.
 * `--flat-playlist` avoids extracting each video individually and only reads the Playlist page listing, which is fast.
 */
export async function fetchPlaylistEntries(
  playlistId: string,
  options: RunYtdlpOptions
): Promise<YtdlpFlatEntry[]> {
  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`
  const args = [
    '--flat-playlist',
    '--dump-single-json',
    '--js-runtimes',
    'deno',
    '--ignore-no-formats-error',
    url,
  ]

  const { stdout, stderr } = await runYtdlp(
    args,
    options,
    `playlist ${playlistId}`
  )

  try {
    const parsed = JSON.parse(stdout) as { entries?: unknown[] }
    const entries = Array.isArray(parsed.entries) ? parsed.entries : []
    const result: YtdlpFlatEntry[] = []
    for (const raw of entries) {
      const entry = raw as { id?: unknown; title?: unknown; duration?: unknown }
      if (typeof entry.id !== 'string' || entry.id.length === 0) continue
      result.push({
        id: entry.id,
        title: typeof entry.title === 'string' ? entry.title : null,
        duration: typeof entry.duration === 'number' ? entry.duration : null,
      })
    }
    return result
  } catch (err) {
    throw new YtdlpError(
      `Failed to parse yt-dlp JSON output for playlist ${playlistId}: ${(err as Error).message}`,
      stderr
    )
  }
}

/**
 * Resolves a videoId with yt-dlp (`-j`, `--no-playlist`) and returns the parsed JSON (yt-dlp InfoExtractor output).
 * Interpreting `is_live` / `formats[]` is the caller's job (`live-resolve.ts`); this only runs
 * yt-dlp and parses the JSON (same separation of concerns as `fetchPlaylistEntries`).
 */
export async function resolveVideoJson(
  videoId: string,
  options: RunYtdlpOptions
): Promise<unknown> {
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
  const args = ['-j', '--no-playlist', '--js-runtimes', 'deno', url]

  const { stdout, stderr } = await runYtdlp(
    args,
    options,
    `video ${videoId}`,
    undefined,
    options.trackProgress ? videoId : undefined
  )

  try {
    return JSON.parse(stdout) as unknown
  } catch (err) {
    throw new YtdlpError(
      `Failed to parse yt-dlp JSON output for video ${videoId}: ${(err as Error).message}`,
      stderr
    )
  }
}

/** How long background work pauses after bot detection. ponytail: fixed 5 minutes, make it an env var if it needs to vary. */
export const BOT_DETECTION_COOLDOWN_MS = 5 * 60 * 1000

/**
 * Whether the yt-dlp stderr shows a block by YouTube's bot detection.
 * This is a temporary IP block rather than a per-video problem, so background work pauses instead of retrying.
 */
export function isBotDetectionError(err: unknown): boolean {
  return (
    err instanceof YtdlpError &&
    /Sign in to confirm you.re not a bot/.test(err.stderr)
  )
}

/** Whether the yt-dlp stderr shows a video-unavailable error that retrying will not fix. */
export function isPermanentVideoError(err: unknown): boolean {
  return (
    err instanceof YtdlpError &&
    // YouTube words its rate limit as "Video unavailable ... try again later".
    !/try again later|rate-limited/.test(err.stderr) &&
    /Video unavailable|Private video|This video is unavailable|This video has been removed/.test(
      err.stderr
    )
  )
}

/** Options for {@link downloadVideo}. */
export interface DownloadVideoOptions extends RunYtdlpOptions {
  /** Maximum video height (px); the best-quality format at or below it is chosen. */
  maxHeight: number
  /** Fails without replacing the existing served file when the limit is exceeded. */
  maxBytes?: number
}

/**
 * Downloads a video with yt-dlp and places it at `destPath` as mp4 (for VOD "proxy" delivery and the background cache).
 *
 * - Picks the best-quality AVC1 (H.264) format at or below `maxHeight`. This is a filter, not a preference:
 *   VRChat's player cannot decode VP9, so a video without an AVC1 stream fails instead of caching a
 *   file nobody can play. YouTube no longer offers progressive
 *   (video+audio) mp4, so video (DASH) and audio (DASH) are fetched separately and merged with
 *   ffmpeg (`--merge-output-format mp4`). `--remux-video mp4` is also passed for the fallback case
 *   where only a single format exists, so the container is mp4 without re-encoding
 *   (AVProVideoPlayer is not guaranteed to play anything other than mp4 reliably).
 * - Downloads into a temp directory beside `destPath`, then moves it into place atomically with
 *   `fs.renameSync` so readers never see a partially written file.
 */
export async function downloadVideo(
  videoId: string,
  destPath: string,
  options: DownloadVideoOptions
): Promise<void> {
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
  const tmpDir = `${destPath}.download-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.mkdirSync(tmpDir, { recursive: true })

  try {
    const outputTemplate = path.join(tmpDir, 'video.%(ext)s')
    const args = [
      '-f',
      `bestvideo[vcodec^=avc1][height<=${options.maxHeight}]+bestaudio[ext=m4a]/best[vcodec^=avc1][height<=${options.maxHeight}]`,
      '--merge-output-format',
      'mp4',
      '--remux-video',
      'mp4',
      '--no-playlist',
      '--js-runtimes',
      'deno',
      '--no-part',
      '-o',
      outputTemplate,
      url,
    ]

    if (options.maxBytes !== undefined) {
      args.unshift('--max-filesize', String(options.maxBytes))
    }

    await runYtdlp(
      args,
      options,
      `video ${videoId}`,
      options.maxBytes === undefined
        ? undefined
        : { directory: tmpDir, maxBytes: options.maxBytes }
    )

    const producedPath = path.join(tmpDir, 'video.mp4')
    if (!fs.existsSync(producedPath)) {
      throw new YtdlpError(
        `yt-dlp did not produce an mp4 file for video ${videoId}`,
        ''
      )
    }

    if (
      options.maxBytes !== undefined &&
      fs.statSync(producedPath).size > options.maxBytes
    ) {
      throw new YtdlpError(
        `Video exceeds the cache size limit (${options.maxBytes} bytes)`,
        '',
        'EFBIG'
      )
    }

    const codec = await probeVideoCodec(producedPath).catch((err: unknown) => {
      throw new YtdlpError(
        `Failed to probe the codec of downloaded video ${videoId}`,
        (err as Error).message
      )
    })
    if (codec !== 'h264') {
      throw new YtdlpError(
        `Downloaded video ${videoId} is ${codec}, expected h264`,
        ''
      )
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    fs.renameSync(producedPath, destPath)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}
