import fs from 'node:fs'
import path from 'node:path'
import { characterWidths } from './font-width'
import { STEP_X } from './placeholder-art'
import type { StepState } from './placeholder-art'
import type { ResolveProgress, ResolveStage } from './resolve-progress'

export interface ScreenState {
  progress: ResolveProgress
  /**
   * `checking` while the video check is still open, `preparing` once yt-dlp has answered, `ready` once
   * the content is listed.
   */
  phase: 'checking' | 'resolving' | 'preparing' | 'ready'
}

export type Phase = ScreenState['phase']

/** States of the three steps. */
export const STEPS: Record<Phase, readonly StepState[]> = {
  checking: ['running', 'waiting', 'waiting'],
  resolving: ['done', 'running', 'waiting'],
  preparing: ['done', 'done', 'running'],
  ready: ['done', 'done', 'done'],
}

const STEP_LABELS = ['動画の確認', '映像の取得', '再生の準備']

const STAGE_TEXT: Record<ResolveStage, string> = {
  connect: 'YouTube へ接続中',
  playerInfo: '再生情報を取得中',
  auth: '認証を確認中',
  signature: '署名を解決中',
  format: '形式を選択中',
}

const TITLE_SIZE = 27
/** Widest title line in pixels; it leaves a margin on both sides of the 1280 px screen. */
export const TITLE_WIDTH = 1100

/**
 * Debian / Ubuntu `fonts-noto-cjk`. Named by file, because a missing font then fails the generation
 * instead of silently falling back to one without Japanese glyphs.
 */
const FONT_DIR = '/usr/share/fonts/opentype/noto'

/** The line under the steps, and the smaller note shown for the retry with cookies. */
export function screenDetail({ progress, phase }: ScreenState): {
  detail: string
  note: string | null
} {
  const details: Record<Phase, string> = {
    checking: '動画を確認しています',
    resolving: `映像を取得しています（${STAGE_TEXT[progress.stage]}）`,
    preparing: '再生の準備をしています',
    ready: '再生の準備をしています',
  }
  return {
    detail: details[phase],
    note: progress.cookies ? '2回目の取得・認証あり' : null,
  }
}

let titleWidths: ((character: string) => number) | undefined

/** Widths in the title's font. The file is read once. */
function titleWidth(character: string): number {
  titleWidths ??= characterWidths(
    fs.readFileSync(`${FONT_DIR}/NotoSansCJK-Regular.ttc`),
    TITLE_SIZE
  )
  return titleWidths(character)
}

/**
 * The title as one line, cut with `…` only when it would be wider than `TITLE_WIDTH`.
 * @param width - Pixel width of one character
 */
export function screenTitle(
  title: string,
  width: (character: string) => number = titleWidth
): string {
  // Splits by code point, so an emoji is not cut in half.
  // eslint-disable-next-line unicorn/prefer-spread
  const characters = Array.from(title.replaceAll(/\p{Cc}+/gu, ' ').trim())
  const widths = characters.map((character) => width(character))
  if (widths.reduce((sum, w) => sum + w, 0) <= TITLE_WIDTH) {
    return characters.join('')
  }
  let used = width('…')
  let length = 0
  while (used + widths[length] <= TITLE_WIDTH) used += widths[length++]
  return `${characters.slice(0, length).join('')}…`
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

const CENTERED = '(w-tw)/2'

/** The version line, the same on every screen. */
function footer(): string {
  return drawText(699, {
    text: `'${buildLabel()}'`,
    fontsize: 20,
    fontcolor: '0x6E7681',
    x: 'w-tw-40',
  })
}

/**
 * The notice screen shown before a session disconnects, over the plain background.
 * @param notice - `'failure'` for a failed session. For a live stream, `true` when the player moves on
 *   by itself and `false` when the viewer is asked to reconnect
 */
export function noticeFilter(notice: boolean | 'failure'): string {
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
    drawText(
      340,
      {
        text: `'${heading}'`,
        fontsize: 36,
        fontcolor: '0xE6EDF3',
        x: CENTERED,
      },
      'Bold'
    ),
    drawText(400, {
      text: `'${hint}'`,
      fontsize: 26,
      fontcolor: '0xC9D1D9',
      x: CENTERED,
    }),
    footer(),
  ].join(',')
}

/** Text that only depends on the steps: burnt once into the background art. `null` omits the steps. */
export function artFilter(phase: Phase | null): string {
  const labels =
    phase === null
      ? []
      : STEP_LABELS.map((label, i) =>
          drawText(412, {
            text: `'${label}'`,
            fontsize: 22,
            fontcolor: STEPS[phase][i] === 'waiting' ? '0x6E7681' : '0xE6EDF3',
            x: `${String(STEP_X[i])}-tw/2`,
          })
        )
  return [
    drawText(
      202,
      {
        text: "'読み込み中'",
        fontsize: 44,
        fontcolor: '0xE6EDF3',
        x: CENTERED,
      },
      'Bold'
    ),
    ...labels,
    footer(),
  ].join(',')
}

/**
 * The per-segment text of a session, drawn over the art of its phase. The title is read from
 * `title.txt` in ffmpeg's working directory, so it needs no escaping.
 */
export function sessionFilter(
  state: ScreenState,
  elapsedSeconds: number
): string {
  const { detail, note } = screenDetail(state)
  const minutes = String(Math.floor(elapsedSeconds / 60))
  const seconds = String(elapsedSeconds % 60).padStart(2, '0')
  return [
    drawText(258, {
      textfile: 'title.txt',
      expansion: 'none',
      fontsize: TITLE_SIZE,
      fontcolor: '0xC9D1D9',
      x: CENTERED,
    }),
    drawText(509, {
      text: `'${detail}'`,
      fontsize: 26,
      fontcolor: '0xE6EDF3',
      x: CENTERED,
    }),
    ...(note === null
      ? []
      : [
          drawText(548, {
            text: `'${note}'`,
            fontsize: 21,
            fontcolor: '0x8B949E',
            x: CENTERED,
          }),
        ]),
    // `\:` keeps the colon out of the filter option syntax.
    drawText(699, {
      text: String.raw`'経過時間 ${minutes}\:${seconds}'`,
      fontsize: 20,
      fontcolor: '0x8B949E',
      x: 40,
    }),
  ].join(',')
}
