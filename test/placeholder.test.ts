import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, test, vi } from 'vitest'
import { loadConfig } from '../src/config'
import { ensureLiveRelay } from '../src/live-relay'
import {
  dropResolution,
  hasFreshResolution,
  isResolutionHeld,
} from '../src/live-resolve'
import type { ResolvedVideoInfo } from '../src/live-resolve'
import { ResolveAbandonedError } from '../src/resolve-queue'
import { triggerBackgroundDownload } from '../src/media-cache'
import {
  capturedSession,
  markDirectPlay,
  stopSharing,
  choosePlaceholder,
  isSessionAwaited,
  generatePlaceholderMedia,
  recentlyFailed,
  resetPlaceholderForTests,
  sessionPlaylist,
  sessionSegment,
} from '../src/placeholder'
import {
  finishResolveAttempt,
  observeResolveLine,
  startResolveAttempt,
} from '../src/resolve-progress'
import { checkVod } from '../src/vod-check'
import { collectInfo } from '../src/placeholder-info'
import { withResolveSlot } from '../src/resolve-queue'
import { padContinuity } from '../src/ts-continuity'
import { getVodRelayDurations } from '../src/vod-relay'

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}))
vi.mock('../src/live-relay', () => ({ ensureLiveRelay: vi.fn() }))
vi.mock('../src/live-resolve', () => ({
  dropResolution: vi.fn(),
  hasFreshResolution: vi.fn(),
  isResolutionHeld: vi.fn(),
}))
vi.mock('../src/media-cache', () => ({ triggerBackgroundDownload: vi.fn() }))
vi.mock('../src/vod-check', () => ({ checkVod: vi.fn() }))
// The fake ffmpeg writes text, not TS; padding has its own tests.
vi.mock('../src/ts-continuity', () => ({ padContinuity: vi.fn() }))
// Fetches from YouTube.
vi.mock('../src/placeholder-info', () => ({ collectInfo: vi.fn() }))
// Measuring needs the font, which is only installed in the image.
vi.mock('../src/placeholder-screen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/placeholder-screen')>()),
  screenTitle: (title: string) => title,
}))
vi.mock('../src/vod-relay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/vod-relay')>()),
  getVodRelayDurations: vi.fn(),
}))

const liveRelayOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ph-'))
const config = loadConfig({
  configPath: '/nonexistent/playlists.json',
  dataDir: liveRelayOutDir,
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
  const text = sessionPlaylist(config, id, 'a')
  assert.ok(typeof text === 'string')
  return text
}

const count = (text: string): number => text.split('/placeholder/').length - 1

beforeEach(async () => {
  const { ChildProcess, spawn } = await import('node:child_process')
  vi.mocked(spawn).mockImplementation(() => new ChildProcess())
  vi.useFakeTimers()
  resetPlaceholderForTests(true)
  vi.mocked(padContinuity).mockImplementation((ts) => ts)
  vi.mocked(checkVod).mockResolvedValue({ verdict: 'vod', title: 'A title' })
  vi.mocked(hasFreshResolution).mockReturnValue(false)
  vi.mocked(collectInfo).mockImplementation(() => ({ title: 'A title' }))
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
          '/live/abcdefghijk/seg0.ts?after=5',
          '#EXTINF:4.500,',
          '/live/abcdefghijk/seg1.ts?after=5',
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
    assert.ok(!text.includes('?after='))
  })

  test.each([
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

  test.each([
    [403, [['abcdefghijk']]],
    [500, []],
  ])(
    'a playlist fetch answered %i drops the resolution only for a 4xx',
    async (status, calls) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response('', { status })))
      )
      await create('abcdefghijk', 'a', Promise.resolve(single))
      await vi.advanceTimersByTimeAsync(0)
      assert.deepEqual(vi.mocked(dropResolution).mock.calls, calls)
    }
  )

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
  test('none when the media is not ready, the result is cached, or the check says live', async () => {
    const pending = deferred().promise
    resetPlaceholderForTests(false)
    assert.equal(await choosePlaceholder(config, 'v', 'a', pending), null)
    resetPlaceholderForTests(true)
    vi.mocked(hasFreshResolution).mockReturnValue(true)
    assert.equal(await choosePlaceholder(config, 'v', 'a', pending), null)
    vi.mocked(hasFreshResolution).mockReturnValue(false)
    vi.mocked(checkVod).mockResolvedValue({ verdict: 'live' })
    assert.equal(await choosePlaceholder(config, 'v', 'a', pending), null)
  })

  test('none when the resolution settles before the check', async () => {
    vi.mocked(checkVod).mockReturnValue(
      new Promise((resolve) => setTimeout(resolve, 100, { verdict: 'vod' }))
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

  test('keeps a resolved session for every client until its content has ended', async () => {
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    assert.equal(capturedSession(config, 'abcdefghijk', 'b'), null)
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(9499)
    assert.equal(capturedSession(config, 'abcdefghijk', 'a'), id)
    assert.equal(capturedSession(config, 'abcdefghijk', 'late'), id)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(capturedSession(config, 'abcdefghijk', 'a'), null)
  })

  test('a request after a failure gets a new session at once, without a check', async () => {
    const resolution = deferred()
    const failed = await create('abcdefghijk', 'a', resolution.promise)
    resolution.reject(new Error('x'))
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(recentlyFailed(config, 'abcdefghijk'), true)
    vi.mocked(checkVod).mockReturnValue(new Promise(() => undefined))

    await vi.advanceTimersByTimeAsync(5000)
    const retry = await create('abcdefghijk', 'a')
    assert.notEqual(retry, failed)
    assert.equal(sessionPlaylist(config, failed, 'a'), null)
    assert.equal(recentlyFailed(config, 'abcdefghijk'), false)
    assert.equal(capturedSession(config, 'abcdefghijk', 'a'), retry)
  })

  test('does not let the idle sweep remove a session that is still playing', async () => {
    vi.mocked(getVodRelayDurations).mockReturnValue(
      Array.from({ length: 240 }, () => 5)
    )
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(1_000_000)
    assert.equal(capturedSession(config, 'abcdefghijk', 'late'), id)
    await vi.advanceTimersByTimeAsync(200_000)
    assert.equal(capturedSession(config, 'abcdefghijk', 'later'), null)
  })

  test('shares no session that stopped working or started after a direct play', async () => {
    const resolution = deferred()
    await create('abcdefghijk', 'a', resolution.promise)
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(5000)
    stopSharing('abcdefghijk')
    assert.equal(capturedSession(config, 'abcdefghijk', 'a'), null)

    markDirectPlay('lmnopqrstuv', 100)
    const later = deferred()
    const own = await create('lmnopqrstuv', 'a', later.promise)
    later.resolve(muxed)
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(capturedSession(config, 'lmnopqrstuv', 'b'), null)
    assert.equal(capturedSession(config, 'lmnopqrstuv', 'a'), own)
  })

  test('removes a settled session after 60 s idle', async () => {
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    resolution.reject(new Error('x'))
    await vi.advanceTimersByTimeAsync(59_999)
    capturedSession(config, 'other', 'a')
    assert.ok(sessionPlaylist(config, id, 'a'))
    await vi.advanceTimersByTimeAsync(60_000)
    capturedSession(config, 'other', 'a')
    assert.equal(sessionPlaylist(config, id, 'a'), null)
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

describe('a video check slower than 1 s', () => {
  type Verdict = Awaited<ReturnType<typeof checkVod>>
  const ID = 'abcdefghijk'

  function slowCheck(): PromiseWithResolvers<Verdict> {
    const check = Promise.withResolvers<Verdict>()
    vi.mocked(checkVod).mockReturnValue(check.promise)
    return check
  }

  const request = (
    ip: string,
    resolution = deferred().promise
  ): Promise<string | null> => choosePlaceholder(config, ID, ip, resolution)

  async function provisional(resolution = deferred().promise): Promise<string> {
    const pending = request('a', resolution)
    await vi.advanceTimersByTimeAsync(1000)
    const id = await pending
    assert.ok(id)
    return id
  }

  test('starts a provisional session after 1 s, not before', async () => {
    slowCheck()
    let id: string | null | undefined
    const pending = request('a').then((value) => (id = value))
    await vi.advanceTimersByTimeAsync(999)
    assert.equal(id, undefined)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    assert.ok(id)
    assert.ok(!playlist(id).includes('ENDLIST'))
  })

  test('the check stage is done once yt-dlp has answered', async () => {
    slowCheck()
    vi.mocked(ensureLiveRelay).mockReturnValue(new Promise(() => undefined))
    const resolution = deferred()
    const id = await provisional(resolution.promise)
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(0)
    const { spawn } = await import('node:child_process')
    vi.mocked(spawn).mockClear()
    void sessionSegment(config, id, 0)
    await vi.advanceTimersByTimeAsync(1500)
    const commands = vi
      .mocked(spawn)
      .mock.calls.map((c) => c[1].join(' '))
      .join(' ')
    assert.ok(commands.includes('x=64:y=560:w=200:h=14:color=0x3FB950'))
    assert.ok(!commands.includes('x=64:y=554:w=200:h=26'))
  })

  test('keeps the session when the check confirms a VOD', async () => {
    const check = slowCheck()
    const id = await provisional()
    check.resolve({ verdict: 'vod', title: 'A title' })
    await vi.advanceTimersByTimeAsync(0)
    assert.ok(!playlist(id).includes('ENDLIST'))
    assert.equal(await request('b'), id)
  })

  test('on a live answer lists the notice segments, then disconnects', async () => {
    const check = slowCheck()
    const id = await provisional()
    const before = count(playlist(id))
    check.resolve({ verdict: 'live' })
    await vi.advanceTimersByTimeAsync(0)

    const ending = playlist(id)
    assert.equal(count(ending), before + 2)
    assert.ok(!ending.includes('ENDLIST'))
    // The inert ffmpeg never finishes, so only the command is inspected.
    void sessionSegment(config, id, before)
    // The session's own notice never renders, so the generic one is used.
    await vi.advanceTimersByTimeAsync(1500)
    const { spawn } = await import('node:child_process')
    const inputs = (vi.mocked(spawn).mock.calls.at(-1)?.[1] ?? []) as string[]
    assert.ok(inputs.some((a) => a.endsWith('notice.ts')))

    await vi.advanceTimersByTimeAsync(16_499)
    assert.equal(playlist(id), ending)
    await vi.advanceTimersByTimeAsync(1)
    assert.deepEqual(sessionPlaylist(config, id, 'a'), { redirectTo: null })
  })

  test('sends the next request after the error straight to the normal flow', async () => {
    const check = slowCheck()
    const id = await provisional()
    check.resolve({ verdict: 'live' })
    await vi.advanceTimersByTimeAsync(18_000)
    // Still on the session until it has been given the error.
    assert.equal(capturedSession(config, ID, 'a'), id)
    assert.deepEqual(sessionPlaylist(config, id, 'a'), { redirectTo: null })
    assert.equal(capturedSession(config, ID, 'a'), null)
    assert.equal(recentlyFailed(config, ID), false)
    vi.mocked(checkVod).mockResolvedValue({ verdict: 'vod', title: 'A title' })
    assert.equal(await request('a'), null)
  })

  test('with a live relay delivery, redirects a live stream', async () => {
    config.liveDelivery = 'relay'
    const check = slowCheck()
    const id = await provisional()
    check.resolve({ verdict: 'live' })
    await vi.advanceTimersByTimeAsync(18_000)
    assert.deepEqual(sessionPlaylist(config, id, 'a'), {
      redirectTo: `/video/${ID}`,
    })
    // The redirected player leaves the session, or it would be sent straight back.
    assert.equal(capturedSession(config, ID, 'a'), null)
    config.liveDelivery = 'redirect'
  })

  describe.each(['at once', 'after 1 s'])(
    'an undetermined answer %s',
    (when) => {
      /** A session whose check has answered that it cannot tell. */
      async function undetermined(
        resolution: Promise<ResolvedVideoInfo>
      ): Promise<string> {
        if (when === 'at once') {
          vi.mocked(checkVod).mockResolvedValue(null)
          const id = await request('a', resolution)
          assert.ok(id)
          return id
        }
        const check = slowCheck()
        const id = await provisional(resolution)
        check.resolve(null)
        await vi.advanceTimersByTimeAsync(0)
        return id
      }

      test('keeps the session until yt-dlp confirms a VOD', async () => {
        const resolution = deferred()
        const id = await undetermined(resolution.promise)
        assert.ok(!playlist(id).includes('ENDLIST'))
        resolution.resolve(muxed)
        await vi.advanceTimersByTimeAsync(0)
        assert.ok(playlist(id).includes('/live/abcdefghijk/seg0.ts'))
        assert.ok(playlist(id).endsWith('#EXT-X-ENDLIST\n'))
      })

      test('disconnects with the notice when yt-dlp finds a live stream', async () => {
        const resolution = deferred()
        const id = await undetermined(resolution.promise)
        const before = count(playlist(id))
        resolution.resolve({ ...muxed, isLive: true })
        await vi.advanceTimersByTimeAsync(0)
        assert.equal(count(playlist(id)), before + 2)
        await vi.advanceTimersByTimeAsync(18_000)
        assert.deepEqual(sessionPlaylist(config, id, 'a'), { redirectTo: null })
      })

      test('fails the session when the resolution fails', async () => {
        const resolution = deferred()
        const id = await undetermined(resolution.promise)
        resolution.reject(new Error('yt-dlp failed'))
        await vi.advanceTimersByTimeAsync(0)
        assert.ok(playlist(id).endsWith('#EXT-X-ENDLIST\n'))
        assert.equal(recentlyFailed(config, ID), true)
      })
    }
  )

  test.each([
    ['fails', null],
    ['cannot tell', { verdict: null }],
  ])('ends the check stage when the check %s', async (_name, answer) => {
    const { spawn } = await import('node:child_process')
    vi.mocked(checkVod).mockResolvedValue(answer)
    await create(ID)
    const filter = (vi.mocked(spawn).mock.calls.at(-1)?.[1] as string[]).join(
      ' '
    )
    // The check is done (green) and the first resolve stage runs.
    assert.ok(filter.includes('x=64:y=560:w=200:h=14:color=0x3FB950'))
    assert.ok(filter.includes('x=272:y=554:w=144:h=26:color=0xFF9F1C'))
  })

  test('gives no session when a quick answer says live', async () => {
    vi.mocked(checkVod).mockResolvedValue({ verdict: 'live' })
    assert.equal(await request('a'), null)
  })

  test('disconnects with the live notice when only yt-dlp finds it live', async () => {
    const resolution = deferred()
    const id = await create(ID, 'a', resolution.promise)
    resolution.resolve({ ...muxed, isLive: true })
    await vi.advanceTimersByTimeAsync(18_000)
    assert.deepEqual(sessionPlaylist(config, id, 'a'), { redirectTo: null })
  })

  test('keeps content that yt-dlp resolved before the answer', async () => {
    const check = slowCheck()
    const resolution = deferred()
    const id = await provisional(resolution.promise)
    resolution.resolve(muxed)
    await vi.advanceTimersByTimeAsync(0)
    check.resolve(null)
    await vi.advanceTimersByTimeAsync(0)
    assert.ok(playlist(id).includes('/live/abcdefghijk/seg0.ts'))
  })

  test('gives no session when yt-dlp answers within the first second', async () => {
    slowCheck()
    const resolution = deferred()
    const pending = request('a', resolution.promise)
    resolution.resolve(muxed)
    assert.equal(await pending, null)
  })

  test('creates one session for concurrent requests', async () => {
    slowCheck()
    const first = request('a')
    await vi.advanceTimersByTimeAsync(500)
    const second = request('b')
    await vi.advanceTimersByTimeAsync(1000)
    assert.ok(await first)
    assert.equal(await second, await first)
  })

  test('a live result from yt-dlp is not retried with another placeholder', async () => {
    const resolution = deferred()
    await create(ID, 'a', resolution.promise)
    resolution.resolve({ ...muxed, isLive: true })
    await vi.advanceTimersByTimeAsync(5000)
    assert.equal(recentlyFailed(config, ID), false)
    assert.equal(await request('a'), null)
  })
})

describe('which segment is served', () => {
  const common = (i: number): string =>
    path.resolve(liveRelayOutDir, '_placeholder', `ph${String(i)}.ts`)

  /** Replaces ffmpeg: a child writes its output and exits at once, with the next queued exit code. */
  async function fakeFfmpeg(): Promise<{
    codes: number[]
    encodes: () => string[][]
    remuxes: () => string[][]
  }> {
    const { ChildProcess, spawn } = await import('node:child_process')
    const codes: number[] = []
    vi.mocked(spawn).mockImplementation((_command, args, options) => {
      const child = new ChildProcess()
      const code = codes.shift() ?? 0
      setImmediate(() => {
        const out = (args as string[]).at(-1) ?? ''
        if (code === 0) {
          fs.writeFileSync(path.join(String(options.cwd), out), 'rendered')
        }
        child.emit('close', code)
      })
      return child
    })
    const calls = (): string[][] =>
      vi.mocked(spawn).mock.calls.map((c) => c[1] as string[])
    return {
      codes,
      encodes: () => calls().filter((a) => a.includes('libx264')),
      remuxes: () => calls().filter((a) => a.includes('-itsoffset')),
    }
  }

  const after = (args: string[], flag: string): string =>
    args[args.indexOf(flag) + 1]

  async function serve(id: string, index: number): Promise<string> {
    const file = await sessionSegment(config, id, index)
    assert.ok(file)
    return path.basename(file)
  }

  /** Lets the render started at session creation finish. */
  const settleRenders = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 20))

  beforeEach(() => {
    // Real timers for the child processes; only the clock is moved by hand.
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  test('encodes a new picture only when what it shows changes, and only remuxes per segment', async () => {
    const ffmpeg = await fakeFfmpeg()
    startResolveAttempt('abcdefghijk', false)
    const id = await create()
    await settleRenders()
    vi.setSystemTime(Date.now() + 30_000)

    assert.equal(await serve(id, 0), 'seg0.ts')
    assert.equal(await serve(id, 5), 'seg5.ts')
    assert.equal(ffmpeg.encodes().length, 1)
    assert.equal(after(ffmpeg.remuxes()[1], '-itsoffset'), '11.400')

    observeResolveLine(
      'abcdefghijk',
      '[youtube] x: Downloading player API JSON'
    )
    await serve(id, 6)
    assert.equal(ffmpeg.encodes().length, 2)
  })

  test('retries a failed picture and shows the previous one meanwhile', async () => {
    const ffmpeg = await fakeFfmpeg()
    startResolveAttempt('abcdefghijk', false)
    const id = await create()
    await settleRenders()
    vi.setSystemTime(Date.now() + 8000)
    observeResolveLine(
      'abcdefghijk',
      '[youtube] x: Downloading player API JSON'
    )

    ffmpeg.codes.push(1)
    assert.equal(await serve(id, 5), 'seg5.ts')
    assert.equal(ffmpeg.encodes().length, 2)
    assert.equal(await serve(id, 6), 'seg6.ts')
    assert.equal(ffmpeg.encodes().length, 3)
    // The first remux used the picture from session creation, the second the retried one.
    assert.notEqual(
      after(ffmpeg.remuxes()[1], '-i'),
      after(ffmpeg.remuxes()[0], '-i')
    )
  })

  test('a picture that finishes late does not replace a newer one as the fallback', async () => {
    const { ChildProcess, spawn } = await import('node:child_process')
    const held: (() => void)[] = []
    vi.mocked(spawn).mockImplementation((_command, args, options) => {
      const child = new ChildProcess()
      const out = (args as string[]).at(-1) ?? ''
      const finish = (): void => {
        fs.writeFileSync(path.join(String(options.cwd), out), 'rendered')
        child.emit('close', 0)
      }
      // Remuxes finish at once; pictures when the test says so.
      if ((args as string[]).includes('libx264')) held.push(finish)
      else setImmediate(finish)
      return child
    })
    const stage = (name: string): void => {
      observeResolveLine('abcdefghijk', `[youtube] x: Downloading ${name}`)
    }
    startResolveAttempt('abcdefghijk', false)
    const id = await create()
    stage('player API JSON')
    const second = serve(id, 0)
    held[1]()
    await second
    held[0]()
    await settleRenders()
    stage('m3u8 information')
    await serve(id, 1)

    const inputs = vi
      .mocked(spawn)
      .mock.calls.map((c) => c[1] as string[])
      .filter((a) => a.includes('-itsoffset'))
      .map((a) => after(a, '-i'))
    assert.equal(inputs.length, 2)
    assert.equal(inputs[1], inputs[0])
  })

  test('serves the common segment without remembering it until a picture exists', async () => {
    const ffmpeg = await fakeFfmpeg()
    ffmpeg.codes.push(1, 1)
    const id = await create()
    await settleRenders()

    assert.equal(await sessionSegment(config, id, 0), common(0))
    assert.equal(await serve(id, 0), 'seg0.ts')
  })

  test('builds the segments after the progress of a failed session from its own failure notice', async () => {
    const ffmpeg = await fakeFfmpeg()
    const resolution = deferred()
    const id = await choosePlaceholder(
      {
        ...config,
        placeholderFailureDisconnect: true,
        deliveryFallback: 'youtube',
      },
      'abcdefghijk',
      'a',
      resolution.promise
    )
    assert.ok(id)
    await settleRenders()
    resolution.reject(new Error('yt-dlp failed'))
    await settleRenders()
    await serve(id, 3)
    assert.ok(
      path.basename(after(ffmpeg.remuxes()[0], '-i')).startsWith('clip-')
    )
    assert.ok(
      ffmpeg
        .encodes()
        .some((args) => args.join(' ').includes('読み込みに失敗しました。'))
    )
  })

  const drawn = (args: string[]): string => args.join(' ')

  /** A session that is over, with the picture of how it ended already encoded. */
  async function ended(
    resolution: PromiseWithResolvers<ResolvedVideoInfo>
  ): Promise<string> {
    const id = await create('abcdefghijk', 'a', resolution.promise)
    await settleRenders()
    resolution.reject(new Error('yt-dlp failed'))
    await settleRenders()
    await serve(id, 0)
    return id
  }

  test('a failed session keeps the stages it ended with', async () => {
    const ffmpeg = await fakeFfmpeg()
    startResolveAttempt('abcdefghijk', false)
    const id = await ended(deferred())
    const encoded = ffmpeg.encodes().length
    // A later attempt of the same video.
    startResolveAttempt('abcdefghijk', true)
    observeResolveLine(
      'abcdefghijk',
      '[youtube] x: Downloading player API JSON'
    )
    await serve(id, 1)
    assert.equal(ffmpeg.encodes().length, encoded)
  })

  test('a resolution after the pending limit does not change the screen', async () => {
    const ffmpeg = await fakeFfmpeg()
    startResolveAttempt('abcdefghijk', false)
    const resolution = deferred()
    const id = await create('abcdefghijk', 'a', resolution.promise)
    await settleRenders()
    vi.setSystemTime(Date.now() + 120_000)
    playlist(id)
    await serve(id, 0)
    const encoded = ffmpeg.encodes().length
    finishResolveAttempt('abcdefghijk', 'success')
    resolution.resolve(muxed)
    await settleRenders()
    await serve(id, 1)
    assert.equal(ffmpeg.encodes().length, encoded)
  })

  test('the check stage is not running once the session has ended', async () => {
    const ffmpeg = await fakeFfmpeg()
    vi.mocked(checkVod).mockReturnValue(new Promise(() => undefined))
    await ended(deferred())
    const last = drawn(ffmpeg.encodes().at(-1) ?? [])
    assert.ok(last.includes('x=64:y=560:w=200:h=14:color=0x3FB950'))
    assert.ok(!last.includes('x=64:y=554:w=200:h=26'))
  })

  test('an ended session does not say it waits in the queue', async () => {
    const ffmpeg = await fakeFfmpeg()
    const busy = Promise.withResolvers<undefined>()
    const slot = {
      limit: 1,
      background: false,
      wanted: () => true,
      onDrop: () => undefined,
    }
    const running = withResolveSlot('other', slot, () => busy.promise)
    const queued = withResolveSlot('abcdefghijk', slot, () => Promise.resolve())
    // With a failure notice, the status line of a failed session is not taken by the failure.
    const id = await choosePlaceholder(
      {
        ...config,
        placeholderFailureDisconnect: true,
        deliveryFallback: 'youtube',
      },
      'abcdefghijk',
      'a',
      deferred().promise
    )
    assert.ok(id)
    await settleRenders()
    assert.ok(drawn(ffmpeg.encodes()[0]).includes('順番を待っています'))
    vi.setSystemTime(Date.now() + 120_000)
    playlist(id)
    await serve(id, 0)
    assert.ok(
      !drawn(ffmpeg.encodes().at(-1) ?? []).includes('順番を待っています')
    )
    busy.resolve(undefined)
    await Promise.all([running, queued])
  })

  test('pads the remuxed segment, and serves the common one if that fails', async () => {
    await fakeFfmpeg()
    const id = await create()
    await settleRenders()
    vi.mocked(padContinuity).mockImplementationOnce(() => {
      throw new Error('cannot pad')
    })
    assert.equal(await serve(id, 0), 'ph0.ts')
    assert.equal(await serve(id, 0), 'seg0.ts')
    assert.equal(vi.mocked(padContinuity).mock.calls.length, 2)
  })

  test('has nothing for an unlisted index or an unknown session', async () => {
    await fakeFfmpeg()
    const id = await create()
    assert.equal(await sessionSegment(config, id, 3), null)
    assert.equal(await sessionSegment(config, 'unknown', 0), null)
  })
})

describe('placeholder media', () => {
  /** An ffmpeg that exits with `code` at once; the segment muxer writes its files. */
  async function generator(code = 0): Promise<void> {
    const { ChildProcess, spawn } = await import('node:child_process')
    vi.mocked(spawn).mockImplementation((_command, args) => {
      const child = new ChildProcess()
      const out = (args as string[]).at(-1) ?? ''
      setImmediate(() => {
        if (code === 0 && out.endsWith('ph%d.ts')) {
          for (let i = 0; i < 60; i++) {
            fs.writeFileSync(
              path.join(path.dirname(out), `ph${String(i)}.ts`),
              'segment'
            )
          }
        }
        child.emit('close', code)
      })
      return child
    })
  }

  test('renders 1080p60 and copies the common clip into the segments', async () => {
    vi.useRealTimers()
    const { spawn } = await import('node:child_process')
    await generator()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ph-'))
    await generatePlaceholderMedia({ ...config, liveRelayOutDir: dir })
    const calls = vi.mocked(spawn).mock.calls.map((c) => c[1] as string[])
    const value = (args: string[], flag: string): string =>
      args[args.indexOf(flag) + 1]

    const clips = calls.filter((a) => a.includes('libx264'))
    assert.equal(clips.length, 2)
    for (const clip of clips) {
      assert.ok(
        value(clip, '-filter_complex').endsWith(
          ',scale=1920:1080,format=yuv420p,loop=loop=119:size=1:start=0,setpts=N/60/TB'
        )
      )
      assert.equal(value(clip, '-threads'), '1')
      assert.equal(value(clip, '-filter_complex_threads'), '1')
      assert.equal(value(clip, '-r'), '60')
      assert.equal(value(clip, '-frames:v'), '120')
    }
    const segments = calls.at(-1) ?? []
    assert.equal(value(segments, '-stream_loop'), '59')
    assert.equal(value(segments, '-c:v'), 'copy')
    assert.equal(value(segments, '-itsoffset'), '0.023220')
    assert.equal(value(segments, '-i'), clips[1].at(-1))
    assert.equal(vi.mocked(padContinuity).mock.calls.length, 60)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('stays off when a common segment cannot be padded', async () => {
    vi.useRealTimers()
    await generator()
    vi.mocked(padContinuity).mockImplementation(() => {
      throw new Error('cannot pad')
    })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ph-'))
    resetPlaceholderForTests(false)
    await generatePlaceholderMedia({ ...config, liveRelayOutDir: dir })
    assert.equal(
      await choosePlaceholder(config, 'v', 'a', deferred().promise),
      null
    )
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test.each([
    [0, true],
    [1, false],
  ])('ffmpeg exit %i decides readiness', async (code, ready) => {
    vi.useRealTimers()
    await generator(code)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ph-'))
    resetPlaceholderForTests(false)
    await generatePlaceholderMedia({ ...config, liveRelayOutDir: dir })
    const id = await choosePlaceholder(config, 'v', 'a', deferred().promise)
    assert.equal(id !== null, ready)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

test('logs what the four playback measurements need', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const resolution = deferred()
  const id = await choosePlaceholder(
    config,
    'abcdefghijk',
    'a',
    resolution.promise
  )
  assert.ok(id)
  resolution.resolve({ ...muxed, durationSeconds: 15.2 })
  await vi.advanceTimersByTimeAsync(0)
  assert.ok(playlist(id).includes('ENDLIST'))
  playlist(id)

  const records = output.mock.calls.map(
    ([line]) => JSON.parse(line as string) as Record<string, unknown>
  )
  output.mockRestore()
  const of = (event: string): Record<string, unknown>[] =>
    records.filter((record) => record.event === `placeholder.session.${event}`)
  assert.equal(of('created')[0].session_id, id)
  assert.equal(of('ready')[0].video_duration_seconds, 15.2)
  assert.equal(typeof of('ready')[0].content_seconds, 'number')
  assert.equal(of('content_listed').length, 1)
})

test('at the session cap, a failed session makes room for a new video', async () => {
  vi.mocked(checkVod).mockResolvedValue({ verdict: 'vod', title: 'A title' })
  const first = deferred()
  const open_ = (videoId: string, resolution = deferred().promise) =>
    choosePlaceholder(config, videoId, 'a', resolution)
  const failed = await open_('video0', first.promise)
  assert.ok(failed)
  for (let i = 1; i < 20; i++) assert.ok(await open_(`video${String(i)}`))
  assert.equal(await open_('full'), null)

  first.reject(new Error('yt-dlp failed'))
  await vi.advanceTimersByTimeAsync(0)
  assert.ok(await open_('next'))
  assert.equal(sessionPlaylist(config, failed, 'a'), null)
})

test('a session is awaited only while its player keeps fetching it', async () => {
  vi.mocked(checkVod).mockResolvedValue({ verdict: 'vod', title: 'A title' })
  const resolution = deferred()
  const id = await choosePlaceholder(
    config,
    'abcdefghijk',
    'a',
    resolution.promise
  )
  assert.ok(id)
  await vi.advanceTimersByTimeAsync(29_999)
  assert.equal(isSessionAwaited(id), true)
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(isSessionAwaited(id), false)
  playlist(id)
  assert.equal(isSessionAwaited(id), true)

  resolution.reject(new ResolveAbandonedError('abcdefghijk'))
  await vi.advanceTimersByTimeAsync(0)
  // Given up, not failed: the next request is treated as new.
  assert.equal(sessionPlaylist(config, id, 'a'), null)
  assert.equal(recentlyFailed(config, 'abcdefghijk'), false)
})

test('gives no session while the resolution is held back, even after a failed one', async () => {
  vi.mocked(checkVod).mockResolvedValue({ verdict: 'vod', title: 'A title' })
  const resolution = deferred()
  const request = (next = deferred().promise): Promise<string | null> =>
    choosePlaceholder(config, 'abcdefghijk', 'a', next)
  assert.ok(await request(resolution.promise))
  resolution.reject(new Error('timed out'))
  await vi.advanceTimersByTimeAsync(0)

  vi.mocked(isResolutionHeld).mockReturnValue(true)
  assert.equal(await request(), null)
})

describe('failure disconnect', () => {
  const active = {
    ...config,
    placeholderFailureDisconnect: true,
    deliveryFallback: 'youtube' as const,
  }
  const open_ = (videoId: string, resolution = deferred().promise) =>
    choosePlaceholder(active, videoId, 'a', resolution)
  const listed = (id: string): number => {
    const text = sessionPlaylist(active, id, 'a')
    assert.ok(typeof text === 'string')
    return text.match(/^#EXTINF:/gm)?.length ?? 0
  }

  beforeEach(() => {
    vi.mocked(checkVod).mockResolvedValue({ verdict: 'vod', title: 'A title' })
  })

  test('keeps room for the notice until the pending limit', async () => {
    const id = await open_('abcdefghijk')
    assert.ok(id)
    await vi.advanceTimersByTimeAsync(119_000)
    assert.equal(listed(id), 58)
    await vi.advanceTimersByTimeAsync(1000)
    assert.equal(listed(id), 60)
  })

  test('a session with the notice makes room only once its clients had the error', async () => {
    const first = deferred()
    const failed = await open_('video0', first.promise)
    assert.ok(failed)
    for (let i = 1; i < 20; i++) assert.ok(await open_(`video${String(i)}`))
    first.reject(new Error('yt-dlp failed'))
    await vi.advanceTimersByTimeAsync(59_999)
    assert.equal(await open_('early'), null)
    await vi.advanceTimersByTimeAsync(1)
    assert.ok(await open_('next'))
    assert.equal(sessionPlaylist(active, failed, 'a'), null)
  })

  test.each([
    [true, 3],
    [false, 2],
  ])(
    'with the feature %s, %i clips are encoded at startup',
    async (enabled, count) => {
      vi.useRealTimers()
      const { ChildProcess, spawn } = await import('node:child_process')
      vi.mocked(spawn).mockClear()
      vi.mocked(spawn).mockImplementation(() => {
        const child = new ChildProcess()
        setImmediate(() => child.emit('close', 0))
        return child
      })
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ph-'))
      await generatePlaceholderMedia({
        ...active,
        placeholderFailureDisconnect: enabled,
        liveRelayOutDir: dir,
      })
      const clips = vi
        .mocked(spawn)
        .mock.calls.map((c) => c[1] as string[])
        .filter((a) => a.includes('libx264'))
      assert.equal(clips.length, count)
      assert.equal(
        clips.some((a) => a.at(-1)?.endsWith('notice-failure.ts')),
        enabled
      )
      fs.rmSync(dir, { recursive: true, force: true })
    }
  )
})
