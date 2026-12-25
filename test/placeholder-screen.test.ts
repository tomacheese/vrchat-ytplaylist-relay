import assert from 'node:assert/strict'
import { beforeEach, test, vi } from 'vitest'
import { drawArt } from '../src/placeholder-art'
import { logger } from '../src/logger'
import {
  artFilter,
  screenDetail,
  screenTitle,
  sessionFilter,
  STEPS,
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

test('screenTitle keeps one line of at most 34 characters', () => {
  assert.equal(screenTitle(' a\nb '), 'a b')
  assert.equal(screenTitle('a'.repeat(34)), 'a'.repeat(34))
  assert.equal(screenTitle('a'.repeat(35)), `${'a'.repeat(33)}…`)
  assert.equal(screenTitle('😀'.repeat(35)), `${'😀'.repeat(33)}…`)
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
