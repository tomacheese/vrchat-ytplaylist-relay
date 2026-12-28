/** YouTube DASH formats: one fragmented MP4 per stream, indexed by its `sidx` box. */

import type { ResolvedVideoInfo } from './live-resolve'
import type { RelayKind } from './relay-history'

/** Video-only AVC1 and audio-only AAC stream URLs of one video. */
export interface DashSource {
  videoUrl: string
  audioUrl: string
}

/** One movie fragment. `range` is the byte range `[first, end)`. */
export interface DashFragment {
  start: number
  duration: number
  range: [number, number]
}

/** Covers `ftyp`, `moov` and a `sidx` of about 20,000 fragments. */
export const DASH_HEAD_BYTES = 256 * 1024

/**
 * Splits the head of a fragmented MP4 into its init segment and the fragments listed by `sidx`.
 * @throws If `head` holds no complete `sidx`, or the index points to further indexes
 */
export function parseDashIndex(head: Buffer): {
  init: Buffer
  fragments: DashFragment[]
} {
  let box = 0
  while (box + 8 <= head.length) {
    const size = head.readUInt32BE(box)
    if (head.toString('latin1', box + 4, box + 8) === 'sidx') {
      if (size < 32 || box + size > head.length) break
      const long = head[box + 8] !== 0
      const timescale = head.readUInt32BE(box + 16)
      const firstOffset = long
        ? Number(head.readBigUInt64BE(box + 28))
        : head.readUInt32BE(box + 24)
      let entry = box + (long ? 36 : 28)
      const count = head.readUInt16BE(entry + 2)
      entry += 4
      let offset = box + size + firstOffset
      let start = 0
      const fragments: DashFragment[] = []
      for (let i = 0; i < count; i++, entry += 12) {
        const reference = head.readUInt32BE(entry)
        if (reference >= 0x80_00_00_00) {
          throw new Error('hierarchical sidx is not supported')
        }
        const duration = head.readUInt32BE(entry + 4) / timescale
        fragments.push({
          start,
          duration,
          range: [offset, offset + reference],
        })
        offset += reference
        start += duration
      }
      if (fragments.length === 0) throw new Error('empty sidx')
      return { init: head.subarray(0, box), fragments }
    }
    if (size < 8) break
    box += size
  }
  throw new Error('no complete sidx box in the DASH head')
}

/**
 * What the VOD relay muxes per segment for this video; null if it needs no muxing or has no source.
 * @param kind - Restricts the source to the one an earlier relay used, whose segment boundaries a
 *   player may still hold
 */
export function muxSource(
  info: ResolvedVideoInfo,
  kind?: Exclude<RelayKind, 'live'>
): string | DashSource | null {
  if (info.isLive) return null
  if (kind === 'dash') return info.dash ?? null
  if (info.hlsMasterManifestUrl === null) {
    return kind === 'vod' ? null : (info.dash ?? null)
  }
  return info.hlsIsMaster ? info.hlsMasterManifestUrl : null
}
