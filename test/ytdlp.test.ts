import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, test, vi } from 'vitest'
import {
  downloadVideo,
  fetchPlaylistEntries,
  resolveVideoJson,
  YtdlpError,
} from '../src/ytdlp'
import { logger } from '../src/logger'
import { probeVideoCodec } from '../src/video-probe'

vi.mock('../src/video-probe', () => ({
  probeVideoCodec: vi.fn(() => Promise.resolve('h264')),
}))

let tempDir: string | undefined

afterEach(() => {
  vi.restoreAllMocks()
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  tempDir = undefined
})

function fakeDownloader(): string {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-limit-'))
  const scriptPath = path.join(tempDir, 'fake-ytdlp.mjs')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
const template = args[args.indexOf('-o') + 1]
fs.writeFileSync(template.replace('%(ext)s', 'mp4'), 'new video bytes')
`,
    { mode: 0o755 }
  )
  return scriptPath
}

test('downloadVideo rejects oversized output without replacing a completed file or leaving temporary files', async () => {
  const ytdlpPath = fakeDownloader()
  const dir = path.dirname(ytdlpPath)
  const destPath = path.join(dir, 'cached.mp4')
  fs.writeFileSync(destPath, 'old')
  await assert.rejects(
    downloadVideo('abcdefghijk', destPath, {
      ytdlpPath,
      timeoutMs: 2000,
      maxHeight: 1080,
      maxBytes: 3,
    }),
    (error: unknown) => error instanceof YtdlpError && error.code === 'EFBIG'
  )
  assert.equal(fs.readFileSync(destPath, 'utf8'), 'old')
  assert.equal(
    fs.readdirSync(dir).some((name) => name.includes('.download-')),
    false
  )
})

test('downloadVideo accepts a file exactly at the capacity limit', async () => {
  const ytdlpPath = fakeDownloader()
  const destPath = path.join(path.dirname(ytdlpPath), 'cached.mp4')
  await downloadVideo('abcdefghijk', destPath, {
    ytdlpPath,
    timeoutMs: 2000,
    maxHeight: 1080,
    maxBytes: Buffer.byteLength('new video bytes'),
  })
  assert.equal(fs.readFileSync(destPath, 'utf8'), 'new video bytes')
})

test('downloadVideo stops a still-running downloader when temporary output exceeds the capacity limit', async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-monitor-'))
  const dir = tempDir
  const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
  const destPath = path.join(dir, 'cached.mp4')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
const template = args[args.indexOf('-o') + 1]
fs.writeFileSync(template.replace('%(ext)s', 'mp4'), Buffer.alloc(1024 * 1024))
setInterval(() => {}, 1000)
`,
    { mode: 0o755 }
  )
  fs.writeFileSync(destPath, 'old')
  await assert.rejects(
    downloadVideo('abcdefghijk', destPath, {
      ytdlpPath: scriptPath,
      timeoutMs: 10_000,
      maxHeight: 1080,
      maxBytes: 1024,
    }),
    (error: unknown) => error instanceof YtdlpError && error.code === 'EFBIG'
  )
  assert.equal(fs.readFileSync(destPath, 'utf8'), 'old')
  assert.equal(
    fs.readdirSync(dir).some((name) => name.includes('.download-')),
    false
  )
})

test.skipIf(process.platform !== 'linux')(
  'downloadVideo terminates the downloader when temporary output cannot be inspected',
  async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-inspect-'))
    const dir = tempDir
    const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
    fs.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
const template = args[args.indexOf('-o') + 1]
fs.rmSync(path.dirname(template), { recursive: true, force: true })
setInterval(() => {}, 1000)
`,
      { mode: 0o755 }
    )
    await assert.rejects(
      downloadVideo('abcdefghijk', path.join(dir, 'cached.mp4'), {
        ytdlpPath: scriptPath,
        timeoutMs: 10_000,
        maxHeight: 1080,
        maxBytes: 1024,
      }),
      (error: unknown) => error instanceof YtdlpError && error.code === 'EIO'
    )
  }
)

test.skipIf(process.platform !== 'linux')(
  'downloadVideo terminates descendants and waits for pipes to close before timeout cleanup',
  async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-tree-'))
    const dir = tempDir
    const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
    const pidPath = path.join(dir, 'child.pid')
    fs.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import fs from 'node:fs'
import { spawn } from 'node:child_process'
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
fs.writeFileSync(${JSON.stringify(pidPath)}, String(child.pid))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 }
    )
    try {
      await assert.rejects(
        downloadVideo('abcdefghijk', path.join(dir, 'cached.mp4'), {
          ytdlpPath: scriptPath,
          timeoutMs: 1000,
          maxHeight: 1080,
        }),
        (error: unknown) =>
          error instanceof YtdlpError && error.code === 'ETIMEDOUT'
      )
      assert.ok(
        fs.existsSync(pidPath),
        'fake downloader must spawn a descendant before timeout'
      )
      const pid = Number(fs.readFileSync(pidPath, 'utf8'))
      let state = ''
      try {
        state =
          fs
            .readFileSync(`/proc/${pid}/stat`, 'utf8')
            .split(') ', 2)[1]
            ?.split(' ', 1)[0] ?? ''
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT')
      }
      assert.ok(
        state === '' || state === 'Z',
        `descendant must not be running (state ${state})`
      )
      assert.equal(
        fs.readdirSync(dir).some((name) => name.includes('.download-')),
        false
      )
    } finally {
      if (fs.existsSync(pidPath)) {
        const pid = Number(fs.readFileSync(pidPath, 'utf8'))
        try {
          process.kill(pid, 'SIGKILL')
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
        }
      }
    }
  }
)

test.skipIf(process.platform !== 'linux')(
  'downloadVideo terminates descendants and removes temporary files on SIGTERM',
  async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-signal-'))
    const dir = tempDir
    const scriptPath = path.join(dir, 'fake-ytdlp.mjs')
    const pidPath = path.join(dir, 'child.pids')
    const destinationPath = path.join(dir, 'cached.mp4')
    fs.writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import fs from 'node:fs'
import { spawn } from 'node:child_process'
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
fs.appendFileSync(process.env.YR_TEST_PID_PATH, String(child.pid) + String.fromCharCode(10))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 }
    )

    const parent = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `const { downloadVideo } = require('./src/ytdlp.ts'); const destinationPath = process.env.YR_TEST_DESTINATION_PATH; const options = { ytdlpPath: process.env.YR_TEST_SCRIPT_PATH, timeoutMs: 10000, maxHeight: 1080 }; downloadVideo('abcdefghijk', destinationPath, options).catch(() => downloadVideo('abcdefghijk', destinationPath, options).catch(() => {}))`,
      ],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          YR_TEST_PID_PATH: pidPath,
          YR_TEST_DESTINATION_PATH: destinationPath,
          YR_TEST_SCRIPT_PATH: scriptPath,
        },
      }
    )

    try {
      const deadline = Date.now() + 5000
      while (!fs.existsSync(pidPath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.ok(
        fs.existsSync(pidPath),
        'fake downloader must spawn a descendant'
      )
      const descendantPids = fs
        .readFileSync(pidPath, 'utf8')
        .trim()
        .split('\n')
        .map(Number)
      const parentClosed = new Promise<NodeJS.Signals | null>((resolve) => {
        parent.once('close', (_code, signal) => {
          resolve(signal)
        })
      })
      parent.kill('SIGTERM')
      const exitSignal = await parentClosed
      assert.equal(exitSignal, 'SIGTERM')
      assert.equal(
        descendantPids.length,
        1,
        'shutdown must not spawn another downloader before exiting'
      )

      let state = ''
      try {
        state =
          fs
            .readFileSync(`/proc/${descendantPids[0]}/stat`, 'utf8')
            .split(') ', 2)[1]
            ?.split(' ', 1)[0] ?? ''
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT')
      }
      assert.ok(
        state === '' || state === 'Z',
        `descendant must not be running (state ${state})`
      )
      assert.equal(
        fs.readdirSync(dir).some((name) => name.includes('.download-')),
        false
      )
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) {
        parent.kill('SIGKILL')
      }
      if (fs.existsSync(pidPath)) {
        const pids = fs.readFileSync(pidPath, 'utf8').trim().split('\n')
        for (const pidValue of pids) {
          try {
            process.kill(Number(pidValue), 'SIGKILL')
          } catch (error) {
            assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
          }
        }
      }
    }
  }
)

const EXTRACTOR_ARGS_FLAG = '--extractor-args'
const YOUTUBE_ARGS = 'youtube:player_client=default,-tv_samsung'
const YOUTUBE_POT_ARGS = `${YOUTUBE_ARGS};fetch_pot=always`

function youtubeArgs(argv: string[]): string[] {
  return argv.filter((arg) => arg.startsWith('youtube:'))
}

function argvRecorder(): { scriptPath: string; argvPath: string } {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-argv-'))
  const scriptPath = path.join(tempDir, 'fake-ytdlp.mjs')
  const argvPath = path.join(tempDir, 'argv.json')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(args))
if (args.includes('-o')) {
  const template = args[args.indexOf('-o') + 1]
  fs.writeFileSync(template.replace('%(ext)s', 'mp4'), 'video')
} else {
  process.stdout.write(JSON.stringify({ entries: [] }))
}
`,
    { mode: 0o755 }
  )
  return { scriptPath, argvPath }
}

function readArgv(argvPath: string): string[] {
  return JSON.parse(fs.readFileSync(argvPath, 'utf8')) as string[]
}

const operations: [
  string,
  (options: {
    ytdlpPath: string
    timeoutMs: number
    potBaseUrl?: string | null
    cookiesFile?: string | null
  }) => Promise<unknown>,
][] = [
  ['fetchPlaylistEntries', (options) => fetchPlaylistEntries('PLabc', options)],
  ['resolveVideoJson', (options) => resolveVideoJson('abcdefghijk', options)],
  [
    'downloadVideo',
    (options) =>
      downloadVideo(
        'abcdefghijk',
        path.join(path.dirname(options.ytdlpPath), 'out.mp4'),
        { ...options, maxHeight: 1080 }
      ),
  ],
]

for (const [name, run] of operations) {
  test(`${name} passes the PO Token provider to yt-dlp when potBaseUrl is set`, async () => {
    const { scriptPath, argvPath } = argvRecorder()
    await run({
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      potBaseUrl: 'http://bgutil-provider:4416',
    })
    assert.deepEqual(readArgv(argvPath).slice(0, 4), [
      EXTRACTOR_ARGS_FLAG,
      'youtubepot-bgutilhttp:base_url=http://bgutil-provider:4416',
      EXTRACTOR_ARGS_FLAG,
      YOUTUBE_POT_ARGS,
    ])
    assert.deepEqual(youtubeArgs(readArgv(argvPath)), [YOUTUBE_POT_ARGS])
  })

  test(`${name} passes only the player client selection when potBaseUrl is unset or null`, async () => {
    for (const potBaseUrl of [undefined, null]) {
      const { scriptPath, argvPath } = argvRecorder()
      await run({ ytdlpPath: scriptPath, timeoutMs: 5000, potBaseUrl })
      const argv = readArgv(argvPath)
      assert.deepEqual(argv.slice(0, 2), [EXTRACTOR_ARGS_FLAG, YOUTUBE_ARGS])
      assert.equal(argv.filter((arg) => arg === EXTRACTOR_ARGS_FLAG).length, 1)
      assert.deepEqual(youtubeArgs(argv), [YOUTUBE_ARGS])
    }
  })
}

const COOKIES_FLAG = '--cookies'
const SENTINEL = 'SENTINEL-COOKIE-VALUE'

type FakeMode =
  | 'ok'
  | 'always-fail'
  | 'fail-with-cookies'
  | 'no-hls-with-cookies'
  | 'no-hls-always'

/** Fake yt-dlp that appends one JSON argv line per invocation to `invocations.log`. */
function cookieFake(mode: FakeMode): {
  scriptPath: string
  cookiesPath: string
  invocations: () => string[][]
} {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-cookies-'))
  const scriptPath = path.join(tempDir, 'fake-ytdlp.mjs')
  const logPath = path.join(tempDir, 'invocations.log')
  const cookiesPath = path.join(tempDir, 'cookies.txt')
  fs.writeFileSync(cookiesPath, `# Netscape HTTP Cookie File\n${SENTINEL}\n`)
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + String.fromCharCode(10))
const template = args.includes('-o') ? args[args.indexOf('-o') + 1] : undefined
const withCookies = args.includes('--cookies')
const mode = ${JSON.stringify(mode)}
if (template && !withCookies && args.includes('--max-filesize')) {
  const leftover = path.join(path.dirname(template), 'leftover.bin')
  if (fs.existsSync(leftover)) process.exit(2)
}
if (mode === 'always-fail' || (mode === 'fail-with-cookies' && withCookies)) {
  if (template && args.includes('--max-filesize')) {
    fs.writeFileSync(path.join(path.dirname(template), 'leftover.bin'), Buffer.alloc(1000))
  }
  process.exit(1)
}
if (mode === 'no-hls-always' || (mode === 'no-hls-with-cookies' && withCookies)) {
  process.stdout.write(JSON.stringify({ formats: [], from: withCookies ? 'cookies' : 'plain' }))
  process.exit(0)
}
if (mode === 'no-hls-with-cookies') {
  process.stdout.write(JSON.stringify({ formats: [{ protocol: 'm3u8_native' }], from: 'plain' }))
  process.exit(0)
}
if (template) fs.writeFileSync(template.replace('%(ext)s', 'mp4'), 'video')
else process.stdout.write(JSON.stringify({ entries: [] }))
`,
    { mode: 0o755 }
  )
  return {
    scriptPath,
    cookiesPath,
    invocations: () =>
      fs
        .readFileSync(logPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
  }
}

function withoutCookies(argv: string[]): string[] {
  const index = argv.indexOf(COOKIES_FLAG)
  return index === -1
    ? argv
    : [...argv.slice(0, index), ...argv.slice(index + 2)]
}

for (const [name, run] of operations) {
  test(`${name} passes --cookies after the PO Token args when the cookies file exists and is non-empty`, async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake('ok')
    await run({
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      potBaseUrl: 'http://bgutil-provider:4416',
      cookiesFile: cookiesPath,
    })
    const [argv, ...rest] = invocations()
    assert.equal(rest.length, 0)
    const cookiesIndex = argv.indexOf(COOKIES_FLAG)
    assert.notEqual(cookiesIndex, -1)
    assert.equal(argv[cookiesIndex + 1], cookiesPath)
    assert.ok(argv.lastIndexOf(EXTRACTOR_ARGS_FLAG) < cookiesIndex)
    assert.deepEqual(youtubeArgs(argv), [YOUTUBE_POT_ARGS])
  })

  test(`${name} adds no --cookies when the file is unset, null, missing, empty or a directory`, async () => {
    const { scriptPath, invocations } = cookieFake('ok')
    const dir = path.dirname(scriptPath)
    const emptyPath = path.join(dir, 'empty.txt')
    fs.writeFileSync(emptyPath, '')
    const candidates = [
      undefined,
      null,
      path.join(dir, 'missing.txt'),
      emptyPath,
      dir,
    ]
    for (const cookiesFile of candidates) {
      await run({ ytdlpPath: scriptPath, timeoutMs: 5000, cookiesFile })
    }
    const all = invocations()
    assert.equal(all.length, candidates.length)
    for (const argv of all) assert.equal(argv.includes(COOKIES_FLAG), false)
  })

  test(`${name} retries once without cookies when the run with cookies fails and returns the retry's result`, async () => {
    const { scriptPath, cookiesPath, invocations } =
      cookieFake('fail-with-cookies')
    vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await run({
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      potBaseUrl: 'http://bgutil-provider:4416',
      cookiesFile: cookiesPath,
    })
    const all = invocations()
    assert.equal(all.length, 2)
    assert.equal(all[0].includes(COOKIES_FLAG), true)
    assert.deepEqual(all[1], withoutCookies(all[0]))
    assert.deepEqual(youtubeArgs(all[1]), [YOUTUBE_POT_ARGS])
    assert.equal(warnSpy.mock.calls.length, 1)
    assert.equal(warnSpy.mock.calls[0][0], 'ytdlp.cookies.fallback')
  })

  test(`${name} rejects with the retry's error after exactly two runs when both fail`, async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake('always-fail')
    vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await assert.rejects(
      run({ ytdlpPath: scriptPath, timeoutMs: 5000, cookiesFile: cookiesPath }),
      (error: unknown) => error instanceof YtdlpError
    )
    assert.equal(invocations().length, 2)
  })

  test(`${name} does not retry a failed run that did not use cookies`, async () => {
    const { scriptPath, invocations } = cookieFake('always-fail')
    vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await assert.rejects(
      run({ ytdlpPath: scriptPath, timeoutMs: 5000, cookiesFile: null }),
      (error: unknown) => error instanceof YtdlpError
    )
    assert.equal(invocations().length, 1)
    assert.equal(warnSpy.mock.calls.length, 0)
  })

  test(`${name} logs no fallback warning when the run with cookies succeeds`, async () => {
    const { scriptPath, cookiesPath } = cookieFake('ok')
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await run({
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      cookiesFile: cookiesPath,
    })
    assert.equal(warnSpy.mock.calls.length, 0)
  })
}

test('the cookie fallback logs neither cookie file contents nor its path', async () => {
  const { scriptPath, cookiesPath } = cookieFake('fail-with-cookies')
  const output: string[] = []
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line: unknown) => {
      output.push(String(line))
    })
  }
  await resolveVideoJson('abcdefghijk', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cookiesFile: cookiesPath,
  })
  const joined = output.join('\n')
  assert.ok(joined.includes('ytdlp.cookies.fallback'))
  assert.equal(joined.includes(SENTINEL), false)
  assert.equal(joined.includes(cookiesPath), false)
})

test('downloadVideo retries from an empty temp directory after a failed cookie run left files over the size limit', async () => {
  const { scriptPath, cookiesPath, invocations } =
    cookieFake('fail-with-cookies')
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  const destPath = path.join(path.dirname(scriptPath), 'cached.mp4')
  await downloadVideo('abcdefghijk', destPath, {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    maxHeight: 1080,
    maxBytes: 100,
    cookiesFile: cookiesPath,
  })
  assert.equal(invocations().length, 2)
  assert.equal(fs.readFileSync(destPath, 'utf8'), 'video')
})

const hasHls = (json: unknown): boolean =>
  (json as { formats: { protocol: string }[] }).formats.some(
    (format) => format.protocol === 'm3u8_native'
  )

describe('resolveVideoJson retry when the cookie run has no HLS format', () => {
  const resolve = (scriptPath: string, cookiesFile: string | null) =>
    resolveVideoJson(
      'abcdefghijk',
      { ytdlpPath: scriptPath, timeoutMs: 5000, cookiesFile },
      hasHls
    )

  test('retries once without cookies and uses the retry result when it has an HLS format', async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake(
      'no-hls-with-cookies'
    )
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const json = await resolve(scriptPath, cookiesPath)
    assert.equal((json as { from: string }).from, 'plain')
    const all = invocations()
    assert.equal(all.length, 2)
    assert.equal(all[0].includes(COOKIES_FLAG), true)
    assert.deepEqual(all[1], withoutCookies(all[0]))
    assert.deepEqual(youtubeArgs(all[1]), [YOUTUBE_ARGS])
    assert.equal(warnSpy.mock.calls.length, 1)
    assert.equal(warnSpy.mock.calls[0][0], 'ytdlp.cookies.fallback')
  })

  test('keeps the cookie result after a single retry when the retry has no HLS format either', async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake('no-hls-always')
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const json = await resolve(scriptPath, cookiesPath)
    assert.equal((json as { from: string }).from, 'cookies')
    assert.equal(invocations().length, 2)
  })

  test('does not retry when the cookie run has an HLS format', async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake('ok')
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await resolveVideoJson(
      'abcdefghijk',
      { ytdlpPath: scriptPath, timeoutMs: 5000, cookiesFile: cookiesPath },
      () => true
    )
    assert.equal(invocations().length, 1)
    assert.equal(warnSpy.mock.calls.length, 0)
  })

  test('does not retry when cookies were not used', async () => {
    const { scriptPath, invocations } = cookieFake('no-hls-always')
    await resolve(scriptPath, null)
    assert.equal(invocations().length, 1)
  })
})

function argRecordingDownloader(dir: string): {
  scriptPath: string
  argsPath: string
} {
  const scriptPath = path.join(dir, 'recording-ytdlp.mjs')
  const argsPath = path.join(dir, 'args.json')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(args))
const template = args[args.indexOf('-o') + 1]
fs.writeFileSync(template.replace('%(ext)s', 'mp4'), 'new video bytes')
`,
    { mode: 0o755 }
  )
  return { scriptPath, argsPath }
}

test('downloadVideo selects only AVC1 video with m4a audio', async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-format-'))
  const { scriptPath, argsPath } = argRecordingDownloader(tempDir)

  await downloadVideo('abcdefghijk', path.join(tempDir, 'cached.mp4'), {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    maxHeight: 720,
  })

  const args = JSON.parse(fs.readFileSync(argsPath, 'utf8')) as string[]
  assert.equal(
    args[args.indexOf('-f') + 1],
    'bestvideo[vcodec^=avc1][height<=720]+bestaudio[ext=m4a]/best[vcodec^=avc1][height<=720]'
  )
  assert.equal(args.includes('-S'), false)
})

test('downloadVideo rejects a non-H.264 result without replacing the existing file', async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-codec-'))
  const { scriptPath } = argRecordingDownloader(tempDir)
  const destPath = path.join(tempDir, 'cached.mp4')
  fs.writeFileSync(destPath, 'existing')
  vi.mocked(probeVideoCodec).mockResolvedValueOnce('vp9')

  await assert.rejects(
    downloadVideo('abcdefghijk', destPath, {
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      maxHeight: 1080,
    }),
    { message: 'Downloaded video abcdefghijk is vp9, expected h264' }
  )

  assert.equal(fs.readFileSync(destPath, 'utf8'), 'existing')
  assert.deepEqual(
    fs.readdirSync(tempDir).filter((name) => name.includes('.download-')),
    []
  )
})

test('downloadVideo treats a probe failure as a download failure', async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-probe-'))
  const { scriptPath } = argRecordingDownloader(tempDir)
  const destPath = path.join(tempDir, 'cached.mp4')
  vi.mocked(probeVideoCodec).mockRejectedValueOnce(new Error('no ffprobe'))

  await assert.rejects(
    downloadVideo('abcdefghijk', destPath, {
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      maxHeight: 1080,
    }),
    {
      message: 'Failed to probe the codec of downloaded video abcdefghijk',
      stderr: 'no ffprobe',
    }
  )

  assert.equal(fs.existsSync(destPath), false)
})
