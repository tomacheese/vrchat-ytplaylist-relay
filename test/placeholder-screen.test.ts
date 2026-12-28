import assert from 'node:assert/strict'
import { beforeEach, test, vi } from 'vitest'
import { characterWidths } from '../src/font-width'
import { logger } from '../src/logger'
import {
  buildScreen,
  formatDuration,
  formatLength,
  screenTitle,
  STAGE_LABELS,
} from '../src/placeholder-screen'
import type { ScreenModel } from '../src/placeholder-screen'
import {
  clearResolveProgress,
  finishResolveAttempt,
  getResolveProgress,
  observeResolveLine,
  startResolveAttempt,
} from '../src/resolve-progress'

const ID = 'abcdefghijk'

beforeEach(() => {
  clearResolveProgress()
})

function stagesAfter(cookies: boolean, lines: string[]): string[] {
  startResolveAttempt(ID, cookies)
  return lines.map((line) => {
    observeResolveLine(ID, line)
    return getResolveProgress(ID).stage
  })
}

test('an anonymous attempt moves through connect, player info and format', () => {
  assert.deepEqual(
    stagesAfter(false, [
      `[youtube] ${ID}: Downloading webpage`,
      `[youtube] ${ID}: Downloading visionos player API JSON`,
      `[youtube] ${ID}: Downloading m3u8 information`,
      `[info] ${ID}: Downloading 1 format(s): 401+251`,
    ]),
    ['connect', 'playerInfo', 'format', 'format']
  )
})

test('a cookie attempt also checks authentication and solves the signature, never backwards', () => {
  assert.deepEqual(
    stagesAfter(true, [
      `[youtube] ${ID}: Downloading webpage`,
      `[youtube] ${ID}: Downloading tv client config`,
      `[youtube] ${ID}: Downloading tv downgraded player API JSON`,
      '[youtube] [jsc:deno] Solving JS challenges using deno',
      `[youtube] ${ID}: Downloading web safari player API JSON`,
      `[youtube] ${ID}: Downloading m3u8 information`,
    ]),
    ['connect', 'playerInfo', 'auth', 'signature', 'signature', 'format']
  )
})

test('characterWidths reads advances through the character map of a font', () => {
  const font = Buffer.alloc(200)
  const tables = [
    ['head', 80],
    ['hhea', 110],
    ['hmtx', 150],
    ['cmap', 160],
  ] as const
  font.writeUInt16BE(tables.length, 4)
  for (const [i, [tag, offset]] of tables.entries()) {
    font.write(tag, 12 + i * 16, 'latin1')
    font.writeUInt32BE(offset, 12 + i * 16 + 8)
  }
  font.writeUInt16BE(1000, 80 + 18)
  font.writeUInt16BE(2, 110 + 34)
  // Glyph 0 (missing) is 1000 units wide, glyph 1 is 500.
  font.writeUInt16BE(1000, 150)
  font.writeUInt16BE(500, 154)
  font.writeUInt16BE(1, 162)
  font.writeUInt32BE(12, 168)
  font.writeUInt16BE(12, 172)
  font.writeUInt32BE(1, 184)
  font.writeUInt32BE(65, 188)
  font.writeUInt32BE(65, 192)
  font.writeUInt32BE(1, 196)

  const widths = characterWidths(font, 27)
  assert.equal(widths('A'), 14)
  assert.equal(widths('B'), 27)
})

/** Full-width 27 px, half-width 15 px. */
const width = (character: string): number => (character <= '~' ? 15 : 27)

test('screenTitle wraps at the width and cuts the last line', () => {
  assert.equal(screenTitle(' a\nb ', width), 'a b')
  assert.equal(
    screenTitle('a'.repeat(30), width, 150, 3),
    ['a'.repeat(10), 'a'.repeat(10), 'a'.repeat(10)].join('\n')
  )
  assert.equal(
    screenTitle('a'.repeat(31), width, 150, 3),
    `${'a'.repeat(10)}\n${'a'.repeat(10)}\n${'a'.repeat(8)}…`
  )
  assert.equal(screenTitle('', width), '')
})

test('screenTitle does not split a Latin word', () => {
  assert.equal(
    screenTitle('never gonna give', width, 150, 3),
    'never\ngonna give'
  )
  assert.equal(screenTitle('abcdefghij klm', width, 150, 3), 'abcdefghij\nklm')
  assert.equal(screenTitle('あいうえお abc', width, 150, 3), 'あいうえお\nabc')
})

test('screenTitle does not start a line with closing punctuation', () => {
  assert.equal(
    screenTitle('あ'.repeat(5) + '】い', width, 135, 3),
    'ああああ\nあ】い'
  )
})

test('durations and lengths', () => {
  assert.equal(formatDuration(4075), '4.1秒')
  assert.equal(formatDuration(9960), '10秒')
  assert.equal(formatLength(754), '12:34')
  assert.equal(formatLength(3661), '1:01:01')
})

const model: ScreenModel = {
  videoId: ID,
  title: "it's %{evil}:text=x",
  channel: 'channel',
  lengthSeconds: 1631,
  stages: [
    { state: 'done', durationMs: 300 },
    { state: 'done', durationMs: 4075 },
    { state: 'running', estimateMs: 12_000 },
    { state: 'waiting', estimateMs: 4000 },
    { state: 'running', estimateMs: 1000, exceeded: true },
    { state: 'waiting' },
    { state: 'waiting' },
  ],
  status: { kind: 'retry', firstAttemptMs: 13_247, resolved: false },
  expected: '13:19:42 JST',
  notice: null,
}

test('the screen shows stage colors, durations, estimates and the retry line', () => {
  const { filter, textFiles } = buildScreen(model)
  assert.ok(filter.includes('drawbox=x=64:y=560:w=200:h=14:color=0x3FB950'))
  assert.ok(filter.includes('drawbox=x=420:y=554:w=144:h=26:color=0xFF9F1C'))
  assert.ok(filter.includes('drawbox=x=568:y=560:w=144:h=14:color=0x3A3A3A'))
  for (const text of [
    ...STAGE_LABELS,
    '4.1秒',
    '約12秒',
    '超過',
    '1回目の取得は13秒で失敗。認証ありで再試行しています',
    String.raw`13\:19\:42 JST`,
    String.raw`27\:11`,
  ]) {
    assert.ok(filter.includes(`'${text}'`), text)
  }
  assert.deepEqual(textFiles, {
    'title.txt': "it's %{evil}:text=x",
    'channel.txt': 'channel',
  })
  assert.ok(!filter.includes('evil'))
  // A Playlist row has its own place, so the rows below it do not move.
  assert.ok(
    filter.includes("text='動画 ID':fontsize=22:fontcolor=0x8A8A8A:x=824")
  )
  assert.ok(filter.includes("y=400-ascent:text='動画 ID'"))
  assert.ok(!filter.includes('再生リスト'))
})

test('a resolved retry says so, and an odd video ID is left out', () => {
  const { filter } = buildScreen({
    ...model,
    videoId: "x':evil",
    status: { kind: 'retry', firstAttemptMs: 13_247, resolved: true },
  })
  assert.ok(filter.includes('1回目の取得は13秒で失敗。2回目で取得しました'))
  assert.ok(!filter.includes('evil'))
})

test('the queue line, the thumbnail and the unknown title', () => {
  const screen = buildScreen({
    ...model,
    title: '',
    channel: '',
    status: { kind: 'queued' },
    thumbnail: 'hq',
  })
  assert.ok(screen.filter.includes('順番を待っています'))
  assert.ok(screen.filter.includes('[0:v]crop=iw:iw*9/16,scale=720:405'))
  assert.deepEqual(screen.textFiles, {})
})

test('a notice replaces the progress row and the expected start', () => {
  const notice = (kind: boolean | 'failure'): string =>
    buildScreen({ ...model, notice: kind }).filter
  assert.ok(notice(false).includes('接続し直すと視聴できます'))
  assert.ok(notice(true).includes('自動で切り替わります'))
  assert.ok(
    notice('failure').includes('読み込みに失敗しました。再生方法を切り替えます')
  )
  assert.ok(!notice(true).includes('再生開始見込'))
  assert.ok(!notice(true).includes('接続:'))
  assert.ok(notice(true).includes('動画 ID'))
})

test('a finished attempt is logged with the time spent in each stage', () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
  startResolveAttempt(ID, true)
  vi.advanceTimersByTime(100)
  observeResolveLine(ID, '[youtube] x: Downloading tv client config')
  vi.advanceTimersByTime(250)
  finishResolveAttempt(ID, 'timeout')
  assert.deepEqual(info.mock.calls[0][2], {
    video_id: ID,
    attempt: 2,
    cookies: true,
    outcome: 'timeout',
    duration_ms: 350,
    last_stage: 'playerInfo',
    stage_ms: { connect: 100, playerInfo: 250 },
  })
  vi.useRealTimers()
  info.mockRestore()
})

test('screenTitle replaces the vertical repeat marks', () => {
  assert.equal(screenTitle('a〱b〲c', width), 'a b c')
})

test('the status line is centered at y=630', () => {
  const { filter } = buildScreen(model)
  assert.ok(filter.includes("y=637-ascent:text='1回目の取得は"))
})
