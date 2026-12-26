/** Limits how many yt-dlp resolutions run at once, and lets the ones a viewer waits for go first. */
import { logger } from './logger'

interface Waiter {
  videoId: string
  background: boolean
  limit: number
  start: () => void
}

let active = 0
const waiting: Waiter[] = []

/** A background resolution starts only when nothing else runs, so viewers always find free slots. */
function startWaiting(): void {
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
 */
export async function withResolveSlot<T>(
  videoId: string,
  { limit, background }: { limit: number; background: boolean },
  task: () => Promise<T>
): Promise<T> {
  const startedAt = performance.now()
  const slot = Promise.withResolvers<undefined>()
  const waiter: Waiter = {
    videoId,
    background,
    limit,
    start: () => {
      slot.resolve(undefined)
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

/** Moves a waiting background resolution of `videoId` to the foreground, for a viewer who joined it. */
export function promoteResolve(videoId: string): void {
  for (const waiter of waiting) {
    if (waiter.videoId === videoId) waiter.background = false
  }
  startWaiting()
}
