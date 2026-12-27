import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { logger } from '../src/logger'
import {
  consumeRestart,
  forgetRelay,
  getRelayHistory,
  recordRelay,
  resetRelayHistoryForTests,
} from '../src/relay-history'

const WINDOW_MS = 1000
let dataDir: string

beforeEach(() => {
  resetRelayHistoryForTests()
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-history-test-'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('entries persist across a process restart and re-registering keeps restarts', () => {
  recordRelay(dataDir, 'testVideo01', 'live')
  assert.equal(consumeRestart(dataDir, 'testVideo01', 3, WINDOW_MS), true)
  recordRelay(dataDir, 'testVideo01', 'vod')

  resetRelayHistoryForTests()

  const entry = getRelayHistory(dataDir, 'testVideo01')
  assert.equal(entry?.kind, 'vod')
  assert.equal(entry.restarts.length, 1)
})

test('consumeRestart allows max restarts per window', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const consume = () => consumeRestart(dataDir, 'testVideo01', 3, WINDOW_MS)
  assert.deepEqual(
    [consume(), consume(), consume(), consume()],
    [true, true, true, false]
  )
  vi.setSystemTime(Date.now() + WINDOW_MS)
  assert.equal(consume(), true)
})

test('forgetRelay removes the entry from the file', () => {
  recordRelay(dataDir, 'testVideo01', 'live')
  forgetRelay(dataDir, 'testVideo01')
  resetRelayHistoryForTests()
  assert.equal(getRelayHistory(dataDir, 'testVideo01'), undefined)
})

test('the oldest registration is dropped beyond 1000 entries', () => {
  const id = (i: number) => `video${String(i).padStart(6, '0')}`
  const seeded = Array.from({ length: 1000 }, (_, i) => [
    id(i),
    { kind: 'live', restarts: [] },
  ])
  fs.writeFileSync(
    path.join(dataDir, 'relays.json'),
    JSON.stringify(Object.fromEntries(seeded))
  )
  recordRelay(dataDir, id(0), 'live')
  recordRelay(dataDir, id(1000), 'live')
  assert.notEqual(getRelayHistory(dataDir, id(0)), undefined)
  assert.equal(getRelayHistory(dataDir, id(1)), undefined)
})

test('a missing file is empty without a log, an invalid one is logged', () => {
  const warn = vi.spyOn(logger, 'warn')
  assert.equal(getRelayHistory(dataDir, 'testVideo01'), undefined)
  assert.equal(warn.mock.calls.length, 0)

  for (const content of ['{', '{"testVideo01":{"kind":"x","restarts":[]}}']) {
    resetRelayHistoryForTests()
    fs.writeFileSync(path.join(dataDir, 'relays.json'), content)
    assert.equal(getRelayHistory(dataDir, 'testVideo01'), undefined)
  }
  assert.deepEqual(
    warn.mock.calls.map(([event]) => event),
    ['relay.history.load_failed', 'relay.history.load_failed']
  )
})

test('a write failure is logged and the memory state stays authoritative', () => {
  const warn = vi.spyOn(logger, 'warn')
  const notADir = path.join(dataDir, 'file')
  fs.writeFileSync(notADir, '')
  getRelayHistory(notADir, 'testVideo01')
  warn.mockClear()

  recordRelay(notADir, 'testVideo01', 'live')

  assert.equal(getRelayHistory(notADir, 'testVideo01')?.kind, 'live')
  assert.equal(warn.mock.calls[0][0], 'relay.history.write_failed')
})
