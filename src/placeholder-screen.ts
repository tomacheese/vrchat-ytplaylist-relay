/** The ffmpeg filter graph of the placeholder screen, in 1280x720 design coordinates. */
import fs from 'node:fs'
import path from 'node:path'
import { VIDEO_ID_PATTERN } from './config'
import { characterWidths } from './font-width'
import type { SessionInfo } from './placeholder-info'

export type StageState = 'done' | 'running' | 'waiting'

export interface Stage {
  state: StageState
  durationMs?: number
  estimateMs?: number
  exceeded?: boolean
}

export interface ScreenModel {
  videoId?: string
  /** Already wrapped by `screenTitle`; empty while unknown. */
  title: string
  channel: string
  lengthSeconds?: number
  playlistNumber?: number
  thumbnail?: SessionInfo['thumbnail']
  /** The seven stages in screen order. */
  stages: readonly Stage[]
  status:
    | { kind: 'queued' }
    | { kind: 'retry'; firstAttemptMs: number; resolved: boolean }
    | { kind: 'failed' }
    | null
  /** Expected playback start, or a word that replaces it; null hides the row. */
  expected: string | null
  /**
   * A notice replaces the progress row: `'failure'` for a failed session. For a live stream, `true`
   * when the player moves on by itself and `false` when the viewer is asked to reconnect.
   */
  notice: boolean | 'failure' | null
}

export const STAGE_LABELS = [
  '動画の確認',
  '接続',
  '再生情報の取得',
  '認証の確認',
  '署名の解決',
  '形式の選択',
  '再生の準備',
] as const

/** x and width of each stage's bar. */
const BARS = [
  [64, 200],
  ...[0, 1, 2, 3, 4].map((i) => [272 + i * 148, 144]),
  [1016, 200],
]

const NO_LINE_START = '、。，．」』】）〕］｝！？・ー…)]},.!?'

export const TITLE_WIDTH = 392
export const TITLE_LINES = 3

/**
 * Debian / Ubuntu `fonts-noto-cjk`. Named by file, because a missing font then fails the generation
 * instead of silently falling back to one without Japanese glyphs.
 */
const FONT_DIR = '/usr/share/fonts/opentype/noto'

function fontWidths(
  weight: 'Regular' | 'Bold',
  size: number
): (character: string) => number {
  let widths: ((character: string) => number) | undefined
  return (character) => {
    widths ??= characterWidths(
      fs.readFileSync(`${FONT_DIR}/NotoSansCJK-${weight}.ttc`),
      size
    )
    return widths(character)
  }
}

/** Widths in the title's and the channel's fonts. Each file is read once. */
export const titleWidth = fontWidths('Bold', 28)
export const channelWidth = fontWidths('Regular', 20)

/** The text in at most `maxLines` lines no wider than `maxWidth`, the last cut with `…` if needed. */
export function screenTitle(
  text: string,
  width: (character: string) => number,
  maxWidth: number = TITLE_WIDTH,
  maxLines: number = TITLE_LINES
): string {
  // Splits by code point, so an emoji is not cut in half.
  // eslint-disable-next-line unicorn/prefer-spread
  const characters = Array.from(
    // U+3031 and U+3032 are made for vertical text and spill out of a horizontal line.
    text.replaceAll(/[\p{Cc}\p{Bidi_Control}\u3031\u3032]+/gu, ' ').trim()
  )
  const lines: string[][] = [[]]
  let used = 0
  for (const [i, character] of characters.entries()) {
    const w = width(character)
    if (used + w > maxWidth && used > 0) {
      if (lines.length === maxLines) {
        const last = lines[maxLines - 1]
        let rest = characters.slice(0, i).length
        while (rest > 0 && used + width('…') > maxWidth) {
          used -= width(last.pop() ?? '')
          rest--
        }
        last.push('…')
        break
      }
      // A Latin word moves down whole, unless it fills the line by itself.
      const current = lines.at(-1) ?? []
      const space = current.lastIndexOf(' ')
      const splitsWord = /[!-~]/.test(character) && space > 0
      let word = splitsWord ? current.splice(space).slice(1) : []
      // Closing punctuation takes the character before it along.
      if (NO_LINE_START.includes(character) && current.length > 1) {
        word = current.splice(-1)
      }
      lines.push(word)
      used = 0
      for (const moved of word) used += width(moved)
      if (character === ' ' && word.length === 0) continue
    }
    lines.at(-1)?.push(character)
    used += w
  }
  return lines.map((line) => line.join('')).join('\n')
}

/** `name vX.Y.Z` of the running build; CI writes the release version into package.json. */
function buildLabel(): string {
  const { name, version } = JSON.parse(
    // CommonJS build: `__dirname` is one level below the package root in both src/ and dist/.
    // eslint-disable-next-line unicorn/prefer-module
    fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
  ) as { name: string; version: string }
  return `${name} v${version}`.replaceAll(/[^\w .-]/g, '')
}

/**
 * A drawtext filter with its baseline at `baseline`, so it does not move with the glyphs.
 * `options` must not contain untrusted text.
 */
function drawText(
  baseline: number,
  options: Record<string, string | number>,
  weight: 'Regular' | 'Bold' = 'Regular'
): string {
  const filter = `drawtext=fontfile=${FONT_DIR}/NotoSansCJK-${weight}.ttc:y=${String(baseline)}-ascent`
  return [
    filter,
    ...Object.entries(options).map(([key, value]) => `${key}=${String(value)}`),
  ].join(':')
}

/** A literal for a text option; `\:` keeps a colon out of the filter option syntax. */
const literal = (text: string): string =>
  `'${text.replaceAll(':', String.raw`\:`)}'`

function label(
  baseline: number,
  text: string,
  size: number,
  color: string,
  x: number | string,
  weight: 'Regular' | 'Bold' = 'Regular'
): string {
  return drawText(
    baseline,
    { text: literal(text), fontsize: size, fontcolor: color, x },
    weight
  )
}

const box = (
  x: number,
  y: number,
  w: number,
  h: number,
  color: string
): string =>
  `drawbox=x=${String(x)}:y=${String(y)}:w=${String(w)}:h=${String(h)}:color=${color}:t=fill`

export function formatDuration(ms: number): string {
  const seconds = ms / 1000
  return `${seconds < 9.95 ? seconds.toFixed(1) : String(Math.round(seconds))}秒`
}

export function formatLength(totalSeconds: number): string {
  const total = Math.floor(totalSeconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = String(total % 60).padStart(2, '0')
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${String(minutes)}:${seconds}`
}

const GREEN = '0x3FB950'
const ORANGE = '0xFF9F1C'
const WHITE = '0xFFFFFF'
const TEXT = '0xC4C4C4'
const GREY = '0x8A8A8A'
const EMPTY = '0x3A3A3A'

function infoRows(model: ScreenModel): string[] {
  const { lengthSeconds, playlistNumber, videoId, expected, notice } = model
  const rows: [string, string | undefined][] = [
    ['長さ', lengthSeconds ? formatLength(lengthSeconds) : undefined],
    [
      '再生リスト',
      playlistNumber ? `${String(playlistNumber)} 番目` : undefined,
    ],
    // Also drawn from a Playlist listing, and it goes into the filter as is.
    ['動画 ID', VIDEO_ID_PATTERN.test(videoId ?? '') ? videoId : undefined],
    ['再生開始見込', notice === null ? (expected ?? undefined) : undefined],
  ]
  return rows.flatMap(([name, value], i) => {
    if (value === undefined) return []
    const top = 272 + i * 50
    return [
      label(top + 28, name, 22, GREY, 824),
      label(top + 28, value, 26, WHITE, 976),
      box(824, top + 40, 392, 1, '0x2E2E2E'),
    ]
  })
}

function stageFilters(
  { state, durationMs, estimateMs, exceeded }: Stage,
  i: number
): string[] {
  const [x, width] = BARS[i]
  const color = { done: GREEN, running: ORANGE, waiting: EMPTY }[state]
  const textColor = state === 'waiting' ? GREY : color
  const height = state === 'running' ? 26 : 14
  let time = ''
  if (state === 'done') {
    if (durationMs !== undefined) time = formatDuration(durationMs)
  } else if (exceeded) {
    time = '超過'
  } else if (estimateMs !== undefined) {
    time = `約${formatDuration(estimateMs)}`
  }
  const center = `${String(x + width / 2)}-tw/2`
  return [
    box(x, 567 - height / 2, width, height, color),
    label(
      610,
      STAGE_LABELS[i],
      20,
      textColor,
      center,
      state === 'running' ? 'Bold' : 'Regular'
    ),
    ...(time === ''
      ? []
      : [label(546, time, 22, textColor, `${String(x + width)}-tw`)]),
  ]
}

function statusText(status: ScreenModel['status']): string | null {
  if (status === null) return null
  if (status.kind === 'queued') return '順番を待っています'
  if (status.kind === 'failed') return '読み込みに失敗しました'
  const retry = status.resolved
    ? '2回目で取得しました'
    : '認証ありで再試行しています'
  return `1回目の取得は${formatDuration(status.firstAttemptMs)}で失敗。${retry}`
}

function noticeLines(notice: boolean | 'failure'): string[] {
  let [heading, hint] = notice
    ? [
        'ライブ配信のため、再生方法を切り替えます',
        '自動で切り替わります。そのままお待ちください',
      ]
    : ['ライブ配信のため、一度切断します', '接続し直すと視聴できます']
  if (notice === 'failure') {
    heading = '読み込みに失敗しました。再生方法を切り替えます'
    hint = '自動で YouTube の再生に切り替わります。そのままお待ちください'
  }
  return [
    label(582, heading, 32, WHITE, '(w-tw)/2', 'Bold'),
    label(632, hint, 22, TEXT, '(w-tw)/2'),
  ]
}

/**
 * The `-filter_complex` graph of the screen, and the files it reads from ffmpeg's working directory.
 * Untrusted text is only in the files, so it needs no escaping. With `thumbnail`, input 0 is it.
 */
export function buildScreen(model: ScreenModel): {
  filter: string
  textFiles: Record<string, string>
} {
  const textFiles: Record<string, string> = {}
  const fromFile = (
    name: string,
    baseline: number,
    size: number,
    color: string,
    weight: 'Regular' | 'Bold'
  ): string[] => {
    const text = model[name as 'title' | 'channel']
    // drawtext rejects an empty file.
    if (text === '') return []
    textFiles[`${name}.txt`] = text
    return [
      drawText(
        baseline,
        {
          textfile: `${name}.txt`,
          expansion: 'none',
          fontsize: size,
          fontcolor: color,
          x: 824,
        },
        weight
      ),
    ]
  }

  const status = statusText(model.status)
  const drawn = [
    ...fromFile('title', 128, 28, WHITE, 'Bold'),
    ...fromFile('channel', 245, 20, TEXT, 'Regular'),
    ...infoRows(model),
    ...(model.notice === null
      ? [
          ...model.stages.flatMap((stage, i) => stageFilters(stage, i)),
          ...(status === null
            ? []
            : [label(637, status, 20, ORANGE, '(w-tw)/2')]),
        ]
      : noticeLines(model.notice)),
    label(699, buildLabel(), 16, GREY, 'w-tw-40'),
  ]

  const background = 'color=c=0x101010:s=1280x720:r=1:d=1'
  if (model.thumbnail === undefined) {
    return {
      filter: [background, box(64, 100, 720, 405, '0x2B2B2B'), ...drawn].join(
        ','
      ),
      textFiles,
    }
  }
  const thumbnail = [
    ...(model.thumbnail === 'hq' ? ['crop=iw:iw*9/16'] : []),
    'scale=720:405:force_original_aspect_ratio=decrease',
    // Subsampled chroma would round the odd box height and make `pad` fail.
    'format=yuv444p',
    'pad=720:405:(ow-iw)/2:(oh-ih)/2:0x2B2B2B',
  ].join(',')
  return {
    filter: `${background}[bg];[0:v]${thumbnail}[thumb];[bg][thumb]${['overlay=64:100', ...drawn].join(',')}`,
    textFiles,
  }
}
