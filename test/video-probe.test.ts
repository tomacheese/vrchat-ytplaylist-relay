import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test, vi } from 'vitest'

const spawnMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args) as unknown,
}))

import { probeVideoCodec } from '../src/video-probe'

function fakeFfprobe(stdout: string, code: number): void {
  spawnMock.mockImplementationOnce(() => {
    // eslint-disable-next-line unicorn/prefer-event-target
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter
      stderr: EventEmitter
    }
    // eslint-disable-next-line unicorn/prefer-event-target
    child.stdout = new EventEmitter()
    // eslint-disable-next-line unicorn/prefer-event-target
    child.stderr = new EventEmitter()
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from(stdout))
      child.emit('close', code)
    }, 1)
    return child
  })
}

test('probeVideoCodec returns the trimmed codec name and passes the file as one argv element', async () => {
  fakeFfprobe('h264\n', 0)

  assert.equal(await probeVideoCodec('/tmp/a b.mp4'), 'h264')

  const [command, args] = spawnMock.mock.calls.at(-1) as [string, string[]]
  assert.equal(command, 'ffprobe')
  assert.equal(args.at(-1), '/tmp/a b.mp4')
})

test('probeVideoCodec rejects when ffprobe exits non-zero or reports no codec', async () => {
  fakeFfprobe('', 1)
  await assert.rejects(
    probeVideoCodec('/tmp/x.mp4'),
    /ffprobe exited with code 1/
  )

  fakeFfprobe('\n', 0)
  await assert.rejects(probeVideoCodec('/tmp/x.mp4'), /no video codec/)
})
