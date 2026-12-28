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

const unusedConfigPath = path.join(os.tmpdir(), 'yrp-config-test-unused.json')

/** Runs `fn` with the given environment variables set (undefined deletes), restoring them afterwards. */
function withEnv(
  env: Record<string, string | undefined>,
  fn: () => void
): void {
  const saved = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]])
  )
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  try {
    fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  }
}

const noDeliveryEnv = {
  VOD_DELIVERY: undefined,
  LIVE_DELIVERY: undefined,
  DELIVERY_FALLBACK: undefined,
  VOD_BACKGROUND_CACHE: undefined,
  MEDIA_DELIVERY_MODE: undefined,
  LIVE_DELIVERY_MODE: undefined,
}

test('loadConfig defaults the delivery settings', () => {
  withEnv(noDeliveryEnv, () => {
    const config = loadConfig({ configPath: unusedConfigPath, playlists: [] })

    assert.equal(config.vodDelivery, 'redirect')
    assert.equal(config.liveDelivery, 'redirect')
    assert.equal(config.deliveryFallback, 'none')
    assert.equal(config.vodBackgroundCache, false)
  })
})

test('loadConfig reads the delivery settings from the environment', () => {
  withEnv(
    {
      ...noDeliveryEnv,
      VOD_DELIVERY: ' relay ',
      LIVE_DELIVERY: 'proxy',
      DELIVERY_FALLBACK: 'youtube',
      VOD_BACKGROUND_CACHE: 'true',
    },
    () => {
      const config = loadConfig({ configPath: unusedConfigPath, playlists: [] })

      assert.equal(config.vodDelivery, 'relay')
      assert.equal(config.liveDelivery, 'proxy')
      assert.equal(config.deliveryFallback, 'youtube')
      assert.equal(config.vodBackgroundCache, true)
    }
  )
})

test('loadConfig lets overrides win over the environment', () => {
  withEnv({ ...noDeliveryEnv, VOD_DELIVERY: 'proxy' }, () => {
    const config = loadConfig({
      configPath: unusedConfigPath,
      playlists: [],
      vodDelivery: 'relay',
    })

    assert.equal(config.vodDelivery, 'relay')
  })
})

test('loadConfig treats empty delivery variables as unset', () => {
  withEnv(
    {
      ...noDeliveryEnv,
      VOD_DELIVERY: '',
      LIVE_DELIVERY: '  ',
      DELIVERY_FALLBACK: '',
      VOD_BACKGROUND_CACHE: '',
    },
    () => {
      const config = loadConfig({ configPath: unusedConfigPath, playlists: [] })

      assert.equal(config.vodDelivery, 'redirect')
      assert.equal(config.liveDelivery, 'redirect')
      assert.equal(config.deliveryFallback, 'none')
      assert.equal(config.vodBackgroundCache, false)
    }
  )
})

test('loadConfig accepts every combination of the delivery settings', () => {
  const mechanisms = ['redirect', 'relay', 'proxy'] as const
  withEnv(noDeliveryEnv, () => {
    for (const vodDelivery of mechanisms) {
      for (const liveDelivery of mechanisms) {
        for (const deliveryFallback of ['none', 'youtube'] as const) {
          for (const vodBackgroundCache of [false, true]) {
            const config = loadConfig({
              configPath: unusedConfigPath,
              playlists: [],
              vodDelivery,
              liveDelivery,
              deliveryFallback,
              vodBackgroundCache,
            })

            assert.deepEqual(
              [
                config.vodDelivery,
                config.liveDelivery,
                config.deliveryFallback,
                config.vodBackgroundCache,
              ],
              [vodDelivery, liveDelivery, deliveryFallback, vodBackgroundCache]
            )
          }
        }
      }
    }
  })
})

test('loadConfig rejects invalid delivery values naming the variable and the value', () => {
  const cases: [Record<string, string>, string][] = [
    [
      { VOD_DELIVERY: 'hybrid' },
      'VOD_DELIVERY must be "redirect", "relay", "proxy" (got: hybrid)',
    ],
    [
      { LIVE_DELIVERY: 'relay-redirect' },
      'LIVE_DELIVERY must be "redirect", "relay", "proxy" (got: relay-redirect)',
    ],
    [
      { DELIVERY_FALLBACK: 'relay' },
      'DELIVERY_FALLBACK must be "none", "youtube" (got: relay)',
    ],
    [
      { VOD_BACKGROUND_CACHE: 'yes' },
      'VOD_BACKGROUND_CACHE must be "true" or "false" (got: yes)',
    ],
  ]
  for (const [env, message] of cases) {
    withEnv({ ...noDeliveryEnv, ...env }, () => {
      assert.throws(
        () => loadConfig({ configPath: unusedConfigPath, playlists: [] }),
        { message }
      )
    })
  }
})

test('loadConfig rejects the removed MEDIA_DELIVERY_MODE and LIVE_DELIVERY_MODE variables', () => {
  for (const name of ['MEDIA_DELIVERY_MODE', 'LIVE_DELIVERY_MODE']) {
    withEnv({ ...noDeliveryEnv, [name]: 'relay-redirect' }, () => {
      assert.throws(
        () => loadConfig({ configPath: unusedConfigPath, playlists: [] }),
        {
          message: `${name} was removed; use VOD_DELIVERY, LIVE_DELIVERY and DELIVERY_FALLBACK (see README)`,
        }
      )
    })
  }
})

test('loadConfig ignores empty removed variables', () => {
  withEnv({ ...noDeliveryEnv, MEDIA_DELIVERY_MODE: '' }, () => {
    assert.doesNotThrow(() =>
      loadConfig({ configPath: unusedConfigPath, playlists: [] })
    )
  })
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
    vodResolveCacheTtlMs: 0,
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

test('loadConfig defaults ytdlpCookiesTimeoutMs to 35000 and rejects values outside 1 to 2147483647', () => {
  const configPath = path.join(os.tmpdir(), 'yrp-no-such-config.json')
  assert.equal(loadConfig({ configPath }).ytdlpCookiesTimeoutMs, 35_000)
  for (const ytdlpCookiesTimeoutMs of [0, 2_147_483_648]) {
    assert.throws(() => loadConfig({ configPath, ytdlpCookiesTimeoutMs }), {
      message:
        'YTDLP_COOKIES_TIMEOUT_MS must be an integer between 1 and 2147483647',
    })
  }
})

test('loadConfig reads PLACEHOLDER_PLAYLIST as an opt-in boolean', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-test-'))
  const configPath = path.join(tempDir, 'none.json')

  assert.equal(loadConfig({ configPath }).placeholderPlaylist, false)
  for (const value of ['true', 'false']) {
    vi.stubEnv('PLACEHOLDER_PLAYLIST', value)
    assert.equal(
      loadConfig({ configPath }).placeholderPlaylist,
      value === 'true'
    )
  }
  vi.stubEnv('PLACEHOLDER_PLAYLIST', 'yes')
  assert.throws(() => loadConfig({ configPath }), /PLACEHOLDER_PLAYLIST/)
  vi.unstubAllEnvs()
})

test('loadConfig reads PLACEHOLDER_FAILURE_DISCONNECT as an opt-in boolean', () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-config-test-'))
  const configPath = path.join(tempDir, 'none.json')

  assert.equal(loadConfig({ configPath }).placeholderFailureDisconnect, false)
  vi.stubEnv('PLACEHOLDER_FAILURE_DISCONNECT', 'true')
  assert.equal(loadConfig({ configPath }).placeholderFailureDisconnect, true)
  vi.stubEnv('PLACEHOLDER_FAILURE_DISCONNECT', 'yes')
  assert.throws(
    () => loadConfig({ configPath }),
    /PLACEHOLDER_FAILURE_DISCONNECT/
  )
  vi.unstubAllEnvs()
})
