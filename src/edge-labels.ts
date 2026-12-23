/**
 * Where a label goes along an edge: on the longest stretch in view, where the edge is
 * straight enough to carry the text. Pure, like `labels.ts`.
 *
 * @module
 */

/** A place for a text of a given width on a line. */
export interface LineAnchor {
  /** Middle of the text on the line, in container pixels. */
  x: number
  y: number
  /** Direction of the text in radians, always reading left to right: −π/2 to π/2. */
  angle: number
}

/** Fractions of the free length to try the text's middle at. */
const POSITIONS = [0.5, 0.25, 0.75]
/** Chord over arc length under which a stretch bends too much for straight text. */
const STRAIGHT = 0.97

/** The part of a segment inside `[0, width] × [0, height]`, or null. */
function clipToView(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  width: number,
  height: number,
): [number, number, number, number] | null {
  let t0 = 0
  let t1 = 1
  const dx = bx - ax
  const dy = by - ay
  for (const [p, q] of [
    [-dx, ax],
    [dx, width - ax],
    [-dy, ay],
    [dy, height - ay],
  ]) {
    if (p === 0) {
      if (!(q >= 0)) return null
    } else if (p < 0) t0 = Math.max(t0, q / p)
    else t1 = Math.min(t1, q / p)
  }
  if (!(t0 < t1)) return null
  return [
    t0 === 0 ? ax : ax + dx * t0,
    t0 === 0 ? ay : ay + dy * t0,
    t1 === 1 ? bx : ax + dx * t1,
    t1 === 1 ? by : ay + dy * t1,
  ]
}

/**
 * Place a text `textWidth` wide on a line, given as consecutive segments `ax, ay, bx, by`.
 * `trimStart` and `trimEnd` are lengths to leave free at its ends (the nodes' discs).
 * Null when the text does not fit in view.
 */
export function anchorOnLine(
  segments: readonly number[],
  view: { width: number; height: number },
  textWidth: number,
  trimStart: number,
  trimEnd: number,
): LineAnchor | null {
  // The longest run of consecutive visible segments: its points, and the length up to each.
  let points: number[] = []
  let lengths: number[] = []
  let run: number[] = []
  let runLengths: number[] = []
  const total = () => (lengths.length ? lengths[lengths.length - 1] : 0)
  const close = () => {
    if (runLengths.length && runLengths[runLengths.length - 1] > total()) {
      points = run
      lengths = runLengths
    }
    run = []
    runLengths = []
  }
  for (let s = 0; s < segments.length; s += 4) {
    const cut = clipToView(segments[s], segments[s + 1], segments[s + 2], segments[s + 3], view.width, view.height)
    if (!cut) {
      close()
      continue
    }
    const [ax, ay, bx, by] = cut
    if (run.length && (run[run.length - 2] !== ax || run[run.length - 1] !== ay)) close()
    if (!run.length) {
      run.push(ax, ay)
      runLengths.push(0)
    }
    run.push(bx, by)
    runLengths.push(runLengths[runLengths.length - 1] + Math.hypot(bx - ax, by - ay))
  }
  close()
  if (!lengths.length) return null

  const n = segments.length
  const m = points.length
  const from = points[0] === segments[0] && points[1] === segments[1] ? trimStart : 0
  const to = total() - (points[m - 2] === segments[n - 2] && points[m - 1] === segments[n - 1] ? trimEnd : 0)
  const spare = to - from - textWidth
  if (!(spare >= 0)) return null

  const at = (length: number): [number, number] => {
    let i = 1
    while (i < lengths.length - 1 && lengths[i] < length) i++
    const t = (length - lengths[i - 1]) / (lengths[i] - lengths[i - 1] || 1)
    const j = i * 2
    return [points[j - 2] + (points[j] - points[j - 2]) * t, points[j - 1] + (points[j + 1] - points[j - 1]) * t]
  }
  for (const f of POSITIONS) {
    const start = from + spare * f
    let a = at(start)
    let b = at(start + textWidth)
    const chord = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (chord < textWidth * STRAIGHT) continue
    if (b[0] < a[0] || (b[0] === a[0] && b[1] > a[1])) [a, b] = [b, a]
    const cos = (b[0] - a[0]) / chord
    const sin = (b[1] - a[1]) / chord
    // Text sits above the line: where the line bulges upwards, start from its top.
    let x = (a[0] + b[0]) / 2
    let y = (a[1] + b[1]) / 2
    const [mx, my] = at(start + textWidth / 2)
    const bulge = (mx - x) * sin - (my - y) * cos
    if (bulge > 0) {
      x += sin * bulge
      y -= cos * bulge
    }
    return { x, y, angle: Math.atan2(sin, cos) }
  }
  return null
}
