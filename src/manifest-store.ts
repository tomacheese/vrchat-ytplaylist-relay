import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { Manifest, SlotAllocationState, YtdlpFlatEntry } from './types'

/** Thrown when a Playlist's Position Pool (maxSlots) is used up. */
export class SlotPoolExhaustedError extends Error {
  constructor(playlistId: string, maxSlots: number) {
    super(
      `Position Pool exhausted for playlist ${playlistId} (maxSlots=${maxSlots})`
    )
    this.name = 'SlotPoolExhaustedError'
  }
}

function playlistDir(dataDir: string, playlistId: string): string {
  return path.join(dataDir, encodeURIComponent(playlistId))
}

function slotStatePath(dataDir: string, playlistId: string): string {
  return path.join(playlistDir(dataDir, playlistId), 'slots.json')
}

/**
 * Writes to a temp file, then renames it. A rename on the same volume is atomic,
 * so readers never see partially written content.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmpPath, content, 'utf8')
  fs.renameSync(tmpPath, filePath)
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error
    ? String(error.code)
    : undefined
}

function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
}

function manifestPath(dataDir: string, playlistId: string): string {
  return path.join(playlistDir(dataDir, playlistId), 'manifest.json')
}

/**
 * Loads the last fetched Manifest, which lets a restarted server answer before yt-dlp has run again.
 * @returns null if none has been saved
 */
export function loadManifest(
  dataDir: string,
  playlistId: string
): Manifest | null {
  const file = manifestPath(dataDir, playlistId)
  return fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest)
    : null
}

/** Persists the Manifest atomically. */
export function persistManifest(dataDir: string, manifest: Manifest): void {
  writeFileAtomic(
    manifestPath(dataDir, manifest.playlistId),
    JSON.stringify(manifest)
  )
}

/**
 * Runs `fn` while holding a per-Playlist lock file shared by every process using `dataDir`,
 * so a load → modify → persist cycle of the Position Pool state cannot interleave with another process.
 * `fn` must be synchronous: the lock is held only for its duration and never across an `await`.
 * A lock file older than `staleMs` is treated as left by a crashed process and reclaimed.
 * Requires `dataDir` to be on a local filesystem shared by processes on one host.
 * @throws If the lock cannot be acquired within `timeoutMs`
 */
export async function withSlotStateLock<T>(
  dataDir: string,
  playlistId: string,
  fn: () => T,
  options: { timeoutMs?: number; staleMs?: number; pollMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 10_000, staleMs = 5000, pollMs = 25 } = options
  const lockPath = `${slotStatePath(dataDir, playlistId)}.lock`
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const deadline = Date.now() + timeoutMs

  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeSync(fd, String(process.pid))
      } finally {
        fs.closeSync(fd)
      }
      break
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
    }

    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) {
        fs.unlinkSync(lockPath)
      } else {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out acquiring Position Pool lock for playlist ${playlistId} (${lockPath})`
          )
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs))
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
  }

  try {
    return fn()
  } finally {
    unlinkIfExists(lockPath)
  }
}

/**
 * Loads the persisted Position Pool state for a playlistId.
 * @returns null if it has never been refreshed
 */
export function loadSlotState(
  dataDir: string,
  playlistId: string
): SlotAllocationState | null {
  const file = slotStatePath(dataDir, playlistId)
  return fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, 'utf8')) as SlotAllocationState)
    : null
}

/** Persists the Position Pool state atomically. */
export function persistSlotState(
  dataDir: string,
  state: SlotAllocationState
): void {
  writeFileAtomic(
    slotStatePath(dataDir, state.playlistId),
    JSON.stringify(state, null, 2)
  )
}

function emptySlotState(
  playlistId: string,
  maxSlots: number
): SlotAllocationState {
  return {
    playlistId,
    generation: 0,
    nextSlot: 0,
    maxSlots,
    videoIdToSlot: {},
    slotToVideoId: {},
    contentHash: null,
    lastRefreshAt: null,
    lastRefreshOk: false,
    lastError: null,
  }
}

/** Computes a stable hash from Track order + videoId + Title (used only to decide whether to bump generation). */
function computeContentHash(entries: YtdlpFlatEntry[]): string {
  const hash = crypto.createHash('sha256')
  for (const entry of entries) {
    // Escape each element with JSON.stringify before joining with newlines,
    // so delimiter characters in videoId / title cannot cause hash collisions.
    hash.update(JSON.stringify([entry.id, entry.title ?? '']))
    hash.update('\n')
  }
  return hash.digest('hex')
}

/**
 * Pure function: computes the next Position Pool state and the public Manifest from the previous
 * Position Pool state and the latest Playlist contents obtained from yt-dlp.
 *
 * - The videoId -> slot assignment is immutable; an existing videoId keeps its slot
 *   (if it drifted from the baked-in Redirect Pool URLs, playback in the World would break).
 * - Only new videoIds get a new slot (nextSlot++).
 * - If the Position Pool limit would be exceeded, throws SlotPoolExhaustedError; the caller must
 *   keep the previous Position Pool state / cached Manifest as is.
 * - Manifest tracks follow the Playlist order as is; position is the slot number.
 * - generation is bumped only when the Track contents (order + Title) actually change.
 */
export function buildManifest(
  previous: SlotAllocationState | null,
  playlistId: string,
  maxSlots: number,
  entries: YtdlpFlatEntry[],
  now: number
): { state: SlotAllocationState; manifest: Manifest } {
  const base = previous ?? emptySlotState(playlistId, maxSlots)
  const videoIdToSlot: Record<string, number> = { ...base.videoIdToSlot }
  const slotToVideoId: Record<string, string> = { ...base.slotToVideoId }
  let nextSlot = base.nextSlot

  for (const entry of entries) {
    if (Object.hasOwn(videoIdToSlot, entry.id)) continue
    if (nextSlot >= maxSlots) {
      throw new SlotPoolExhaustedError(playlistId, maxSlots)
    }
    const slot = nextSlot
    nextSlot += 1
    videoIdToSlot[entry.id] = slot
    slotToVideoId[String(slot)] = entry.id
  }

  const contentHash = computeContentHash(entries)
  const generation =
    contentHash === base.contentHash ? base.generation : base.generation + 1

  const state: SlotAllocationState = {
    playlistId,
    generation,
    nextSlot,
    maxSlots,
    videoIdToSlot,
    slotToVideoId,
    contentHash,
    lastRefreshAt: now,
    lastRefreshOk: true,
    lastError: null,
  }

  const manifest: Manifest = {
    playlistId,
    generation,
    updatedAt: now,
    tracks: entries.map((entry) => ({
      position: videoIdToSlot[entry.id],
      title: entry.title ?? '',
      ...(typeof entry.duration === 'number' && { duration: entry.duration }),
    })),
  }

  return { state, manifest }
}

/**
 * Returns the playlistIds that have been refreshed at least once and have persisted Position Pool
 * state (slots.json). Used by the bulk Refresh (`refreshAll`) to pick targets when the allowlist is
 * disabled (directory names are `encodeURIComponent`-ed in `playlistDir`, so they are restored with
 * `decodeURIComponent`). Returns an empty array if dataDir itself does not exist yet.
 */
export function listKnownPlaylistIds(dataDir: string): string[] {
  return fs.existsSync(dataDir)
    ? fs
        .readdirSync(dataDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => decodeURIComponent(entry.name))
    : []
}

/** Records a Refresh failure in the Position Pool state (slot mappings and generation are left unchanged). */
export function recordFailure(
  dataDir: string,
  playlistId: string,
  maxSlots: number,
  error: string,
  now: number
): Promise<void> {
  return withSlotStateLock(dataDir, playlistId, () => {
    const previous =
      loadSlotState(dataDir, playlistId) ?? emptySlotState(playlistId, maxSlots)
    const next: SlotAllocationState = {
      ...previous,
      lastRefreshAt: now,
      lastRefreshOk: false,
      lastError: error,
    }
    persistSlotState(dataDir, next)
  })
}
