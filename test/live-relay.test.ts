import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test, vi } from 'vitest'
import type { AppConfig } from '../src/config'
import { isResolutionHeld, resolveVideoInfo } from '../src/live-resolve'
import { logger } from '../src/logger'

/** The default resolution: a live stream. */
const resolveLive = vi.hoisted(
  () => (videoId: string) =>
    Promise.resolve({
      isLive: true,
      hlsIsMaster: false,
      hlsMasterManifestUrl: `https://manifest.googlevideo.com/${videoId}/master.m3u8`,
    })
)

vi.mock('../src/live-resolve', () => ({
  resolveVideoInfo: vi.fn(),
  isResolutionHeld: vi.fn(() => false),
  dropResolution: vi.fn(),
}))

/**
 * Returns a fake EventEmitter-based ChildProcess instead of a real ffmpeg. It derives outDir from
 * the trailing playlistPath argument and writes the first segment file shortly after, so
 * `ensureLiveRelay`'s fs.watch-based `waitForFirstSegment` runs against the real filesystem
 * (only spawn is mocked, not fs).
 */
let closeDelayMs = 1

function makeSpawnMock() {
  const killMocks: ReturnType<typeof vi.fn>[] = []
  const emitters: EventEmitter[] = []
  const spawnMock = vi.fn((_cmd: string, args: string[]) => {
    const [playlistPath] = args.slice(-1)
    const outDir = path.dirname(playlistPath)
    setTimeout(() => {
      fs.writeFileSync(path.join(outDir, 'live0.ts'), 'segment')
    }, 5)
    // A real ChildProcess exposes an EventEmitter-style `.on('close', ...)` API (not EventTarget),
    // so the fake must be an EventEmitter.
    // eslint-disable-next-line unicorn/prefer-event-target
    const emitter = new EventEmitter() as EventEmitter & { kill: unknown }
    // Real ffmpeg exits shortly after SIGTERM/SIGKILL and emits 'close'. Mimic that on kill() so
    // stopLiveRelay() doesn't hang waiting for 'close'.
    const kill = vi.fn(() => {
      setTimeout(() => {
        emitter.emit('close', null)
      }, closeDelayMs)
    })
    emitter.kill = kill
    killMocks.push(kill)
    emitters.push(emitter)
    return emitter
  })
  return { spawnMock, killMocks, emitters }
}

let spawnMock: ReturnType<typeof makeSpawnMock>['spawnMock']
let killMocks: ReturnType<typeof makeSpawnMock>['killMocks']
let emitters: ReturnType<typeof makeSpawnMock>['emitters']

vi.mock('node:child_process', () => ({
  spawn: (...args: [string, string[]]) => spawnMock(...args),
}))

let outDirRoot: string | undefined
let dataRoot: string | undefined

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    configPath: 'test-config',
    dataDir: dataRoot ?? '',
    adminToken: null,
    ytdlpPath: 'yt-dlp',
    defaultMaxSlots: 100,
    ytdlpTimeoutMs: 1000,
    ytdlpMaxResolves: 3,
    ytdlpPotBaseUrl: null,
    ytdlpCookiesFile: null,
    ytdlpCookiesTimeoutMs: 35_000,
    manifestCacheTtlMs: 60_000,
    vodResolveCacheTtlMs: 60_000,
    manifestRetryDelayMs: 30_000,
    vodDelivery: 'redirect',
    liveDelivery: 'proxy',
    deliveryFallback: 'none',
    vodBackgroundCache: false,
    placeholderPlaylist: false,
    placeholderFailureDisconnect: false,
    liveRelayOutDir: outDirRoot ?? '',
    liveRelayIdleTtlMs: 5 * 60 * 1000,
    liveRelayMaxBytes: 10 * 1024 * 1024 * 1024,
    vodPrefetchWindow: 4,
    vodPrefetchConcurrency: 3,
    mediaMaxHeight: 1080,
    mediaCacheDir: '',
    mediaCacheMaxBytes: 10 * 1024 * 1024 * 1024,
    mediaCacheTtlMs: 6 * 60 * 60 * 1000,
    mediaDownloadTimeoutMs: 600_000,
    trustProxy: 1,
    playlists: [],
    ...overrides,
  }
}

beforeEach(async () => {
  const { resetLiveRelaySweepForTests } = await import('../src/live-relay')
  resetLiveRelaySweepForTests()
  vi.mocked(resolveVideoInfo).mockReset().mockImplementation(resolveLive)
  const mocks = makeSpawnMock()
  spawnMock = mocks.spawnMock
  killMocks = mocks.killMocks
  emitters = mocks.emitters
  outDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-relay-test-'))
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-relay-data-'))
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  closeDelayMs = 1
  const { stopLiveRelay } = await import('../src/live-relay')
  await stopLiveRelay('testVideo01')
  await stopLiveRelay('testVideo02')
  if (outDirRoot) fs.rmSync(outDirRoot, { recursive: true, force: true })
  outDirRoot = undefined
  if (dataRoot) fs.rmSync(dataRoot, { recursive: true, force: true })
  dataRoot = undefined
})

test('ensureLiveRelay spawns ffmpeg only once for concurrent requests of the same videoId', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()

  const [a, b] = await Promise.all([
    ensureLiveRelay(config, 'testVideo01'),
    ensureLiveRelay(config, 'testVideo01'),
  ])

  assert.equal(spawnMock.mock.calls.length, 1)
  assert.deepEqual(a, b)
  assert.ok('outDir' in a)
})

test('ensureLiveRelay waits for an in-flight stop and keeps the new relay output directory', async () => {
  const { ensureLiveRelay, stopLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()

  const first = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in first)

  closeDelayMs = 100
  const stopping = stopLiveRelay('testVideo01')
  const second = await ensureLiveRelay(config, 'testVideo01')
  await stopping

  assert.equal(spawnMock.mock.calls.length, 2)
  assert.ok('outDir' in second)
  assert.ok(fs.existsSync(second.outDir))
})

test('a torn down relay is deleted before stopLiveRelay resolves', async () => {
  const { ensureLiveRelay, stopLiveRelay } = await import('../src/live-relay')
  const first = await ensureLiveRelay(
    makeConfig({ liveRelayIdleTtlMs: 0 }),
    'testVideo01'
  )
  assert.ok('outDir' in first)

  // ffmpeg exits with nobody watching, which tears the relay down.
  emitters[0].emit('close', 0)
  await stopLiveRelay('testVideo01')

  assert.equal(fs.existsSync(first.outDir), false)
})

test('touchLiveRelay keeps a videoId alive across another videoId eviction scan', async () => {
  const { ensureLiveRelay, touchLiveRelay } = await import('../src/live-relay')
  const config = makeConfig({ liveRelayIdleTtlMs: 200 })

  await ensureLiveRelay(config, 'testVideo01')
  assert.equal(spawnMock.mock.calls.length, 1)

  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    touchLiveRelay('testVideo01')
  }

  // The evictIdleLiveRelays() scan when v2 starts must not evict v1 (only v2's spawn is added).
  await ensureLiveRelay(config, 'testVideo02')
  assert.equal(spawnMock.mock.calls.length, 2)

  // If v1 wasn't evicted, calling ensureLiveRelay('testVideo01') again adds no spawn.
  await ensureLiveRelay(config, 'testVideo01')
  assert.equal(spawnMock.mock.calls.length, 2)
})

test('an idle videoId (no touchLiveRelay) is stopped by another videoId eviction scan', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig({ liveRelayIdleTtlMs: 30 })

  await ensureLiveRelay(config, 'testVideo01')
  assert.equal(spawnMock.mock.calls.length, 1)

  await new Promise((resolve) => setTimeout(resolve, 60))

  await ensureLiveRelay(config, 'testVideo02')
  assert.equal(
    killMocks[0].mock.calls.length,
    1,
    'expected v1 ffmpeg to be killed'
  )

  // v1 was evicted, so ensureLiveRelay('testVideo01') restarts ffmpeg.
  await ensureLiveRelay(config, 'testVideo01')
  assert.equal(spawnMock.mock.calls.length, 3)
})

test('ensureLiveRelay returns an error result (not a crash) when ffmpeg fails to spawn', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()

  spawnMock.mockImplementationOnce(() => {
    // eslint-disable-next-line unicorn/prefer-event-target
    const emitter = new EventEmitter() as EventEmitter & { kill: unknown }
    emitter.kill = vi.fn()
    setTimeout(() => {
      emitter.emit('error', new Error('spawn ffmpeg ENOENT'))
    }, 1)
    return emitter
  })

  const result = await ensureLiveRelay(config, 'testVideo03')
  assert.ok(
    'error' in result,
    'a spawn failure must resolve to an error result, not hang or throw'
  )
})

test('ensureLiveRelay resolves to an error when ffmpeg exits before writing any segment', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()

  spawnMock.mockImplementationOnce(() => {
    // eslint-disable-next-line unicorn/prefer-event-target
    const emitter = new EventEmitter() as EventEmitter & { kill: unknown }
    emitter.kill = vi.fn()
    setTimeout(() => {
      emitter.emit('close', 1)
    }, 1)
    return emitter
  })

  const result = await ensureLiveRelay(config, 'testVideo04')
  assert.ok(
    'error' in result,
    'ffmpeg exiting before the first segment must not hang ensureLiveRelay forever'
  )
})

test('ensureLiveRelay times out (does not hang forever) when ffmpeg neither writes a segment nor exits', async () => {
  // Real-time setTimeout so the real I/O setup (fs.promises.mkdir / spawn / fs.watch) can finish first.
  // Saved up front because vi.useFakeTimers() replaces the global setTimeout.
  const realSetTimeout = setTimeout
  vi.useFakeTimers()
  try {
    const { ensureLiveRelay } = await import('../src/live-relay')
    const config = makeConfig()

    spawnMock.mockImplementationOnce(() => {
      // eslint-disable-next-line unicorn/prefer-event-target
      const emitter = new EventEmitter() as EventEmitter & { kill: unknown }
      // Deliberately emit neither 'close' nor 'error' and write no segment (simulates a hang),
      // but still answer stopLiveRelay()'s cleanup (SIGTERM/SIGKILL) with 'close'.
      emitter.kill = vi.fn(() => {
        setTimeout(() => {
          emitter.emit('close', null)
        }, 1)
      })
      return emitter
    })

    const pending = ensureLiveRelay(config, 'testVideo05')
    await new Promise((resolve) => {
      realSetTimeout(resolve, 20)
    })
    // After the FIRST_SEGMENT_TIMEOUT_MS wait, awaitPlayback() calls stopLiveRelay() for
    // cleanup, which also needs STOP_GRACE_MS (the SIGTERM grace) to elapse, so advance both.
    await vi.advanceTimersByTimeAsync(30_000 + 5000)
    const result = await pending
    assert.ok(
      'error' in result,
      'a hung ffmpeg with no segment output must eventually time out'
    )
  } finally {
    vi.useRealTimers()
  }
})

test('a relay still starting up is never evicted by another videoId eviction scan, no matter how long startup takes', async () => {
  const { ensureLiveRelay, stopLiveRelay } = await import('../src/live-relay')
  const config = makeConfig({ liveRelayIdleTtlMs: 10 })

  spawnMock.mockImplementationOnce((_cmd: string, args: string[]) => {
    const [playlistPath] = args.slice(-1)
    const outDir = path.dirname(playlistPath)
    // Write the first segment well past idleTtlMs (simulates a slow startup).
    setTimeout(() => {
      fs.writeFileSync(path.join(outDir, 'live0.ts'), 'segment')
    }, 100)
    // eslint-disable-next-line unicorn/prefer-event-target
    const emitter = new EventEmitter() as EventEmitter & { kill: unknown }
    const kill = vi.fn(() => {
      setTimeout(() => {
        emitter.emit('close', null)
      }, 1)
    })
    emitter.kill = kill
    killMocks.push(kill)
    emitters.push(emitter)
    return emitter
  })

  try {
    const slowStart = ensureLiveRelay(config, 'testVideo06')
    // Even if ensureLiveRelay for another videoId runs evictIdleLiveRelays() while testVideo06 is
    // still starting (past idleTtlMs), testVideo06 must not be evicted.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await ensureLiveRelay(config, 'testVideo07')

    const result = await slowStart
    assert.ok(
      'outDir' in result,
      `expected the slow-starting relay to succeed, got: ${JSON.stringify(result)}`
    )
  } finally {
    await stopLiveRelay('testVideo06')
    await stopLiveRelay('testVideo07')
  }
})

test('stopLiveRelay waits for the ffmpeg process to actually exit before removing outDir', async () => {
  const { ensureLiveRelay, stopLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()

  let killed = false
  spawnMock.mockImplementationOnce((_cmd: string, args: string[]) => {
    const [playlistPath] = args.slice(-1)
    const outDir = path.dirname(playlistPath)
    setTimeout(() => {
      fs.writeFileSync(path.join(outDir, 'live0.ts'), 'segment')
    }, 5)
    // eslint-disable-next-line unicorn/prefer-event-target
    const emitter = new EventEmitter() as EventEmitter & { kill: unknown }
    const kill = vi.fn(() => {
      killed = true
      // Simulates a real process that stays alive for a while after SIGTERM (doesn't close immediately).
      setTimeout(() => {
        emitter.emit('close', null)
      }, 30)
    })
    emitter.kill = kill
    return emitter
  })

  const started = await ensureLiveRelay(config, 'testVideo08')
  assert.ok('outDir' in started)
  if (!('outDir' in started)) return
  const outDir = started.outDir

  const stopPromise = stopLiveRelay('testVideo08')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(killed, 'expected SIGTERM to have been sent already')
  assert.ok(
    fs.existsSync(outDir),
    'outDir must not be removed before ffmpeg has actually exited'
  )

  await stopPromise
  assert.ok(
    !fs.existsSync(outDir),
    'outDir must be removed once ffmpeg has exited'
  )
})

test('liveRelayDirFor rejects a videoId that does not match the YouTube ID format (path traversal guard)', async () => {
  const { liveRelayDirFor } = await import('../src/live-relay')
  const config = makeConfig()
  assert.throws(() => liveRelayDirFor(config, '..'))
  assert.throws(() => liveRelayDirFor(config, 'short'))
})

test('ensureLiveRelay rejects a malformed videoId instead of building a path outside liveRelayOutDir', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()
  const result = await ensureLiveRelay(config, '..')
  assert.ok('error' in result)
})

test('the periodic sweep stops an idle relay even when no further request arrives', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const { ensureLiveRelay, touchLiveRelay } = await import('../src/live-relay')
  const config = makeConfig({ liveRelayIdleTtlMs: 60_000 })
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)
  touchLiveRelay('testVideo01')

  await vi.advanceTimersByTimeAsync(2 * 60_000)
  // stopLiveRelay waits for 'close' after SIGTERM, so allow real-timer time for it.
  vi.useRealTimers()
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.ok(!fs.existsSync(result.outDir))
})

test('the first ensureLiveRelay removes only relay-generated leftovers and never touches unrelated entries', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()
  const root = config.liveRelayOutDir

  // Relay directory left by a previous process (gets deleted)
  const stale = path.join(root, 'staleVideo1')
  fs.mkdirSync(stale, { recursive: true })
  fs.writeFileSync(path.join(stale, 'live0.ts'), 'old segment')
  fs.writeFileSync(path.join(stale, 'live.m3u8'), '#EXTM3U')
  fs.writeFileSync(path.join(stale, 'seg0.shift6450.ts'), 'shifted')
  fs.writeFileSync(path.join(stale, 'seg1.shift6450.ts.tmp'), 'partial')

  // Unrelated entries, as if LIVE_RELAY_OUT_DIR were misconfigured (not deleted)
  fs.writeFileSync(path.join(root, 'state.json'), '{}')
  fs.mkdirSync(path.join(root, 'cache'), { recursive: true })
  fs.writeFileSync(path.join(root, 'cache', 'video.mp4'), 'cached')
  // Even with a videoId-like name, a directory containing non-relay files is not deleted
  const lookalike = path.join(root, 'lookAlike11')
  fs.mkdirSync(lookalike, { recursive: true })
  fs.writeFileSync(path.join(lookalike, 'user-data.db'), 'important')

  const result = await ensureLiveRelay(config, 'testVideo01')

  assert.ok('outDir' in result)
  assert.ok(!fs.existsSync(stale))
  assert.ok(fs.existsSync(path.join(root, 'state.json')))
  assert.ok(fs.existsSync(path.join(root, 'cache', 'video.mp4')))
  assert.ok(fs.existsSync(path.join(lookalike, 'user-data.db')))
  assert.ok(fs.existsSync(result.outDir))
})

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** The output playlist path ffmpeg was started with (last argument of the spawn call). */
function playlistPathOf(callIndex: number): string {
  return spawnMock.mock.calls[callIndex][1].at(-1) ?? ''
}

test('an ffmpeg exit with code 0 while viewers are active restarts it into the same directory with a fresh resolve', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)

  emitters[0].emit('close', 0)
  await waitFor(() => spawnMock.mock.calls.length === 2)

  assert.equal(playlistPathOf(1), playlistPathOf(0))
  assert.equal(fs.existsSync(result.outDir), true)
  const resolveCalls = vi.mocked(resolveVideoInfo).mock.calls
  assert.equal(resolveCalls.at(-1)?.[1].cacheTtlMs, 0)
})

test('the fourth ffmpeg exit within the window tears the relay down and logs exhaustion', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  const config = makeConfig()
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)

  for (let restart = 1; restart <= 3; restart++) {
    emitters[restart - 1].emit('close', 0)
    await waitFor(() => spawnMock.mock.calls.length === restart + 1)
  }
  emitters[3].emit('close', 0)
  await waitFor(() => !fs.existsSync(result.outDir))

  assert.equal(spawnMock.mock.calls.length, 4)
  const exhausted = errorSpy.mock.calls.find(
    ([event]) => event === 'relay.live.lifecycle.restart_exhausted'
  )
  assert.ok(exhausted)
  assert.equal((exhausted[2] as { max_restarts: number }).max_restarts, 3)
  errorSpy.mockRestore()

  await ensureLiveRelay(config, 'testVideo01')
  assert.equal(spawnMock.mock.calls.length, 5)
})

test('restarts older than the window do not count toward the bound', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig({ liveRelayIdleTtlMs: 60 * 60 * 1000 })
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)

  for (let restart = 1; restart <= 3; restart++) {
    emitters[restart - 1].emit('close', 0)
    await waitFor(() => spawnMock.mock.calls.length === restart + 1)
  }
  vi.setSystemTime(Date.now() + 11 * 60 * 1000)
  emitters[3].emit('close', 0)
  await waitFor(() => spawnMock.mock.calls.length === 5)

  assert.equal(fs.existsSync(result.outDir), true)
})

test('an ffmpeg exit after the idle TTL tears the relay down without restarting', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig({ liveRelayIdleTtlMs: 30 })
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)
  await new Promise((resolve) => setTimeout(resolve, 60))

  emitters[0].emit('close', 0)
  await waitFor(() => !fs.existsSync(result.outDir))

  assert.equal(spawnMock.mock.calls.length, 1)
})

test('an ffmpeg exit does not restart when the stream is no longer live', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)
  vi.mocked(resolveVideoInfo).mockResolvedValueOnce({
    isLive: false,
    hlsIsMaster: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/vod.m3u8',
  })

  emitters[0].emit('close', 0)
  await waitFor(() => !fs.existsSync(result.outDir))

  assert.equal(spawnMock.mock.calls.length, 1)
  const { getRelayHistory } = await import('../src/relay-history')
  assert.equal(getRelayHistory(config.dataDir, 'testVideo01'), undefined)
})

test('a failed re-resolve tears the relay down without restarting', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  const config = makeConfig()
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)
  vi.mocked(resolveVideoInfo).mockRejectedValueOnce(new Error('yt-dlp failed'))

  emitters[0].emit('close', 0)
  await waitFor(() => !fs.existsSync(result.outDir))

  assert.equal(spawnMock.mock.calls.length, 1)
  assert.ok(
    errorSpy.mock.calls.some(
      ([event]) => event === 'relay.live.lifecycle.failed'
    )
  )
  errorSpy.mockRestore()
})

test('stopLiveRelay while a restart is resolving wins and no new ffmpeg is spawned', async () => {
  const { ensureLiveRelay, stopLiveRelay } = await import('../src/live-relay')
  const config = makeConfig()
  const result = await ensureLiveRelay(config, 'testVideo01')
  assert.ok('outDir' in result)
  vi.mocked(resolveVideoInfo).mockImplementationOnce(
    () =>
      new Promise((resolve) =>
        setTimeout(() => {
          resolve({
            isLive: true,
            hlsIsMaster: false,
            hlsMasterManifestUrl: 'https://manifest.googlevideo.com/x.m3u8',
          })
        }, 40)
      )
  )

  emitters[0].emit('close', 0)
  await stopLiveRelay('testVideo01')
  await new Promise((resolve) => setTimeout(resolve, 80))

  assert.equal(spawnMock.mock.calls.length, 1)
  assert.equal(fs.existsSync(result.outDir), false)
})

const VOD_INFO = {
  isLive: false,
  hlsIsMaster: true,
  hlsMasterManifestUrl: 'https://manifest.googlevideo.com/vod.m3u8',
}

/** What a process restart does to the relay module: no relay, nothing loaded. */
async function simulateRestart(videoId: string): Promise<void> {
  const { stopLiveRelay, resetLiveRelaySweepForTests } =
    await import('../src/live-relay')
  await stopLiveRelay(videoId)
  resetLiveRelaySweepForTests()
  spawnMock.mockClear()
  vi.mocked(resolveVideoInfo).mockClear()
}

/** Every ffmpeg writes one segment and then exits with an error. */
function useExitingFfmpeg(): void {
  spawnMock.mockImplementation((_cmd: string, args: string[]) => {
    const outDir = path.dirname(args.at(-1) ?? '')
    // eslint-disable-next-line unicorn/prefer-event-target
    const emitter = new EventEmitter() as EventEmitter & { kill: unknown }
    emitter.kill = vi.fn(() => emitter.emit('close', null))
    setTimeout(() => {
      fs.writeFileSync(path.join(outDir, 'live0.ts'), 'segment')
      fs.writeFileSync(path.join(outDir, 'live.m3u8'), '#EXTM3U\n')
    }, 5)
    setTimeout(() => emitter.emit('close', 1), 40)
    return emitter
  })
}

async function withServer(
  config: AppConfig,
  fn: (get: (url: string) => Promise<number>) => Promise<void>
): Promise<void> {
  const { createApp } = await import('../src/app')
  const server = createApp(config).listen(0)
  const { port } = server.address() as AddressInfo
  try {
    await fn(async (url) => {
      const res = await fetch(`http://127.0.0.1:${String(port)}${url}`, {
        redirect: 'manual',
      })
      await res.arrayBuffer()
      return res.status
    })
  } finally {
    server.close()
  }
}

test('a live relay is rebuilt after a restart, spending one restart for concurrent requests', async () => {
  const { ensureLiveRelay, rebuildLiveRelay, stopLiveRelay } =
    await import('../src/live-relay')
  const { getRelayHistory } = await import('../src/relay-history')
  const config = makeConfig()
  await ensureLiveRelay(config, 'rebuildLiv1')
  await simulateRestart('rebuildLiv1')

  const results = await Promise.all([
    rebuildLiveRelay(config, 'rebuildLiv1', false),
    rebuildLiveRelay(config, 'rebuildLiv1', false),
  ])

  assert.deepEqual(results, ['rebuilt', 'rebuilt'])
  assert.equal(spawnMock.mock.calls.length, 1)
  assert.equal(
    getRelayHistory(config.dataDir, 'rebuildLiv1')?.restarts.length,
    1
  )
  await stopLiveRelay('rebuildLiv1')
})

test('a VOD relay is rebuilt after a restart only with VOD_DELIVERY=relay', async () => {
  const { ensureLiveRelay, rebuildLiveRelay } =
    await import('../src/live-relay')
  const { stopVodRelay } = await import('../src/vod-relay')
  const media = '#EXTM3U\n#EXTINF:5.0,\nhttps://s.example/0\n'
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:URI="https://a.example/audio.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="d",DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028",RESOLUTION=1920x1080,AUDIO="234"',
    'https://v.example/video.m3u8',
  ].join('\n')
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        new Response(url === VOD_INFO.hlsMasterManifestUrl ? master : media)
      )
    )
  )
  vi.mocked(resolveVideoInfo).mockResolvedValue(VOD_INFO)
  const config = makeConfig({ vodDelivery: 'relay' })
  await ensureLiveRelay(config, 'rebuildVod1')
  await stopVodRelay('rebuildVod1')
  await simulateRestart('rebuildVod1')

  const disallowed = makeConfig({ vodDelivery: 'proxy' })
  assert.equal(
    await rebuildLiveRelay(disallowed, 'rebuildVod1', true),
    'refused'
  )
  assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 0)
  assert.equal(await rebuildLiveRelay(config, 'rebuildVod1', true), 'rebuilt')
  await stopVodRelay('rebuildVod1')
})

test('a new request muxes from the DASH source the video used before, even with HLS back', async () => {
  const { ensureLiveRelay } = await import('../src/live-relay')
  const { recordRelay, getRelayKind } = await import('../src/relay-history')
  const requested = new Set<string>()
  const fetchMock = vi.fn((url: string) => {
    requested.add(url)
    return Promise.resolve(new Response('', { status: 404 }))
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    ...VOD_INFO,
    dash: {
      videoUrl: 'https://g.example/video',
      audioUrl: 'https://g.example/audio',
    },
  })
  const config = makeConfig({ vodDelivery: 'relay' })
  recordRelay(config.dataDir, 'dashBefore1', 'dash')

  await ensureLiveRelay(config, 'dashBefore1')

  assert.deepEqual(
    requested,
    new Set(['https://g.example/video', 'https://g.example/audio'])
  )
  assert.equal(getRelayKind(config.dataDir, 'dashBefore1'), 'dash')
})

test('requests for relays that are not allowed to be rebuilt answer 404 without resolving', async () => {
  const { recordRelay } = await import('../src/relay-history')
  const redirect = makeConfig({ liveDelivery: 'redirect' })
  const leftover = path.join(redirect.liveRelayOutDir, 'neverExist1')
  fs.mkdirSync(leftover, { recursive: true })
  fs.writeFileSync(path.join(leftover, 'live.m3u8'), '#EXTM3U\n')
  recordRelay(redirect.dataDir, 'liveEntry01', 'live')
  recordRelay(redirect.dataDir, 'vodEntry001', 'vod')

  await withServer(redirect, async (get) => {
    assert.equal(await get('/live/liveEntry01/live.m3u8'), 404)
    assert.equal(await get('/live/vodEntry001/live.m3u8'), 404)
    assert.equal(await get('/live/vodEntry001/seg0.ts'), 404)
  })
  await withServer(makeConfig({ vodDelivery: 'relay' }), async (get) => {
    assert.equal(await get('/live/neverExist1/live.m3u8'), 404)
    assert.equal(await get('/live/liveEntry01/seg0.ts'), 404)
  })

  assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 0)
  assert.equal(spawnMock.mock.calls.length, 0)
})

test('polling a playlist whose ffmpeg keeps exiting launches at most 4 times, also after a restart', async () => {
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  useExitingFfmpeg()
  const config = makeConfig()
  await withServer(config, async (get) => {
    assert.equal(await get('/video/exitingLiv1'), 302)
    for (let i = 0; i < 30; i++) {
      await get('/live/exitingLiv1/live.m3u8')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(spawnMock.mock.calls.length, 4)

    await simulateRestart('exitingLiv1')
    assert.equal(await get('/live/exitingLiv1/live.m3u8'), 404)
    assert.equal(spawnMock.mock.calls.length, 0)
  })
})

test('a failing rebuild answers 404, is logged and is attempted at most 3 times', async () => {
  const { recordRelay } = await import('../src/relay-history')
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  const config = makeConfig({ vodDelivery: 'relay' })
  recordRelay(config.dataDir, 'failingLiv1', 'live')
  recordRelay(config.dataDir, 'failingVod1', 'vod')
  const failures = () =>
    warn.mock.calls.filter(([event]) => event === 'relay.rebuild.failed').length
  vi.mocked(resolveVideoInfo).mockClear()
  vi.mocked(resolveVideoInfo).mockRejectedValue(new Error('yt-dlp failed'))

  await withServer(config, async (get) => {
    assert.equal(await get('/live/failingVod1/live.m3u8'), 404)
    assert.equal(failures(), 1)
    for (let i = 0; i < 5; i++) {
      assert.equal(await get('/live/failingLiv1/live.m3u8'), 404)
    }
  })

  assert.equal(failures(), 4)
  assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 4)
})

test('a rebuild removes the entry of an ended stream without launching ffmpeg', async () => {
  const { rebuildLiveRelay } = await import('../src/live-relay')
  const { recordRelay, getRelayHistory } = await import('../src/relay-history')
  const config = makeConfig()
  recordRelay(config.dataDir, 'endedLive01', 'live')
  vi.mocked(resolveVideoInfo).mockResolvedValueOnce(VOD_INFO)

  const result = await rebuildLiveRelay(config, 'endedLive01', false)

  assert.ok(typeof result === 'object' && 'error' in result)
  assert.equal(spawnMock.mock.calls.length, 0)
  assert.equal(getRelayHistory(config.dataDir, 'endedLive01'), undefined)
})

test('a rebuild while the resolution failure is held spends no restart', async () => {
  const { rebuildLiveRelay } = await import('../src/live-relay')
  const { recordRelay, getRelayHistory } = await import('../src/relay-history')
  const config = makeConfig()
  recordRelay(config.dataDir, 'heldVideo01', 'live')
  vi.mocked(isResolutionHeld).mockReturnValueOnce(true)

  assert.equal(await rebuildLiveRelay(config, 'heldVideo01', false), 'refused')

  assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 0)
  assert.equal(
    getRelayHistory(config.dataDir, 'heldVideo01')?.restarts.length,
    0
  )
})
