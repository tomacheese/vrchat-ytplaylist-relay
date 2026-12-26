export type StepState = 'done' | 'running' | 'waiting'

export const WIDTH = 1280
export const HEIGHT = 720
/** Horizontal centers of the three step circles. */
export const STEP_X = [430, 640, 850] as const
const STEP_Y = 356
const RADIUS = 17

type Color = readonly [number, number, number]

const BACKGROUND_TOP: Color = [13, 17, 23]
const BACKGROUND_BOTTOM: Color = [22, 28, 36]
const GREEN: Color = [63, 185, 80]
const BLUE: Color = [88, 166, 255]
const GREY: Color = [72, 79, 88]
const LINE_GREY: Color = [48, 54, 61]
const WHITE: Color = [255, 255, 255]

/** Signed distance to a shape: negative inside. */
type Distance = (x: number, y: number) => number

const circle =
  (cx: number, radius: number): Distance =>
  (x, y) =>
    Math.hypot(x - cx, y - STEP_Y) - radius

const ring =
  (cx: number): Distance =>
  (x, y) =>
    Math.abs(Math.hypot(x - cx, y - STEP_Y) - (RADIUS - 1.5)) - 1.5

/** A line with round ends. */
const stroke =
  (x1: number, y1: number, x2: number, y2: number, width: number): Distance =>
  (x, y) => {
    const dx = x2 - x1
    const dy = y2 - y1
    const t = Math.max(
      0,
      Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy))
    )
    return Math.hypot(x - x1 - t * dx, y - y1 - t * dy) - width / 2
  }

/** Blends an anti-aliased shape into the pixels around the step row. */
function paint(pixels: Buffer, distance: Distance, color: Color): void {
  for (let y = STEP_Y - RADIUS - 2; y <= STEP_Y + RADIUS + 2; y++) {
    for (let x = STEP_X[0] - RADIUS - 2; x <= STEP_X[2] + RADIUS + 2; x++) {
      const alpha = Math.min(1, 0.5 - distance(x, y))
      if (alpha <= 0) continue
      const at = (y * WIDTH + x) * 3
      for (const [i, value] of color.entries()) {
        pixels[at + i] = Math.round(
          pixels[at + i] + (value - pixels[at + i]) * alpha
        )
      }
    }
  }
}

function paintStep(pixels: Buffer, cx: number, state: StepState): void {
  switch (state) {
    case 'done': {
      paint(pixels, circle(cx, RADIUS), GREEN)
      paint(pixels, stroke(cx - 8, STEP_Y - 1, cx - 3, STEP_Y + 5, 4), WHITE)
      paint(pixels, stroke(cx - 3, STEP_Y + 5, cx + 8, STEP_Y - 7, 4), WHITE)
      break
    }
    case 'running': {
      paint(pixels, ring(cx), BLUE)
      paint(pixels, circle(cx, 7), BLUE)
      break
    }
    case 'waiting': {
      paint(pixels, ring(cx), GREY)
    }
  }
}

/**
 * The background gradient as a PPM image, with the step circles and their connectors when `steps`
 * is given. A connector is colored once the step after it has started.
 */
export function drawArt(steps: readonly StepState[] | null): Buffer {
  const header = Buffer.from(`P6\n${String(WIDTH)} ${String(HEIGHT)}\n255\n`)
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 3)
  for (let y = 0; y < HEIGHT; y++) {
    const row = BACKGROUND_TOP.map((top, i) =>
      Math.round(top + ((BACKGROUND_BOTTOM[i] - top) * y) / (HEIGHT - 1))
    )
    pixels.fill(Buffer.from(row), y * WIDTH * 3, (y + 1) * WIDTH * 3)
  }
  const states = steps ?? []
  for (const [i, state] of states.entries()) {
    if (i > 0) {
      paint(
        pixels,
        stroke(
          STEP_X[i - 1] + RADIUS + 1,
          STEP_Y,
          STEP_X[i] - RADIUS - 1,
          STEP_Y,
          3
        ),
        state === 'waiting' ? LINE_GREY : BLUE
      )
    }
    paintStep(pixels, STEP_X[i], state)
  }
  return Buffer.concat([header, pixels])
}
