import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, test } from 'vitest'
import { estimate, recordPrepare, recordResolve } from '../src/resolve-stats'

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-stats-'))
})

const NONE = { stages: {}, resolveMs: null, prepareMs: null }

test('a group and the preparation each need 5 samples', () => {
  for (let i = 1; i <= 4; i++) {
    recordResolve(dir, 'anonymous', { connect: i * 100, format: i * 1000 })
    recordPrepare(dir, i * 10)
  }
  assert.deepEqual(estimate(dir, 'anonymous'), NONE)

  recordResolve(dir, 'anonymous', { connect: 500, format: 5000 })
  assert.deepEqual(estimate(dir, 'anonymous'), {
    stages: { connect: 300, format: 3000 },
    resolveMs: 3300,
    prepareMs: null,
  })
  recordPrepare(dir, 50)
  assert.equal(estimate(dir, 'anonymous').prepareMs, 30)
  assert.equal(estimate(dir, 'cookies').resolveMs, null)
})

test('only the newest 50 samples are kept', () => {
  for (let i = 1; i <= 51; i++) recordPrepare(dir, i)
  const stored = JSON.parse(
    fs.readFileSync(path.join(dir, 'resolve-stats.json'), 'utf8')
  ) as { prepare: number[] }
  assert.equal(stored.prepare.length, 50)
  assert.equal(stored.prepare[0], 2)
  // An even count takes the mean of the two middle values.
  assert.equal(estimate(dir, 'anonymous').prepareMs, 26.5)
})

test('a corrupt or mistyped file starts empty and is replaced', () => {
  const file = path.join(dir, 'resolve-stats.json')
  for (const content of ['{', '{"anonymous":[{"nope":1}]}']) {
    fs.writeFileSync(file, content)
    assert.deepEqual(estimate(dir, 'anonymous'), NONE)
  }
  recordPrepare(dir, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    anonymous: [],
    cookies: [],
    prepare: [1],
  })
})
