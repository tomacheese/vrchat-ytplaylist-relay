/** What a placeholder session knows about its video, gathered without delaying anything. */
import fs from 'node:fs'
import path from 'node:path'
import { VIDEO_ID_PATTERN } from './config'
import type { AppConfig } from './config'
import { logger } from './logger'
import { peekCachedManifest } from './refresh'
import { checkVod } from './vod-check'

export interface SessionInfo {
  title?: string
  channel?: string
  lengthSeconds?: number
  /** 1-based index of the track in its Playlist. */
  playlistNumber?: number
  /** Set once `thumb.jpg` is in the session directory; `hq` has a 4:3 letterbox. */
  thumbnail?: 'maxres' | 'hq'
}

export interface TrackRef {
  playlistId: string
  position: number
}

const TIMEOUT_MS = 3000
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024

function failed(videoId: string, item: string, error: unknown): void {
  logger.info('placeholder.info.failed', 'Failed to get video information', {
    video_id: videoId,
    item,
    error,
  })
}

async function get(url: string): Promise<Response> {
  // Both URLs are on fixed hosts; only the validated videoId varies.
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
  return res
}

async function readImage(res: Response): Promise<Buffer> {
  if (res.headers.get('content-type') !== 'image/jpeg' || res.body === null) {
    throw new Error('not a JPEG')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body as ReadableStream<Uint8Array>) {
    size += chunk.length
    if (size > MAX_THUMBNAIL_BYTES) throw new Error('thumbnail is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function fetchThumbnail(
  videoId: string,
  dir: string,
  info: SessionInfo
): Promise<void> {
  // A Playlist listing's ID has not been checked, unlike one from a `/video/` route.
  if (!VIDEO_ID_PATTERN.test(videoId)) return
  for (const [kind, name] of [
    ['maxres', 'maxresdefault'],
    ['hq', 'hqdefault'],
  ] as const) {
    try {
      const image = await readImage(
        await get(`https://i.ytimg.com/vi/${videoId}/${name}.jpg`)
      )
      // Never creates the directory: a removed session stays removed.
      const file = path.join(dir, 'thumb.jpg')
      await fs.promises.writeFile(`${file}.tmp`, image)
      await fs.promises.rename(`${file}.tmp`, file)
      info.thumbnail = kind
      return
    } catch (error) {
      failed(videoId, name, error)
    }
  }
}

async function fetchTexts(videoId: string, info: SessionInfo): Promise<void> {
  if (
    info.title === undefined ||
    info.channel === undefined ||
    info.lengthSeconds === undefined
  ) {
    const check = await checkVod(videoId)
    info.title ??= check?.title
    info.channel ??= check?.channel
    info.lengthSeconds ??= check?.lengthSeconds
  }
  if (info.title !== undefined && info.channel !== undefined) return
  try {
    const watch = encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`
    )
    const res = await get(
      `https://www.youtube.com/oembed?format=json&url=${watch}`
    )
    const body = (await res.json()) as {
      title?: unknown
      author_name?: unknown
    }
    if (typeof body.title === 'string' && body.title !== '') {
      info.title ??= body.title
    }
    if (typeof body.author_name === 'string' && body.author_name !== '') {
      info.channel ??= body.author_name
    }
  } catch (error) {
    failed(videoId, 'oembed', error)
  }
}

/**
 * Returns at once with what is already known, and fills the object as answers arrive. A value from a
 * higher source is never replaced.
 * @param dir - Existing session directory that receives `thumb.jpg`
 * @param initial - A failed session's information; only what it lacks is fetched
 */
export function collectInfo(
  config: AppConfig,
  videoId: string,
  dir: string,
  track: TrackRef | undefined,
  initial: SessionInfo | undefined
): SessionInfo {
  const info: SessionInfo = { ...initial }
  // Belongs to this request's route, not to a failed session's.
  delete info.playlistNumber
  const tracks = track && peekCachedManifest(config, track.playlistId)?.tracks
  const index =
    tracks?.findIndex(({ position }) => position === track?.position) ?? -1
  if (tracks && index >= 0) {
    info.playlistNumber = index + 1
    info.title ??= tracks[index].title || undefined
    info.lengthSeconds ??= tracks[index].duration
  }
  void fetchTexts(videoId, info)
  if (info.thumbnail === undefined) void fetchThumbnail(videoId, dir, info)
  return info
}
