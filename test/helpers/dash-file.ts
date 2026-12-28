const TIMESCALE = 1000

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, payload])
}

/** A minimal fragmented MP4: `ftyp`, a version 0 `sidx`, then the fragment bytes. */
export function dashFile(
  fragments: { duration: number; data: string }[],
  name = 'iso6'
): { bytes: Buffer; init: Buffer } {
  const init = box('ftyp', Buffer.from(name))
  const sidx = Buffer.alloc(24 + fragments.length * 12)
  sidx.writeUInt32BE(TIMESCALE, 8)
  sidx.writeUInt16BE(fragments.length, 22)
  for (const [i, { duration, data }] of fragments.entries()) {
    sidx.writeUInt32BE(data.length, 24 + i * 12)
    sidx.writeUInt32BE(duration * TIMESCALE, 28 + i * 12)
  }
  const media = Buffer.from(fragments.map((f) => f.data).join(''))
  return { bytes: Buffer.concat([init, box('sidx', sidx), media]), init }
}
