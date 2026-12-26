const PACKET = 188
const NULL_PID = 8191

const pidOf = (p: Buffer) => ((p[1] & 0x1f) << 8) | p[2]
const hasPayload = (p: Buffer) => (p[3] & 0x10) !== 0
const isUnitStart = (p: Buffer) => (p[1] & 0x40) !== 0
const payloadStart = (p: Buffer) => ((p[3] & 0x20) === 0 ? 4 : 5 + p[4])

/** Bytes that must stay in the packet: the whole PES header if one starts here, otherwise one byte. */
function headLength(p: Buffer): number {
  const start = payloadStart(p)
  if (!isUnitStart(p)) return 1
  return PACKET - start < 9 ? PACKET - start : 9 + p[start + 8]
}

/** Rebuilds `source`'s header around `payload`, filling the rest with adaptation field stuffing. */
function rebuild(source: Buffer, payload: Buffer, keepFlags: boolean): Buffer {
  const out = Buffer.alloc(PACKET, 0xff)
  source.copy(out, 0, 0, 4)
  if (!keepFlags) out[1] &= ~0x40
  const oldLength = keepFlags && (source[3] & 0x20) !== 0 ? source[4] : null
  const fieldLength = PACKET - 5 - payload.length
  if (fieldLength >= 0) {
    out[3] |= 0x20
    out[4] = fieldLength
    if (oldLength !== null && oldLength > 0) {
      source.copy(out, 5, 5, 5 + oldLength)
    } else if (fieldLength > 0) {
      out[5] = 0
    }
  } else {
    out[3] &= ~0x20
  }
  payload.copy(out, PACKET - payload.length)
  return out
}

/** Moves trailing payload bytes of `packets` into `missing` new one-byte packets. */
function splitPackets(
  pid: number,
  packets: Buffer[],
  missing: number
): Map<Buffer, Buffer[]> {
  const replacements = new Map<Buffer, Buffer[]>()
  for (const p of packets) {
    if (missing === 0) break
    const payload = p.subarray(payloadStart(p))
    const moved = Math.min(missing, payload.length - headLength(p))
    if (moved <= 0) continue
    const keep = payload.length - moved
    replacements.set(p, [
      rebuild(p, payload.subarray(0, keep), true),
      ...Array.from({ length: moved }, (_, i) =>
        rebuild(p, payload.subarray(keep + i, keep + i + 1), false)
      ),
    ])
    missing -= moved
  }
  if (missing > 0) {
    throw new Error(`PID ${String(pid)} has too little payload to split`)
  }
  return replacements
}

/**
 * Pads every PID of an MPEG-TS segment to a multiple of 16 payload packets and renumbers its
 * continuity counters from 0, so that independently muxed segments can be played back to back.
 * Elementary stream packets are split; section (PSI) packets are repeated at the end.
 * @throws If the input is not TS, or a PID cannot be padded without altering its data
 */
export function padContinuity(ts: Buffer): Buffer {
  if (ts.length % PACKET !== 0) {
    throw new Error(`TS length ${String(ts.length)} is not a multiple of 188`)
  }
  const packets: Buffer[] = []
  const byPid = new Map<number, Buffer[]>()
  for (let offset = 0; offset < ts.length; offset += PACKET) {
    if (ts[offset] !== 0x47) {
      throw new Error(`missing TS sync byte at offset ${String(offset)}`)
    }
    const p = Buffer.from(ts.subarray(offset, offset + PACKET))
    packets.push(p)
    const pid = pidOf(p)
    if (pid === NULL_PID || !hasPayload(p)) continue
    const list = byPid.get(pid)
    if (list) list.push(p)
    else byPid.set(pid, [p])
  }

  const replacements = new Map<Buffer, Buffer[]>()
  const appended: Buffer[] = []
  for (const [pid, list] of byPid) {
    const first = list.find((p) => isUnitStart(p))
    if (!first) throw new Error(`PID ${String(pid)} has no payload unit start`)
    const start = payloadStart(first)
    const isPes = first.subarray(start, start + 3).equals(Buffer.of(0, 0, 1))
    if (!isPes && list.some((p) => !isUnitStart(p))) {
      throw new Error(
        `section PID ${String(pid)} has a section spanning packets`
      )
    }
    const missing = (16 - (list.length % 16)) % 16
    if (isPes) {
      for (const [p, parts] of splitPackets(pid, list, missing)) {
        replacements.set(p, parts)
      }
    } else {
      const last = list.at(-1) ?? first
      for (let i = 0; i < missing; i++) appended.push(Buffer.from(last))
    }
  }

  const out = [
    ...packets.flatMap((p) => replacements.get(p) ?? [p]),
    ...appended,
  ]
  const counters = new Map<number, number>()
  for (const p of out) {
    const pid = pidOf(p)
    if (pid === NULL_PID) continue
    let counter = counters.get(pid) ?? 15
    if (hasPayload(p)) counter = (counter + 1) % 16
    counters.set(pid, counter)
    p[3] = (p[3] & 0xf0) | counter
  }
  return Buffer.concat(out)
}
