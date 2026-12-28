import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { checkVod, clearVodChecks } from '../src/vod-check'

const ENDED = '2026-12-01T01:00:00+00:00'

/** A player response; `broadcast` is `liveBroadcastDetails`, absent for a video that was never broadcast. */
function response(
  details: object,
  broadcast?: object,
  status = 'OK'
): Record<string, unknown> {
  return {
    videoDetails: { lengthSeconds: '600', title: 'A title', ...details },
    microformat: {
      playerMicroformatRenderer: { liveBroadcastDetails: broadcast },
    },
    playabilityStatus: { status },
  }
}

const vod = response({ isLiveContent: false })
const VOD = { verdict: 'vod', title: 'A title', lengthSeconds: 600 }

function respond(body: unknown, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(body, { status })))
  )
}

afterEach(() => {
  clearVodChecks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test.each([
  ['a plain VOD', vod],
  [
    'a plain VOD with an UNPLAYABLE status',
    response({ isLiveContent: false }, undefined, 'UNPLAYABLE'),
  ],
  [
    'an ended premiere',
    response(
      { isLiveContent: false },
      { isLiveNow: false, endTimestamp: ENDED }
    ),
  ],
  [
    'an ended stream archive',
    response(
      { isLiveContent: true },
      { isLiveNow: false, endTimestamp: ENDED }
    ),
  ],
])('checkVod accepts %s', async (_name, body) => {
  respond(body)
  assert.deepEqual(await checkVod('abcdefghijk'), VOD)
})

test.each([
  [
    'an upcoming stream',
    response(
      { isLiveContent: true },
      { isLiveNow: false },
      'LIVE_STREAM_OFFLINE'
    ),
  ],
  [
    'a broadcast without an end time',
    response({ isLiveContent: true }, { isLiveNow: false }),
  ],
  ['a zero length', response({ isLiveContent: false, lengthSeconds: '0' })],
  [
    'a missing length',
    response({ isLiveContent: false, lengthSeconds: undefined }),
  ],
  ['missing videoDetails', { ...vod, videoDetails: undefined }],
  ['missing microformat', { ...vod, microformat: undefined }],
  ['missing playabilityStatus', { ...vod, playabilityStatus: undefined }],
])('checkVod rejects %s', async (_name, body) => {
  respond(body)
  const result = await checkVod('abcdefghijk')
  assert.equal(result?.verdict, null)
})

test.each([
  [
    'a stream that is live now',
    response(
      { isLiveContent: true, isLive: true, lengthSeconds: '0' },
      { isLiveNow: true }
    ),
  ],
  [
    'a broadcast reported as live now',
    response({ isLiveContent: true }, { isLiveNow: true, endTimestamp: ENDED }),
  ],
  ['a video flagged as live', response({ isLive: true })],
])('checkVod reports %s as live', async (_name, body) => {
  respond(body)
  const result = await checkVod('abcdefghijk')
  assert.equal(result?.verdict, 'live')
})

test('checkVod is false on an HTTP error or a failed request', async () => {
  respond(vod, 429)
  assert.equal(await checkVod('abcdefghijk'), null)
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('timeout')))
  )
  assert.equal(await checkVod('abcdefghijk'), null)
})

test('concurrent checks of one video share a request', async () => {
  const pending = Promise.withResolvers<Response>()
  const fetch = vi.fn(() => pending.promise)
  vi.stubGlobal('fetch', fetch)
  const both = [checkVod('abcdefghijk'), checkVod('abcdefghijk')]
  pending.resolve(Response.json(vod))
  assert.deepEqual(await Promise.all(both), [VOD, VOD])
  assert.equal(fetch.mock.calls.length, 1)
})

test('an answer is reused for 45 s and asked again afterwards', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const fetch = vi.fn(() => Promise.resolve(Response.json(vod)))
  vi.stubGlobal('fetch', fetch)
  await checkVod('abcdefghijk')
  vi.setSystemTime(Date.now() + 44_999)
  assert.deepEqual(await checkVod('abcdefghijk'), VOD)
  assert.equal(fetch.mock.calls.length, 1)
  vi.setSystemTime(Date.now() + 1)
  await checkVod('abcdefghijk')
  assert.equal(fetch.mock.calls.length, 2)
})

test('a failed check is not remembered', async () => {
  respond(vod, 500)
  assert.equal(await checkVod('abcdefghijk'), null)
  respond(vod)
  assert.deepEqual(await checkVod('abcdefghijk'), VOD)
})

test('gives up after 3 s and reports undetermined', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          })
        })
    )
  )
  const startedAt = performance.now()
  assert.equal(await checkVod('abcdefghijk'), null)
  const elapsed = performance.now() - startedAt
  assert.ok(elapsed >= 2990 && elapsed < 4000, String(elapsed))
})

test('the title, channel and length come back whatever the verdict', async () => {
  respond(response({ author: 'A channel', isLive: true }))
  assert.deepEqual(await checkVod('abcdefghijk'), {
    verdict: 'live',
    title: 'A title',
    channel: 'A channel',
    lengthSeconds: 600,
  })
})
