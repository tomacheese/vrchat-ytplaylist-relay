import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { isConfirmedVod } from '../src/vod-check'

const vod = {
  videoDetails: { isLiveContent: false },
  microformat: { playerMicroformatRenderer: {} },
  playabilityStatus: { status: 'OK' },
}

function respond(body: unknown, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(body, { status })))
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test('isConfirmedVod accepts a plain VOD, even with an UNPLAYABLE status', async () => {
  for (const status of ['OK', 'UNPLAYABLE']) {
    respond({ ...vod, playabilityStatus: { status } })
    assert.equal(await isConfirmedVod('abcdefghijk'), true)
  }
})

test('isConfirmedVod rejects live, upcoming, archived and incomplete responses', async () => {
  const bodies = [
    { ...vod, videoDetails: { isLiveContent: true, isLive: true } },
    { ...vod, videoDetails: { isLiveContent: true } },
    {
      ...vod,
      playabilityStatus: {
        status: 'LIVE_STREAM_OFFLINE',
        liveStreamability: {},
      },
    },
    {
      ...vod,
      microformat: {
        playerMicroformatRenderer: { liveBroadcastDetails: {} },
      },
    },
    { ...vod, videoDetails: undefined },
    { ...vod, videoDetails: {} },
    { ...vod, microformat: undefined },
    { ...vod, playabilityStatus: undefined },
  ]
  for (const body of bodies) {
    respond(body)
    assert.equal(await isConfirmedVod('abcdefghijk'), false)
  }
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
