import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { loadConfig } from '../src/config'
import { logger } from '../src/logger'
import { collectInfo } from '../src/placeholder-info'
import { checkVod } from '../src/vod-check'

vi.mock('../src/vod-check', () => ({ checkVod: vi.fn() }))

const ID = 'abcdefghijk'
let dir: string
const config = loadConfig({ configPath: '/nonexistent/playlists.json' })

const jpeg = (body: string | Uint8Array = 'jpeg'): Response =>
  new Response(body, { headers: { 'content-type': 'image/jpeg' } })

/** Answers thumbnails from `images` by file name and oEmbed with `embed`. */
function stubFetch(
  images: Partial<Record<string, () => Response>>,
  embed: object = {}
): string[] {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      urls.push(url)
      const name = path.basename(new URL(url).pathname)
      return Promise.resolve(
        name === 'oembed'
          ? Response.json(embed)
          : (images[name]?.() ?? new Response(null, { status: 404 }))
      )
    })
  )
  return urls
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrp-info-'))
  vi.spyOn(logger, 'info').mockImplementation(() => undefined)
  vi.mocked(checkVod).mockResolvedValue({
    verdict: 'vod',
    title: 'from check',
    channel: 'channel',
    lengthSeconds: 60,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('takes the check answer and the large thumbnail, without oEmbed', async () => {
  const urls = stubFetch({ 'maxresdefault.jpg': () => jpeg() })
  const info = collectInfo(config, ID, dir, undefined, undefined)
  await vi.waitFor(() => {
    assert.deepEqual(info, {
      title: 'from check',
      channel: 'channel',
      lengthSeconds: 60,
      thumbnail: 'maxres',
    })
  })
  assert.equal(fs.readFileSync(path.join(dir, 'thumb.jpg'), 'utf8'), 'jpeg')
  assert.deepEqual(urls, [`https://i.ytimg.com/vi/${ID}/maxresdefault.jpg`])
})

test('fills what the check lacks from oEmbed', async () => {
  vi.mocked(checkVod).mockResolvedValue(null)
  stubFetch({}, { title: 'from oembed', author_name: '' })
  const info = collectInfo(config, ID, dir, undefined, undefined)
  await vi.waitFor(() => {
    assert.equal(info.title, 'from oembed')
  })
  assert.equal(info.channel, undefined)
})

test.each([
  ['a non-JPEG', () => new Response('<html>')],
  ['an oversized', () => jpeg(new Uint8Array(2 * 1024 * 1024 + 1))],
  ['a missing', () => new Response(null, { status: 404 })],
])('falls back from %s thumbnail to hqdefault', async (_name, maxres) => {
  stubFetch({ 'maxresdefault.jpg': maxres, 'hqdefault.jpg': () => jpeg() })
  const info = collectInfo(config, ID, dir, undefined, undefined)
  await vi.waitFor(() => {
    assert.equal(info.thumbnail, 'hq')
  })
})

test('keeps what a failed session had and writes nothing into a removed directory', async () => {
  const urls = stubFetch({ 'maxresdefault.jpg': () => jpeg() })
  const kept = collectInfo(config, ID, dir, undefined, {
    title: 'kept',
    playlistNumber: 3,
    thumbnail: 'hq',
  })
  await vi.waitFor(() => {
    assert.equal(kept.channel, 'channel')
  })
  assert.equal(kept.title, 'kept')
  assert.equal(kept.playlistNumber, undefined)
  assert.deepEqual(urls, [])

  const gone = path.join(dir, 'gone')
  const info = collectInfo(config, ID, gone, undefined, undefined)
  await vi.waitFor(() => {
    assert.equal(urls.length, 2)
  })
  assert.equal(info.thumbnail, undefined)
  assert.equal(fs.existsSync(gone), false)
})

test('asks no video check when a failed session had every text', async () => {
  stubFetch({})
  collectInfo(config, ID, dir, undefined, {
    title: 'kept',
    channel: 'kept',
    lengthSeconds: 5,
    thumbnail: 'hq',
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(vi.mocked(checkVod).mock.calls.length, 0)
})

test('logs the error of a thumbnail that cannot be fetched', async () => {
  stubFetch({ 'hqdefault.jpg': () => jpeg() })
  const info = collectInfo(config, ID, dir, undefined, undefined)
  await vi.waitFor(() => {
    assert.equal(info.thumbnail, 'hq')
  })
  const fields = vi.mocked(logger.info).mock.calls[0][2] as { error: Error }
  assert.equal(fields.error.message, 'HTTP 404')
})

test('requests no thumbnail for a malformed video ID', async () => {
  const urls = stubFetch({})
  const info = collectInfo(config, '../x?y=1', dir, undefined, undefined)
  await vi.waitFor(() => {
    assert.equal(info.title, 'from check')
  })
  assert.deepEqual(urls, [])
})
