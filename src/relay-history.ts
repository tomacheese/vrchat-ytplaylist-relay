import fs from 'node:fs'
import path from 'node:path'
import { logger } from './logger'
import { writeFileAtomic } from './manifest-store'

/** `live`: ffmpeg relay; `vod` / `dash`: segments muxed on demand from HLS / DASH. */
export type RelayKind = 'live' | 'vod' | 'dash'

/** A relay that existed, kept across teardown and process restarts. */
export interface RelayHistory {
  kind: Exclude<RelayKind, 'dash'>
  /** A `vod` relay muxed from DASH. Not a kind of its own, so that older versions can read the file. */
  dash?: true
  /** Times (ms) of the restarts and rebuilds counted against the live restart bound. */
  restarts: number[]
}

const MAX_ENTRIES = 1000

/** Insertion order is registration order. Null until loaded; authoritative afterwards. */
let entries: Map<string, RelayHistory> | null = null

function historyPath(dataDir: string): string {
  return path.join(dataDir, 'relays.json')
}

function isRelayHistory(value: unknown): value is RelayHistory {
  if (typeof value !== 'object' || value === null) return false
  const { kind, restarts } = value as Partial<RelayHistory>
  return (
    (kind === 'live' || kind === 'vod') &&
    Array.isArray(restarts) &&
    restarts.every((time) => Number.isFinite(time))
  )
}

function read(dataDir: string): Map<string, RelayHistory> {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(historyPath(dataDir), 'utf8')
    )
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('relay history is not an object')
    }
    const result = new Map<string, RelayHistory>()
    for (const [videoId, value] of Object.entries(parsed)) {
      if (!isRelayHistory(value)) {
        throw new Error(`invalid relay history entry: ${videoId}`)
      }
      result.set(videoId, value)
    }
    return result
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(
        'relay.history.load_failed',
        'Failed to load relay history; relays are not rebuilt from it',
        { error }
      )
    }
    return new Map()
  }
}

function load(dataDir: string): Map<string, RelayHistory> {
  entries ??= read(dataDir)
  return entries
}

/** Drops the oldest entries over the cap and writes the file; a write failure is only logged. */
function persist(dataDir: string): void {
  const map = load(dataDir)
  for (const videoId of map.keys()) {
    if (map.size <= MAX_ENTRIES) break
    map.delete(videoId)
  }
  try {
    writeFileAtomic(
      historyPath(dataDir),
      JSON.stringify(Object.fromEntries(map))
    )
  } catch (error) {
    logger.warn('relay.history.write_failed', 'Failed to save relay history', {
      error,
    })
  }
}

export function getRelayHistory(
  dataDir: string,
  videoId: string
): RelayHistory | undefined {
  return load(dataDir).get(videoId)
}

/** The kind of relay the video last had. */
export function getRelayKind(
  dataDir: string,
  videoId: string
): RelayKind | undefined {
  const entry = getRelayHistory(dataDir, videoId)
  return entry?.dash ? 'dash' : entry?.kind
}

/** Registers a relay of `kind` as the newest entry, keeping its restarts. */
export function recordRelay(
  dataDir: string,
  videoId: string,
  kind: RelayKind
): void {
  const map = load(dataDir)
  const restarts = map.get(videoId)?.restarts ?? []
  map.delete(videoId)
  map.set(
    videoId,
    kind === 'dash' ? { kind: 'vod', dash: true, restarts } : { kind, restarts }
  )
  persist(dataDir)
}

/**
 * Counts one live restart against the bound, creating the `live` entry if it is missing.
 * @returns false, counting nothing, if `max` restarts already happened within `windowMs`
 */
export function consumeRestart(
  dataDir: string,
  videoId: string,
  max: number,
  windowMs: number
): boolean {
  const map = load(dataDir)
  const entry = map.get(videoId) ?? { kind: 'live', restarts: [] }
  const now = Date.now()
  entry.restarts = entry.restarts.filter((time) => now - time < windowMs)
  if (entry.restarts.length >= max) return false
  entry.restarts.push(now)
  map.set(videoId, entry)
  persist(dataDir)
  return true
}

export function forgetRelay(dataDir: string, videoId: string): void {
  if (load(dataDir).delete(videoId)) persist(dataDir)
}

export function resetRelayHistoryForTests(): void {
  entries = null
}
