import assert from 'node:assert/strict'
import { beforeEach, describe, test, vi } from 'vitest'
import {
  clearResolveCache,
  isResolutionHeld,
  resolveVideoInfo,
} from '../src/live-resolve'
import { ResolveAbandonedError } from '../src/resolve-queue'
import { YtdlpError, resolveVideoJson } from '../src/ytdlp'

vi.mock('../src/ytdlp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ytdlp')>()),
  resolveVideoJson: vi.fn(),
}))

/** The yt-dlp runs in progress, by videoId, in start order. */
const running = new Map<string, PromiseWithResolvers<unknown>>()

function resolve(videoId: string, background = false): Promise<unknown> {
  return resolveVideoInfo(videoId, {
    ytdlpPath: 'unused',
    timeoutMs: 1000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
    background,
  })
}

async function finish(videoId: string): Promise<void> {
  running.get(videoId)?.resolve({})
  running.delete(videoId)
  await new Promise((done) => setImmediate(done))
}

const started = (): string[] => Array.from(running, ([videoId]) => videoId)

beforeEach(async () => {
  while (running.size > 0) await finish(started()[0])
  clearResolveCache()
  vi.mocked(resolveVideoJson).mockImplementation((videoId) => {
    const run = Promise.withResolvers<unknown>()
    running.set(videoId, run)
    return run.promise
  })
})

describe('yt-dlp resolution slots', () => {
  test('never runs more than the limit, and starts the waiting ones in order', async () => {
    const all = ['a', 'b', 'c', 'd', 'e'].map((id) => resolve(id))
    await finish('none')
    assert.deepEqual(started(), ['a', 'b', 'c'])
    await finish('b')
    assert.deepEqual(started(), ['a', 'c', 'd'])
    for (const id of ['a', 'c', 'd', 'e']) await finish(id)
    await Promise.all(all)
  })

  test('frees the slot of a failed run', async () => {
    const failing = resolve('a')
    void resolve('b')
    void resolve('c')
    void resolve('d')
    await finish('none')
    running.get('a')?.reject(new Error('yt-dlp failed'))
    running.delete('a')
    await assert.rejects(failing, /^Error: yt-dlp failed$/)
    await finish('none')
    assert.deepEqual(started(), ['b', 'c', 'd'])
  })

  test('runs background ones one at a time, leaving the other slots to viewers', async () => {
    void resolve('w1', true)
    void resolve('w2', true)
    await finish('none')
    assert.deepEqual(started(), ['w1'])
    void resolve('a')
    void resolve('b')
    void resolve('c')
    await finish('none')
    assert.deepEqual(started(), ['w1', 'a', 'b'])
    await finish('w1')
    // The waiting viewer goes first, and the warm-up waits until no viewer is left.
    assert.deepEqual(started(), ['a', 'b', 'c'])
    await finish('a')
    await finish('b')
    assert.deepEqual(started(), ['c'])
    await finish('c')
    assert.deepEqual(started(), ['w2'])
  })

  test('a viewer joining a waiting background run moves it ahead', async () => {
    void resolve('a')
    const warmup = resolve('w', true)
    await finish('none')
    assert.deepEqual(started(), ['a'])
    const viewer = resolve('w')
    await finish('none')
    assert.deepEqual(started(), ['a', 'w'])
    await finish('w')
    assert.deepEqual(await viewer, await warmup)
  })
})

describe('failed resolutions', () => {
  const failing = (stderr: string, code?: string): void => {
    vi.mocked(resolveVideoJson)
      .mockReset()
      .mockRejectedValue(new YtdlpError('yt-dlp failed', stderr, code))
  }
  const fail = (): Promise<void> =>
    assert.rejects(resolve('failed'), /^YtdlpError: yt-dlp failed$/)
  const runs = (): number => vi.mocked(resolveVideoJson).mock.calls.length
  const minutes = (n: number): number => n * 60 * 1000

  test.each([
    ['a removed video', 'ERROR: Video unavailable', undefined, 10],
    ['a bot check', "Sign in to confirm you're not a bot", undefined, 3],
    ['a timeout', '', 'ETIMEDOUT', 3],
  ])('holds %s before running yt-dlp again', async (_name, stderr, code, m) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    failing(stderr, code)
    await fail()
    vi.setSystemTime(Date.now() + minutes(m) - 1)
    await fail()
    assert.equal(runs(), 1)
    vi.setSystemTime(Date.now() + 1)
    await fail()
    assert.equal(runs(), 2)
    vi.useRealTimers()
  })

  test.each([
    ['a bot check', "Sign in to confirm you're not a bot", undefined],
    ['a timeout', '', 'ETIMEDOUT'],
  ])('does not hold %s of a warm-up', async (_name, stderr, code) => {
    failing(stderr, code)
    await assert.rejects(resolve('failed', true))
    assert.equal(isResolutionHeld('failed'), false)
    await fail()
    assert.equal(runs(), 2)
  })

  test('holds a warm-up failure that a viewer had joined', async () => {
    const run = Promise.withResolvers<unknown>()
    vi.mocked(resolveVideoJson).mockReset().mockReturnValue(run.promise)
    const warmup = assert.rejects(resolve('failed', true))
    const viewer = assert.rejects(resolve('failed'))
    await finish('none')
    run.reject(new YtdlpError('yt-dlp failed', '', 'ETIMEDOUT'))
    await Promise.all([warmup, viewer])
    assert.equal(isResolutionHeld('failed'), true)
  })

  test('holds a removed video found by a warm-up', async () => {
    failing('ERROR: Video unavailable')
    await assert.rejects(resolve('failed', true))
    assert.equal(isResolutionHeld('failed'), true)
  })

  test.each([
    ['a rate limit', 'Video unavailable. Please try again later'],
    ['any other failure', 'HTTP Error 500'],
  ])('runs yt-dlp again at once after %s', async (_name, stderr) => {
    failing(stderr)
    await fail()
    await fail()
    assert.equal(runs(), 2)
  })
})

describe('resolutions nobody waits for', () => {
  const wanting = (videoId: string, wanted: () => boolean): Promise<unknown> =>
    resolveVideoInfo(videoId, {
      ytdlpPath: 'unused',
      timeoutMs: 1000,
      cacheTtlMs: 60_000,
      maxConcurrent: 3,
      wanted,
    })

  async function fill(): Promise<void> {
    for (const id of ['a', 'b', 'c']) void resolve(id)
    await finish('none')
  }

  test('are not run when their turn comes', async () => {
    await fill()
    let waiting = true
    const dropped = wanting('gone', () => waiting)
    const rejection = assert.rejects(dropped, ResolveAbandonedError)
    void resolve('next')
    waiting = false
    await finish('a')
    await rejection
    assert.deepEqual(started(), ['b', 'c', 'next'])
  })

  test('are run while any of their callers still waits', async () => {
    await fill()
    let waiting = true
    const first = wanting('shared', () => waiting)
    const second = wanting('shared', () => true)
    waiting = false
    await finish('a')
    assert.deepEqual(started(), ['b', 'c', 'shared'])
    await finish('shared')
    assert.deepEqual(await first, await second)
  })

  test('start anew for a caller that arrives after the drop', async () => {
    await fill()
    let waiting = true
    const dropped = wanting('again', () => waiting)
    const rejection = assert.rejects(dropped, ResolveAbandonedError)
    waiting = false
    // Queueing anything gives the unwanted one up.
    void resolve('more')
    void resolve('again')
    await finish('a')
    await rejection
    assert.deepEqual(started(), ['b', 'c', 'more'])
    await finish('b')
    assert.deepEqual(started(), ['c', 'more', 'again'])
  })
})
