import fs from 'node:fs'
import path from 'node:path'
import { RESOLVE_STAGES } from './resolve-progress'
import type { ResolveProgress, ResolveStage } from './resolve-progress'

export type StepState = 'done' | 'running' | 'waiting'

export interface ScreenState {
  progress: ResolveProgress
  /** `preparing` once yt-dlp has answered, `ready` once the content is listed. */
  phase: 'resolving' | 'preparing' | 'ready'
}

export interface ScreenLine {
  label: string
  state: StepState
  indented: boolean
}

const STAGE_LABELS: Record<ResolveStage, string> = {
  connect: 'YouTube へ接続',
  playerInfo: '再生情報の取得',
  auth: '認証の確認',
  signature: '署名の解決',
  format: '形式の選択',
}

const STATE_STYLE: Record<StepState, { text: string; color: string }> = {
  done: { text: '完了', color: '0x81c784' },
  running: { text: '実行中', color: '0xffd54f' },
  waiting: { text: '待機', color: '0x9e9e9e' },
}

/** Title width in half-width columns that fits the screen. */
const TITLE_COLUMNS = 68

/** The step list. A session only exists after the video check, so that step is always done. */
export function screenLines({ progress, phase }: ScreenState): ScreenLine[] {
  const current = RESOLVE_STAGES.indexOf(progress.stage)
  const stages = RESOLVE_STAGES.filter(
    (stage) => progress.cookies || (stage !== 'auth' && stage !== 'signature')
  )
  const prepare = { resolving: 'waiting', preparing: 'running', ready: 'done' }
  return [
    { label: '1. 動画の確認', state: 'done', indented: false },
    {
      label: `2. 映像の取得${progress.cookies ? '（2回目\u{3000}認証あり）' : ''}`,
      state: phase === 'resolving' ? 'running' : 'done',
      indented: false,
    },
    ...stages.map((stage): ScreenLine => {
      const index = RESOLVE_STAGES.indexOf(stage)
      let state: StepState = 'waiting'
      if (phase !== 'resolving' || index < current) state = 'done'
      else if (index === current) state = 'running'
      return { label: STAGE_LABELS[stage], state, indented: true }
    }),
    {
      label: '3. 再生の準備',
      state: prepare[phase] as StepState,
      indented: false,
    },
  ]
}

/** The title as one line that fits the screen; non-ASCII characters count as two columns. */
export function screenTitle(title: string): string {
  // Splits by code point, so an emoji is not cut in half.
  // eslint-disable-next-line unicorn/prefer-spread
  const characters = Array.from(title.replaceAll(/\p{Cc}+/gu, ' ').trim())
  let columns = 0
  for (const [i, character] of characters.entries()) {
    columns += character <= '~' ? 1 : 2
    if (columns > TITLE_COLUMNS)
      return `${characters.slice(0, i - 1).join('')}…`
  }
  return characters.join('')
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

/** A drawtext filter. `options` must not contain untrusted text. */
function drawText(options: Record<string, string | number>): string {
  return `drawtext=font=IPAexGothic:${Object.entries(options)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(':')}`
}

const HEADING = drawText({
  text: "'読み込み中'",
  fontsize: 56,
  fontcolor: 'white',
  x: 80,
  y: 60,
})

function footer(elapsed: string): string {
  return drawText({
    text: `'${buildLabel()}${elapsed}'`,
    fontsize: 22,
    fontcolor: '0x9e9e9e',
    x: 'w-tw-40',
    y: 'h-th-30',
  })
}

/** Filter for the common segments, which carry nothing session specific. */
export function commonFilter(): string {
  return [HEADING, footer('')].join(',')
}

/**
 * Filter for a session's segment. The title is read from `title.txt` in ffmpeg's working directory,
 * so it needs no escaping.
 */
export function sessionFilter(
  state: ScreenState,
  elapsedSeconds: number
): string {
  const minutes = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0')
  const seconds = String(elapsedSeconds % 60).padStart(2, '0')
  const rows = screenLines(state).flatMap((line, i) => {
    const style = STATE_STYLE[line.state]
    const row = { fontsize: 30, fontcolor: style.color, y: 220 + i * 46 }
    return [
      drawText({
        ...row,
        text: `'${line.label}'`,
        x: line.indented ? 140 : 80,
      }),
      drawText({ ...row, text: `'${style.text}'`, x: 720 }),
    ]
  })
  return [
    // Covers the text already burnt into the common segment used as input.
    'drawbox=c=black:t=fill',
    HEADING,
    drawText({
      textfile: 'title.txt',
      expansion: 'none',
      fontsize: 32,
      fontcolor: 'white',
      x: 80,
      y: 145,
    }),
    ...rows,
    // `\:` keeps the colon out of the filter option syntax.
    footer(String.raw`　　経過 ${minutes}\:${seconds}`),
  ].join(',')
}
