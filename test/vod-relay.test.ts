import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test, vi } from 'vitest'
import type { AppConfig } from '../src/config'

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
    ytdlpTimeoutMs: 1000,
    liveRelayIdleTtlMs: 60_000,
    liveRelayMaxBytes: 10 * 1024 * 1024 * 1024,
    ...overrides,
  } as AppConfig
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

test('buildVodPlaylist marks the boundaries between independently muxed TS segments', async () => {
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
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:4.500,',
      'seg1.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:3.000,',
      'seg2.ts',
      '#EXT-X-ENDLIST',
      '',
    ].join('\n')
  )
  assert.ok(
    !buildVodPlaylist([{ duration: 5 }]).includes('#EXT-X-DISCONTINUITY')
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

test('ensureVodSegment muxes one segment on demand (init prepended), shares concurrent requests and prefetches the next', async () => {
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
    assert.equal(spawnMock.mock.calls.length, 2)
  })
  assert.deepEqual(
    spawnMock.mock.calls.map(([, args]) => timestampOffsets(args)),
    [
      { video: null, audio: '0.000', output: '0.000' },
      { video: null, audio: '0.000', output: '5.000' },
    ]
  )
  assert.ok(!spawnMock.mock.calls[0][1].includes('-copyts'))
  // Prefetched segment 1 is also created. No temporary work files remain.
  await vi.waitFor(() => {
    assert.ok(fs.existsSync(path.join(outDir, 'seg1.ts')))
  })
  assert.equal(spawnMock.mock.calls.length, 2)
  assert.ok(fs.readdirSync(outDir).every((n) => !/\.(src|tmp)$/.test(n)))

  assert.equal(await ensureVodSegment('testVideo01', 3), null)
  assert.equal(await ensureVodSegment('unknownVid1', 0), null)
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

  await ensureVodSegment('testVideo02', 2)
  await vi.waitFor(() => {
    assert.ok(fs.existsSync(path.join(outDir, 'seg2.ts')))
  })
  assert.deepEqual(
    spawnMock.mock.calls.map(([, args]) => timestampOffsets(args)),
    [{ video: null, audio: '0.000', output: '10.000' }]
  )

  await ensureVodSegment('testVideo02', 1)
  assert.deepEqual(timestampOffsets(spawnMock.mock.calls[1][1]), {
    video: null,
    audio: '0.200',
    output: '5.000',
  })

  bodies['https://a.example/audio.m3u8'] = mediaPlaylist('https://a.example/s')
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
  assert.equal(getVodRelay('testVideo01'), null)
  assert.ok(!fs.existsSync(outDir))
})
