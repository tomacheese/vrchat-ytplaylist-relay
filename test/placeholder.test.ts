import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, test, vi } from 'vitest'
import { loadConfig } from '../src/config'
import { ensureLiveRelay } from '../src/live-relay'
import { hasFreshResolution } from '../src/live-resolve'
import type { ResolvedVideoInfo } from '../src/live-resolve'
import { triggerBackgroundDownload } from '../src/media-cache'
import {
  capturedSession,
  choosePlaceholder,
  generatePlaceholderMedia,
  resetPlaceholderForTests,
  sessionPlaylist,
  sessionSegment,
} from '../src/placeholder'
import {
  observeResolveLine,
  startResolveAttempt,
} from '../src/resolve-progress'
import { checkVod } from '../src/vod-check'
import { getVodRelayDurations } from '../src/vod-relay'

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}))
vi.mock('../src/live-relay', () => ({ ensureLiveRelay: vi.fn() }))
vi.mock('../src/live-resolve', () => ({ hasFreshResolution: vi.fn() }))
vi.mock('../src/media-cache', () => ({ triggerBackgroundDownload: vi.fn() }))
vi.mock('../src/vod-check', () => ({ checkVod: vi.fn() }))
vi.mock('../src/vod-relay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/vod-relay')>()),
  getVodRelayDurations: vi.fn(),
}))

const liveRelayOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ph-'))
const config = loadConfig({
  configPath: '/nonexistent/playlists.json',
  liveRelayOutDir,
  liveRelayIdleTtlMs: 0,
})
const muxed: ResolvedVideoInfo = {
  isLive: false,
  hlsMasterManifestUrl: 'https://example.test/master.m3u8',
  hlsIsMaster: true,
}
const single: ResolvedVideoInfo = { ...muxed, hlsIsMaster: false }

function deferred(): PromiseWithResolvers<ResolvedVideoInfo> {
  return Promise.withResolvers<ResolvedVideoInfo>()
}

async function create(
  videoId = 'abcdefghijk',
  ip = 'a',
  resolution = deferred().promise
): Promise<string> {
  const id = await choosePlaceholder(config, videoId, ip, resolution)
  assert.ok(id)
  return id
}

function playlist(id: string): string {
  const text = sessionPlaylist(id)
  assert.ok(text)
  return text
}

const count = (text: string): number => text.split('/placeholder/').length - 1

beforeEach(() => {
  vi.useFakeTimers()
  resetPlaceholderForTests(true)
  vi.mocked(checkVod).mockResolvedValue({ title: 'A title' })
  vi.mocked(hasFreshResolution).mockReturnValue(false)
  vi.mocked(ensureLiveRelay).mockResolvedValue({
    outDir: '',
    playlistFileName: 'live.m3u8',
  })
  vi.mocked(getVodRelayDurations).mockReturnValue([5, 4.5])
})

afterAll(() => {
  fs.rmSync(liveRelayOutDir, { recursive: true, force: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe('session states', () => {
  test('pending grows append-only, then becomes the muxed VOD with ENDLIST', async () => {
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    const first = playlist(id)
    assert.equal(count(first), 3)
    assert.ok(!first.includes('ENDLIST'))

    await vi.advanceTimersByTimeAsync(4000)
    const second = playlist(id)
    assert.equal(count(second), 5)
    assert.ok(second.startsWith(first.trimEnd()))

    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(10_000)
    const done = playlist(id)
    assert.ok(done.startsWith(second.trimEnd()))
    assert.equal(count(done), 5)
    assert.ok(
      done.endsWith(
        [
          '#EXT-X-DISCONTINUITY',
          '#EXTINF:5.000,',
          '/live/abcdefghijk/seg0.ts',
          '#EXT-X-DISCONTINUITY',
          '#EXTINF:4.500,',
          '/live/abcdefghijk/seg1.ts',
          '#EXT-X-ENDLIST',
          '',
        ].join('\n')
      )
    )
  })

  test('a single variant is appended with its absolute segment URLs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response('#EXTM3U\n#EXTINF:6,\na.ts\n#EXTINF:6,\nb.ts\n')
        )
      )
    )
    const id = await create('abcdefghijk', 'a', Promise.resolve(single))
    // The resolution has already settled, but the check is faster in this mock order.
    await vi.advanceTimersByTimeAsync(0)
    const text = playlist(id)
    assert.equal(text.split('#EXT-X-DISCONTINUITY').length - 1, 1)
    assert.ok(text.includes('https://example.test/b.ts\n#EXT-X-ENDLIST'))
  })

  test.each([
    ['live', { ...muxed, isLive: true }, [5]],
    ['no manifest', { ...muxed, hlsMasterManifestUrl: null }, [5]],
    ['too long a segment', muxed, [11]],
  ])('ends with the placeholder only: %s', async (_name, info, durations) => {
    vi.mocked(getVodRelayDurations).mockReturnValue(durations)
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    resolution.resolve(info)
    await vi.advanceTimersByTimeAsync(0)
    const text = playlist(id)
    assert.ok(text.endsWith('seg2.ts\n#EXT-X-ENDLIST\n'))
  })

  test('ends on EXT-X-MAP and on a rejected resolution', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response('#EXT-X-MAP:URI="i.mp4"\n#EXTINF:5,\na.m4s\n')
        )
      )
    )
    const first = deferred()
    const second = deferred()
    const a = await create('aaaaaaaaaaa', 'a', first.promise)
    const b = await create('bbbbbbbbbbb', 'a', second.promise)
    first.resolve(single)
    second.reject(new Error('yt-dlp failed'))
    await vi.advanceTimersByTimeAsync(0)
    for (const id of [a, b]) {
      assert.ok(playlist(id).endsWith('seg2.ts\n#EXT-X-ENDLIST\n'))
    }
  })

  test('is terminated after 120 s and ignores a later success', async () => {
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    await vi.advanceTimersByTimeAsync(120_000)
    const ended = playlist(id)
    assert.equal(count(ended), 60)
    assert.ok(ended.endsWith('#EXT-X-ENDLIST\n'))
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(playlist(id), ended)
  })
})

describe('which requests get a session', () => {
  test('none when the media is not ready, the result is cached, or the check is negative', async () => {
    const pending = deferred().promise
    resetPlaceholderForTests(false)
    assert.equal(await choosePlaceholder(config, 'v', 'a', pending), null)
    resetPlaceholderForTests(true)
    vi.mocked(hasFreshResolution).mockReturnValue(true)
    assert.equal(await choosePlaceholder(config, 'v', 'a', pending), null)
    vi.mocked(hasFreshResolution).mockReturnValue(false)
    vi.mocked(checkVod).mockResolvedValue(null)
    assert.equal(await choosePlaceholder(config, 'v', 'a', pending), null)
  })

  test('none when the resolution settles before the check', async () => {
    vi.mocked(checkVod).mockReturnValue(
      new Promise((resolve) => setTimeout(resolve, 100, { title: '' }))
    )
    for (const resolution of [
      Promise.resolve(muxed),
      Promise.reject(new Error('x')),
    ]) {
      assert.equal(await choosePlaceholder(config, 'v', 'a', resolution), null)
    }
  })

  test('joins a pending session at the cap, and creates no 21st one', async () => {
    const [first] = await Promise.all(
      Array.from({ length: 19 }, (_, i) => create(`video${String(i)}`))
    )
    // Two concurrent checks for the last free slot.
    const results = await Promise.all(
      ['x', 'y'].map((v) =>
        choosePlaceholder(config, v, 'a', deferred().promise)
      )
    )
    assert.equal(results.filter((id) => id !== null).length, 1)
    assert.equal(await create('video0', 'b'), first)
    assert.equal(
      await choosePlaceholder(config, 'z', 'a', deferred().promise),
      null
    )
  })

  test('a joining request handles its own failing resolution', async () => {
    const id = await create()
    const failing = Promise.reject(new Error('yt-dlp failed'))
    assert.equal(
      await choosePlaceholder(config, 'abcdefghijk', 'b', failing),
      id
    )
    // Vitest fails the run on an unhandled rejection.
    await vi.advanceTimersByTimeAsync(10)
  })

  test('keeps a joined client for 5 s after settling and others not at all', async () => {
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    assert.equal(capturedSession(config, 'abcdefghijk', 'b'), null)
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(4999)
    assert.equal(capturedSession(config, 'abcdefghijk', 'a'), id)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(capturedSession(config, 'abcdefghijk', 'a'), null)
  })

  test('a failed session suppresses a new one until it is removed after 60 s idle', async () => {
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    resolution.reject(new Error('x'))
    await vi.advanceTimersByTimeAsync(59_999)
    assert.equal(
      await choosePlaceholder(config, 'abcdefghijk', 'b', deferred().promise),
      null
    )
    await vi.advanceTimersByTimeAsync(1)
    capturedSession(config, 'other', 'a')
    assert.equal(sessionPlaylist(id), null)
    await create()
  })

  test('starts the background download for a non-live result', async () => {
    const resolution = deferred()
    await choosePlaceholder(
      { ...config, vodBackgroundCache: true },
      'abcdefghijk',
      'a',
      resolution.promise
    )
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(vi.mocked(triggerBackgroundDownload).mock.calls.length, 1)
  })
})

describe('which segment is served', () => {
  const common = (i: number): string =>
    path.resolve(liveRelayOutDir, '_placeholder', `ph${String(i)}.ts`)

  /** Replaces ffmpeg: every child writes its output file and exits with `code` when released. */
  async function fakeFfmpeg(code: number): Promise<{
    calls: () => string[][]
    release: () => void
  }> {
    const { ChildProcess, spawn } = await import('node:child_process')
    const pending: (() => void)[] = []
    vi.mocked(spawn).mockImplementation((_command, args, options) => {
      const child = new ChildProcess()
      pending.push(() => {
        const out = (args as string[]).at(-1) ?? ''
        if (code === 0) {
          fs.writeFileSync(path.join(String(options.cwd), out), 'rendered')
        }
        child.emit('close', code)
      })
      return child
    })
    return {
      calls: () => vi.mocked(spawn).mock.calls.map((c) => c[1] as string[]),
      release: () => {
        for (const finish of pending.splice(0)) finish()
      },
    }
  }

  test('renders the title, the current stage and the elapsed time once per segment', async () => {
    vi.useRealTimers()
    const ffmpeg = await fakeFfmpeg(0)
    const id = await create()
    startResolveAttempt('abcdefghijk', true)
    observeResolveLine(
      'abcdefghijk',
      '[youtube] x: Downloading player API JSON'
    )

    const first = sessionSegment(config, id, 2)
    const second = sessionSegment(config, id, 2)
    ffmpeg.release()
    const file = path.join(liveRelayOutDir, '_placeholder', id, 'seg2.ts')
    assert.equal(await first, file)
    assert.equal(await second, file)
    assert.equal(ffmpeg.calls().length, 1)
    const filter = ffmpeg.calls()[0].find((a) => a.includes('overlay')) ?? ''
    assert.ok(filter.includes('認証を確認中'))
    assert.ok(filter.includes('2回目の取得・認証あり'))
    assert.ok(filter.includes('経過時間 0\\:04'))
    assert.equal(
      fs.readFileSync(path.join(path.dirname(file), 'title.txt'), 'utf8'),
      'A title'
    )
  })

  test('serves the common segment when two renders are already running', async () => {
    vi.useRealTimers()
    const ffmpeg = await fakeFfmpeg(0)
    const id = await create()
    const running = [
      sessionSegment(config, id, 0),
      sessionSegment(config, id, 1),
    ]
    assert.equal(await sessionSegment(config, id, 2), common(2))
    ffmpeg.release()
    await Promise.all(running)
    assert.equal(ffmpeg.calls().length, 2)
  })

  test('serves the common segment when a render fails', async () => {
    vi.useRealTimers()
    const ffmpeg = await fakeFfmpeg(1)
    const id = await create()
    const result = sessionSegment(config, id, 0)
    ffmpeg.release()
    assert.equal(await result, common(0))
  })

  test('has nothing for an unlisted index or an unknown session', async () => {
    const id = await create()
    assert.equal(await sessionSegment(config, id, 3), null)
    assert.equal(await sessionSegment(config, 'unknown', 0), null)
  })
})

describe('placeholder media', () => {
  test.each([
    [0, true],
    [1, false],
  ])('ffmpeg exit %i decides readiness', async (code, ready) => {
    vi.useRealTimers()
    const { ChildProcess, spawn } = await import('node:child_process')
    vi.mocked(spawn).mockImplementation(() => {
      const child = new ChildProcess()
      setImmediate(() => child.emit('close', code))
      return child
    })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ph-'))
    resetPlaceholderForTests(false)
    await generatePlaceholderMedia({ ...config, liveRelayOutDir: dir })
    const id = await choosePlaceholder(config, 'v', 'a', deferred().promise)
    assert.equal(id !== null, ready)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
