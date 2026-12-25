import assert from 'node:assert/strict'
import { beforeEach, test } from 'vitest'
import { screenLines, screenTitle } from '../src/placeholder-screen'
import type { ScreenState } from '../src/placeholder-screen'
import {
  clearResolveProgress,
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

function states(state: ScreenState): [string, string][] {
  return screenLines(state).map((line) => [line.label, line.state])
}

test('the screen shows the running stage of an anonymous attempt without the cookie stages', () => {
  assert.deepEqual(
    states({
      progress: { cookies: false, stage: 'playerInfo' },
      phase: 'resolving',
    }),
    [
      ['1. 動画の確認', 'done'],
      ['2. 映像の取得', 'running'],
      ['YouTube へ接続', 'done'],
      ['再生情報の取得', 'running'],
      ['形式の選択', 'waiting'],
      ['3. 再生の準備', 'waiting'],
    ]
  )
})

test('the screen names the cookie attempt and then the preparation step', () => {
  assert.deepEqual(
    states({
      progress: { cookies: true, stage: 'format' },
      phase: 'preparing',
    }),
    [
      ['1. 動画の確認', 'done'],
      ['2. 映像の取得（2回目\u{3000}認証あり）', 'done'],
      ['YouTube へ接続', 'done'],
      ['再生情報の取得', 'done'],
      ['認証の確認', 'done'],
      ['署名の解決', 'done'],
      ['形式の選択', 'done'],
      ['3. 再生の準備', 'running'],
    ]
  )
})

test('screenTitle keeps one line that fits 68 half-width columns', () => {
  assert.equal(screenTitle(' a\nb '), 'a b')
  assert.equal(screenTitle('a'.repeat(68)), 'a'.repeat(68))
  assert.equal(screenTitle('a'.repeat(69)), `${'a'.repeat(67)}…`)
  assert.equal(screenTitle('あ'.repeat(34)), 'あ'.repeat(34))
  assert.equal(screenTitle('😀'.repeat(35)), `${'😀'.repeat(33)}…`)
})
