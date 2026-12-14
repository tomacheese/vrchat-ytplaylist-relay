import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test, vi } from 'vitest'
import { isPlaylistAllowed, loadConfig } from '../src/config'

let tempDir: string | undefined

afterEach(() => {
  if (!tempDir) return
  fs.rmSync(tempDir, { recursive: true, force: true })
  tempDir = undefined
})

test('loadConfig starts with an empty allowlist when the config file does not exist', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-test-'))
  const configPath = path.join(tempDir, 'does-not-exist.json')

  const config = loadConfig({ configPath })

  assert.deepEqual(config.playlists, [])
})

test('loadConfig loads the allowlist when the config file exists', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-test-'))
  const configPath = path.join(tempDir, 'playlists.json')
  fs.writeFileSync(
    configPath,
    JSON.stringify({ playlists: [{ playlistId: 'pl1' }] })
  )

  const config = loadConfig({ configPath })

  assert.deepEqual(config.playlists, [{ playlistId: 'pl1' }])
})

test('loadConfig accepts a config file with an explicit empty "playlists" array', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-test-'))
  const configPath = path.join(tempDir, 'playlists.json')
  fs.writeFileSync(configPath, JSON.stringify({ playlists: [] }))

  const config = loadConfig({ configPath })

  assert.deepEqual(config.playlists, [])
})

test('isPlaylistAllowed allows any playlistId when the allowlist is empty', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
  })

  assert.equal(isPlaylistAllowed(config, 'anything'), true)
})

test('isPlaylistAllowed rejects playlistIds not in a non-empty allowlist', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [{ playlistId: 'pl1' }],
  })

  assert.equal(isPlaylistAllowed(config, 'pl1'), true)
  assert.equal(isPlaylistAllowed(config, 'pl2'), false)
})

test('isPlaylistAllowed rejects path-traversal-shaped playlistIds even when the allowlist is empty', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
  })

  assert.equal(isPlaylistAllowed(config, '..'), false)
  assert.equal(isPlaylistAllowed(config, '../secret'), false)
})

test('loadConfig defaults liveRelayOutDir to "./data/live" when unset', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
  })

  assert.equal(config.liveRelayOutDir, path.resolve('./data/live'))
})

test('loadConfig defaults liveRelayIdleTtlMs to 5 minutes when unset', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
  })

  assert.equal(config.liveRelayIdleTtlMs, 5 * 60 * 1000)
})

test('loadConfig defaults mediaDeliveryMode to "redirect" when unset', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
  })

  assert.equal(config.mediaDeliveryMode, 'redirect')
})

test('loadConfig accepts "relay" as a valid mediaDeliveryMode', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
    mediaDeliveryMode: 'relay',
  })

  assert.equal(config.mediaDeliveryMode, 'relay')
})

test('loadConfig accepts "relay-redirect" as a valid mediaDeliveryMode', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
    mediaDeliveryMode: 'relay-redirect',
  })

  assert.equal(config.mediaDeliveryMode, 'relay-redirect')
})

test('loadConfig rejects an invalid mediaDeliveryMode', () => {
  assert.throws(() => {
    loadConfig({
      configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
      playlists: [],
      mediaDeliveryMode: 'bogus' as unknown as never,
    })
  }, /MEDIA_DELIVERY_MODE/)
})

test('loadConfig defaults liveDeliveryMode to "redirect" when unset', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
  })

  assert.equal(config.liveDeliveryMode, 'redirect')
})

test('loadConfig accepts "relay" and "proxy" as valid liveDeliveryMode values', () => {
  const relayConfig = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
    liveDeliveryMode: 'relay',
  })
  assert.equal(relayConfig.liveDeliveryMode, 'relay')

  const proxyConfig = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
    liveDeliveryMode: 'proxy',
  })
  assert.equal(proxyConfig.liveDeliveryMode, 'proxy')
})

test('loadConfig accepts "relay-redirect" as a valid liveDeliveryMode', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
    liveDeliveryMode: 'relay-redirect',
  })

  assert.equal(config.liveDeliveryMode, 'relay-redirect')
})

test('loadConfig rejects relay-redirect combined with a non-redirect mode', () => {
  assert.throws(
    () =>
      loadConfig({
        configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
        playlists: [],
        mediaDeliveryMode: 'proxy',
        liveDeliveryMode: 'relay-redirect',
      }),
    /MEDIA_DELIVERY_MODE and LIVE_DELIVERY_MODE/
  )
})

test('loadConfig rejects "hybrid" as a liveDeliveryMode', () => {
  assert.throws(() => {
    loadConfig({
      configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
      playlists: [],
      liveDeliveryMode: 'hybrid' as unknown as never,
    })
  }, /LIVE_DELIVERY_MODE/)
})

test('loadConfig treats an empty-string liveDeliveryMode override as unset (defaults to "redirect")', () => {
  const originalEnv = process.env.LIVE_DELIVERY_MODE
  process.env.LIVE_DELIVERY_MODE = ''
  try {
    const config = loadConfig({
      configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
      playlists: [],
    })
    assert.equal(config.liveDeliveryMode, 'redirect')
  } finally {
    if (originalEnv === undefined) delete process.env.LIVE_DELIVERY_MODE
    else process.env.LIVE_DELIVERY_MODE = originalEnv
  }
})

test('loadConfig defaults trustProxy to 1 when TRUST_PROXY is unset', () => {
  const originalEnv = process.env.TRUST_PROXY
  delete process.env.TRUST_PROXY
  try {
    const config = loadConfig({
      configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
      playlists: [],
    })
    assert.equal(config.trustProxy, 1)
  } finally {
    if (originalEnv === undefined) delete process.env.TRUST_PROXY
    else process.env.TRUST_PROXY = originalEnv
  }
})

test('loadConfig reads trustProxy from TRUST_PROXY', () => {
  const originalEnv = process.env.TRUST_PROXY
  process.env.TRUST_PROXY = '2'
  try {
    const config = loadConfig({
      configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
      playlists: [],
    })
    assert.equal(config.trustProxy, 2)
  } finally {
    if (originalEnv === undefined) delete process.env.TRUST_PROXY
    else process.env.TRUST_PROXY = originalEnv
  }
})

test('loadConfig prefers overrides.trustProxy over TRUST_PROXY', () => {
  const config = loadConfig({
    configPath: path.join(os.tmpdir(), 'yrp-config-test-unused.json'),
    playlists: [],
    trustProxy: 5,
  })
  assert.equal(config.trustProxy, 5)
})

test('loadConfig rejects malformed and out-of-range numeric environment settings', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-numbers-'))
  const configPath = path.join(tempDir, 'missing.json')
  const invalidSettings: [string, string][] = [
    ['MEDIA_CACHE_MAX_BYTES', '10GB'],
    ['LIVE_RELAY_MAX_BYTES', 'Infinity'],
    ['DEFAULT_MAX_SLOTS', 'NaN'],
    ['DEFAULT_MAX_SLOTS', '0'],
    ['MEDIA_MAX_HEIGHT', '1080.5'],
    ['YTDLP_TIMEOUT_MS', '2147483648'],
    ['MEDIA_DOWNLOAD_TIMEOUT_MS', '0'],
    ['MANIFEST_CACHE_TTL_MS', '-1'],
    ['MANIFEST_RETRY_DELAY_MS', '-1'],
    ['MEDIA_CACHE_TTL_MS', ''],
    ['LIVE_RELAY_IDLE_TTL_MS', '9007199254740992'],
    ['TRUST_PROXY', '-1'],
    ['PORT', '65536'],
    ['VOD_PREFETCH_WINDOW', '33'],
    ['VOD_PREFETCH_WINDOW', '-1'],
    ['VOD_PREFETCH_WINDOW', 'abc'],
    ['VOD_PREFETCH_CONCURRENCY', '0'],
    ['VOD_PREFETCH_CONCURRENCY', '9'],
  ]
  for (const [name, value] of invalidSettings) {
    try {
      vi.stubEnv(name, value)
      assert.throws(() => loadConfig({ configPath }), new RegExp(name))
    } finally {
      vi.unstubAllEnvs()
    }
  }
})

test('loadConfig validates numeric overrides and Playlist maxSlots', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-slots-'))
  const configPath = path.join(tempDir, 'playlists.json')
  for (const maxSlots of [0, -1, 1.5, '1000', true]) {
    fs.writeFileSync(
      configPath,
      JSON.stringify({ playlists: [{ playlistId: 'pl1', maxSlots }] })
    )
    assert.throws(() => loadConfig({ configPath }), /maxSlots/)
  }
  fs.writeFileSync(configPath, JSON.stringify({ playlists: [] }))
  assert.throws(
    () => loadConfig({ configPath, defaultMaxSlots: NaN }),
    /DEFAULT_MAX_SLOTS/
  )
  assert.throws(
    () => loadConfig({ configPath, mediaCacheMaxBytes: Infinity }),
    /MEDIA_CACHE_MAX_BYTES/
  )
  assert.throws(
    () =>
      loadConfig({
        configPath,
        mediaCacheMaxBytes: true,
      } as unknown as Parameters<typeof loadConfig>[0]),
    /MEDIA_CACHE_MAX_BYTES/
  )
  const config = loadConfig({
    configPath,
    port: 0,
    trustProxy: 0,
    manifestCacheTtlMs: 0,
    manifestRetryDelayMs: 0,
    mediaCacheMaxBytes: 0,
  })
  assert.equal(config.port, 0)
  assert.equal(config.trustProxy, 0)
  assert.equal(config.mediaCacheMaxBytes, 0)
})

test('loadConfig defaults and overrides the VOD prefetch settings', () => {
  const configPath = path.join(os.tmpdir(), 'yrp-config-test-unused.json')
  const defaults = loadConfig({ configPath, playlists: [] })
  assert.equal(defaults.vodPrefetchWindow, 4)
  assert.equal(defaults.vodPrefetchConcurrency, 3)
  vi.stubEnv('VOD_PREFETCH_WINDOW', '0')
  vi.stubEnv('VOD_PREFETCH_CONCURRENCY', '8')
  try {
    const fromEnv = loadConfig({ configPath, playlists: [] })
    assert.equal(fromEnv.vodPrefetchWindow, 0)
    assert.equal(fromEnv.vodPrefetchConcurrency, 8)
  } finally {
    vi.unstubAllEnvs()
  }
  const overridden = loadConfig({
    configPath,
    playlists: [],
    vodPrefetchWindow: 32,
    vodPrefetchConcurrency: 1,
  })
  assert.equal(overridden.vodPrefetchWindow, 32)
  assert.equal(overridden.vodPrefetchConcurrency, 1)
})

test('loadConfig leaves ytdlpPotBaseUrl null when YTDLP_POT_BASE_URL is unset or empty', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-pot-'))
  const configPath = path.join(tempDir, 'missing.json')
  try {
    vi.stubEnv('YTDLP_POT_BASE_URL', undefined)
    assert.equal(loadConfig({ configPath }).ytdlpPotBaseUrl, null)
    vi.stubEnv('YTDLP_POT_BASE_URL', '')
    assert.equal(loadConfig({ configPath }).ytdlpPotBaseUrl, null)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('loadConfig reads YTDLP_POT_BASE_URL and strips trailing slashes', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-pot-'))
  const configPath = path.join(tempDir, 'missing.json')
  try {
    vi.stubEnv('YTDLP_POT_BASE_URL', 'http://bgutil-provider:4416/')
    assert.equal(
      loadConfig({ configPath }).ytdlpPotBaseUrl,
      'http://bgutil-provider:4416'
    )
  } finally {
    vi.unstubAllEnvs()
  }
  assert.equal(
    loadConfig({ configPath, ytdlpPotBaseUrl: 'https://pot.example/base//' })
      .ytdlpPotBaseUrl,
    'https://pot.example/base'
  )
})

test('loadConfig leaves ytdlpCookiesFile null when YTDLP_COOKIES_FILE is unset or blank', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-cookies-'))
  const configPath = path.join(tempDir, 'missing.json')
  try {
    vi.stubEnv('YTDLP_COOKIES_FILE', undefined)
    assert.equal(loadConfig({ configPath }).ytdlpCookiesFile, null)
    vi.stubEnv('YTDLP_COOKIES_FILE', '  ')
    assert.equal(loadConfig({ configPath }).ytdlpCookiesFile, null)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('loadConfig reads YTDLP_COOKIES_FILE trimmed, and an override wins', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-cookies-'))
  const configPath = path.join(tempDir, 'missing.json')
  try {
    vi.stubEnv('YTDLP_COOKIES_FILE', ' /data/cookies.txt ')
    assert.equal(
      loadConfig({ configPath }).ytdlpCookiesFile,
      '/data/cookies.txt'
    )
    assert.equal(
      loadConfig({ configPath, ytdlpCookiesFile: '/other/cookies.txt' })
        .ytdlpCookiesFile,
      '/other/cookies.txt'
    )
  } finally {
    vi.unstubAllEnvs()
  }
})

test('loadConfig rejects an invalid YTDLP_POT_BASE_URL', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-pot-'))
  const configPath = path.join(tempDir, 'missing.json')
  for (const value of [
    'not a url',
    'ftp://host',
    'http://h:1/a;b',
    'http://h:1/a,b',
  ]) {
    try {
      vi.stubEnv('YTDLP_POT_BASE_URL', value)
      assert.throws(
        () => loadConfig({ configPath }),
        new Error(
          `YTDLP_POT_BASE_URL must be an http(s) URL without "," or ";" (got: ${value})`
        )
      )
    } finally {
      vi.unstubAllEnvs()
    }
  }
})
