import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  test,
  vi,
} from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { createApp } from '../src/app'
import type { AppConfig } from '../src/config'
import {
  ensureLiveRelay,
  liveRelayDirFor,
  rebuildLiveRelay,
} from '../src/live-relay'
import {
  hasFreshResolution,
  isResolutionHeld,
  isVideoUnplayable,
  resolveVideoInfo,
} from '../src/live-resolve'
import { buildManifest, persistSlotState } from '../src/manifest-store'
import {
  resetPlaceholderForTests,
  placeholderMediaDir,
} from '../src/placeholder'
import { primeManifestCacheForTests } from '../src/refresh'
import { YtdlpError } from '../src/ytdlp'
import { checkVod } from '../src/vod-check'

/** Parses a JSON log line as an object so field assertions can use it. */
function parseLogRecord(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line)
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
  return parsed as Record<string, unknown>
}

// The isLive check (resolveVideoInfo) and Live proxy republishing (ensureLiveRelay)
// depend on the real yt-dlp / ffmpeg,
// so they are mocked in tests that verify the Media Endpoint's mode branching itself.
// liveRelayDirFor / touchLiveRelay / stopLiveRelay are verified against the real filesystem,
// so they keep the original implementation (partial mock).
vi.mock('../src/live-resolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/live-resolve')>()
  return {
    ...actual,
    resolveVideoInfo: vi.fn(),
    isResolutionHeld: vi.fn(actual.isResolutionHeld),
    isVideoUnplayable: vi.fn(actual.isVideoUnplayable),
    hasFreshResolution: vi.fn(actual.hasFreshResolution),
  }
})
vi.mock('../src/vod-check', () => ({ checkVod: vi.fn() }))
vi.mock('../src/live-relay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/live-relay')>()
  return { ...actual, ensureLiveRelay: vi.fn(), rebuildLiveRelay: vi.fn() }
})

beforeEach(() => {
  // Treated as VOD (non-Live) by default. Tests that depend on the Live check override this themselves.
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: null,
    hlsIsMaster: false,
  })
  vi.mocked(ensureLiveRelay).mockResolvedValue({
    error: 'ensureLiveRelay is not configured for this test',
  })
  vi.mocked(rebuildLiveRelay).mockResolvedValue('refused')
})

afterEach(() => {
  vi.mocked(resolveVideoInfo).mockReset()
  vi.mocked(ensureLiveRelay).mockReset()
  vi.mocked(rebuildLiveRelay).mockReset()
})

let server: Server
let baseUrl: string
let dataDir: string

const config: AppConfig = {
  port: 0,
  configPath: 'test-config',
  dataDir: '',
  adminToken: 'secret-token',
  ytdlpPath: 'yt-dlp',
  defaultMaxSlots: 100,
  ytdlpTimeoutMs: 1000,
  ytdlpMaxResolves: 3,
  ytdlpPotBaseUrl: null,
  ytdlpCookiesFile: null,
  ytdlpCookiesTimeoutMs: 35_000,
  // Use a long TTL and seed the memory cache directly with primeManifestCacheForTests(), so a real yt-dlp
  // is never launched via GET /manifest.json during tests.
  manifestCacheTtlMs: 60_000,
  vodResolveCacheTtlMs: 60_000,
  manifestRetryDelayMs: 30_000,
  vodDelivery: 'redirect',
  liveDelivery: 'redirect',
  deliveryFallback: 'none',
  vodBackgroundCache: false,
  placeholderPlaylist: false,
  placeholderFailureDisconnect: false,
  liveRelayOutDir: '',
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
  playlists: [{ playlistId: 'pl1', displayName: 'Test Playlist' }],
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-route-test-'))
  config.dataDir = dataDir
  config.liveRelayOutDir = path.join(dataDir, 'live')
  config.mediaCacheDir = path.join(dataDir, 'cache')

  // Pre-create the slot mapping and Manifest cache
  // (running yt-dlp itself is covered by other tests, so it is not needed here).
  // Position 1 (liveVideo01) goes through the real liveRelayDirFor() (which validates the videoId format);
  // it is assigned a videoId in the YouTube videoId format (11 characters), only for the live-relay route tests.
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [
      { id: 'v1', title: 'Track 1', duration: 100 },
      { id: 'liveVideo01', title: 'Live Track', duration: 100 },
    ],
    Date.now()
  )
  persistSlotState(dataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(config)
  // Test-only route to verify that the trust proxy setting (config.trustProxy) is reflected in req.ip.
  // Use a single-segment path so it does not collide with existing two-segment dynamic routes such as
  // "/:playlistId/:positionFile" (mediaRouter).
  app.get('/__test-ip', (req, res) => {
    res.status(200).json({ ip: req.ip })
  })
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err)
      else resolve()
    })
  })
  fs.rmSync(dataDir, { recursive: true, force: true })
})

/** The production pair that replaced the old VOD `relay-redirect` + live `redirect`. */
const PRODUCTION_VOD: Partial<DeliverySettings> = {
  vodDelivery: 'relay',
  liveDelivery: 'redirect',
  deliveryFallback: 'youtube',
}

type DeliverySettings = Pick<
  AppConfig,
  'vodDelivery' | 'liveDelivery' | 'deliveryFallback' | 'vodBackgroundCache'
>

async function requestPositionWithModes(
  delivery: Partial<DeliverySettings>,
  overrides: Partial<Pick<AppConfig, 'mediaCacheDir' | 'ytdlpPath'>> = {}
): Promise<{ status: number; location: string | null }> {
  const previous: Partial<AppConfig> = { ...config }
  Object.assign(config, delivery, overrides)

  try {
    const response = await fetch(`${baseUrl}/pl1/0.mp4`, { redirect: 'manual' })
    return {
      status: response.status,
      location: response.headers.get('location'),
    }
  } finally {
    Object.assign(config, previous)
  }
}

test('req.ip reflects X-Forwarded-For when trust proxy is configured', async () => {
  const res = await fetch(`${baseUrl}/__test-ip`, {
    headers: { 'X-Forwarded-For': '203.0.113.1' },
  })
  const body = (await res.json()) as { ip: string }
  assert.equal(body.ip, '203.0.113.1')
})

test('GET /health is public (no Authorization required)', async () => {
  const res = await fetch(`${baseUrl}/health`)
  assert.equal(res.status, 200)
})

test('HTTP request logs share the generated response request ID and omit the raw path', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    const res = await fetch(`${baseUrl}/__test-ip?token=private-value`, {
      headers: { 'X-Request-Id': 'untrusted-request-id' },
    })
    const requestId = res.headers.get('x-request-id')
    assert.ok(requestId)
    assert.notEqual(requestId, 'untrusted-request-id')

    const records = output.mock.calls.map(([line]) =>
      parseLogRecord(line as string)
    )
    const requestLog = records.find(
      (record) => record.event === 'http.request.completed'
    )
    assert.ok(requestLog)
    assert.equal(requestLog.request_id, requestId)
    assert.equal(requestLog.route, '/__test-ip')
    assert.equal(requestLog.method, 'GET')
    assert.equal(requestLog.status_code, 200)
    assert.ok(
      typeof requestLog.duration_ms === 'number' && requestLog.duration_ms >= 0
    )
    assert.ok(
      output.mock.calls.every(
        ([line]) => !(line as string).includes('private-value')
      )
    )
    assert.ok(
      output.mock.calls.every(([line]) => !(line as string).includes('?token='))
    )
  } finally {
    output.mockRestore()
  }
})

test('successful health checks do not emit request completion logs', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    const res = await fetch(`${baseUrl}/health`)
    assert.equal(res.status, 200)
    assert.ok(res.headers.get('x-request-id'))
    assert.equal(output.mock.calls.length, 0)
  } finally {
    output.mockRestore()
  }
})

test('media delivery and HTTP completion logs share request and operation IDs', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    const res = await fetch(`${baseUrl}/pl1/0.mp4`, { redirect: 'manual' })
    assert.equal(res.status, 302)

    const records = output.mock.calls.map(([line]) =>
      parseLogRecord(line as string)
    )
    const requestLog = records.find(
      (record) => record.event === 'http.request.completed'
    )
    const deliveryLog = records.find(
      (record) => record.event === 'media.delivery.completed'
    )
    assert.ok(requestLog)
    assert.ok(deliveryLog)
    assert.equal(deliveryLog.request_id, requestLog.request_id)
    assert.ok(deliveryLog.operation_id)
    assert.ok(
      typeof deliveryLog.duration_ms === 'number' &&
        deliveryLog.duration_ms >= 0
    )
  } finally {
    output.mockRestore()
  }
})

test('Express parser errors are logged with a request ID and preserve their status', async () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const res = await fetch(`${baseUrl}/admin/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    })
    assert.equal(res.status, 400)
    const requestId = res.headers.get('x-request-id')
    assert.ok(requestId)
    const records = output.mock.calls.flatMap(([line]) => {
      try {
        return [JSON.parse(line as string) as Record<string, unknown>]
      } catch {
        return []
      }
    })
    const errorLog = records.find(
      (record) => record.event === 'http.request.failed'
    )
    assert.ok(errorLog)
    assert.equal(errorLog.request_id, requestId)
    assert.equal(errorLog.route, 'unmatched')
  } finally {
    output.mockRestore()
  }
})

test('GET /:playlistId/manifest.json is public and returns the cached manifest', async () => {
  const res = await fetch(`${baseUrl}/pl1/manifest.json`)
  assert.equal(res.status, 200, 'manifest.json must NOT require Authorization')
  const body = (await res.json()) as { playlistId: string; tracks: unknown[] }
  assert.equal(body.playlistId, 'pl1')
  assert.equal(body.tracks.length, 2)
})

test('GET /:playlistId/:position.mp4 is public and redirects to the canonical YouTube watch URL', async () => {
  const res = await fetch(`${baseUrl}/pl1/0.mp4`, { redirect: 'manual' })
  assert.equal(res.status, 302, 'media redirect must NOT require Authorization')
  assert.equal(
    res.headers.get('location'),
    'https://www.youtube.com/watch?v=v1'
  )
})

test('GET /:playlistId/:position answers the same as the .mp4 form', async () => {
  for (const path_ of ['/pl1/0', '/pl1/0.mp4']) {
    const res = await fetch(`${baseUrl}${path_}`, { redirect: 'manual' })
    assert.equal(res.status, 302, path_)
    assert.equal(
      res.headers.get('location'),
      'https://www.youtube.com/watch?v=v1',
      path_
    )
  }
})

test('GET /:playlistId/:position returns 404 for a malformed position', async () => {
  for (const file of ['abc', '0.mp3', '0.mp4.mp4', '.mp4']) {
    const res = await fetch(`${baseUrl}/pl1/${file}`, { redirect: 'manual' })
    assert.equal(res.status, 404, file)
  }
})

test('GET / advertises the media endpoint without a suffix', async () => {
  const res = await fetch(`${baseUrl}/`)
  const body = (await res.json()) as { endpoints: { media: string } }
  assert.equal(body.endpoints.media, '/:playlistId/:position')
})

test('GET /:playlistId/:position/live/:file serves the live-relay file and updates its lastAccessedAt', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const outDir = liveRelayDirFor(config, 'liveVideo01')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'live.m3u8'), '#EXTM3U')
  try {
    const res = await fetch(`${baseUrl}/pl1/1/live/live.m3u8`)
    assert.equal(res.status, 200)
    assert.equal(await res.text(), '#EXTM3U')
    assert.ok(
      output.mock.calls.every(
        ([line]) => !(line as string).includes('http.request.completed')
      )
    )
  } finally {
    output.mockRestore()
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position/live/:file returns 404 for a file name outside the live.m3u8/live<N>.ts pattern', async () => {
  const outDir = liveRelayDirFor(config, 'liveVideo01')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'live.m3u8'), '#EXTM3U')
  try {
    const res = await fetch(
      `${baseUrl}/pl1/1/live/${encodeURIComponent('../../etc/passwd')}`
    )
    assert.equal(res.status, 404)
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position/live/:file returns 404 when the live-relay file does not exist', async () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const res = await fetch(`${baseUrl}/pl1/1/live/live.m3u8`)
    assert.equal(res.status, 404)
    const record = output.mock.calls
      .map(([line]) => parseLogRecord(line as string))
      .find((entry) => entry.event === 'http.request.completed')
    assert.ok(record)
    assert.equal(record.route, '/:playlistId/:position/live/:file')
    assert.equal(record.status_code, 404)
  } finally {
    output.mockRestore()
  }
})

test('successful segment requests are logged with a viewer tag instead of the address', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const outDir = liveRelayDirFor(config, 'liveVideo01')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'live0.ts'), 'ts')
  try {
    for (const [route, address] of [
      ['/pl1/1/live/live0.ts', '198.51.100.7'],
      ['/live/liveVideo01/live0.ts', '198.51.100.7'],
      ['/live/liveVideo01/live0.ts', '198.51.100.8'],
    ]) {
      const res = await fetch(`${baseUrl}${route}`, {
        headers: { 'CF-Connecting-IP': address },
      })
      assert.equal(res.status, 200)
      await res.text()
    }
    await vi.waitFor(() => {
      assert.equal(output.mock.calls.length, 3)
    })
    const lines = output.mock.calls.map(([line]) => line as string)
    const records = lines.map((line) => parseLogRecord(line))
    for (const record of records) {
      assert.equal(record.event, 'http.request.completed')
      assert.equal(record.segment, 'live0.ts')
      assert.equal(record.video_id, 'liveVideo01')
      assert.match(record.viewer as string, /^[\da-f]{8}$/)
    }
    assert.equal(records[0].viewer, records[1].viewer)
    assert.notEqual(records[0].viewer, records[2].viewer)
    assert.ok(lines.every((line) => !line.includes('198.51.100.')))
  } finally {
    output.mockRestore()
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('a segment that cannot be sent is still logged with its video and segment', async () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    for (const route of [
      '/pl1/1/live/live9.ts',
      '/live/liveVideo01/live9.ts',
    ]) {
      output.mockClear()
      const res = await fetch(`${baseUrl}${route}`)
      assert.equal(res.status, 404)
      await res.text()
      await vi.waitFor(() => {
        const record = output.mock.calls
          .map(([line]) => parseLogRecord(line as string))
          .find((entry) => entry.event === 'http.request.completed')
        assert.equal(record?.video_id, 'liveVideo01')
        assert.equal(record.segment, 'live9.ts')
      })
    }
  } finally {
    output.mockRestore()
  }
})

test('an abandoned segment request is logged with its video and segment', async () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const rebuild = Promise.withResolvers<'refused'>()
  vi.mocked(rebuildLiveRelay).mockReturnValue(rebuild.promise)
  try {
    const controller = new AbortController()
    const request = fetch(`${baseUrl}/live/abandoned01/seg3.ts`, {
      signal: controller.signal,
    })
    await vi.waitFor(() => {
      assert.ok(
        vi
          .mocked(rebuildLiveRelay)
          .mock.calls.some(([, videoId]) => videoId === 'abandoned01')
      )
    })
    controller.abort()
    await assert.rejects(request, { name: 'AbortError' })
    await vi.waitFor(() => {
      const record = output.mock.calls
        .map(([line]) => parseLogRecord(line as string))
        .find((entry) => entry.event === 'http.request.aborted')
      assert.equal(record?.video_id, 'abandoned01')
      assert.equal(record.segment, 'seg3.ts')
    })
  } finally {
    rebuild.resolve('refused')
    output.mockRestore()
  }
})

test('a failed relay request logs which video it was for', async () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const res = await fetch(`${baseUrl}/live/abcdefghijk/other.ts`)
    assert.equal(res.status, 404)
    const record = output.mock.calls
      .map(([line]) => parseLogRecord(line as string))
      .find((entry) => entry.event === 'http.request.completed')
    assert.equal(record?.video_id, 'abcdefghijk')
  } finally {
    output.mockRestore()
  }
})

// Dummy videoId in the real YouTube videoId format (11 characters). Not part of any Playlist; used only by tests
// for the direct-videoId endpoints (GET /video/:videoId, GET /video/:videoId.mp4).
const DIRECT_VIDEO_ID = 'dQw4w9WgXcQ'

test('GET /video/:videoId and GET /video/:videoId.mp4 are public and redirect to the canonical YouTube watch URL', async () => {
  for (const path_ of [
    `/video/${DIRECT_VIDEO_ID}`,
    `/video/${DIRECT_VIDEO_ID}.mp4`,
  ]) {
    const res = await fetch(`${baseUrl}${path_}`, { redirect: 'manual' })
    assert.equal(res.status, 302, `${path_} must NOT require Authorization`)
    assert.equal(
      res.headers.get('location'),
      `https://www.youtube.com/watch?v=${DIRECT_VIDEO_ID}`
    )
  }
})

test('GET /video/:videoId and GET /video/:videoId.mp4 return 404 for a malformed videoId', async () => {
  for (const path_ of ['/video/too-short', '/video/too-short.mp4']) {
    const res = await fetch(`${baseUrl}${path_}`)
    assert.equal(res.status, 404)
    const body = (await res.json()) as { error: string }
    assert.equal(body.error, 'invalid videoId')
  }
})

test('GET /live/:videoId/:file returns 404 for a malformed videoId', async () => {
  const res = await fetch(`${baseUrl}/live/too-short/live.m3u8`)
  assert.equal(res.status, 404)
  const body = (await res.json()) as { error: string }
  assert.equal(body.error, 'invalid videoId')
})

test('GET /live/:videoId/:file serves the live-relay file directly (videoId-keyed, no playlistId)', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const outDir = liveRelayDirFor(config, DIRECT_VIDEO_ID)
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'live.m3u8'), '#EXTM3U')
  try {
    const res = await fetch(`${baseUrl}/live/${DIRECT_VIDEO_ID}/live.m3u8`)
    assert.equal(res.status, 200)
    assert.equal(await res.text(), '#EXTM3U')
    assert.ok(
      output.mock.calls.every(
        ([line]) => !(line as string).includes('http.request.completed')
      )
    )
  } finally {
    output.mockRestore()
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('GET live playlists list segments as absolute paths on the route that served them', async () => {
  const outDir = liveRelayDirFor(config, 'liveVideo01')
  const directDir = liveRelayDirFor(config, DIRECT_VIDEO_ID)
  const playlist = '#EXTM3U\r\n#EXTINF:4.000,\r\nlive0.ts\r\n'
  for (const dir of [outDir, directDir]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'live.m3u8'), playlist)
    fs.writeFileSync(path.join(dir, 'live0.ts'), 'ts')
  }
  try {
    const viaPlaylist = await fetch(`${baseUrl}/pl1/1/live/live.m3u8`)
    assert.equal(viaPlaylist.status, 200)
    assert.equal(
      viaPlaylist.headers.get('content-type'),
      'application/vnd.apple.mpegurl'
    )
    assert.equal(
      await viaPlaylist.text(),
      '#EXTM3U\r\n#EXTINF:4.000,\r\n/pl1/1/live/live0.ts\r\n'
    )
    const viaVideo = await fetch(`${baseUrl}/live/${DIRECT_VIDEO_ID}/live.m3u8`)
    assert.equal(
      await viaVideo.text(),
      `#EXTM3U\r\n#EXTINF:4.000,\r\n/live/${DIRECT_VIDEO_ID}/live0.ts\r\n`
    )
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
    fs.rmSync(directDir, { recursive: true, force: true })
  }
})

test('segment URIs resolve to the same URL whether the base is the .mp4 URL or the redirected playlist URL', async () => {
  const outDir = liveRelayDirFor(config, 'liveVideo01')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(
    path.join(outDir, 'live.m3u8'),
    '#EXTM3U\n#EXTINF:4.000,\nlive0.ts\n'
  )
  fs.writeFileSync(path.join(outDir, 'live0.ts'), 'ts')
  try {
    const playlistUrl = `${baseUrl}/pl1/1/live/live.m3u8`
    const playlistRes = await fetch(playlistUrl)
    const text = await playlistRes.text()
    const uri = text.split('\n').find((l) => l !== '' && !l.startsWith('#'))
    assert.ok(uri)
    const viaMp4 = new URL(uri, `${baseUrl}/pl1/1.mp4`).href
    assert.equal(viaMp4, new URL(uri, playlistUrl).href)
    const segment = await fetch(viaMp4)
    assert.equal(segment.status, 200)
    assert.equal(await segment.text(), 'ts')
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('GET /video/:videoId.mp4 in relay mode redirects to the resolved HLS master manifest URL', async () => {
  const relayDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-video-relay-')
  )
  const relayConfig: AppConfig = {
    ...config,
    dataDir: relayDataDir,
    vodDelivery: 'relay',
    liveDelivery: 'relay',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })

  const app = createApp(relayConfig)
  let relayServer: Server | undefined
  try {
    relayServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = relayServer.address() as AddressInfo
    const res = await fetch(
      `http://127.0.0.1:${address.port}/video/${DIRECT_VIDEO_ID}.mp4`,
      { redirect: 'manual' }
    )
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      'https://manifest.googlevideo.com/v1/master.m3u8'
    )
  } finally {
    if (relayServer) {
      const s = relayServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(relayDataDir, { recursive: true, force: true })
  }
})

describe('GET /:playlistId/random', () => {
  async function requestRandom(playlistId: string) {
    return fetch(`${baseUrl}/${playlistId}/random`, { redirect: 'manual' })
  }

  test.each([
    [0, '/pl1/0'],
    [0.99, '/pl1/1'],
  ])('redirects to the selected track (random=%s)', async (value, location) => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(value)
    // Past the pick the previous case left.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + (value + 1) * 3_600_000)
    try {
      const res = await requestRandom('pl1')
      assert.equal(res.status, 302)
      assert.equal(res.headers.get('location'), location)
    } finally {
      vi.useRealTimers()
      random.mockRestore()
    }
  })

  describe('shared pick', () => {
    let day = 0

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      // Past any pick an earlier test left.
      vi.setSystemTime(Date.now() + ++day * 86_400_000)
    })

    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    /** The track a viewer gets when a new draw would pick `draw`. */
    async function from(
      draw: number,
      playlistId = 'pl1'
    ): Promise<string | null> {
      vi.spyOn(Math, 'random').mockReturnValue(draw)
      const res = await requestRandom(playlistId)
      return res.headers.get('location')
    }

    const later = (seconds: number): void => {
      vi.setSystemTime(Date.now() + seconds * 1000)
    }

    describe('next track drawn ahead', () => {
      beforeEach(() => {
        const now = Date.now()
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now })
        config.vodDelivery = 'relay'
      })

      afterEach(() => {
        config.vodDelivery = 'redirect'
        vi.mocked(isVideoUnplayable).mockReset()
      })

      const prefetch = (): Promise<unknown> =>
        vi.advanceTimersByTimeAsync(30_000)

      test('is resolved in the background and follows a natural end', async () => {
        assert.equal(await from(0), '/pl1/0')
        vi.spyOn(Math, 'random').mockReturnValue(0.99)
        await prefetch()
        await vi.waitFor(() => {
          assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 1)
        })
        const [videoId, options] = vi.mocked(resolveVideoInfo).mock.calls[0]
        assert.deepEqual(
          [videoId, options.background, options.wanted?.()],
          ['liveVideo01', true, true]
        )
        later(71)
        assert.equal(await from(0), '/pl1/1')
        assert.equal(options.wanted?.(), false)
      })

      test('is not used when the video turns out to be unplayable', async () => {
        assert.equal(await from(0), '/pl1/0')
        vi.spyOn(Math, 'random').mockReturnValue(0.99)
        await prefetch()
        vi.mocked(isVideoUnplayable).mockImplementation(
          (videoId) => videoId === 'liveVideo01'
        )
        later(71)
        assert.equal(await from(0), '/pl1/0')
      })

      const failPrefetch = async (stderr: string): Promise<void> => {
        vi.mocked(resolveVideoInfo).mockRejectedValue(
          new YtdlpError('yt-dlp failed', stderr)
        )
        await prefetch()
        await vi.waitFor(() => {
          assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 1)
        })
      }

      test('is not used after its resolution found it removed', async () => {
        assert.equal(await from(0), '/pl1/0')
        vi.spyOn(Math, 'random').mockReturnValue(0.99)
        await failPrefetch('ERROR: Video unavailable')
        later(71)
        assert.equal(await from(0), '/pl1/0')
      })

      test('is not resolved while bot detection pauses background work', async () => {
        assert.equal(await from(0), '/pl1/0')
        vi.spyOn(Math, 'random').mockReturnValue(0.99)
        await failPrefetch('Sign in to confirm you’re not a bot')
        later(71)
        assert.equal(await from(0.99), '/pl1/1')
        await prefetch()
        assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 1)
      })

      test('is forgotten when a track is chosen by hand', async () => {
        assert.equal(await from(0), '/pl1/0')
        vi.spyOn(Math, 'random').mockReturnValue(0.99)
        await prefetch()
        await fetch(`${baseUrl}/pl1/1`, { redirect: 'manual' })
        later(71)
        assert.equal(await from(0), '/pl1/0')
      })
    })

    test('gives every request the same track until it has ended', async () => {
      assert.equal(await from(0), '/pl1/0')
      // A retry, a reload or a late joiner in the middle of the 100 s video.
      later(99)
      assert.equal(await from(0.99), '/pl1/0')
      // The auto-play after the natural end.
      later(1)
      assert.equal(await from(0.99), '/pl1/1')
    })

    test('keeps the track of a video longer than an hour', async () => {
      const playlistId = 'plLong'
      const { state, manifest } = buildManifest(
        null,
        playlistId,
        100,
        [
          { id: 'long1', title: '', duration: 7200 },
          { id: 'long2', title: '', duration: 7200 },
        ],
        Date.now()
      )
      persistSlotState(dataDir, state)
      primeManifestCacheForTests(playlistId, manifest)
      config.playlists.push({ playlistId, displayName: 'Long' })
      try {
        assert.equal(await from(0, playlistId), '/plLong/0')
        later(5400)
        assert.equal(await from(0.99, playlistId), '/plLong/0')
      } finally {
        config.playlists.pop()
      }
    })

    test('keeps a track that is only held back after a failure', async () => {
      assert.equal(await from(0), '/pl1/0')
      vi.mocked(isResolutionHeld).mockImplementation((id) => id === 'v1')
      try {
        assert.equal(await from(0.99), '/pl1/0')
      } finally {
        vi.mocked(isResolutionHeld).mockReturnValue(false)
      }
    })

    test('replaces a removed or private track', async () => {
      assert.equal(await from(0), '/pl1/0')
      vi.mocked(isVideoUnplayable).mockImplementation((id) => id === 'v1')
      try {
        assert.equal(await from(0.99), '/pl1/1')
      } finally {
        vi.mocked(isVideoUnplayable).mockReturnValue(false)
      }
    })

    test('keeps the pick on a late request for the previous one', async () => {
      assert.equal(await from(0), '/pl1/0')
      later(100)
      assert.equal(await from(0.99), '/pl1/1')
      await fetch(`${baseUrl}/pl1/0.mp4`, { redirect: 'manual' })
      assert.equal(await from(0), '/pl1/1')
    })

    test('forgets the pick when another track is played directly', async () => {
      assert.equal(await from(0), '/pl1/0')
      // Past the time in which a request for the previous pick counts as left over.
      later(30)
      await fetch(`${baseUrl}/pl1/1.mp4`, { redirect: 'manual' })
      assert.equal(await from(0.99), '/pl1/1')
    })
  })

  test('returns 404 for a Playlist outside the allowlist', async () => {
    const res = await requestRandom('not-registered')
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { error: 'unknown playlistId' })
  })

  test('returns 404 when the Playlist has no tracks', async () => {
    config.playlists.push({ playlistId: 'plEmpty', displayName: 'Empty' })
    primeManifestCacheForTests('plEmpty', {
      playlistId: 'plEmpty',
      generation: 1,
      updatedAt: Date.now(),
      tracks: [],
    })
    try {
      const res = await requestRandom('plEmpty')
      assert.equal(res.status, 404)
      assert.deepEqual(await res.json(), { error: 'playlist has no tracks' })
    } finally {
      config.playlists.pop()
    }
  })

  test('returns 503 when the manifest is not available', async () => {
    const previousYtdlpPath = config.ytdlpPath
    config.ytdlpPath = 'yt-dlp-does-not-exist'
    config.playlists.push({ playlistId: 'plMissing', displayName: 'Missing' })
    try {
      const res = await requestRandom('plMissing')
      assert.equal(res.status, 503)
    } finally {
      config.playlists.pop()
      config.ytdlpPath = previousYtdlpPath
    }
  })
})

test('playback endpoints accept more than 60 requests from one client', async () => {
  const mediaResponses = await Promise.all(
    Array.from({ length: 61 }, () =>
      fetch(`${baseUrl}/pl1/0.mp4`, { redirect: 'manual' })
    )
  )
  assert.ok(mediaResponses.every((response) => response.status === 302))

  const videoResponses = await Promise.all(
    Array.from({ length: 61 }, () =>
      fetch(`${baseUrl}/video/${DIRECT_VIDEO_ID}.mp4`, { redirect: 'manual' })
    )
  )
  assert.ok(videoResponses.every((response) => response.status === 302))

  const playlistLiveDir = liveRelayDirFor(config, 'liveVideo01')
  fs.mkdirSync(playlistLiveDir, { recursive: true })
  fs.writeFileSync(path.join(playlistLiveDir, 'live.m3u8'), '#EXTM3U')
  const playlistLiveResponses = await Promise.all(
    Array.from({ length: 61 }, () => fetch(`${baseUrl}/pl1/1/live/live.m3u8`))
  )
  assert.ok(playlistLiveResponses.every((response) => response.status === 200))

  const liveDir = liveRelayDirFor(config, DIRECT_VIDEO_ID)
  fs.mkdirSync(liveDir, { recursive: true })
  fs.writeFileSync(path.join(liveDir, 'live.m3u8'), '#EXTM3U')
  const liveResponses = await Promise.all(
    Array.from({ length: 61 }, () =>
      fetch(`${baseUrl}/live/${DIRECT_VIDEO_ID}/live.m3u8`)
    )
  )
  assert.ok(liveResponses.every((response) => response.status === 200))
})

test('GET /video/:videoId.mp4 in relay mode remuxes a VOD master via the live relay instead of redirecting to it', async () => {
  const relayDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-video-relay-master-')
  )
  const relayConfig: AppConfig = {
    ...config,
    dataDir: relayDataDir,
    vodDelivery: 'relay',
    liveDelivery: 'relay',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: true,
  })
  vi.mocked(ensureLiveRelay).mockResolvedValue({
    outDir: relayDataDir,
    playlistFileName: 'live.m3u8',
  })

  const app = createApp(relayConfig)
  let relayServer: Server | undefined
  try {
    relayServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = relayServer.address() as AddressInfo
    const res = await fetch(
      `http://127.0.0.1:${address.port}/video/${DIRECT_VIDEO_ID}.mp4`,
      { redirect: 'manual' }
    )
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      `/live/${DIRECT_VIDEO_ID}/live.m3u8`
    )
  } finally {
    if (relayServer) {
      const s = relayServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(relayDataDir, { recursive: true, force: true })
  }
})

test('GET /video/:videoId.mp4 in proxy mode serves cached bytes directly (shares the videoId-keyed cache with the Playlist/position endpoint)', async () => {
  vi.mocked(resolveVideoInfo).mockRejectedValue(
    new Error('Resolver unavailable')
  )
  const proxyDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-video-proxy-')
  )
  const cacheDir = path.join(proxyDataDir, 'cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(
    path.join(cacheDir, `${DIRECT_VIDEO_ID}.mp4`),
    'dummy video bytes'
  )
  fs.writeFileSync(
    path.join(cacheDir, `${DIRECT_VIDEO_ID}.meta.json`),
    JSON.stringify({
      videoId: DIRECT_VIDEO_ID,
      formatVersion: 2,
      sizeBytes: 18,
      downloadedAt: Date.now(),
      lastAccessedAt: Date.now(),
    })
  )
  const proxyConfig: AppConfig = {
    ...config,
    dataDir: proxyDataDir,
    mediaCacheDir: cacheDir,
    vodDelivery: 'proxy',
  }

  const app = createApp(proxyConfig)
  let proxyServer: Server | undefined
  try {
    proxyServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = proxyServer.address() as AddressInfo
    const res = await fetch(
      `http://127.0.0.1:${address.port}/video/${DIRECT_VIDEO_ID}.mp4`
    )
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.equal(body, 'dummy video bytes')
  } finally {
    if (proxyServer) {
      const s = proxyServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(proxyDataDir, { recursive: true, force: true })
  }
})

test('GET /video/:videoId.mp4 with a live video in proxy mode redirects to GET /live/:videoId/:file', async () => {
  const liveProxyDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-video-live-proxy-')
  )
  const liveProxyConfig: AppConfig = {
    ...config,
    dataDir: liveProxyDataDir,
    vodDelivery: 'redirect',
    liveDelivery: 'proxy',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: true,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })
  vi.mocked(ensureLiveRelay).mockResolvedValue({
    outDir: '/unused',
    playlistFileName: 'live.m3u8',
  })

  const app = createApp(liveProxyConfig)
  let liveProxyServer: Server | undefined
  try {
    liveProxyServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = liveProxyServer.address() as AddressInfo
    const res = await fetch(
      `http://127.0.0.1:${address.port}/video/${DIRECT_VIDEO_ID}.mp4`,
      { redirect: 'manual' }
    )
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      `/live/${DIRECT_VIDEO_ID}/live.m3u8`
    )
  } finally {
    if (liveProxyServer) {
      const s = liveProxyServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(liveProxyDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 in relay mode redirects to the resolved HLS master manifest URL', async () => {
  const relayDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-relay-')
  )
  const relayConfig: AppConfig = {
    ...config,
    dataDir: relayDataDir,
    vodDelivery: 'relay',
    liveDelivery: 'relay',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(relayDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(relayConfig)
  let relayServer: Server | undefined
  try {
    relayServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = relayServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      'https://manifest.googlevideo.com/v1/master.m3u8'
    )
  } finally {
    if (relayServer) {
      const s = relayServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(relayDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 in relay mode returns 502 when the HLS manifest cannot be resolved', async () => {
  const relayDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-relay-fail-')
  )
  const relayConfig: AppConfig = {
    ...config,
    dataDir: relayDataDir,
    vodDelivery: 'relay',
    liveDelivery: 'relay',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: null,
    hlsIsMaster: false,
  })
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(relayDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(relayConfig)
  let relayServer: Server | undefined
  try {
    relayServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = relayServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`)
    assert.equal(res.status, 502)
  } finally {
    if (relayServer) {
      const s = relayServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(relayDataDir, { recursive: true, force: true })
  }
})

test('VOD relay with the YouTube fallback redirects to YouTube when video resolution rejects', async () => {
  vi.mocked(resolveVideoInfo).mockRejectedValue(new Error('video unavailable'))

  const response = await requestPositionWithModes(PRODUCTION_VOD)

  assert.equal(response.status, 302)
  assert.equal(response.location, 'https://www.youtube.com/watch?v=v1')
})

test('live relay with the YouTube fallback redirects to YouTube when video resolution rejects', async () => {
  vi.mocked(resolveVideoInfo).mockRejectedValue(new Error('video unavailable'))

  const response = await requestPositionWithModes({
    vodDelivery: 'redirect',
    liveDelivery: 'relay',
    deliveryFallback: 'youtube',
  })

  assert.equal(response.status, 302)
  assert.equal(response.location, 'https://www.youtube.com/watch?v=v1')
})

test('VOD relay with the YouTube fallback redirects to YouTube when the HLS manifest is missing', async () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: null,
    hlsIsMaster: false,
  })

  try {
    const response = await requestPositionWithModes(PRODUCTION_VOD)

    assert.equal(response.status, 302)
    assert.equal(response.location, 'https://www.youtube.com/watch?v=v1')
    const record = output.mock.calls
      .map(([line]) => parseLogRecord(line as string))
      .find((entry) => entry.event === 'media.delivery.fallback')
    assert.ok(record)
    assert.equal(record.video_id, 'v1')
    assert.equal(record.fallback, 'youtube')
    assert.ok(record.request_id)
  } finally {
    output.mockRestore()
  }
})

test('VOD relay with the YouTube fallback preserves the relay URL when resolution succeeds', async () => {
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })

  const cacheDir = path.join(dataDir, 'youtube-fallback-cache')
  const response = await requestPositionWithModes(PRODUCTION_VOD, {
    mediaCacheDir: cacheDir,
    ytdlpPath: 'yt-dlp-does-not-exist',
  })
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(response.status, 302)
  assert.equal(
    response.location,
    'https://manifest.googlevideo.com/v1/master.m3u8'
  )
  assert.equal(fs.existsSync(cacheDir), false)
})

test('VOD relay with the YouTube fallback redirects to YouTube when VOD relay preparation fails', async () => {
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: true,
  })
  vi.mocked(ensureLiveRelay).mockResolvedValue({ error: 'relay unavailable' })

  const response = await requestPositionWithModes(PRODUCTION_VOD)

  assert.equal(response.status, 302)
  assert.equal(response.location, 'https://www.youtube.com/watch?v=v1')
})

test('live relay with the YouTube fallback redirects to YouTube when the HLS manifest is missing', async () => {
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: true,
    hlsMasterManifestUrl: null,
    hlsIsMaster: false,
  })

  const response = await requestPositionWithModes({
    vodDelivery: 'redirect',
    liveDelivery: 'relay',
    deliveryFallback: 'youtube',
  })

  assert.equal(response.status, 302)
  assert.equal(response.location, 'https://www.youtube.com/watch?v=v1')
})

test('GET /:playlistId/:position.mp4 with relay and the background cache falls back to a relay redirect (not youtube.com) when the manifest resolves', async () => {
  const cacheRelayDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-bgcache-relay-')
  )
  const cacheConfig: AppConfig = {
    ...config,
    dataDir: cacheRelayDataDir,
    mediaCacheDir: path.join(cacheRelayDataDir, 'cache'),
    vodDelivery: 'relay',
    vodBackgroundCache: true,
    deliveryFallback: 'youtube',
    ytdlpPath: 'yt-dlp-does-not-exist',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(cacheRelayDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(cacheConfig)
  let cacheServer: Server | undefined
  try {
    cacheServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = cacheServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      'https://manifest.googlevideo.com/v1/master.m3u8'
    )
  } finally {
    if (cacheServer) {
      const s = cacheServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(cacheRelayDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 with relay and the background cache falls back to youtube.com when the VOD remux throws', async () => {
  const cacheDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-bgcache-remux-throw-')
  )
  const cacheConfig: AppConfig = {
    ...config,
    dataDir: cacheDataDir,
    mediaCacheDir: path.join(cacheDataDir, 'cache'),
    vodDelivery: 'relay',
    vodBackgroundCache: true,
    deliveryFallback: 'youtube',
    ytdlpPath: 'yt-dlp-does-not-exist',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: false,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: true,
  })
  // Even if ensureLiveRelay rejects (e.g. ENOSPC), the YouTube fallback applies instead of a 502.
  vi.mocked(ensureLiveRelay).mockRejectedValue(new Error('ENOSPC'))
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(cacheDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(cacheConfig)
  let cacheServer: Server | undefined
  try {
    cacheServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = cacheServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      'https://www.youtube.com/watch?v=v1'
    )
  } finally {
    if (cacheServer) {
      const s = cacheServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(cacheDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 with a live video in proxy mode redirects to the live-relay route', async () => {
  const liveProxyDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-live-proxy-')
  )
  const liveProxyConfig: AppConfig = {
    ...config,
    dataDir: liveProxyDataDir,
    vodDelivery: 'redirect',
    liveDelivery: 'proxy',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: true,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })
  vi.mocked(ensureLiveRelay).mockResolvedValue({
    outDir: '/unused',
    playlistFileName: 'live.m3u8',
  })
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(liveProxyDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(liveProxyConfig)
  let liveProxyServer: Server | undefined
  try {
    liveProxyServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = liveProxyServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), '/pl1/0/live/live.m3u8')
  } finally {
    if (liveProxyServer) {
      const s = liveProxyServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(liveProxyDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 resolves live metadata on a cache miss when both delivery modes are "proxy"', async () => {
  const proxySameModeDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-proxy-same-mode-')
  )
  const proxySameModeConfig: AppConfig = {
    ...config,
    dataDir: proxySameModeDataDir,
    mediaCacheDir: path.join(proxySameModeDataDir, 'cache'),
    vodDelivery: 'proxy',
    liveDelivery: 'proxy',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: true,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })
  vi.mocked(ensureLiveRelay).mockResolvedValue({
    outDir: '/unused',
    playlistFileName: 'live.m3u8',
  })
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(proxySameModeDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(proxySameModeConfig)
  let proxyServer: Server | undefined
  try {
    proxyServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = proxyServer.address() as AddressInfo
    // If the isLive check were skipped, it would enter the VOD proxy path (getOrDownload), and the real yt-dlp call
    // for the nonexistent videoId 'v1' would fail with a 502. If isLive: true is reflected correctly, it enters
    // the Live proxy path (ensureLiveRelay) and returns a 302 to the live route.
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), '/pl1/0/live/live.m3u8')
  } finally {
    if (proxyServer) {
      const s = proxyServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(proxySameModeDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 with a live video hits the "redirect" branch of the mechanism switch when liveDelivery differs from vodDelivery', async () => {
  const liveRedirectDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-live-redirect-')
  )
  const liveRedirectConfig: AppConfig = {
    ...config,
    dataDir: liveRedirectDataDir,
    mediaCacheDir: path.join(liveRedirectDataDir, 'cache'),
    // vodDelivery !== liveDelivery, so the resolve is needed to learn the kind
    // (this goes through the "redirect" case of the mechanism switch itself).
    vodDelivery: 'proxy',
    liveDelivery: 'redirect',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: true,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(liveRedirectDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(liveRedirectConfig)
  let liveRedirectServer: Server | undefined
  try {
    liveRedirectServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = liveRedirectServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      'https://www.youtube.com/watch?v=v1'
    )
  } finally {
    if (liveRedirectServer) {
      const s = liveRedirectServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(liveRedirectDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 with a live video hits the "relay" branch of the mechanism switch when liveDelivery differs from vodDelivery', async () => {
  const liveRelayModeDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-live-relay-mode-')
  )
  const liveRelayModeConfig: AppConfig = {
    ...config,
    dataDir: liveRelayModeDataDir,
    mediaCacheDir: path.join(liveRelayModeDataDir, 'cache'),
    // vodDelivery !== liveDelivery, so the resolve is needed to learn the kind
    // (this goes through the "relay" case of the mechanism switch itself).
    vodDelivery: 'proxy',
    liveDelivery: 'relay',
  }
  vi.mocked(resolveVideoInfo).mockResolvedValue({
    isLive: true,
    hlsMasterManifestUrl: 'https://manifest.googlevideo.com/v1/master.m3u8',
    hlsIsMaster: false,
  })
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(liveRelayModeDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(liveRelayModeConfig)
  let liveRelayModeServer: Server | undefined
  try {
    liveRelayModeServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = liveRelayModeServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      'https://manifest.googlevideo.com/v1/master.m3u8'
    )
  } finally {
    if (liveRelayModeServer) {
      const s = liveRelayModeServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(liveRelayModeDataDir, { recursive: true, force: true })
  }
})

test.skipIf(process.env.RUN_INTEGRATION !== '1')(
  'GET /:playlistId/:position.mp4 in proxy mode downloads, caches and serves the real video bytes',
  async () => {
    const proxyDataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'yrp-route-test-proxy-')
    )
    const proxyConfig: AppConfig = {
      ...config,
      dataDir: proxyDataDir,
      mediaCacheDir: path.join(proxyDataDir, 'cache'),
      vodDelivery: 'proxy',
      mediaDownloadTimeoutMs: 600_000,
    }
    // "v1" is a dummy videoId from buildManifest used in tests, so overwrite it with a real video ID.
    const { state, manifest } = buildManifest(
      null,
      'pl1',
      100,
      [{ id: 'jNQXAC9IVRw', title: 'Track 1', duration: 100 }],
      Date.now()
    )
    persistSlotState(proxyDataDir, state)
    primeManifestCacheForTests('pl1', manifest)

    const app = createApp(proxyConfig)
    let proxyServer: Server | undefined
    try {
      proxyServer = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => {
          resolve(s)
        })
      })
      const address = proxyServer.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), 'video/mp4')
      const body = await res.arrayBuffer()
      assert.ok(body.byteLength > 0, 'expected non-empty video bytes')
    } finally {
      if (proxyServer) {
        const server = proxyServer
        await new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err)
            else resolve()
          })
        })
      }
      fs.rmSync(proxyDataDir, { recursive: true, force: true })
    }
  },
  600_000
)

test('GET /:playlistId/:position.mp4 with relay and the background cache falls back to a YouTube redirect when uncached', async () => {
  const cacheDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-bgcache-')
  )
  const cacheConfig: AppConfig = {
    ...config,
    dataDir: cacheDataDir,
    mediaCacheDir: path.join(cacheDataDir, 'cache'),
    vodDelivery: 'relay',
    vodBackgroundCache: true,
    deliveryFallback: 'youtube',
    // Make the background download fail so it ends immediately (the goal is to verify the redirect fallback itself).
    ytdlpPath: 'yt-dlp-does-not-exist',
  }
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(cacheDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(cacheConfig)
  let cacheServer: Server | undefined
  try {
    cacheServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = cacheServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 302)
    assert.equal(
      res.headers.get('location'),
      'https://www.youtube.com/watch?v=v1'
    )
  } finally {
    if (cacheServer) {
      const s = cacheServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(cacheDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 with relay and the background cache serves cached bytes directly when fresh', async () => {
  vi.mocked(resolveVideoInfo).mockRejectedValue(
    new Error('Resolver unavailable')
  )
  const cacheDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-bgcache-cached-')
  )
  const cacheDir = path.join(cacheDataDir, 'cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, 'v1.mp4'), 'dummy video bytes')
  fs.writeFileSync(
    path.join(cacheDir, 'v1.meta.json'),
    JSON.stringify({
      videoId: 'v1',
      formatVersion: 2,
      sizeBytes: 18,
      downloadedAt: Date.now(),
      lastAccessedAt: Date.now(),
    })
  )
  const cacheConfig: AppConfig = {
    ...config,
    dataDir: cacheDataDir,
    mediaCacheDir: cacheDir,
    vodDelivery: 'relay',
    vodBackgroundCache: true,
    deliveryFallback: 'youtube',
  }
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(cacheDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(cacheConfig)
  let cacheServer: Server | undefined
  try {
    cacheServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = cacheServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`)
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.equal(body, 'dummy video bytes')
  } finally {
    if (cacheServer) {
      const s = cacheServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(cacheDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 in proxy mode serves stale cached bytes directly instead of blocking on re-download', async () => {
  vi.mocked(resolveVideoInfo).mockRejectedValue(
    new Error('Resolver unavailable')
  )
  const proxyDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-proxy-stale-')
  )
  const cacheDir = path.join(proxyDataDir, 'cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, 'v1.mp4'), 'dummy video bytes')
  fs.writeFileSync(
    path.join(cacheDir, 'v1.meta.json'),
    JSON.stringify({
      videoId: 'v1',
      formatVersion: 2,
      sizeBytes: 18,
      // Make the entry stale, beyond config.mediaCacheTtlMs.
      downloadedAt: Date.now() - 7 * 60 * 60 * 1000,
      lastAccessedAt: Date.now() - 7 * 60 * 60 * 1000,
    })
  )
  const proxyConfig: AppConfig = {
    ...config,
    dataDir: proxyDataDir,
    mediaCacheDir: cacheDir,
    vodDelivery: 'proxy',
    // Make the background re-download fail so it ends immediately (the goal is to verify stale serving itself).
    ytdlpPath: 'yt-dlp-does-not-exist',
  }
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(proxyDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(proxyConfig)
  let proxyServer: Server | undefined
  try {
    proxyServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = proxyServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`)
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.equal(body, 'dummy video bytes')
  } finally {
    if (proxyServer) {
      const s = proxyServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(proxyDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/:position.mp4 with relay and the background cache serves stale cached bytes directly instead of falling back to redirect', async () => {
  vi.mocked(resolveVideoInfo).mockRejectedValue(
    new Error('Resolver unavailable')
  )
  const cacheDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-bgcache-stale-')
  )
  const cacheDir = path.join(cacheDataDir, 'cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, 'v1.mp4'), 'dummy video bytes')
  fs.writeFileSync(
    path.join(cacheDir, 'v1.meta.json'),
    JSON.stringify({
      videoId: 'v1',
      formatVersion: 2,
      sizeBytes: 18,
      downloadedAt: Date.now() - 7 * 60 * 60 * 1000,
      lastAccessedAt: Date.now() - 7 * 60 * 60 * 1000,
    })
  )
  const cacheConfig: AppConfig = {
    ...config,
    dataDir: cacheDataDir,
    mediaCacheDir: cacheDir,
    vodDelivery: 'relay',
    vodBackgroundCache: true,
    deliveryFallback: 'youtube',
    ytdlpPath: 'yt-dlp-does-not-exist',
  }
  const { state, manifest } = buildManifest(
    null,
    'pl1',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(cacheDataDir, state)
  primeManifestCacheForTests('pl1', manifest)

  const app = createApp(cacheConfig)
  let cacheServer: Server | undefined
  try {
    cacheServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = cacheServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/pl1/0.mp4`, {
      redirect: 'manual',
    })
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.equal(body, 'dummy video bytes')
  } finally {
    if (cacheServer) {
      const s = cacheServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(cacheDataDir, { recursive: true, force: true })
  }
})

test('GET /unknownpl/manifest.json returns 404, not 401 (route isolation from admin auth)', async () => {
  const res = await fetch(`${baseUrl}/unknownpl/manifest.json`)
  assert.equal(res.status, 404)
})

test('GET /:playlistId/:position.mp4 triggers a refresh fallback when slot state does not exist yet', async () => {
  const coldDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-cold-')
  )
  const coldConfig: AppConfig = {
    ...config,
    dataDir: coldDataDir,
    playlists: [],
    // Make it fail immediately without launching a real yt-dlp (the goal is to verify that the Refresh
    // fallback is invoked, so whether it succeeds does not matter).
    ytdlpPath: 'yt-dlp-does-not-exist',
    ytdlpTimeoutMs: 1000,
    ytdlpMaxResolves: 3,
  }
  const app = createApp(coldConfig)
  let coldServer: Server | undefined
  try {
    coldServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = coldServer.address() as AddressInfo
    const res = await fetch(
      `http://127.0.0.1:${address.port}/never-refreshed-playlist/0.mp4`
    )
    // With no slots.json a yt-dlp Refresh runs, but yt-dlp itself does not exist so it fails and returns 502
    // (distinct from the 404 for a position that truly does not exist).
    assert.equal(res.status, 502)
    // That the Refresh fallback was actually invoked is verified by the side effect that recordFailure()
    // persists slots.json on failure (if it had not been called, the file would not exist).
    const slotsPath = path.join(
      coldDataDir,
      encodeURIComponent('never-refreshed-playlist'),
      'slots.json'
    )
    assert.ok(
      fs.existsSync(slotsPath),
      'Refresh フォールバックが呼ばれ、失敗記録が永続化されているはず'
    )
  } finally {
    if (coldServer) {
      const s = coldServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(coldDataDir, { recursive: true, force: true })
  }
})

test('GET /:playlistId/manifest.json accepts any playlistId when the allowlist is empty', async () => {
  const openDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-open-')
  )
  const openConfig: AppConfig = {
    ...config,
    dataDir: openDataDir,
    playlists: [],
    // Make it fail immediately without launching a real yt-dlp (the goal is to verify only the allowlist behavior).
    ytdlpPath: 'yt-dlp-does-not-exist',
    ytdlpTimeoutMs: 1000,
    ytdlpMaxResolves: 3,
  }
  const app = createApp(openConfig)
  let openServer: Server | undefined
  try {
    openServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = openServer.address() as AddressInfo
    // The Manifest is not in the cache yet, so this should be 503 (not yet fetched),
    // not 404 (allowlist rejection).
    const res = await fetch(
      `http://127.0.0.1:${address.port}/not-registered-anywhere/manifest.json`
    )
    assert.equal(res.status, 503)
  } finally {
    if (openServer) {
      const s = openServer
      await new Promise<void>((resolve, reject) => {
        s.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(openDataDir, { recursive: true, force: true })
  }
})

test('POST /admin/refresh without Authorization is rejected', async () => {
  const res = await fetch(`${baseUrl}/admin/refresh`, { method: 'POST' })
  assert.equal(res.status, 401)
})

test('POST /admin/refresh with wrong token is rejected', async () => {
  const res = await fetch(`${baseUrl}/admin/refresh`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong' },
  })
  assert.equal(res.status, 401)
})

test('POST /admin/refresh/:playlistId with correct token is disabled when playlist unknown but auth passes (502, not 401)', async () => {
  const res = await fetch(`${baseUrl}/admin/refresh/does-not-exist`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret-token' },
  })
  // Authentication succeeds; refreshPlaylist() itself rejects the unknown playlistId as a failure.
  assert.equal(res.status, 502)
})

test('POST /admin/refresh is rejected with 403 when ADMIN_TOKEN is unset (auth disabled, not open)', async () => {
  const disabledConfig: AppConfig = { ...config, adminToken: '' }
  const disabledDataDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'yrp-route-test-disabled-')
  )
  disabledConfig.dataDir = disabledDataDir
  const app = createApp(disabledConfig)
  let disabledServer: Server | undefined
  try {
    disabledServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => {
        resolve(s)
      })
    })
    const address = disabledServer.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${address.port}/admin/refresh`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token' },
    })
    assert.equal(res.status, 403)
  } finally {
    if (disabledServer) {
      const server = disabledServer
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
    fs.rmSync(disabledDataDir, { recursive: true, force: true })
  }
})

const YOUTUBE_V1 = 'https://www.youtube.com/watch?v=v1'
const MANIFEST_V1 = 'https://manifest.googlevideo.com/v1/master.m3u8'
const SESSION_V1 = '/pl1/0/live/live.m3u8'

interface Scenario {
  name: string
  setup: () => void
}

function resolves(info: {
  isLive: boolean
  hlsMasterManifestUrl: string | null
  hlsIsMaster: boolean
}): () => void {
  return () => {
    vi.mocked(resolveVideoInfo).mockResolvedValue(info)
  }
}

const vodSingleVariant = resolves({
  isLive: false,
  hlsMasterManifestUrl: MANIFEST_V1,
  hlsIsMaster: false,
})
const vodNeedsSession = resolves({
  isLive: false,
  hlsMasterManifestUrl: MANIFEST_V1,
  hlsIsMaster: true,
})
const liveWithManifest = resolves({
  isLive: true,
  hlsMasterManifestUrl: MANIFEST_V1,
  hlsIsMaster: false,
})

const sessionStarts = (): void => {
  vi.mocked(ensureLiveRelay).mockResolvedValue({
    outDir: '/unused',
    playlistFileName: 'live.m3u8',
  })
}
const sessionFails = (): void => {
  vi.mocked(ensureLiveRelay).mockResolvedValue({ error: 'relay unavailable' })
}
const sessionThrows = (): void => {
  vi.mocked(ensureLiveRelay).mockRejectedValue(new Error('ENOSPC'))
}

/**
 * Expected outcomes of the old production pairs, transcribed from the old dispatch rather than
 * derived from the new code.
 */
const OLD_VOD_RELAY_REDIRECT_LIVE_REDIRECT: [Scenario, string][] = [
  [
    {
      name: 'resolve rejects',
      setup: () =>
        vi.mocked(resolveVideoInfo).mockRejectedValue(new Error('unavailable')),
    },
    YOUTUBE_V1,
  ],
  [
    {
      name: 'VOD without an HLS manifest',
      setup: resolves({
        isLive: false,
        hlsMasterManifestUrl: null,
        hlsIsMaster: false,
      }),
    },
    YOUTUBE_V1,
  ],
  [
    { name: 'VOD with a single AVC1 variant', setup: vodSingleVariant },
    MANIFEST_V1,
  ],
  [
    {
      name: 'VOD needing a session, session starts',
      setup: () => {
        vodNeedsSession()
        sessionStarts()
      },
    },
    SESSION_V1,
  ],
  [
    {
      name: 'VOD needing a session, session reports an error',
      setup: () => {
        vodNeedsSession()
        sessionFails()
      },
    },
    YOUTUBE_V1,
  ],
  [
    {
      name: 'VOD needing a session, session start throws',
      setup: () => {
        vodNeedsSession()
        sessionThrows()
      },
    },
    YOUTUBE_V1,
  ],
  [{ name: 'live video', setup: liveWithManifest }, YOUTUBE_V1],
]

test('the production pair (VOD relay + live redirect + YouTube fallback) keeps the old relay-redirect + redirect behavior', async () => {
  for (const [
    scenario,
    expectedLocation,
  ] of OLD_VOD_RELAY_REDIRECT_LIVE_REDIRECT) {
    vi.mocked(resolveVideoInfo).mockReset()
    vi.mocked(ensureLiveRelay).mockReset()
    scenario.setup()

    const response = await requestPositionWithModes(PRODUCTION_VOD)

    assert.deepEqual(
      [scenario.name, response.status, response.location],
      [scenario.name, 302, expectedLocation]
    )
  }
})

test('the production pair (redirect + redirect + YouTube fallback) keeps the old redirect + redirect behavior without resolving', async () => {
  for (const scenario of [
    vodSingleVariant,
    liveWithManifest,
    () =>
      vi.mocked(resolveVideoInfo).mockRejectedValue(new Error('unavailable')),
  ]) {
    vi.mocked(resolveVideoInfo).mockReset()
    scenario()

    const response = await requestPositionWithModes({
      vodDelivery: 'redirect',
      liveDelivery: 'redirect',
      deliveryFallback: 'youtube',
    })

    assert.deepEqual([response.status, response.location], [302, YOUTUBE_V1])
    assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 0)
  }
})

describe('live proxy fallback chain', () => {
  const liveProxy = (
    deliveryFallback: 'none' | 'youtube'
  ): Partial<DeliverySettings> => ({
    vodDelivery: 'relay',
    liveDelivery: 'proxy',
    deliveryFallback,
  })

  for (const deliveryFallback of ['none', 'youtube'] as const) {
    test(`a relay start error redirects to the resolved manifest (DELIVERY_FALLBACK=${deliveryFallback})`, async () => {
      liveWithManifest()
      sessionFails()

      const response = await requestPositionWithModes(
        liveProxy(deliveryFallback)
      )

      assert.deepEqual([response.status, response.location], [302, MANIFEST_V1])
    })

    test(`a relay start rejection redirects to the resolved manifest (DELIVERY_FALLBACK=${deliveryFallback})`, async () => {
      liveWithManifest()
      sessionThrows()

      const response = await requestPositionWithModes(
        liveProxy(deliveryFallback)
      )

      assert.deepEqual([response.status, response.location], [302, MANIFEST_V1])
    })
  }

  test('a live video without a manifest follows DELIVERY_FALLBACK', async () => {
    resolves({ isLive: true, hlsMasterManifestUrl: null, hlsIsMaster: false })()
    sessionFails()

    const withYoutube = await requestPositionWithModes(liveProxy('youtube'))
    const withNone = await requestPositionWithModes(liveProxy('none'))

    assert.deepEqual(
      [withYoutube.status, withYoutube.location],
      [302, YOUTUBE_V1]
    )
    assert.equal(withNone.status, 502)
  })

  test('a resolve failure follows DELIVERY_FALLBACK', async () => {
    vi.mocked(resolveVideoInfo).mockRejectedValue(new Error('unavailable'))

    const withYoutube = await requestPositionWithModes(liveProxy('youtube'))
    const withNone = await requestPositionWithModes(liveProxy('none'))

    assert.deepEqual(
      [withYoutube.status, withYoutube.location],
      [302, YOUTUBE_V1]
    )
    assert.equal(withNone.status, 502)
  })

  test('a VOD session failure goes straight to DELIVERY_FALLBACK (no relay step)', async () => {
    vodNeedsSession()
    sessionFails()

    const withYoutube = await requestPositionWithModes(liveProxy('youtube'))
    const withNone = await requestPositionWithModes(liveProxy('none'))

    assert.deepEqual(
      [withYoutube.status, withYoutube.location],
      [302, YOUTUBE_V1]
    )
    assert.equal(withNone.status, 502)
  })
})

describe('VOD proxy and the background cache', () => {
  test('a failed VOD proxy download follows DELIVERY_FALLBACK', async () => {
    vodSingleVariant()
    const cacheDir = path.join(dataDir, 'proxy-failure-cache')
    const settings = { vodDelivery: 'proxy', liveDelivery: 'redirect' } as const
    const overrides = {
      mediaCacheDir: cacheDir,
      ytdlpPath: 'yt-dlp-does-not-exist',
    }

    const withYoutube = await requestPositionWithModes(
      { ...settings, deliveryFallback: 'youtube' },
      overrides
    )
    const withNone = await requestPositionWithModes(
      { ...settings, deliveryFallback: 'none' },
      overrides
    )

    assert.deepEqual(
      [withYoutube.status, withYoutube.location],
      [302, YOUTUBE_V1]
    )
    assert.equal(withNone.status, 502)
  })

  test('relay with the background cache starts one background download and answers with the relay response', async () => {
    vodSingleVariant()
    const cacheDir = path.join(dataDir, 'background-cache')
    const callsPath = path.join(dataDir, 'background-calls')
    const scriptPath = path.join(dataDir, 'recording-ytdlp.mjs')
    fs.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node\nimport fs from 'node:fs'\nfs.appendFileSync(${JSON.stringify(callsPath)}, 'call\\n')\nprocess.exit(1)\n`,
      { mode: 0o755 }
    )

    const response = await requestPositionWithModes(
      {
        vodDelivery: 'relay',
        liveDelivery: 'redirect',
        deliveryFallback: 'none',
        vodBackgroundCache: true,
      },
      { mediaCacheDir: cacheDir, ytdlpPath: scriptPath }
    )
    await vi.waitFor(
      () => {
        assert.ok(fs.existsSync(callsPath))
      },
      { timeout: 4000 }
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    assert.deepEqual([response.status, response.location], [302, MANIFEST_V1])
    assert.equal(fs.readFileSync(callsPath, 'utf8'), 'call\n')
  })

  test('relay without the background cache never downloads', async () => {
    vodSingleVariant()
    const cacheDir = path.join(dataDir, 'no-background-cache')

    await requestPositionWithModes(
      { vodDelivery: 'relay', liveDelivery: 'redirect' },
      { mediaCacheDir: cacheDir, ytdlpPath: 'yt-dlp-does-not-exist' }
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.equal(fs.existsSync(cacheDir), false)
  })
})

describe('placeholder playlist', () => {
  const get = (route: string): Promise<Response> =>
    fetch(`${baseUrl}${route}`, { redirect: 'manual' })
  const text = async (route: string): Promise<string> => {
    const res = await get(route)
    return res.text()
  }
  const status = async (route: string): Promise<number> => {
    const res = await get(route)
    return res.status
  }
  const vodInfo = {
    isLive: false,
    hlsMasterManifestUrl: 'https://example.test/v.m3u8',
    hlsIsMaster: false,
  }
  // Copied per test: the suite-level beforeAll fills in the directories after collection.
  let original: AppConfig

  beforeEach(() => {
    original = { ...config }
    Object.assign(config, {
      vodDelivery: 'relay',
      placeholderPlaylist: true,
      deliveryFallback: 'youtube',
    })
    resetPlaceholderForTests(true)
    vi.mocked(checkVod)
      .mockReset()
      .mockResolvedValue({ verdict: 'vod', title: 'A title' })
  })

  afterEach(() => {
    Object.assign(config, original)
    resetPlaceholderForTests(false)
    vi.mocked(hasFreshResolution).mockReset()
  })

  test('is not consulted when disabled or when VOD delivery is not relay', async () => {
    for (const override of [
      { placeholderPlaylist: false },
      { vodDelivery: 'redirect' as const, liveDelivery: 'relay' as const },
    ]) {
      Object.assign(config, override)
      vi.mocked(resolveVideoInfo).mockResolvedValue(vodInfo)
      const res = await get('/video/abcdefghijk.mp4')
      assert.equal(res.status, 302)
      assert.ok(!res.headers.get('location')?.startsWith('/placeholder/'))
    }
    assert.equal(vi.mocked(checkVod).mock.calls.length, 0)
  })

  test.each([
    'after=0',
    'after=61',
    'after=01',
    'after=x',
    'after=1&after=2',
    'after[a]=1',
  ])('refuses a segment with %s', async (query) => {
    for (const base of ['/live/abcdefghijk', '/pl1/1/live']) {
      const res = await get(`${base}/seg0.ts?${query}`)
      assert.equal(res.status, 404)
      assert.deepEqual(await res.json(), { error: 'invalid after' })
    }
  })

  test('accepts a valid after and ignores it on other files', async () => {
    for (const route of ['seg0.ts?after=3', 'seg0.ts?after=60', 'seg0.ts']) {
      const res = await get(`/live/abcdefghijk/${route}`)
      assert.deepEqual(await res.json(), { error: 'unknown segment' })
    }
    const res = await get('/live/abcdefghijk/live.m3u8?after=0')
    const body = await res.text()
    assert.ok(!body.includes('invalid after'))
  })

  test('still wants a resolution only while its request is open', async () => {
    config.placeholderPlaylist = false
    const resolution = Promise.withResolvers<typeof vodInfo>()
    vi.mocked(resolveVideoInfo).mockReturnValue(resolution.promise)
    const controller = new AbortController()
    const request = fetch(`${baseUrl}/video/abcdefghijk.mp4`, {
      signal: controller.signal,
    }).catch(() => undefined)
    await vi.waitFor(() => {
      assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 1)
    })
    const { wanted } = vi.mocked(resolveVideoInfo).mock.calls[0][1]
    assert.ok(wanted)
    assert.equal(wanted(), true)
    controller.abort()
    await request
    await vi.waitFor(() => {
      assert.equal(wanted(), false)
    })
    resolution.reject(new Error('abandoned'))
  })

  test('answers a slow VOD with a session and keeps the client on it', async () => {
    const resolution = Promise.withResolvers<typeof vodInfo>()
    vi.mocked(resolveVideoInfo).mockReturnValue(resolution.promise)

    const res = await get('/video/abcdefghijk.mp4')
    const location = res.headers.get('location') ?? ''
    assert.equal(res.status, 302)
    assert.match(location, /^\/placeholder\/[\w-]+\/live\.m3u8$/)

    const playlist = await get(location)
    assert.equal(
      playlist.headers.get('content-type')?.split(';', 1)[0],
      'application/vnd.apple.mpegurl'
    )
    const body = await playlist.text()
    assert.ok(body.includes(location.replace('live.m3u8', 'seg0.ts')))

    resolution.reject(new Error('yt-dlp failed'))
    const again = await get('/video/abcdefghijk.mp4')
    assert.equal(again.headers.get('location'), location)
    const ended = await text(location)
    assert.ok(ended.includes('#EXT-X-ENDLIST'))
  })

  test('after a failure another client gets the YouTube fallback', async () => {
    const resolution = Promise.withResolvers<typeof vodInfo>()
    vi.mocked(resolveVideoInfo).mockReturnValueOnce(resolution.promise)
    await get('/video/abcdefghijk.mp4')
    resolution.reject(new Error('yt-dlp failed'))

    vi.mocked(resolveVideoInfo).mockRejectedValue(new Error('yt-dlp failed'))
    const res = await fetch(`${baseUrl}/video/abcdefghijk.mp4`, {
      redirect: 'manual',
      headers: { 'X-Forwarded-For': '203.0.113.9' },
    })
    assert.equal(
      res.headers.get('location'),
      'https://www.youtube.com/watch?v=abcdefghijk'
    )
  })

  test('a retry after a failure gets a new session without waiting for yt-dlp', async () => {
    config.deliveryFallback = 'none'
    const first = Promise.withResolvers<typeof vodInfo>()
    vi.mocked(resolveVideoInfo).mockReturnValueOnce(first.promise)
    const before = await get('/video/abcdefghijk.mp4')
    first.reject(new Error('yt-dlp failed'))

    vi.mocked(resolveVideoInfo).mockReturnValue(new Promise(() => undefined))
    const res = await fetch(`${baseUrl}/video/abcdefghijk.mp4`, {
      redirect: 'manual',
      headers: { 'X-Forwarded-For': '203.0.113.9' },
    })
    const location = res.headers.get('location') ?? ''
    assert.ok(location.startsWith('/placeholder/'))
    assert.notEqual(location, before.headers.get('location'))
  })

  test('a live stream behind a slow check gets an error, then the live delivery', async () => {
    vi.mocked(resolveVideoInfo).mockReturnValue(new Promise(() => undefined))
    const check = Promise.withResolvers<{ verdict: 'live' }>()
    vi.mocked(checkVod).mockReturnValue(check.promise)
    const res = await get('/video/abcdefghijk.mp4')
    const location = res.headers.get('location') ?? ''
    assert.ok(location.startsWith('/placeholder/'))

    check.resolve({ verdict: 'live' })
    // Lets the session take the answer before the clock moves.
    await new Promise((resolve) => setImmediate(resolve))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 18_000)
    assert.equal(await status(location), 410)
    vi.useRealTimers()

    vi.mocked(resolveVideoInfo).mockResolvedValue({ ...vodInfo, isLive: true })
    config.liveDelivery = 'redirect'
    const again = await get('/video/abcdefghijk.mp4')
    assert.equal(
      again.headers.get('location'),
      'https://www.youtube.com/watch?v=abcdefghijk'
    )
  })

  test('a live stream with a live relay delivery is redirected without reconnecting', async () => {
    config.liveDelivery = 'relay'
    vi.mocked(resolveVideoInfo).mockReturnValue(new Promise(() => undefined))
    const check = Promise.withResolvers<{ verdict: 'live' }>()
    vi.mocked(checkVod).mockReturnValue(check.promise)
    const res = await get('/video/abcdefghijk.mp4')
    const location = res.headers.get('location') ?? ''

    check.resolve({ verdict: 'live' })
    await new Promise((resolve) => setImmediate(resolve))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 18_000)
    const switched = await get(location)
    vi.useRealTimers()
    assert.equal(switched.status, 302)
    assert.equal(switched.headers.get('location'), '/video/abcdefghijk')

    vi.mocked(resolveVideoInfo).mockResolvedValue({ ...vodInfo, isLive: true })
    const live = await get('/video/abcdefghijk')
    assert.equal(live.headers.get('location'), vodInfo.hlsMasterManifestUrl)
    config.liveDelivery = 'redirect'
  })

  const settled = (): Promise<unknown> =>
    new Promise((resolve) => setImmediate(resolve))
  const getAfter = async (ms: number, route: string): Promise<Response> => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + ms)
    const res = await get(route)
    vi.useRealTimers()
    return res
  }

  test.each([
    ['resolution', false],
    ['preparation', true],
  ])(
    'a %s failure shows a notice, then 410, and the retry goes to YouTube',
    async (_, prepared) => {
      config.placeholderFailureDisconnect = true
      const resolution = Promise.withResolvers<typeof vodInfo>()
      vi.mocked(resolveVideoInfo).mockReturnValue(resolution.promise)
      const res = await get('/video/abcdefghijk.mp4')
      const location = res.headers.get('location') ?? ''
      if (prepared) {
        // The resolution succeeded and is cached; the relay then fails to start.
        vi.mocked(hasFreshResolution).mockReturnValue(true)
        resolution.resolve({ ...vodInfo, hlsIsMaster: true })
      } else {
        resolution.reject(new Error('yt-dlp failed'))
      }
      await settled()

      const body = await text(location)
      assert.ok(!body.includes('#EXT-X-ENDLIST'))
      // Three progress segments and the two notice segments.
      assert.equal(body.match(/^#EXTINF:/gm)?.length, 5)
      const held = await getAfter(17_000, location)
      assert.equal(held.status, 200)
      const ended = await getAfter(18_000, location)
      assert.equal(ended.status, 410)
      assert.deepEqual(await ended.json(), { error: 'reconnect' })

      const retry = await get('/video/abcdefghijk.mp4')
      assert.equal(
        retry.headers.get('location'),
        'https://www.youtube.com/watch?v=abcdefghijk'
      )
      // Answered from the recorded failure, not by trying the normal path again.
      assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 1)
    }
  )

  test('without the YouTube fallback a failed session still ends the playlist', async () => {
    Object.assign(config, {
      placeholderFailureDisconnect: true,
      deliveryFallback: 'none',
    })
    const resolution = Promise.withResolvers<typeof vodInfo>()
    vi.mocked(resolveVideoInfo).mockReturnValue(resolution.promise)
    const res = await get('/video/abcdefghijk.mp4')
    resolution.reject(new Error('yt-dlp failed'))
    await settled()
    const body = await text(res.headers.get('location') ?? '')
    assert.ok(body.includes('#EXT-X-ENDLIST'))
  })

  test('a late live check does not undo the recorded failure', async () => {
    config.placeholderFailureDisconnect = true
    const resolution = Promise.withResolvers<typeof vodInfo>()
    vi.mocked(resolveVideoInfo).mockReturnValue(resolution.promise)
    const check = Promise.withResolvers<{ verdict: 'live' }>()
    vi.mocked(checkVod).mockReturnValue(check.promise)
    const res = await get('/video/abcdefghijk.mp4')
    resolution.reject(new Error('yt-dlp failed'))
    await settled()
    check.resolve({ verdict: 'live' })
    await settled()

    const ended = await getAfter(18_000, res.headers.get('location') ?? '')
    assert.equal(ended.status, 410)
    const retry = await get('/video/abcdefghijk.mp4')
    assert.equal(
      retry.headers.get('location'),
      'https://www.youtube.com/watch?v=abcdefghijk'
    )
    assert.equal(vi.mocked(resolveVideoInfo).mock.calls.length, 1)
  })

  test('serves listed segments only, falling back to the common one', async () => {
    vi.mocked(resolveVideoInfo).mockReturnValue(new Promise(() => undefined))
    const dir = placeholderMediaDir(config)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'ph0.ts'), 'common segment')
    const res = await get('/video/abcdefghijk.mp4')
    const location = res.headers.get('location') ?? ''
    const base = location.replace('live.m3u8', '')

    // No art for ffmpeg to read, so rendering fails and the common segment is served.
    const output = vi.spyOn(console, 'log')
    assert.equal(await text(`${base}seg0.ts`), 'common segment')
    await vi.waitFor(() => {
      const record = output.mock.calls
        .map(([line]) => parseLogRecord(line as string))
        .find((entry) => entry.event === 'http.request.completed')
      assert.equal(record?.segment, 'seg0.ts')
      assert.equal(record.session_id, base.split('/').at(-2))
    })
    output.mockRestore()
    assert.equal(await status(`${base}seg3.ts`), 404)
    assert.equal(await status(`${base}title.txt`), 404)
    assert.equal(await status('/placeholder/unknown/seg0.ts'), 404)
    // A redirected player keeps polling, and 404 would make it loop.
    assert.equal(await status('/placeholder/unknown/live.m3u8'), 410)
  })
})

test('a relay request without a relay rebuilds it before answering', async () => {
  const videoId = 'rebuild0001'
  vi.mocked(rebuildLiveRelay).mockImplementation(() => {
    const dir = liveRelayDirFor(config, videoId)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'live.m3u8'), '#EXTM3U\n')
    return Promise.resolve('rebuilt')
  })
  const res = await fetch(`${baseUrl}/live/${videoId}/live.m3u8`)
  assert.equal(res.status, 200)
  assert.equal(vi.mocked(rebuildLiveRelay).mock.calls[0][1], videoId)
})
