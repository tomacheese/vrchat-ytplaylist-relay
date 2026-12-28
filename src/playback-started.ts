/** A repeat request this soon after content was first handed out counts as a retry of a failed load. */
export const RETRY_WINDOW_MS = 20_000
const MAX_CLIENTS = 1000
const playbacks = new Map<string, { at: number; durationMs: number }>()

/** Records that the client was handed real content, not only a placeholder. */
export function markPlaybackStarted(
  ip: string,
  durationSeconds = Infinity
): void {
  if (playbacks.has(ip)) return
  const oldest = playbacks.keys().next().value
  if (oldest !== undefined && playbacks.size >= MAX_CLIENTS) {
    playbacks.delete(oldest)
  }
  playbacks.set(ip, { at: Date.now(), durationMs: durationSeconds * 1000 })
}

export function forgetPlayback(ip: string): void {
  playbacks.delete(ip)
}

/** Whether the client has had content long enough that asking again is not a failed load. */
export function hasPlayed(ip: string): boolean {
  const playback = playbacks.get(ip)
  return !!playback && Date.now() - playback.at >= RETRY_WINDOW_MS
}

/** Whether the content the client was handed has run its full length; false when unknown. */
export function hasFinished(ip: string): boolean {
  const playback = playbacks.get(ip)
  return !!playback && Date.now() - playback.at >= playback.durationMs
}
