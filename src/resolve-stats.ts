/** Durations of past successful resolutions, from which the placeholder estimates the current one. */
import fs from 'node:fs'
import path from 'node:path'
import { logger } from './logger'
import { writeFileAtomic } from './manifest-store'
import { RESOLVE_STAGES } from './resolve-progress'
import type { ResolveStage } from './resolve-progress'

export type StageMs = Partial<Record<ResolveStage, number>>
export type ResolveGroup = 'anonymous' | 'cookies'

interface Stats {
  anonymous: StageMs[]
  cookies: StageMs[]
  prepare: number[]
}

export interface Estimate {
  stages: StageMs
  resolveMs: number | null
  prepareMs: number | null
}

const MAX_SAMPLES = 50
const MIN_SAMPLES = 5

const statsPath = (dataDir: string): string =>
  path.join(dataDir, 'resolve-stats.json')

const isMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isStageMs = (value: unknown): value is StageMs =>
  typeof value === 'object' &&
  value !== null &&
  Object.entries(value).every(
    ([stage, ms]) =>
      (RESOLVE_STAGES as readonly string[]).includes(stage) && isMs(ms)
  )

function isStats(value: unknown): value is Stats {
  const stats = value as Partial<Stats> | null
  return (
    Array.isArray(stats?.anonymous) &&
    stats.anonymous.every((entry) => isStageMs(entry)) &&
    Array.isArray(stats.cookies) &&
    stats.cookies.every((entry) => isStageMs(entry)) &&
    Array.isArray(stats.prepare) &&
    stats.prepare.every((entry) => isMs(entry))
  )
}

/** A missing or invalid file starts empty: the samples only feed estimates. */
function load(dataDir: string): Stats {
  try {
    const value: unknown = JSON.parse(
      fs.readFileSync(statsPath(dataDir), 'utf8')
    )
    if (isStats(value)) return value
  } catch {
    // Missing or not JSON.
  }
  return { anonymous: [], cookies: [], prepare: [] }
}

function save(dataDir: string, stats: Stats): void {
  try {
    writeFileAtomic(statsPath(dataDir), JSON.stringify(stats))
  } catch (error) {
    logger.warn(
      'resolve_stats.write_failed',
      'Failed to save resolution timings',
      { error }
    )
  }
}

export function recordResolve(
  dataDir: string,
  group: ResolveGroup,
  stageMs: StageMs
): void {
  const stats = load(dataDir)
  stats[group] = [...stats[group], stageMs].slice(-MAX_SAMPLES)
  save(dataDir, stats)
}

export function recordPrepare(dataDir: string, ms: number): void {
  const stats = load(dataDir)
  stats.prepare = [...stats.prepare, ms].slice(-MAX_SAMPLES)
  save(dataDir, stats)
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2
}

/** Medians of the group and of the preparation; each is left out until it has `MIN_SAMPLES`. */
export function estimate(dataDir: string, group: ResolveGroup): Estimate {
  const stats = load(dataDir)
  const entries = stats[group].length >= MIN_SAMPLES ? stats[group] : []
  const stages: StageMs = {}
  for (const stage of RESOLVE_STAGES) {
    const values = entries.flatMap((entry) => entry[stage] ?? [])
    if (values.length > 0) stages[stage] = median(values)
  }
  return {
    stages,
    resolveMs:
      entries.length > 0
        ? median(
            entries.map((entry) =>
              Object.values(entry).reduce((sum, ms) => sum + ms, 0)
            )
          )
        : null,
    prepareMs:
      stats.prepare.length >= MIN_SAMPLES ? median(stats.prepare) : null,
  }
}
