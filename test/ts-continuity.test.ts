import assert from 'node:assert/strict'
import { test } from 'vitest'
import { padContinuity } from '../src/ts-continuity'

const PES = [0x00, 0x00, 0x01, 0xe0]

/** Builds a payload-carrying packet; a short payload is preceded by adaptation field stuffing. */
function packet(
  pid: number,
  pusi: boolean,
  payload: number[],
  adaptation?: number[]
): Buffer {
  const b = Buffer.alloc(188, 0xff)
  b[0] = 0x47
  b[1] = (pusi ? 0x40 : 0) | (pid >> 8)
  b[2] = pid & 0xff
  const stuffed = adaptation !== undefined || payload.length < 184
  b[3] = stuffed ? 0x30 : 0x10
  if (stuffed) {
    b[4] = 183 - payload.length
    if (b[4] > 0) b.set(adaptation ?? [0x00], 5)
  }
  b.set(payload, 188 - payload.length)
  return b
}

/** An adaptation-only packet. */
function adaptationOnly(pid: number): Buffer {
  const b = Buffer.alloc(188, 0xff)
  b.set([0x47, pid >> 8, pid & 0xff, 0x20, 183, 0x00])
  return b
}

function parse(ts: Buffer) {
  return Array.from({ length: ts.length / 188 }, (_, i) => {
    const p = ts.subarray(i * 188, (i + 1) * 188)
    const control = p[3] >> 4
    return {
      pid: ((p[1] & 0x1f) << 8) | p[2],
      pusi: (p[1] & 0x40) !== 0,
      cc: p[3] & 0x0f,
      hasPayload: (control & 1) !== 0,
      payload:
        (control & 1) === 0
          ? []
          : [...p.subarray((control & 2) === 0 ? 4 : 5 + p[4])],
      raw: p,
    }
  })
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i % 251)

/** PAT-like section PID 0 and video PID 256 with a PCR and an adaptation-only packet. */
const segment = () =>
  Buffer.concat([
    packet(0, true, [0x00, 0xb0, 0x0d]),
    packet(256, true, [...PES, ...range(100)], [0x50, 1, 2, 3, 4, 5, 6]),
    adaptationOnly(256),
    packet(256, false, range(184)),
  ])

test('counters stay contiguous on every PID across two padded segments', () => {
  const padded = padContinuity(segment())
  const last = new Map<number, number>()
  const packets = parse(Buffer.concat([padded, padded]))
  for (const p of packets) {
    const previous = last.get(p.pid)
    if (p.hasPayload) {
      if (previous !== undefined) assert.equal(p.cc, (previous + 1) % 16)
      last.set(p.pid, p.cc)
    } else {
      assert.equal(p.cc, previous)
    }
  }
  assert.deepEqual(
    [...last],
    [
      [0, 15],
      [256, 15],
    ]
  )
})

test('splits elementary payload without changing its bytes, header flags or PCR', () => {
  const input = segment()
  const before = parse(input)
  const after = parse(padContinuity(input))
  const video = (packets: typeof before) =>
    packets.filter((p) => p.pid === 256).flatMap((p) => p.payload)
  assert.deepEqual(video(after), video(before))
  assert.equal(after.filter((p) => p.pid === 256 && p.pusi).length, 1)
  const first = after.find((p) => p.pid === 256)
  assert.ok(first)
  assert.deepEqual([...first.raw.subarray(5, 12)], [0x50, 1, 2, 3, 4, 5, 6])
  assert.equal(after.filter((p) => !p.hasPayload).length, 1)
  assert.deepEqual(input, segment())
})

test('repeats a section packet at the end instead of splitting it', () => {
  const after = parse(padContinuity(segment()))
  const sections = after.filter((p) => p.pid === 0)
  assert.equal(sections.length, 16)
  for (const p of sections) assert.deepEqual(p.payload, [0x00, 0xb0, 0x0d])
  assert.ok(after.slice(-15).every((p) => p.pid === 0))
})

test('leaves the null PID untouched', () => {
  const nullPacket = packet(8191, false, range(184))
  assert.deepEqual(padContinuity(nullPacket), nullPacket)
})

test('rejects input it cannot pad', () => {
  assert.throws(() => padContinuity(Buffer.alloc(100)), {
    message: 'TS length 100 is not a multiple of 188',
  })
  assert.throws(() => padContinuity(Buffer.alloc(188)), {
    message: 'missing TS sync byte at offset 0',
  })
  assert.throws(() => padContinuity(packet(256, false, range(184))), {
    message: 'PID 256 has no payload unit start',
  })
  assert.throws(
    () =>
      padContinuity(
        Buffer.concat([packet(0, true, [0x00]), packet(0, false, [0x01])])
      ),
    { message: 'section PID 0 has a section spanning packets' }
  )
  assert.throws(() => padContinuity(packet(256, true, PES)), {
    message: 'PID 256 has too little payload to split',
  })
})
