import assert from 'node:assert/strict'
import { beforeEach, test, vi } from 'vitest'
import { characterWidths } from '../src/font-width'
import { drawArt } from '../src/placeholder-art'
import { logger } from '../src/logger'
import {
  artFilter,
  noticeFilter,
  screenDetail,
  screenTitle,
  sessionFilter,
  STEPS,
  TITLE_WIDTH,
} from '../src/placeholder-screen'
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

test('the line under the steps names the running stage and marks the cookie retry', () => {
  assert.deepEqual(
    screenDetail({
      progress: { cookies: false, stage: 'playerInfo' },
      phase: 'resolving',
    }),
    { detail: '映像を取得しています（再生情報を取得中）', note: null }
  )
  assert.deepEqual(
    screenDetail({
      progress: { cookies: true, stage: 'signature' },
      phase: 'resolving',
    }),
    {
      detail: '映像を取得しています（署名を解決中）',
      note: '2回目の取得・認証あり',
    }
  )
  assert.equal(
    screenDetail({
      progress: { cookies: false, stage: 'format' },
      phase: 'preparing',
    }).detail,
    '再生の準備をしています'
  )
})

test('the step states follow the phase', () => {
  assert.deepEqual(STEPS, {
    checking: ['running', 'waiting', 'waiting'],
    resolving: ['done', 'running', 'waiting'],
    preparing: ['done', 'done', 'running'],
    ready: ['done', 'done', 'done'],
  })
})

test('the art is a 1280x720 gradient, with the step circles only when asked', () => {
  const header = 'P6\n1280 720\n255\n'
  const pixel = (image: Buffer, x: number, y: number): number[] => [
    ...image.subarray(
      header.length + (y * 1280 + x) * 3,
      header.length + (y * 1280 + x) * 3 + 3
    ),
  ]
  const plain = drawArt(null)
  assert.equal(plain.length, header.length + 1280 * 720 * 3)
  assert.deepEqual(pixel(plain, 0, 0), [13, 17, 23])
  assert.deepEqual(pixel(plain, 0, 719), [22, 28, 36])

  const steps = drawArt(STEPS.resolving)
  assert.deepEqual(pixel(steps, 418, 356), [63, 185, 80])
  assert.deepEqual(pixel(steps, 535, 356), [88, 166, 255])
  assert.deepEqual(pixel(steps, 640, 356), [88, 166, 255])
  assert.deepEqual(pixel(steps, 745, 356), [48, 54, 61])
  assert.deepEqual(pixel(steps, 850, 356), pixel(plain, 850, 356))
})

/** Full-width 27 px, half-width 15 px, like the real font at the title size. */
const width = (character: string): number => (character <= '~' ? 15 : 27)
const lineWidth = (line: string): number => {
  let sum = 0
  for (const character of line) sum += width(character)
  return sum
}

test('screenTitle keeps one line and every title that fits', () => {
  assert.equal(screenTitle(' a\nb ', width), 'a b')
  assert.equal(screenTitle('a'.repeat(73), width), 'a'.repeat(73))
  assert.equal(screenTitle('あ'.repeat(40), width), 'あ'.repeat(40))
})

test('screenTitle cuts a long title later than 34 characters and within the width', () => {
  for (const title of [
    'a'.repeat(200),
    'あ'.repeat(200),
    'Mix 混在 '.repeat(30),
    '😀'.repeat(200),
  ]) {
    const line = screenTitle(title, width)
    assert.ok(line.endsWith('…'))
    // eslint-disable-next-line unicorn/prefer-spread
    assert.ok(Array.from(line).length > 34)
    assert.ok(lineWidth(line) <= TITLE_WIDTH)
    // One more character would not have fitted.
    assert.ok(lineWidth(line) > TITLE_WIDTH - 27)
  }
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

test('the version appears once: in the art, and not in the per-segment text', () => {
  const version = /vrchat-ytplaylist-relay v[\d.]+/g
  const footers = ([null, 'resolving', 'preparing', 'ready'] as const).map(
    (phase) => {
      const art = artFilter(phase)
      assert.equal(art.match(version)?.length, 1)
      return art.split(',').at(-1)
    }
  )
  assert.equal(new Set(footers).size, 1)
  const perSegment = sessionFilter(
    { progress: { cookies: false, stage: 'connect' }, phase: 'resolving' },
    0
  )
  assert.equal(perSegment.match(version), null)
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

test('while the video is being checked the line says so', () => {
  assert.equal(
    screenDetail({
      progress: { cookies: false, stage: 'playerInfo' },
      phase: 'checking',
    }).detail,
    '動画を確認しています'
  )
})

test('asks to reconnect only when the player will not switch by itself', () => {
  assert.ok(noticeFilter(false).includes('接続し直すと視聴できます'))
  assert.ok(noticeFilter(true).includes('自動で切り替わります'))
  assert.ok(!noticeFilter(true).includes('接続し直す'))
})

test('the failure notice announces the switch to YouTube', () => {
  const filter = noticeFilter('failure')
  assert.ok(filter.includes('読み込みに失敗しました。再生方法を切り替えます'))
  assert.ok(
    filter.includes(
      '自動で YouTube の再生に切り替わります。そのままお待ちください'
    )
  )
})
