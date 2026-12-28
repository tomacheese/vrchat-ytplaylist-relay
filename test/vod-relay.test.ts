import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test, vi } from 'vitest'
import type { AppConfig } from '../src/config'
import { dashFile } from './helpers/dash-file'

vi.mock('../src/live-resolve', () => ({ dropResolution: vi.fn() }))

/** Parses a JSON log line into an object for field assertions. */
function parseLogRecord(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line)
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
  return parsed as Record<string, unknown>
}

/** Fake ffmpeg: concatenates the input files into the last-argument output file and exits successfully. */
const spawnMock = vi.fn((_cmd: string, args: string[]) => {
  const inputs = args.filter((_a, i) => args[i - 1] === '-i')
  const out = args.at(-1) ?? ''
  fs.writeFileSync(out, Buffer.concat(inputs.map((f) => fs.readFileSync(f))))
  // eslint-disable-next-line unicorn/prefer-event-target
  const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter }
  // eslint-disable-next-line unicorn/prefer-event-target
  child.stderr = new EventEmitter()
  setTimeout(() => child.emit('close', 0), 1)
  return child
})
vi.mock('node:child_process', () => ({
  spawn: (...args: [string, string[]]) => spawnMock(...args),
}))

// The fake ffmpeg writes text, not TS; padding has its own tests.
const padMock = vi.fn((ts: Buffer) => ts)
vi.mock('../src/ts-continuity', () => ({
  padContinuity: (ts: Buffer) => padMock(ts),
}))

/**
 * Reads the timestamp offsets from the ffmpeg arguments: `-itsoffset` preceding the first (video)
 * and second (audio) `-i`, and `-output_ts_offset` placed after the last `-i`.
 */
function timestampOffsets(args: string[]): {
  video: string | null
  audio: string | null
  output: string | null
} {
  const videoIdx = args.indexOf('-i')
  const audioIdx = args.indexOf('-i', videoIdx + 1)
  const itsoffsetBefore = (i: number) =>
    args[i - 2] === '-itsoffset' ? args[i - 1] : null
  const outputIdx = args.indexOf('-output_ts_offset')
  return {
    video: itsoffsetBefore(videoIdx),
    audio: itsoffsetBefore(audioIdx),
    output: outputIdx > audioIdx ? args[outputIdx + 1] : null,
  }
}

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:URI="https://a.example/audio.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="d",DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028",RESOLUTION=1920x1080,AUDIO="234"',
  'https://v.example/video.m3u8',
  '',
].join('\n')

/** fMP4-like media playlist with 3 segments (with init). `durations` overrides EXTINF. */
function mediaPlaylist(
  prefix: string,
  durations: number[] = [5, 5, 2.5]
): string {
  return [
    '#EXTM3U',
    `#EXT-X-MAP:URI="${prefix}-init"`,
    ...durations.flatMap((d, i) => [
      `#EXTINF:${d.toFixed(3)},`,
      `${prefix}${String(i)}`,
    ]),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
}

const bodies: Record<string, string> = {
  'https://f.example/master.m3u8': MASTER,
  'https://v.example/video.m3u8': mediaPlaylist('https://v.example/s'),
  'https://a.example/audio.m3u8': mediaPlaylist('https://a.example/s'),
}

let root: string

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    dataDir: root,
    ytdlpTimeoutMs: 1000,
    ytdlpMaxResolves: 3,
    liveRelayIdleTtlMs: 60_000,
    liveRelayMaxBytes: 10 * 1024 * 1024 * 1024,
    vodPrefetchWindow: 4,
    vodPrefetchConcurrency: 3,
    ...overrides,
  } as AppConfig
}

/** Timestamp offsets passed to each fake ffmpeg call, ordered by the output offset. */
function muxOffsets(): ReturnType<typeof timestampOffsets>[] {
  return spawnMock.mock.calls
    .map(([, args]) => timestampOffsets(args))
    .toSorted((a, b) => Number(a.output) - Number(b.output))
}

/**
 * Replaces fetch so each video segment fetch stays pending until `release(k)`.
 * `started` lists segment indices in the order their production began.
 */
function holdVideoSegments() {
  const started: number[] = []
  const gates = new Map<number, () => void>()
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const match = /^https:\/\/v\.example\/s(\d+)$/.exec(url)
      if (!match) {
        return Promise.resolve(new Response(bodies[url] ?? `bytes:${url}|`))
      }
      const k = Number(match[1])
      started.push(k)
      return new Promise<Response>((resolve) => {
        gates.set(k, () => {
          resolve(new Response(`bytes:${url}|`))
        })
      })
    })
  )
  return {
    started,
    release: (k: number) => {
      const gate = gates.get(k)
      assert.ok(gate, `segment ${String(k)} was not started`)
      gate()
    },
  }
}

/** Installs 10-segment video and audio playlists. */
function useLongPlaylists(): void {
  const durations = Array.from({ length: 10 }, () => 5)
  bodies['https://v.example/video.m3u8'] = mediaPlaylist(
    'https://v.example/s',
    durations
  )
  bodies['https://a.example/audio.m3u8'] = mediaPlaylist(
    'https://a.example/s',
    durations
  )
}

async function prepareRelay(
  overrides: Partial<AppConfig> = {}
): Promise<string> {
  const { ensureVodRelay } = await import('../src/vod-relay')
  const outDir = path.join(root, 'testVideo01')
  await ensureVodRelay(
    makeConfig(overrides),
    'testVideo01',
    outDir,
    'https://f.example/master.m3u8'
  )
  return outDir
}

beforeEach(() => {
  spawnMock.mockClear()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-vod-relay-test-'))
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(new Response(bodies[url] ?? `bytes:${url}|`))
    )
  )
})

afterEach(async () => {
  vi.unstubAllGlobals()
  bodies['https://v.example/video.m3u8'] = mediaPlaylist('https://v.example/s')
  bodies['https://a.example/audio.m3u8'] = mediaPlaylist('https://a.example/s')
  const { stopVodRelay } = await import('../src/vod-relay')
  await stopVodRelay('testVideo01')
  await stopVodRelay('testVideo02')
  fs.rmSync(root, { recursive: true, force: true })
})

test('parseMediaPlaylist reads the init segment, resolves relative URIs and rejects byte ranges', async () => {
  const { parseMediaPlaylist } = await import('../src/vod-relay')
  const parsed = parseMediaPlaylist(
    '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5.0,\nseg0.ts\n',
    'https://h.example/dir/list.m3u8'
  )
  assert.equal(parsed.init, 'https://h.example/dir/init.mp4')
  assert.deepEqual(parsed.segments, [
    { url: 'https://h.example/dir/seg0.ts', duration: 5 },
  ])
  assert.throws(() =>
    parseMediaPlaylist(
      '#EXTM3U\n#EXTINF:5.0,\n#EXT-X-BYTERANGE:10@0\nseg0.ts\n',
      'https://h.example/x.m3u8'
    )
  )
  assert.throws(() =>
    parseMediaPlaylist('#EXTM3U\n#EXTINF:5.0,\nhttp://h/x.ts\n', 'https://h/')
  )
})

test('buildVodPlaylist declares no discontinuity between segments', async () => {
  const { buildVodPlaylist } = await import('../src/vod-relay')

  assert.equal(
    buildVodPlaylist([{ duration: 5 }, { duration: 4.5 }, { duration: 3 }]),
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:5',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:5.000,',
      'seg0.ts',
      '#EXTINF:4.500,',
      'seg1.ts',
      '#EXTINF:3.000,',
      'seg2.ts',
      '#EXT-X-ENDLIST',
      '',
    ].join('\n')
  )
})

test('ensureVodRelay serves a complete VOD playlist (ENDLIST, source durations) without muxing anything yet', async () => {
  const { ensureVodRelay } = await import('../src/vod-relay')
  const outDir = path.join(root, 'testVideo01')
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const result = await ensureVodRelay(
    makeConfig(),
    'testVideo01',
    outDir,
    'https://f.example/master.m3u8'
  )
  assert.ok('outDir' in result)
  const record = output.mock.calls
    .map(([line]) => parseLogRecord(line as string))
    .find((entry) => entry.event === 'relay.vod.preparation.completed')
  assert.ok(record)
  assert.equal(record.video_id, 'testVideo01')
  assert.ok(record.operation_id)
  assert.equal(record.segment_count, 3)
  assert.ok(typeof record.duration_ms === 'number' && record.duration_ms >= 0)
  output.mockRestore()
  const playlist = fs.readFileSync(path.join(outDir, 'live.m3u8'), 'utf8')
  assert.ok(playlist.includes('#EXT-X-PLAYLIST-TYPE:VOD'))
  assert.ok(playlist.includes('#EXT-X-ENDLIST'))
  assert.ok(playlist.includes('#EXT-X-TARGETDURATION:5'))
  assert.ok(playlist.includes('#EXTINF:2.500,\nseg2.ts'))
  assert.equal(spawnMock.mock.calls.length, 0)
})

test('ensureVodSegment muxes one segment on demand (init prepended), shares concurrent requests and prefetches the following segments', async () => {
  const { ensureVodRelay, ensureVodSegment } = await import('../src/vod-relay')
  const outDir = path.join(root, 'testVideo01')
  await ensureVodRelay(
    makeConfig(),
    'testVideo01',
    outDir,
    'https://f.example/master.m3u8'
  )

  const [a, b] = await Promise.all([
    ensureVodSegment('testVideo01', 0),
    ensureVodSegment('testVideo01', 0),
  ])
  assert.equal(a, path.join(outDir, 'seg0.ts'))
  assert.equal(a, b)
  assert.equal(
    fs.readFileSync(a, 'utf8'),
    'bytes:https://v.example/s-init|bytes:https://v.example/s0|' +
      'bytes:https://a.example/s-init|bytes:https://a.example/s0|'
  )
  await vi.waitFor(() => {
    assert.equal(spawnMock.mock.calls.length, 3)
  })
  assert.deepEqual(muxOffsets(), [
    { video: null, audio: '0.000', output: '1.000' },
    { video: null, audio: '0.000', output: '6.000' },
    { video: null, audio: '0.000', output: '11.000' },
  ])
  assert.ok(!spawnMock.mock.calls[0][1].includes('-copyts'))
  // Prefetched segments 1 and 2 are also created. No temporary work files remain.
  await vi.waitFor(() => {
    assert.ok(fs.existsSync(path.join(outDir, 'seg1.ts')))
    assert.ok(fs.existsSync(path.join(outDir, 'seg2.ts')))
    assert.ok(fs.readdirSync(outDir).every((n) => !/\.(src|tmp)$/.test(n)))
  })
  assert.equal(spawnMock.mock.calls.length, 3)

  assert.equal(await ensureVodSegment('testVideo01', 3), null)
  assert.equal(await ensureVodSegment('unknownVid1', 0), null)
})

test('ensureVodSegment rejects and leaves no file when padding fails', async () => {
  const { ensureVodSegment } = await import('../src/vod-relay')
  const outDir = await prepareRelay({ vodPrefetchWindow: 0 })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  padMock.mockImplementationOnce(() => {
    throw new Error('missing TS sync byte at offset 0')
  })

  await assert.rejects(ensureVodSegment('testVideo01', 0), {
    message: 'missing TS sync byte at offset 0',
  })
  assert.deepEqual(fs.readdirSync(outDir), ['live.m3u8'])
  vi.restoreAllMocks()
})

test('ensureVodSegment shifts the whole segment by its video start and keeps only the video/audio EXTINF difference on the audio input', async () => {
  bodies['https://a.example/audio.m3u8'] = mediaPlaylist(
    'https://a.example/s',
    [5.2, 4.8, 2.5]
  )
  const { ensureVodRelay, ensureVodSegment } = await import('../src/vod-relay')
  const outDir = path.join(root, 'testVideo02')
  await ensureVodRelay(
    makeConfig(),
    'testVideo02',
    outDir,
    'https://f.example/master.m3u8'
  )

  await ensureVodSegment('testVideo02', 0)
  await vi.waitFor(() => {
    assert.equal(spawnMock.mock.calls.length, 3)
  })
  assert.deepEqual(muxOffsets(), [
    { video: null, audio: '0.000', output: '1.000' },
    { video: null, audio: '0.200', output: '6.000' },
    { video: null, audio: '0.000', output: '11.000' },
  ])

  bodies['https://a.example/audio.m3u8'] = mediaPlaylist('https://a.example/s')
})

test('ensureVodSegment serves a shifted, padded copy that concurrent requests share', async () => {
  const { ensureVodSegment } = await import('../src/vod-relay')
  const outDir = await prepareRelay({ vodPrefetchWindow: 0 })
  padMock.mockClear()

  const [a, b] = await Promise.all([
    ensureVodSegment('testVideo01', 0, 6.45),
    ensureVodSegment('testVideo01', 0, 6.45),
  ])
  assert.equal(a, path.join(outDir, 'seg0.shift6450.ts'))
  assert.equal(b, a)
  assert.equal(await ensureVodSegment('testVideo01', 0, 6.45), a)
  assert.equal(spawnMock.mock.calls.length, 2)
  const args = spawnMock.mock.calls[1][1]
  assert.deepEqual(args.slice(args.indexOf('-copyts'), args.indexOf('-map')), [
    '-copyts',
    '-itsoffset',
    '6.450',
    '-i',
    path.join(outDir, 'seg0.ts'),
  ])
  assert.equal(padMock.mock.calls.length, 2)
  assert.deepEqual(
    fs.readdirSync(outDir).toSorted((a, b) => a.localeCompare(b)),
    ['live.m3u8', 'seg0.shift6450.ts', 'seg0.ts']
  )
})

test('ensureVodSegment runs one timestamp shift at a time', async () => {
  const { ensureVodSegment } = await import('../src/vod-relay')
  await prepareRelay({ vodPrefetchWindow: 0 })
  let running = 0
  let most = 0
  const original = spawnMock.getMockImplementation()
  assert.ok(original)
  spawnMock.mockImplementation((command, args) => {
    const child = original(command, args)
    if (args.includes('-copyts')) {
      most = Math.max(most, ++running)
      child.once('close', () => running--)
    }
    return child
  })
  try {
    await Promise.all(
      [0, 1, 2].map((i) => ensureVodSegment('testVideo01', i, 6.45))
    )
  } finally {
    spawnMock.mockImplementation(original)
  }
  assert.equal(most, 1)
})

test('stopVodRelay waits for a shift whose segment is still being muxed', async () => {
  const { ensureVodSegment, stopVodRelay } = await import('../src/vod-relay')
  const outDir = await prepareRelay({ vodPrefetchWindow: 0 })
  const { release } = holdVideoSegments()

  const requested = ensureVodSegment('testVideo01', 0, 6.45)
  const stopped = stopVodRelay('testVideo01')
  release(0)
  await requested
  await stopped

  assert.ok(!fs.existsSync(outDir))
})

test('ensureVodRelay returns an error when the video and audio segment counts differ', async () => {
  bodies['https://a.example/audio.m3u8'] =
    '#EXTM3U\n#EXTINF:5.0,\nhttps://a.example/only\n'
  const { ensureVodRelay } = await import('../src/vod-relay')
  const outDir = path.join(root, 'testVideo01')
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const result = await ensureVodRelay(
    makeConfig(),
    'testVideo01',
    outDir,
    'https://f.example/master.m3u8'
  )
  assert.ok('error' in result)
  assert.ok(!fs.existsSync(outDir))
  const record = output.mock.calls
    .map(([line]) => parseLogRecord(line as string))
    .find((entry) => entry.event === 'relay.vod.preparation.failed')
  assert.ok(record)
  assert.equal(record.video_id, 'testVideo01')
  assert.ok(record.operation_id)
  assert.ok(typeof record.duration_ms === 'number' && record.duration_ms >= 0)
  const error = record.error as Record<string, unknown>
  assert.equal(error.type, 'Error')
  assert.equal(error.message, 'video and audio segment counts differ')
  output.mockRestore()
  bodies['https://a.example/audio.m3u8'] = mediaPlaylist('https://a.example/s')
})

test('evictVodRelays drops idle relays and the least recently used one when over the size cap', async () => {
  const { ensureVodRelay, ensureVodSegment, evictVodRelays } =
    await import('../src/vod-relay')
  const dirs = ['testVideo01', 'testVideo02'].map((id) => path.join(root, id))
  await ensureVodRelay(
    makeConfig(),
    'testVideo01',
    dirs[0],
    'https://f.example/master.m3u8'
  )
  await ensureVodSegment('testVideo01', 0)
  await ensureVodRelay(
    makeConfig(),
    'testVideo02',
    dirs[1],
    'https://f.example/master.m3u8'
  )

  await evictVodRelays(makeConfig({ liveRelayMaxBytes: 1 }))
  assert.ok(!fs.existsSync(dirs[0]))
  assert.ok(fs.existsSync(dirs[1]))

  await evictVodRelays(makeConfig({ liveRelayIdleTtlMs: 0 }))
  assert.ok(!fs.existsSync(dirs[1]))
})

test('ensureVodSegment drops the relay when a source segment fetch returns 403 so the next request re-resolves', async () => {
  const { ensureVodRelay, ensureVodSegment, getVodRelay, stopVodRelay } =
    await import('../src/vod-relay')
  const outDir = path.join(root, 'testVideo01')
  await ensureVodRelay(
    makeConfig(),
    'testVideo01',
    outDir,
    'https://f.example/master.m3u8'
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response('denied', { status: 403 })))
  )

  await assert.rejects(ensureVodSegment('testVideo01', 0))
  await stopVodRelay('testVideo01')
  const { dropResolution } = await import('../src/live-resolve')
  assert.deepEqual(vi.mocked(dropResolution).mock.calls, [['testVideo01']])
  assert.equal(getVodRelay('testVideo01'), null)
  assert.ok(!fs.existsSync(outDir))
})

test('ensureVodSegment starts the following window with at most the configured prefetch concurrency', async () => {
  useLongPlaylists()
  const { ensureVodSegment } = await import('../src/vod-relay')
  await prepareRelay({
    vodPrefetchWindow: 4,
    vodPrefetchConcurrency: 3,
  })
  const { started, release } = holdVideoSegments()

  const requested = ensureVodSegment('testVideo01', 2)
  assert.deepEqual(started, [2, 3, 4, 5])

  release(3)
  await vi.waitFor(() => {
    assert.deepEqual(started, [2, 3, 4, 5, 6])
  })
  for (const k of [2, 4, 5, 6]) release(k)
  await requested
  await vi.waitFor(() => {
    assert.ok(
      fs.existsSync(path.join(root, 'testVideo01', 'seg6.ts')),
      'segment 6 was produced'
    )
  })
  assert.deepEqual(started, [2, 3, 4, 5, 6])
})

test('ensureVodSegment starts the requested segment immediately and drops the unstarted window of an earlier request', async () => {
  useLongPlaylists()
  const { ensureVodSegment } = await import('../src/vod-relay')
  await prepareRelay({
    vodPrefetchWindow: 4,
    vodPrefetchConcurrency: 3,
  })
  const { started, release } = holdVideoSegments()

  const first = ensureVodSegment('testVideo01', 0)
  assert.deepEqual(started, [0, 1, 2, 3])
  const seek = ensureVodSegment('testVideo01', 8)
  assert.deepEqual(started, [0, 1, 2, 3, 8])

  release(1)
  await vi.waitFor(() => {
    assert.deepEqual(started, [0, 1, 2, 3, 8, 9])
  })
  for (const k of [0, 2, 3, 8, 9]) release(k)
  await Promise.all([first, seek])
  assert.ok(!started.includes(4))
})

test('ensureVodSegment never prefetches past the end of the playlist', async () => {
  const { ensureVodSegment } = await import('../src/vod-relay')
  await prepareRelay({ vodPrefetchWindow: 32 })
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  await ensureVodSegment('testVideo01', 1)
  await vi.waitFor(() => {
    assert.equal(spawnMock.mock.calls.length, 2)
  })
  assert.equal(output.mock.calls.length, 0)
  output.mockRestore()
})

test('ensureVodSegment does not prefetch when the window is 0', async () => {
  const { ensureVodSegment } = await import('../src/vod-relay')
  await prepareRelay({ vodPrefetchWindow: 0 })

  await ensureVodSegment('testVideo01', 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(spawnMock.mock.calls.length, 1)
})

test('ensureVodSegment resolves the requested segment and warns when a prefetch fails', async () => {
  const { ensureVodSegment } = await import('../src/vod-relay')
  await prepareRelay({ vodPrefetchWindow: 1 })
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        url === 'https://v.example/s1'
          ? new Response('busy', { status: 503 })
          : new Response(`bytes:${url}|`)
      )
    )
  )
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const file = await ensureVodSegment('testVideo01', 0)
  assert.equal(file, path.join(root, 'testVideo01', 'seg0.ts'))
  await vi.waitFor(() => {
    const record = output.mock.calls
      .map(([line]) => parseLogRecord(line as string))
      .find((entry) => entry.event === 'relay.vod.segment.prefetch_failed')
    assert.ok(record)
    assert.equal(record.segment_index, 1)
  })
  output.mockRestore()
})

test('ensureVodSegment fetches each segment once for overlapping requests', async () => {
  useLongPlaylists()
  const { ensureVodSegment } = await import('../src/vod-relay')
  await prepareRelay()
  const fetchMock = vi.mocked(fetch)
  fetchMock.mockClear()

  await Promise.all([
    ensureVodSegment('testVideo01', 0),
    ensureVodSegment('testVideo01', 1),
    ensureVodSegment('testVideo01', 0),
  ])
  await vi.waitFor(() => {
    assert.ok(
      fs.existsSync(path.join(root, 'testVideo01', 'seg4.ts')),
      'window of the last request was produced'
    )
  })
  const videoFetches = fetchMock.mock.calls
    .map(([url]) => url as string)
    .filter((url) => /^https:\/\/v\.example\/s\d+$/.test(url))
  assert.equal(new Set(videoFetches).size, videoFetches.length)
})

test('stopVodRelay during prefetch waits for started work, starts nothing new and removes the directory', async () => {
  useLongPlaylists()
  const { ensureVodSegment, stopVodRelay } = await import('../src/vod-relay')
  const outDir = await prepareRelay({
    vodPrefetchWindow: 4,
    vodPrefetchConcurrency: 3,
  })
  const { started, release } = holdVideoSegments()

  const requested = ensureVodSegment('testVideo01', 0)
  assert.deepEqual(started, [0, 1, 2, 3])
  const stopped = stopVodRelay('testVideo01')
  for (const k of [0, 1, 2, 3]) release(k)
  await stopped
  await requested

  assert.deepEqual(started, [0, 1, 2, 3])
  assert.ok(!fs.existsSync(outDir))
})

test('a DASH relay cuts the overlapping audio fragments to each video fragment', async () => {
  const files: Record<string, Buffer> = {
    'https://g.example/video': dashFile(
      [
        { duration: 5, data: '[v0]' },
        { duration: 5, data: '[v1]' },
        { duration: 4, data: '[v2]' },
      ],
      'video'
    ).bytes,
    'https://g.example/audio': dashFile(
      [
        { duration: 8, data: '[a0]' },
        { duration: 6.5, data: '[a1]' },
      ],
      'audio'
    ).bytes,
  }
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get('range') ?? ''
      const [, first, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? []
      return Promise.resolve(
        new Response(
          new Uint8Array(files[url].subarray(Number(first), Number(end) + 1)),
          { status: 206 }
        )
      )
    })
  )
  const { ensureVodRelay, ensureVodSegment } = await import('../src/vod-relay')
  const outDir = path.join(root, 'testVideo01')
  await ensureVodRelay(
    makeConfig({ vodPrefetchWindow: 0 }),
    'testVideo01',
    outDir,
    {
      videoUrl: 'https://g.example/video',
      audioUrl: 'https://g.example/audio',
    }
  )

  const bodies = []
  for (const k of [0, 1, 2]) {
    const file = await ensureVodSegment('testVideo01', k)
    assert.ok(file)
    bodies.push(fs.readFileSync(file, 'latin1').replaceAll(/[^[\]av0-9]/g, ''))
  }

  const { getRelayHistory, getRelayKind } = await import('../src/relay-history')
  assert.equal(getRelayKind(root, 'testVideo01'), 'dash')
  // Older versions read the entry as a `vod` relay instead of rejecting the file.
  assert.equal(getRelayHistory(root, 'testVideo01')?.kind, 'vod')

  // The fake ffmpeg concatenates its inputs: each is an init segment followed by fragments.
  assert.deepEqual(
    bodies.map((body) => body.match(/\[[av]\d\]/g)),
    [
      ['[v0]', '[a0]'],
      ['[v1]', '[a0]', '[a1]'],
      ['[v2]', '[a1]'],
    ]
  )
  const cuts = spawnMock.mock.calls.map(([, args]) => {
    const audio = args.indexOf('-i', args.indexOf('-i') + 1)
    const before = args.slice(args.indexOf('-i') + 2, audio)
    const after = args.slice(audio + 2)
    return {
      input: before.slice(before.indexOf('-ss')),
      output: timestampOffsets(args).output,
      rebased: after.includes('setts=pts=PTS-STARTPTS:dts=DTS-STARTPTS'),
    }
  })
  assert.deepEqual(cuts, [
    { input: ['-ss', '0.000', '-t', '5.000'], output: '1.000', rebased: true },
    { input: ['-ss', '5.000', '-t', '5.000'], output: '6.000', rebased: true },
    { input: ['-ss', '2.000'], output: '11.000', rebased: true },
  ])
})
