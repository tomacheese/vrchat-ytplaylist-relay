/** Limits how many yt-dlp resolutions run at once, and lets the ones a viewer waits for go first. */
import { logger } from './logger'

interface Waiter {
  videoId: string
  background: boolean
  limit: number
  /** Whether anyone still waits for the result. */
  wanted: () => boolean
  start: () => void
  drop: () => void
}

/** A queued resolution was not run because nobody waits for it any more. */
export class ResolveAbandonedError extends Error {
  constructor(videoId: string) {
    super(`Nobody waits for the resolution of ${videoId} any more`)
    this.name = 'ResolveAbandonedError'
  }
}

let active = 0
const waiting: Waiter[] = []

/**
 * A background resolution starts only when nothing else runs. With a limit of 1, a viewer can still
 * have to wait for it.
 */
function startWaiting(): void {
  for (let i = waiting.length - 1; i >= 0; i--) {
    if (!waiting[i].wanted()) waiting.splice(i, 1)[0].drop()
  }
  for (;;) {
    const foreground = waiting.findIndex((waiter) => !waiter.background)
    const index = Math.max(foreground, 0)
    const next = waiting.at(index)
    if (!next || active >= (next.background ? 1 : next.limit)) return
    waiting.splice(index, 1)
    active++
    next.start()
  }
}

/**
 * Runs `task` once a slot is free. Waiting has no deadline and the queue has no length limit.
 * @param limit - Resolutions allowed to run at once; at least 1
 * @param wanted - Asked while queued; once false, the task is never run
 * @param onDrop - Called synchronously when the task is given up
 * @throws {ResolveAbandonedError} If the task was given up
 */
export async function withResolveSlot<T>(
  videoId: string,
  {
    limit,
    background,
    wanted,
    onDrop,
  }: {
    limit: number
    background: boolean
    wanted: () => boolean
    onDrop: () => void
  },
  task: () => Promise<T>
): Promise<T> {
  const startedAt = performance.now()
  const slot = Promise.withResolvers<undefined>()
  const waiter: Waiter = {
    videoId,
    background,
    limit,
    wanted,
    start: () => {
      slot.resolve(undefined)
    },
    drop: () => {
      onDrop()
      logger.info(
        'ytdlp.resolve.dropped',
        'yt-dlp resolve dropped; nobody waits for it',
        {
          video_id: videoId,
          wait_ms: Math.round(performance.now() - startedAt),
        }
      )
      slot.reject(new ResolveAbandonedError(videoId))
    },
  }
  waiting.push(waiter)
  startWaiting()
  const queued = waiting.includes(waiter)
  await slot.promise
  if (queued) {
    logger.info('ytdlp.resolve.waited', 'yt-dlp resolve waited for a slot', {
      video_id: videoId,
      background,
      wait_ms: Math.round(performance.now() - startedAt),
    })
  }
  try {
    return await task()
  } finally {
    active--
    startWaiting()
  }
}

/** Whether a resolution of `videoId` is still waiting for a slot. */
export function isResolveQueued(videoId: string): boolean {
  return waiting.some((waiter) => waiter.videoId === videoId)
}

/** Moves a waiting background resolution of `videoId` to the foreground, for a viewer who joined it. */
export function promoteResolve(videoId: string): void {
  for (const waiter of waiting) {
    if (waiter.videoId === videoId) waiter.background = false
  }
  startWaiting()
}
