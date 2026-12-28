import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseDashIndex } from '../src/dash'
import { dashFile } from './helpers/dash-file'

test('parseDashIndex returns the init segment and the byte range of each fragment', () => {
  const { bytes, init } = dashFile([
    { duration: 5, data: 'aaaa' },
    { duration: 2.5, data: 'bb' },
  ])

  const index = parseDashIndex(bytes)

  assert.deepEqual(index.init, init)
  const data = bytes.length - 'aaaabb'.length
  assert.deepEqual(index.fragments, [
    { start: 0, duration: 5, range: [data, data + 4] },
    { start: 5, duration: 2.5, range: [data + 4, data + 6] },
  ])
})

test('parseDashIndex rejects a head without a complete sidx', () => {
  const { bytes, init } = dashFile([{ duration: 5, data: 'aaaa' }])

  assert.throws(() => parseDashIndex(bytes.subarray(0, init.length + 20)), {
    message: 'no complete sidx box in the DASH head',
  })
})
