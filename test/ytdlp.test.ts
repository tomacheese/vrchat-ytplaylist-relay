import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test, vi } from 'vitest'
import {
  downloadVideo,
  fetchPlaylistEntries,
  resolveVideoJson,
  YtdlpError,
} from '../src/ytdlp'
import { logger } from '../src/logger'
import { getResolveProgress } from '../src/resolve-progress'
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
  | 'fail-without-cookies'
  | 'hang-with-cookies'
  | 'hang-without-cookies'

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
if (template && withCookies && args.includes('--max-filesize')) {
  const leftover = path.join(path.dirname(template), 'leftover.bin')
  if (fs.existsSync(leftover)) process.exit(2)
}
const hang = () => new Promise(() => setInterval(() => {}, 1000))
if (mode === 'hang-without-cookies' && !withCookies) await hang()
if (mode === 'hang-with-cookies' && withCookies) await hang()
if (
  mode === 'always-fail' ||
  (mode === 'fail-with-cookies' && withCookies) ||
  ((mode === 'fail-without-cookies' || mode === 'hang-with-cookies') && !withCookies)
) {
  if (template && args.includes('--max-filesize')) {
    fs.writeFileSync(path.join(path.dirname(template), 'leftover.bin'), Buffer.alloc(1000))
  }
  fs.writeSync(2, withCookies ? 'cookie-error' : 'anonymous-error')
  process.exit(1)
}
if (template) fs.writeFileSync(template.replace('%(ext)s', 'mp4'), 'video')
else process.stdout.write(JSON.stringify({ entries: [], formats: [], from: withCookies ? 'cookies' : 'plain' }))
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

for (const [name, run] of operations) {
  test(`${name} runs once without --cookies when the anonymous run succeeds`, async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake('ok')
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await run({
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      potBaseUrl: 'http://bgutil-provider:4416',
      cookiesFile: cookiesPath,
    })
    const [argv, ...rest] = invocations()
    assert.equal(rest.length, 0)
    assert.equal(argv.includes(COOKIES_FLAG), false)
    assert.deepEqual(youtubeArgs(argv), [YOUTUBE_POT_ARGS])
    assert.equal(warnSpy.mock.calls.length, 0)
  })

  test(`${name} retries with --cookies after the PO Token args when the anonymous run fails`, async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake(
      'fail-without-cookies'
    )
    vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await run({
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      potBaseUrl: 'http://bgutil-provider:4416',
      cookiesFile: cookiesPath,
    })
    const [plain, withCookie, ...rest] = invocations()
    assert.equal(rest.length, 0)
    const cookiesIndex = withCookie.indexOf(COOKIES_FLAG)
    assert.equal(withCookie[cookiesIndex + 1], cookiesPath)
    assert.ok(withCookie.lastIndexOf(EXTRACTOR_ARGS_FLAG) < cookiesIndex)
    assert.deepEqual(youtubeArgs(withCookie), [
      'youtube:player_client=default,-tv_samsung,web_embedded;fetch_pot=always',
    ])
    assert.equal(plain.includes(COOKIES_FLAG), false)
    assert.equal(warnSpy.mock.calls.length, 1)
    const [event, , fields] = warnSpy.mock.calls[0]
    assert.equal(event, 'ytdlp.cookies.fallback')
    assert.ok(fields?.operation_id)
    assert.ok(fields.error instanceof YtdlpError)
    assert.equal('reason' in fields, false)
  })

  test(`${name} never retries when the cookies file is unset, null, missing, empty or a directory`, async () => {
    const { scriptPath, invocations } = cookieFake('always-fail')
    vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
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
      await assert.rejects(
        run({ ytdlpPath: scriptPath, timeoutMs: 5000, cookiesFile }),
        YtdlpError
      )
    }
    const all = invocations()
    assert.equal(all.length, candidates.length)
    for (const argv of all) assert.equal(argv.includes(COOKIES_FLAG), false)
    assert.equal(warnSpy.mock.calls.length, 0)
  })

  test(`${name} succeeds despite a cookies file that would make yt-dlp fail`, async () => {
    const { scriptPath, cookiesPath, invocations } =
      cookieFake('fail-with-cookies')
    await run({
      ytdlpPath: scriptPath,
      timeoutMs: 5000,
      cookiesFile: cookiesPath,
    })
    assert.equal(invocations().length, 1)
  })

  test(`${name} rejects after exactly two runs when both fail`, async () => {
    const { scriptPath, cookiesPath, invocations } = cookieFake('always-fail')
    vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    await assert.rejects(
      run({ ytdlpPath: scriptPath, timeoutMs: 5000, cookiesFile: cookiesPath }),
      { name: 'YtdlpError', code: 1, stderr: 'cookie-error\nanonymous-error' }
    )
    assert.equal(invocations().length, 2)
  })
}

test('the cookie fallback logs neither cookie file contents nor its path', async () => {
  const { scriptPath, cookiesPath } = cookieFake('fail-without-cookies')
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

test('resolveVideoJson returns the cookie result without HLS formats when the anonymous run fails', async () => {
  const { scriptPath, cookiesPath } = cookieFake('fail-without-cookies')
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  const json = await resolveVideoJson('abcdefghijk', {
    ytdlpPath: scriptPath,
    timeoutMs: 5000,
    cookiesFile: cookiesPath,
  })
  assert.equal((json as { from: string }).from, 'cookies')
})

test('a hanging cookie run ends after the cookie timeout', async () => {
  const { scriptPath, cookiesPath } = cookieFake('hang-with-cookies')
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  await assert.rejects(
    resolveVideoJson('abcdefghijk', {
      ytdlpPath: scriptPath,
      timeoutMs: 4000,
      cookiesTimeoutMs: 500,
      cookiesFile: cookiesPath,
    }),
    {
      code: 'ETIMEDOUT',
      message: 'yt-dlp timed out after 500ms for video abcdefghijk',
    }
  )
})

test('a placeholder resolution gives the cookie run the overall timeout', async () => {
  const { scriptPath, cookiesPath } = cookieFake('hang-with-cookies')
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  vi.spyOn(logger, 'info').mockImplementation(() => undefined)
  await assert.rejects(
    resolveVideoJson('abcdefghijk', {
      ytdlpPath: scriptPath,
      timeoutMs: 1500,
      cookiesTimeoutMs: 500,
      cookiesFile: cookiesPath,
      trackProgress: true,
    }),
    {
      code: 'ETIMEDOUT',
      message: 'yt-dlp timed out after 1500ms for video abcdefghijk',
    }
  )
})

test('a timed-out anonymous run is followed by the cookie run', async () => {
  const { scriptPath, cookiesPath, invocations } = cookieFake(
    'hang-without-cookies'
  )
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  const json = await resolveVideoJson('abcdefghijk', {
    ytdlpPath: scriptPath,
    timeoutMs: 1500,
    cookiesFile: cookiesPath,
  })
  assert.equal((json as { from: string }).from, 'cookies')
  assert.equal(invocations().length, 2)
})

test('downloadVideo retries from an empty temp directory after a failed anonymous run left files over the size limit', async () => {
  const { scriptPath, cookiesPath, invocations } = cookieFake(
    'fail-without-cookies'
  )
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

test('resolveVideoJson records progress per attempt and keeps debug lines out of errors', async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-ytdlp-progress-'))
  const scriptPath = path.join(tempDir, 'fake-ytdlp.mjs')
  const cookiesFile = path.join(tempDir, 'cookies.txt')
  fs.writeFileSync(cookiesFile, 'cookie')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const cookies = process.argv.includes('--cookies')
if (!process.argv.includes('-v')) process.exit(2)
process.stderr.write('[debug] noise\\n[youtube] x: Downloading webpage\\n')
if (!cookies) {
  process.stderr.write('ERROR: blocked')
  process.exit(1)
}
process.stderr.write('[youtube] x: Downloading tv player API JSON\\n')
process.stdout.write('{}')
`,
    { mode: 0o755 }
  )
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)

  await resolveVideoJson('abcdefghijk', {
    ytdlpPath: scriptPath,
    timeoutMs: 10_000,
    cookiesFile,
    trackProgress: true,
  })

  const { cookies, stage, firstAttemptMs } = getResolveProgress('abcdefghijk')
  assert.deepEqual({ cookies, stage }, { cookies: true, stage: 'auth' })
  assert.equal(typeof firstAttemptMs, 'number')
  const fields = warn.mock.calls[0][2] as { error: YtdlpError }
  assert.equal(
    fields.error.stderr,
    '[youtube] x: Downloading webpage\nERROR: blocked'
  )
})
