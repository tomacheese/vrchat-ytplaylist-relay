import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { isConfirmedVod } from '../src/vod-check'

const ENDED = '2026-12-01T01:00:00+00:00'

/** A player response; `broadcast` is `liveBroadcastDetails`, absent for a video that was never broadcast. */
function response(
  details: object,
  broadcast?: object,
  status = 'OK'
): Record<string, unknown> {
  return {
    videoDetails: { lengthSeconds: '600', ...details },
    microformat: {
      playerMicroformatRenderer: { liveBroadcastDetails: broadcast },
    },
    playabilityStatus: { status },
  }
}

const vod = response({ isLiveContent: false })

function respond(body: unknown, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(body, { status })))
  )
}

afterEach(() => {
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
])('isConfirmedVod accepts %s', async (_name, body) => {
  respond(body)
  assert.equal(await isConfirmedVod('abcdefghijk'), true)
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
  ['a video flagged as live', response({ isLive: true })],
  ['a zero length', response({ isLiveContent: false, lengthSeconds: '0' })],
  [
    'a missing length',
    response({ isLiveContent: false, lengthSeconds: undefined }),
  ],
  ['missing videoDetails', { ...vod, videoDetails: undefined }],
  ['missing microformat', { ...vod, microformat: undefined }],
  ['missing playabilityStatus', { ...vod, playabilityStatus: undefined }],
])('isConfirmedVod rejects %s', async (_name, body) => {
  respond(body)
  assert.equal(await isConfirmedVod('abcdefghijk'), false)
})

test('isConfirmedVod is false on an HTTP error or a failed request', async () => {
  respond(vod, 429)
  assert.equal(await isConfirmedVod('abcdefghijk'), false)
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('timeout')))
  )
  assert.equal(await isConfirmedVod('abcdefghijk'), false)
})
