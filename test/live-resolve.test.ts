import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test, vi } from 'vitest'
import {
  clearResolveCache,
  dropResolution,
  hasFreshResolution,
  isVideoUnplayable,
  resolveVideoInfo,
} from '../src/live-resolve'

let tmpDir: string | undefined

afterEach(() => {
  clearResolveCache()
  if (!tmpDir) return
  fs.rmSync(tmpDir, { recursive: true, force: true })
  tmpDir = undefined
})

/**
 * Creates a fake yt-dlp script that prints fixed JSON to stdout instead of `yt-dlp -j`.
 * The call count is recorded in `<script>.count` so tests can verify caching behavior.
 * With `failMessage`, it always fails with exit code 1 (the call count is still recorded).
 */
function makeFakeYtdlp(
  dir: string,
  options: { json?: unknown; failMessage?: string; delayMs?: number }
): { scriptPath: string; countPath: string } {
  const scriptPath = path.join(dir, `fake-ytdlp-${crypto.randomUUID()}.mjs`)
  const countPath = `${scriptPath}.count`
  fs.writeFileSync(countPath, '0')
  // String.raw in the failure branch keeps the `\n` literal in the generated child script.
  const delay = options.delayMs
    ? `await new Promise((resolve) => setTimeout(resolve, ${options.delayMs}))\n`
    : ''
  const body = options.failMessage
    ? `${delay}${String.raw`process.stderr.write(${JSON.stringify(options.failMessage)} + '\n')
process.exit(1)`}`
    : `${delay}process.stdout.write(${JSON.stringify(JSON.stringify(options.json ?? {}))})`
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
const countPath = ${JSON.stringify(countPath)}
const attempt = Number(fs.readFileSync(countPath, 'utf8')) + 1
fs.writeFileSync(countPath, String(attempt))
${body}
`
  )
  fs.chmodSync(scriptPath, 0o755)
  return { scriptPath, countPath }
}

function readAttemptCount(countPath: string): number {
  return Number(fs.readFileSync(countPath, 'utf8'))
}

const HLS_FORMATS = [
  { protocol: 'm3u8_native', manifest_url: 'https://example.com/master.m3u8' },
]

test.each([
  {
    name: 'a VOD with an HLS manifest',
    json: { is_live: false, formats: HLS_FORMATS },
    runs: 1,
  },
  {
    name: 'a live stream with an HLS manifest',
    json: { is_live: true, formats: HLS_FORMATS },
    runs: 1,
  },
  {
    name: 'a live stream without an HLS manifest',
    json: { is_live: true, formats: [] },
    runs: 1,
  },
  {
    name: 'a VOD without an HLS manifest',
    json: { is_live: false, formats: [] },
    runs: 2,
  },
])(
  'resolveVideoInfo runs yt-dlp $runs time(s) for two calls within the TTL for $name',
  async ({ json, runs }) => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
    const { scriptPath, countPath } = makeFakeYtdlp(tmpDir, { json })
    const options = {
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      cacheTtlMs: 60_000,
      maxConcurrent: 3,
    }

    await resolveVideoInfo('v1', options)
    await resolveVideoInfo('v1', options)

    assert.equal(readAttemptCount(countPath), runs)
  }
)

test('resolveVideoInfo shares an in-flight yt-dlp lookup for concurrent calls', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath, countPath } = makeFakeYtdlp(tmpDir, {
    json: { is_live: false, formats: [] },
    delayMs: 100,
  })

  await Promise.all(
    Array.from({ length: 5 }, () =>
      resolveVideoInfo('v1', {
        ytdlpPath: scriptPath,
        timeoutMs: 5000,
        cacheTtlMs: 60_000,
        maxConcurrent: 3,
      })
    )
  )

  assert.equal(readAttemptCount(countPath), 1)
})

test('resolveVideoInfo reports isLive: true when yt-dlp reports is_live: true', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: { is_live: true, formats: [] },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(info.isLive, true)
})

test('resolveVideoInfo reports isLive: false when is_live is absent', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: { formats: [] },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(info.isLive, false)
})

test('resolveVideoInfo picks the first m3u8_native manifest_url when multiple formats reference it', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: true,
      formats: [
        { protocol: 'https', manifest_url: null },
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
        },
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/master.m3u8'
  )
})

test('resolveVideoInfo picks the AVC1 variant url when it is the only candidate', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401F',
          height: 720,
          url: 'https://manifest.googlevideo.com/720.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/720.m3u8'
  )
})

test('resolveVideoInfo picks the highest-height AVC1 variant even when a VP9 variant has a higher height', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401E',
          height: 480,
          url: 'https://manifest.googlevideo.com/480.m3u8',
        },
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401F',
          height: 720,
          url: 'https://manifest.googlevideo.com/720.m3u8',
        },
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'vp09.00.40.08',
          height: 1080,
          url: 'https://manifest.googlevideo.com/1080-vp9.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/720.m3u8'
  )
})

test('resolveVideoInfo keeps the first-seen AVC1 variant when two share the same height', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401F',
          height: 720,
          url: 'https://manifest.googlevideo.com/720-first.m3u8',
        },
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401F',
          height: 720,
          url: 'https://manifest.googlevideo.com/720-second.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/720-first.m3u8'
  )
})

test('resolveVideoInfo skips an audio-less AVC1 variant in favor of a lower-height muxed one', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401F',
          acodec: 'none',
          height: 1080,
          url: 'https://manifest.googlevideo.com/1080-video-only.m3u8',
        },
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401E',
          acodec: 'mp4a.40.2',
          height: 480,
          url: 'https://manifest.googlevideo.com/480-muxed.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/480-muxed.m3u8'
  )
})

test('resolveVideoInfo falls back to manifest_url when an AVC1 format is missing url/height', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'avc1.4D401F',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/master.m3u8'
  )
})

test('resolveVideoInfo falls back to manifest_url when no AVC1 variant is present', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: 'https://manifest.googlevideo.com/master.m3u8',
          vcodec: 'vp09.00.40.08',
          height: 1080,
          url: 'https://manifest.googlevideo.com/1080-vp9.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/master.m3u8'
  )
})

test('resolveVideoInfo returns hlsMasterManifestUrl: null when no m3u8_native format is present', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: { is_live: false, formats: [{ protocol: 'https' }] },
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(info.hlsMasterManifestUrl, null)
  const events = warn.mock.calls.map(
    ([line]) => (JSON.parse(line as string) as { event: string }).event
  )
  warn.mockRestore()
  assert.deepEqual(events, ['media.hls_manifest.missing'])
})

test('resolveVideoInfo propagates failures and does not cache them (retries yt-dlp on next call)', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath, countPath } = makeFakeYtdlp(tmpDir, {
    failMessage: 'ERROR: video unavailable',
  })

  await assert.rejects(
    resolveVideoInfo('v1', {
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      cacheTtlMs: 60_000,
      maxConcurrent: 3,
    })
  )
  await assert.rejects(
    resolveVideoInfo('v1', {
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      cacheTtlMs: 60_000,
      maxConcurrent: 3,
    })
  )

  assert.equal(readAttemptCount(countPath), 2)
})

const MASTER_URL = 'https://manifest.googlevideo.com/master.m3u8'

test('resolveVideoInfo flags hlsIsMaster for VOD AVC1 variants that carry no audio (separate audio rendition)', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: MASTER_URL,
          vcodec: 'avc1.640028',
          acodec: 'none',
          height: 1080,
          url: 'https://manifest.googlevideo.com/1080.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(info.hlsMasterManifestUrl, MASTER_URL)
  assert.equal(info.hlsIsMaster, true)
})

test('resolveVideoInfo does not flag hlsIsMaster when the master has no AVC1 variant (raw master is redirected as before)', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: MASTER_URL,
          vcodec: 'vp09.00.21.08',
          acodec: 'none',
          height: 360,
          url: 'https://manifest.googlevideo.com/vp9.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(info.hlsMasterManifestUrl, MASTER_URL)
  assert.equal(info.hlsIsMaster, false)
})

test('resolveVideoInfo does not flag hlsIsMaster when a muxed AVC1 variant is selected', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        {
          protocol: 'm3u8_native',
          manifest_url: MASTER_URL,
          vcodec: 'avc1.640028',
          acodec: 'mp4a.40.2',
          height: 1080,
          url: 'https://manifest.googlevideo.com/1080.m3u8',
        },
      ],
    },
  })

  const info = await resolveVideoInfo('v1', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  })

  assert.equal(
    info.hlsMasterManifestUrl,
    'https://manifest.googlevideo.com/1080.m3u8'
  )
  assert.equal(info.hlsIsMaster, false)
})

test('resolveVideoInfo uses the anonymous result without running yt-dlp with cookies', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-'))
  const scriptPath = path.join(tmpDir, 'fake-ytdlp.mjs')
  const cookiesFile = path.join(tmpDir, 'cookies.txt')
  const marker = path.join(tmpDir, 'cookie-run')
  fs.writeFileSync(cookiesFile, '# Netscape HTTP Cookie File\nx\n')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const cookies = process.argv.includes('--cookies')
if (cookies) (await import('node:fs')).writeFileSync(${JSON.stringify(marker)}, '')
const formats = cookies
  ? []
  : [{ protocol: 'm3u8_native', manifest_url: 'https://example.com/master.m3u8', vcodec: 'vp9' }]
process.stdout.write(JSON.stringify({ is_live: false, formats }))
`,
    { mode: 0o755 }
  )
  const info = await resolveVideoInfo('abcdefghijk', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 1000,
    maxConcurrent: 3,
    cookiesFile,
  })
  assert.equal(info.hlsMasterManifestUrl, 'https://example.com/master.m3u8')
  assert.equal(fs.existsSync(marker), false)
})

test('resolveVideoInfo drops the older entry when a cache-bypassing run finds no HLS manifest', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const live = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: true,
      formats: [
        { protocol: 'm3u8_native', manifest_url: 'https://example.com/a.m3u8' },
      ],
    },
  })
  const ended = makeFakeYtdlp(tmpDir, {
    json: { is_live: false, formats: [] },
  })
  const options = { timeoutMs: 5000, cacheTtlMs: 60_000, maxConcurrent: 3 }

  await resolveVideoInfo('v1', { ...options, ytdlpPath: live.scriptPath })
  await resolveVideoInfo('v1', {
    ...options,
    ytdlpPath: ended.scriptPath,
    cacheTtlMs: 0,
  })
  const info = await resolveVideoInfo('v1', {
    ...options,
    ytdlpPath: ended.scriptPath,
  })

  assert.equal(info.isLive, false)
})

test.each([
  ['ERROR: [youtube] v1: Private video', true],
  ['ERROR: [youtube] v1: Sign in to confirm you’re not a bot', false],
])('isVideoUnplayable after "%s" is %s', async (failMessage, unplayable) => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-unplayable-'))
  const { scriptPath } = makeFakeYtdlp(tmpDir, { failMessage })

  await assert.rejects(
    resolveVideoInfo('v1', {
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      cacheTtlMs: 60_000,
      maxConcurrent: 3,
    })
  )

  assert.equal(isVideoUnplayable('v1'), unplayable)
})

test('resolveVideoInfo picks and caches the DASH streams of a VOD without HLS', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const dashFormat = (
    name: string,
    container: string,
    fields: Record<string, unknown>
  ) => ({
    protocol: 'https',
    url: `https://g.example/${name}`,
    container,
    ...fields,
  })
  const video = (name: string, height: number, vcodec: string) =>
    dashFormat(name, 'mp4_dash', { height, vcodec, acodec: 'none' })
  const audio = (name: string, fields: Record<string, unknown>) =>
    dashFormat(name, 'm4a_dash', {
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      ...fields,
    })
  const { scriptPath, countPath } = makeFakeYtdlp(tmpDir, {
    json: {
      is_live: false,
      formats: [
        video('v720', 720, 'avc1.640020'),
        video('v1080', 1080, 'avc1.64002A'),
        video('vp9', 2160, 'vp09.00.51.08'),
        audio('dub', { abr: 160, language_preference: -1 }),
        audio('low', { abr: 48, language_preference: 10 }),
        audio('original', { abr: 129, language_preference: 10 }),
        audio('drc', {
          abr: 130,
          language_preference: 10,
          format_id: '140-drc',
        }),
      ],
    },
  })
  const options = {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cacheTtlMs: 60_000,
    maxConcurrent: 3,
  }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const info = await resolveVideoInfo('v1', options)
  await resolveVideoInfo('v1', options)
  warn.mockRestore()

  assert.deepEqual(info.dash, {
    videoUrl: 'https://g.example/v1080',
    audioUrl: 'https://g.example/original',
  })
  assert.equal(readAttemptCount(countPath), 1)
})

test('a VOD resolution outlives the live TTL until it is dropped, a live one does not', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-live-resolve-test-'))
  const vod = makeFakeYtdlp(tmpDir, {
    json: { is_live: false, formats: HLS_FORMATS },
  })
  const live = makeFakeYtdlp(tmpDir, {
    json: { is_live: true, formats: HLS_FORMATS },
  })
  const options = {
    timeoutMs: 5000,
    cacheTtlMs: 1000,
    vodCacheTtlMs: 1_000_000,
    maxConcurrent: 3,
  }
  const resolveBoth = async () => {
    await resolveVideoInfo('vodVideo001', {
      ...options,
      ytdlpPath: vod.scriptPath,
    })
    await resolveVideoInfo('liveVideo01', {
      ...options,
      ytdlpPath: live.scriptPath,
    })
  }
  const startedAt = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: startedAt })
  try {
    await resolveBoth()
    vi.setSystemTime(startedAt + 5000)
    assert.equal(hasFreshResolution('vodVideo001', 1000, 1_000_000), true)
    assert.equal(hasFreshResolution('liveVideo01', 1000, 1_000_000), false)
    await resolveBoth()
    assert.equal(readAttemptCount(vod.countPath), 1)
    assert.equal(readAttemptCount(live.countPath), 2)

    // Too young to be dropped.
    dropResolution('vodVideo001')
    await resolveBoth()
    assert.equal(readAttemptCount(vod.countPath), 1)

    vi.setSystemTime(startedAt + 300_000)
    dropResolution('vodVideo001')
    await resolveBoth()
    assert.equal(readAttemptCount(vod.countPath), 2)

    vi.setSystemTime(startedAt + 2_000_000)
    await resolveBoth()
    assert.equal(readAttemptCount(vod.countPath), 3)
  } finally {
    vi.useRealTimers()
  }
})
