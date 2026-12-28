import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, vi } from 'vitest'
import type { AppConfig } from '../src/config'
import { buildManifest, persistSlotState } from '../src/manifest-store'
import {
  getManifestForClient,
  primeManifestCacheForTests,
  refreshAll,
  refreshPlaylist,
  resetManifestCacheForTests,
  resolveVideoIdForPosition,
} from '../src/refresh'
import type { Manifest } from '../src/types'

/** Parses a JSON log line as an object so field assertions can use it. */
function parseLogRecord(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line)
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
  return parsed as Record<string, unknown>
}

function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-refresh-test-'))
}

function baseConfig(
  playlistId: string,
  overrides: Partial<AppConfig> = {}
): AppConfig {
  return {
    port: 0,
    configPath: 'test-config',
    dataDir: tempDataDir(),
    adminToken: null,
    // Points at a nonexistent command: verifies that yt-dlp is never actually launched in this test,
    // or that a launch failure is treated as a failure.
    ytdlpPath: 'yt-dlp-does-not-exist',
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
    liveDelivery: 'redirect',
    deliveryFallback: 'none',
    vodBackgroundCache: false,
    placeholderPlaylist: false,
    placeholderFailureDisconnect: false,
    liveRelayOutDir: tempDataDir(),
    liveRelayIdleTtlMs: 5 * 60 * 1000,
    liveRelayMaxBytes: 10 * 1024 * 1024 * 1024,
    vodPrefetchWindow: 4,
    vodPrefetchConcurrency: 3,
    mediaMaxHeight: 1080,
    mediaCacheDir: tempDataDir(),
    mediaCacheMaxBytes: 10 * 1024 * 1024 * 1024,
    mediaCacheTtlMs: 6 * 60 * 60 * 1000,
    mediaDownloadTimeoutMs: 600_000,
    trustProxy: 1,
    playlists: [{ playlistId }],
    ...overrides,
  }
}

function manifest(playlistId: string): Manifest {
  return {
    playlistId,
    generation: 1,
    updatedAt: 1000,
    tracks: [{ position: 0, title: 'Track 1' }],
  }
}

test('getManifestForClient returns the cached manifest within TTL without invoking yt-dlp', async () => {
  const config = baseConfig('pl-fresh-cache')
  primeManifestCacheForTests(
    'pl-fresh-cache',
    manifest('pl-fresh-cache'),
    Date.now()
  )

  const result = await getManifestForClient(config, 'pl-fresh-cache')

  assert.equal(result.error, undefined)
  assert.deepEqual(result.manifest, manifest('pl-fresh-cache'))
})

test('getManifestForClient keeps serving the stale cached manifest when the background refresh fails', async () => {
  const config = baseConfig('pl-stale-cache', { manifestCacheTtlMs: 1 })
  const stale = manifest('pl-stale-cache')
  primeManifestCacheForTests('pl-stale-cache', stale, Date.now() - 10_000)

  const first = await getManifestForClient(config, 'pl-stale-cache')
  assert.deepEqual(first, { manifest: stale })
  // Joins the background refresh.
  await refreshPlaylist(config, 'pl-stale-cache')

  const second = await getManifestForClient(config, 'pl-stale-cache')
  assert.deepEqual(second.manifest, stale)
  assert.ok(second.error, 'refresh failure reason should be surfaced')
})

test('getManifestForClient returns null when there is no cache and yt-dlp fails', async () => {
  const config = baseConfig('pl-no-cache')

  const result = await getManifestForClient(config, 'pl-no-cache')

  assert.equal(result.manifest, null)
  assert.ok(result.error)
})

test('failed playlist refresh logs structured error, operation ID, and duration', async () => {
  const config = baseConfig('pl-structured-error')
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    await refreshPlaylist(config, 'pl-structured-error')
    const records = output.mock.calls.map(([line]) =>
      parseLogRecord(line as string)
    )
    const record = records.find(
      (entry) => entry.event === 'playlist.refresh.failed'
    ) as
      | {
          playlist_id: string
          operation: string
          operation_id: string
          duration_ms: number
          error: { type: string; message: string; code?: string }
        }
      | undefined

    assert.ok(record)
    assert.equal(record.playlist_id, 'pl-structured-error')
    assert.equal(record.operation, 'playlist.refresh')
    assert.ok(record.operation_id)
    assert.ok(record.duration_ms >= 0)
    assert.equal(record.error.type, 'YtdlpError')
    assert.ok(record.error.message.includes('yt-dlp'))
    const ytdlpRecord = records.find(
      (entry) => entry.event === 'ytdlp.operation.failed'
    )
    assert.ok(ytdlpRecord)
    assert.equal(ytdlpRecord.operation, 'ytdlp.run')
    assert.ok(ytdlpRecord.operation_id)
  } finally {
    output.mockRestore()
    vi.restoreAllMocks()
  }
})

test('refreshAll targets playlistIds with persisted slot state when the allowlist is empty', async () => {
  const config = baseConfig('unused', { playlists: [] })
  // The pnpm refresh CLI runs in a separate process from the server and shares no memory cache,
  // so refreshAllTargets must decide from the on-disk Position Pool state.
  const { state } = buildManifest(
    null,
    'pl-seen-before',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(config.dataDir, state)

  const results = await refreshAll(config)

  assert.ok(
    results.some((r) => r.playlistId === 'pl-seen-before'),
    'a playlistId with persisted slot state must still be refreshed without a predefined allowlist'
  )
})

test('refreshPlaylist single-flights concurrent calls for the same playlistId', async () => {
  const config = baseConfig('pl-concurrent')

  const [result1, result2] = await Promise.all([
    refreshPlaylist(config, 'pl-concurrent'),
    refreshPlaylist(config, 'pl-concurrent'),
  ])

  assert.equal(
    result1,
    result2,
    '同時に呼ばれた refreshPlaylist は同一の Promise (同一結果オブジェクト) を共有するはず'
  )
})

test('refreshPlaylist returns before warming every long relay entry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-refresh-warmup-test-'))
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const callsPath = path.join(dir, 'calls.jsonl')
  const completedPath = path.join(dir, 'completed.jsonl')
  const releasePath = path.join(dir, 'release')
  const durations = [14_409, 3600, 3000, 2400, 2100, 1900, 1850, 1800, 1800]
  const longEntries = durations.map((duration, index) => ({
    id: `long000000${index}`,
    title: `Long ${index}`,
    duration,
  }))
  const entries = [
    { id: 'short000001', title: 'Short', duration: 120 },
    { id: 'short000002', title: 'Under threshold', duration: 1799 },
    { id: 'unknown0001', title: 'Unknown duration' },
    ...longEntries,
  ]
  fs.writeFileSync(
    scriptPath,
    String.raw`#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args.at(-1)) + '\n')
if (args.includes('--flat-playlist')) {
  process.stdout.write(${JSON.stringify(JSON.stringify({ entries }))})
} else {
  while (!fs.existsSync(${JSON.stringify(releasePath)})) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  fs.appendFileSync(${JSON.stringify(completedPath)}, JSON.stringify(args.at(-1)) + '\n')
  process.stdout.write(${JSON.stringify(JSON.stringify({ is_live: false, formats: [] }))})
}
`
  )
  fs.chmodSync(scriptPath, 0o755)
  const config = baseConfig('pl-relay-warmup', {
    dataDir: dir,
    ytdlpPath: scriptPath,
    ytdlpTimeoutMs: 5000,
    ytdlpMaxResolves: 3,
    vodDelivery: 'relay',
  })

  try {
    const result = await refreshPlaylist(config, 'pl-relay-warmup')
    const startDeadline = Date.now() + 1000
    while (
      fs.readFileSync(callsPath, 'utf8').trim().split('\n').length < 2 &&
      Date.now() < startDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const calls = fs.readFileSync(callsPath, 'utf8')

    assert.equal(result.ok, true)
    assert.equal(calls.includes('playlist?list=pl-relay-warmup'), true)
    assert.equal(calls.includes('watch?v=long0000000'), true)
    // One at a time, so that viewers find free resolution slots.
    assert.equal(calls.includes('watch?v=long0000001'), false)
    assert.equal(calls.includes('watch?v=short000001'), false)
    assert.equal(calls.includes('watch?v=short000002'), false)
    assert.equal(fs.existsSync(completedPath), false)

    fs.writeFileSync(releasePath, '')
    const completionDeadline = Date.now() + 5000
    while (
      (!fs.existsSync(completedPath) ||
        fs.readFileSync(completedPath, 'utf8').trim().split('\n').length < 8) &&
      Date.now() < completionDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const completed = fs.readFileSync(completedPath, 'utf8')
    assert.equal(completed.trim().split('\n').length, 8)
    assert.equal(completed.includes('watch?v=long0000008'), false)
  } finally {
    fs.writeFileSync(releasePath, '')
    const cleanupDeadline = Date.now() + 3000
    while (
      (!fs.existsSync(completedPath) ||
        fs.readFileSync(completedPath, 'utf8').trim().split('\n').length < 8) &&
      Date.now() < cleanupDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('refreshPlaylist can skip relay warm-ups for short-lived CLI refreshes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-refresh-cli-test-'))
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const callsPath = path.join(dir, 'calls.jsonl')
  fs.writeFileSync(
    scriptPath,
    String.raw`#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args.at(-1)) + '\n')
if (args.includes('--flat-playlist')) {
  process.stdout.write(${JSON.stringify(JSON.stringify({ entries: [{ id: 'long000001', title: 'Long', duration: 3600 }] }))})
}
`
  )
  fs.chmodSync(scriptPath, 0o755)
  const config = baseConfig('pl-cli-refresh', {
    dataDir: dir,
    ytdlpPath: scriptPath,
    vodDelivery: 'relay',
  })

  try {
    const result = await refreshPlaylist(config, 'pl-cli-refresh', {
      warmRelayVideos: false,
    })

    assert.equal(result.ok, true)
    assert.deepEqual(fs.readFileSync(callsPath, 'utf8').trim().split('\n'), [
      '"https://www.youtube.com/playlist?list=pl-cli-refresh"',
    ])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('refreshPlaylist passes ytdlpPotBaseUrl from the config to yt-dlp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-refresh-pot-test-'))
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const argvPath = path.join(dir, 'argv.json')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)))
process.stdout.write(${JSON.stringify(JSON.stringify({ entries: [] }))})
`
  )
  fs.chmodSync(scriptPath, 0o755)
  const config = baseConfig('pl-pot', {
    dataDir: dir,
    ytdlpPath: scriptPath,
    ytdlpPotBaseUrl: 'http://bgutil-provider:4416',
  })

  try {
    const result = await refreshPlaylist(config, 'pl-pot', {
      warmRelayVideos: false,
    })

    assert.equal(result.ok, true)
    const argv = JSON.parse(fs.readFileSync(argvPath, 'utf8')) as string[]
    assert.deepEqual(argv.slice(0, 4), [
      '--extractor-args',
      'youtubepot-bgutilhttp:base_url=http://bgutil-provider:4416',
      '--extractor-args',
      'youtube:player_client=default,-tv_samsung;fetch_pot=always',
    ])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('refreshPlaylist passes ytdlpCookiesFile from the config to yt-dlp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-refresh-cookies-'))
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const argvPath = path.join(dir, 'argv.json')
  const cookiesPath = path.join(dir, 'cookies.txt')
  fs.writeFileSync(cookiesPath, '# Netscape HTTP Cookie File\n')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
if (!process.argv.includes('--cookies')) process.exit(1)
fs.writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)))
process.stdout.write(${JSON.stringify(JSON.stringify({ entries: [] }))})
`
  )
  fs.chmodSync(scriptPath, 0o755)
  const config = baseConfig('pl-cookies', {
    dataDir: dir,
    ytdlpPath: scriptPath,
    ytdlpCookiesFile: cookiesPath,
  })

  try {
    const result = await refreshPlaylist(config, 'pl-cookies', {
      warmRelayVideos: false,
    })

    assert.equal(result.ok, true)
    const argv = JSON.parse(fs.readFileSync(argvPath, 'utf8')) as string[]
    assert.equal(argv[argv.indexOf('--cookies') + 1], cookiesPath)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveVideoIdForPosition triggers a refresh when slot state does not exist yet', async () => {
  const config = baseConfig('pl-cold-start')

  const result = await resolveVideoIdForPosition(config, 'pl-cold-start', 0)

  assert.ok(
    'error' in result,
    'yt-dlp-does-not-exist の baseConfig では Refresh が失敗するはず'
  )
  assert.equal(
    'reason' in result ? result.reason : undefined,
    'refresh_failed',
    'Refresh 自体の失敗は not_found ではなく refresh_failed として区別されるはず'
  )
})

test('resolveVideoIdForPosition resolves the videoId once slot state is persisted', async () => {
  const config = baseConfig('pl-known-position')
  const { state } = buildManifest(
    null,
    'pl-known-position',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(config.dataDir, state)

  const result = await resolveVideoIdForPosition(config, 'pl-known-position', 0)

  assert.deepEqual(result, { videoId: 'v1' })
})

test('resolveVideoIdForPosition does not retry refresh within manifestCacheTtlMs after a recent refresh', async () => {
  const config = baseConfig('pl-recent-refresh', {
    manifestCacheTtlMs: 60_000,
  })
  const { state } = buildManifest(
    null,
    'pl-recent-refresh',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(config.dataDir, { ...state, lastRefreshAt: Date.now() })

  // Position 1 does not exist. It was refreshed recently (successfully), so Refresh must not be retried,
  // and the error is therefore always 'unknown position' (if Refresh ran, a different error caused by
  // 'yt-dlp-does-not-exist' would appear, so the two are distinguishable).
  const result = await resolveVideoIdForPosition(config, 'pl-recent-refresh', 1)

  assert.deepEqual(result, { error: 'unknown position', reason: 'not_found' })
})

test('resolveVideoIdForPosition surfaces the persisted lastError when a recent refresh had failed', async () => {
  const config = baseConfig('pl-recent-failure', { manifestCacheTtlMs: 60_000 })
  const { state } = buildManifest(
    null,
    'pl-recent-failure',
    100,
    [{ id: 'v1', title: 'Track 1', duration: 100 }],
    Date.now()
  )
  persistSlotState(config.dataDir, {
    ...state,
    lastRefreshAt: Date.now(),
    lastRefreshOk: false,
    lastError: 'network unreachable',
  })

  // Position 1 does not exist, and the latest Refresh has a failure record (lastRefreshOk: false).
  // It is not retried, but lastError must be returned as is rather than swallowed.
  const result = await resolveVideoIdForPosition(config, 'pl-recent-failure', 1)

  assert.deepEqual(result, {
    error: 'network unreachable',
    reason: 'refresh_failed',
  })
})

test('stale manifests survive failure metadata persistence errors and retry backoff still applies', async () => {
  const playlistId = 'pl-failure-record-readonly'
  const config = baseConfig(playlistId)
  const blocker = path.join(config.dataDir, 'file')
  fs.writeFileSync(blocker, 'not a directory')
  config.dataDir = path.join(blocker, 'state')
  const stale = manifest(playlistId)
  primeManifestCacheForTests(playlistId, stale, Date.now() - 120_000)
  const errorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation(() => undefined)
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const first = await getManifestForClient(config, playlistId)
    await refreshPlaylist(config, playlistId)
    const second = await getManifestForClient(config, playlistId)
    assert.deepEqual(first.manifest, stale)
    assert.deepEqual(second.manifest, stale)
    assert.ok(second.error)
    const failures = errorSpy.mock.calls.map(([line]) =>
      parseLogRecord(line as string)
    )
    assert.equal(
      failures.filter((record) => record.event === 'ytdlp.operation.failed')
        .length,
      1
    )
    const warnings = warnSpy.mock.calls.map(([line]) =>
      parseLogRecord(line as string)
    )
    assert.ok(
      warnings.some(
        (record) => record.event === 'playlist.refresh.failure_record_failed'
      )
    )
  } finally {
    vi.restoreAllMocks()
    fs.rmSync(path.dirname(blocker), { recursive: true, force: true })
  }
})

test('public manifest failures back off, retry after the deadline, and allow explicit refresh to recover', async () => {
  const playlistId = 'pl-retry-backoff'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-retry-backoff-'))
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const callsPath = path.join(dir, 'calls')
  const readyPath = path.join(dir, 'ready')
  fs.writeFileSync(
    scriptPath,
    String.raw`#!/usr/bin/env node
import fs from 'node:fs'
fs.appendFileSync(${JSON.stringify(callsPath)}, 'called\n')
if (!fs.existsSync(${JSON.stringify(readyPath)})) process.exit(1)
console.log(JSON.stringify({entries: [{id: 'abcdefghijk', title: 'Recovered'}]}))
`,
    { mode: 0o755 }
  )
  const config = baseConfig(playlistId, {
    dataDir: dir,
    ytdlpPath: scriptPath,
    manifestRetryDelayMs: 1000,
  })
  const stale = manifest(playlistId)
  primeManifestCacheForTests(playlistId, stale, Date.now() - 120_000)
  vi.useFakeTimers({ toFake: ['Date'] })
  const countCalls = () =>
    fs.readFileSync(callsPath, 'utf8').trim().split('\n').length
  try {
    const first = await getManifestForClient(config, playlistId)
    assert.deepEqual(first, { manifest: stale })
    // The background refresh has finished once its failure is being reported.
    await vi.waitFor(async () => {
      const { error } = await getManifestForClient(config, playlistId)
      assert.ok(error)
    })
    await Promise.all([
      getManifestForClient(config, playlistId),
      getManifestForClient(config, playlistId),
    ])
    assert.equal(countCalls(), 1)
    vi.setSystemTime(Date.now() + 1001)
    await getManifestForClient(config, playlistId)
    await vi.waitFor(() => {
      assert.equal(countCalls(), 2)
    })
    await vi.waitFor(async () => {
      const { error } = await getManifestForClient(config, playlistId)
      assert.ok(error)
    })
    fs.writeFileSync(readyPath, '')
    const explicit = await refreshPlaylist(config, playlistId)
    assert.equal(explicit.ok, true)
    assert.equal(countCalls(), 3)
    const recovered = await getManifestForClient(config, playlistId)
    assert.equal(recovered.error, undefined)
    assert.equal(recovered.manifest?.tracks[0].title, 'Recovered')
    assert.equal(countCalls(), 3)
  } finally {
    vi.useRealTimers()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('manifest retry backoff also suppresses repeated fetches without a cached manifest', async () => {
  const playlistId = 'pl-no-cache-backoff'
  const config = baseConfig(playlistId)
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    const first = await getManifestForClient(config, playlistId)
    const second = await getManifestForClient(config, playlistId)
    assert.equal(first.manifest, null)
    assert.deepEqual(second, first)
    const records = output.mock.calls.map(([line]) =>
      parseLogRecord(line as string)
    )
    assert.equal(
      records.filter((record) => record.event === 'ytdlp.operation.failed')
        .length,
      1
    )
  } finally {
    output.mockRestore()
  }
})

test('refreshPlaylist prefetches downloads for relay with the background cache and only warms resolves otherwise', async () => {
  async function watchInvocations(
    playlistId: string,
    overrides: Partial<AppConfig>
  ): Promise<string[][]> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-refresh-mode-test-'))
    const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
    const callsPath = path.join(dir, 'calls.jsonl')
    fs.writeFileSync(
      scriptPath,
      String.raw`#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--flat-playlist')) {
  process.stdout.write(${JSON.stringify(JSON.stringify({ entries: [{ id: 'mode0000000', title: 'Long', duration: 3600 }] }))})
} else {
  fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\n')
  process.stdout.write(${JSON.stringify(JSON.stringify({ is_live: false, formats: [] }))})
}
`,
      { mode: 0o755 }
    )
    try {
      const config = baseConfig(playlistId, {
        dataDir: dir,
        mediaCacheDir: path.join(dir, 'cache'),
        ytdlpPath: scriptPath,
        ytdlpTimeoutMs: 5000,
        ytdlpMaxResolves: 3,
        ...overrides,
      })
      await refreshPlaylist(config, playlistId)
      const deadline = Date.now() + 2000
      while (
        (!fs.existsSync(callsPath) || fs.statSync(callsPath).size === 0) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      return fs
        .readFileSync(callsPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[])
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100))
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  const withCache = await watchInvocations('pl-mode-cache', {
    vodDelivery: 'relay',
    vodBackgroundCache: true,
  })
  assert.equal(withCache[0].includes('--merge-output-format'), true)

  const warmOnly = await watchInvocations('pl-mode-warm', {
    vodDelivery: 'relay',
    deliveryFallback: 'youtube',
  })
  assert.equal(warmOnly[0].includes('--merge-output-format'), false)
  assert.equal(warmOnly[0].includes('-j'), true)
})

/** A fake yt-dlp that lists one video titled after `title`, once `release` exists. */
function gatedPlaylist(dir: string): {
  scriptPath: string
  title: string
  release: string
  calls: () => number
} {
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const title = path.join(dir, 'title')
  const release = path.join(dir, 'release')
  const callsPath = path.join(dir, 'calls')
  fs.writeFileSync(
    scriptPath,
    String.raw`#!/usr/bin/env node
import fs from 'node:fs'
fs.appendFileSync(${JSON.stringify(callsPath)}, 'called\n')
while (!fs.existsSync(${JSON.stringify(release)})) {
  await new Promise((resolve) => setTimeout(resolve, 10))
}
const title = fs.readFileSync(${JSON.stringify(title)}, 'utf8')
console.log(JSON.stringify({ entries: [{ id: 'abcdefghijk', title }] }))
`,
    { mode: 0o755 }
  )
  const calls = (): number =>
    fs.existsSync(callsPath)
      ? fs.readFileSync(callsPath, 'utf8').trim().split('\n').length
      : 0
  return { scriptPath, title, release, calls }
}

test('a restart restores the saved manifest and answers without waiting for yt-dlp', async () => {
  const playlistId = 'pl-restart'
  const dir = tempDataDir()
  const fake = gatedPlaylist(dir)
  const config = baseConfig(playlistId, {
    dataDir: dir,
    ytdlpPath: fake.scriptPath,
    ytdlpTimeoutMs: 5000,
    ytdlpMaxResolves: 3,
    manifestCacheTtlMs: 0,
  })
  try {
    fs.writeFileSync(fake.title, 'Old')
    fs.writeFileSync(fake.release, '')
    await refreshPlaylist(config, playlistId)
    fs.rmSync(fake.release)
    fs.writeFileSync(fake.title, 'New')
    resetManifestCacheForTests()

    // yt-dlp is held, so these can only come from disk.
    const results = await Promise.all([
      getManifestForClient(config, playlistId),
      getManifestForClient(config, playlistId),
    ])
    for (const { manifest: restored } of results) {
      assert.deepEqual(restored?.tracks, [{ position: 0, title: 'Old' }])
    }

    fs.writeFileSync(fake.release, '')
    await refreshPlaylist(config, playlistId)
    // One before the restart, one shared by both requests and the join above.
    assert.equal(fake.calls(), 2)
    fs.rmSync(fake.release)
    const next = await getManifestForClient(config, playlistId)
    assert.equal(next.manifest?.tracks[0].title, 'New')
  } finally {
    fs.writeFileSync(fake.release, '')
    await refreshPlaylist(config, playlistId)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('relay warm-ups stop at the first bot detection', async () => {
  const dir = tempDataDir()
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const callsPath = path.join(dir, 'calls')
  const entries = ['warm0000001', 'warm0000002', 'warm0000003'].map((id) => ({
    id,
    title: id,
    duration: 3600,
  }))
  fs.writeFileSync(
    scriptPath,
    String.raw`#!/usr/bin/env node
import fs from 'node:fs'
if (process.argv.includes('--flat-playlist')) {
  process.stdout.write(${JSON.stringify(JSON.stringify({ entries }))})
} else {
  fs.appendFileSync(${JSON.stringify(callsPath)}, 'called\n')
  process.stderr.write("Sign in to confirm you're not a bot")
  process.exit(1)
}
`,
    { mode: 0o755 }
  )
  const config = baseConfig('pl-bot-warmup', {
    dataDir: dir,
    ytdlpPath: scriptPath,
    ytdlpTimeoutMs: 5000,
    vodDelivery: 'relay',
  })
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    await refreshPlaylist(config, 'pl-bot-warmup')
    await vi.waitFor(() => {
      const events = output.mock.calls.map(
        ([line]) => parseLogRecord(line as string).event
      )
      assert.ok(events.includes('relay.warmup.paused'))
    })
    await refreshPlaylist(config, 'pl-bot-warmup')
    assert.equal(fs.readFileSync(callsPath, 'utf8'), 'called\n')
  } finally {
    output.mockRestore()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
