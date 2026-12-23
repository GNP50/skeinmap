import { describe, expect, it } from 'vitest'
import { anchorOnLine } from '../src/edge-labels'
import { placeLabels } from '../src/labels'

const view = { width: 400, height: 400 }
/** Segments through the points `x, y, x, y, …`. */
const through = (...p: number[]) => {
  const out: number[] = []
  for (let i = 0; i + 3 < p.length; i += 2) out.push(p[i], p[i + 1], p[i + 2], p[i + 3])
  return out
}

describe('anchorOnLine', () => {
  it('centres the text on a straight edge', () => {
    expect(anchorOnLine(through(100, 100, 300, 100), view, 50, 0, 0)).toEqual({ x: 200, y: 100, angle: 0 })
  })

  it('reads left to right whichever way the edge goes', () => {
    const there = anchorOnLine(through(100, 100, 300, 300), view, 50, 0, 0)!
    const back = anchorOnLine(through(300, 300, 100, 100), view, 50, 0, 0)!
    expect(there.angle).toBeCloseTo(Math.PI / 4)
    expect(back.angle).toBeCloseTo(Math.PI / 4)
    const up = anchorOnLine(through(100, 300, 100, 100), view, 50, 0, 0)!
    const down = anchorOnLine(through(100, 100, 100, 300), view, 50, 0, 0)!
    expect(up.angle).toBeCloseTo(-Math.PI / 2)
    expect(down.angle).toBeCloseTo(-Math.PI / 2)
  })

  it('needs room for the text between the discs', () => {
    const line = through(100, 100, 200, 100)
    expect(anchorOnLine(line, view, 90, 0, 0)).not.toBeNull()
    expect(anchorOnLine(line, view, 90, 6, 6)).toBeNull()
    expect(anchorOnLine(line, view, 50, 20, 0)!.x).toBeCloseTo(160)
  })

  it('stays on the part in view', () => {
    // From x = -1000 to 200: only 0–200 shows, and the disc at the far end is not there.
    expect(anchorOnLine(through(-1000, 50, 200, 50), view, 50, 30, 0)!.x).toBeCloseTo(100)
    expect(anchorOnLine(through(-1000, 50, -10, 50), view, 5, 0, 0)).toBeNull()
    expect(anchorOnLine([], view, 5, 0, 0)).toBeNull()
  })

  it('uses the longest visible stretch of a line that leaves the view', () => {
    const line = through(20, 20, 60, 20, 60, -50, 100, -50, 100, 200, 390, 200)
    const at = anchorOnLine(line, view, 60, 0, 0)!
    expect(at.y).toBeGreaterThan(20)
  })

  it('avoids a corner, and gives up on a line that bends everywhere', () => {
    // The middle is the corner; a quarter of the way is straight.
    const at = anchorOnLine(through(50, 50, 200, 50, 200, 200), view, 60, 0, 0)!
    expect(at.angle).toBe(0)
    expect(at.y).toBe(50)
    const zigzag = Array.from({ length: 30 }, (_, i) => [50 + i * 8, i % 2 ? 60 : 40]).flat()
    expect(anchorOnLine(through(...zigzag), view, 60, 0, 0)).toBeNull()
  })

  it('clears the top of an upward bulge', () => {
    const arc = Array.from({ length: 41 }, (_, i) => {
      const t = (i / 40 - 0.5) * 0.8
      return [200 + 300 * Math.sin(t), 400 - 300 * Math.cos(t)]
    }).flat()
    const at = anchorOnLine(through(...arc), view, 100, 0, 0)!
    expect(at.x).toBeCloseTo(200, 0)
    expect(at.y).toBeCloseTo(100, 0)
  })
})

describe('placeLabels with rotated labels', () => {
  const label = (id: number, x: number, baseline: number, angle: number, width = 80) => ({
    ...{ id, x, baseline, angle, width },
    priority: 1,
  })
  const ids = (...l: ReturnType<typeof label>[]) => placeLabels(l, view).map((p) => p.id)

  it('drops a label crossing another, level or rotated', () => {
    expect(ids(label(0, 200, 200, 0), label(1, 200, 200, Math.PI / 2))).toEqual([0])
    expect(ids(label(0, 200, 200, Math.PI / 4), label(1, 200, 200, -Math.PI / 4))).toEqual([0])
  })

  it('claims the turned box, not the square around it', () => {
    // Two parallel diagonals 40 px apart: their bounding squares overlap, the texts do not.
    expect(ids(label(0, 180, 200, Math.PI / 4), label(1, 236, 200, Math.PI / 4))).toEqual([0, 1])
  })

  it('claims the same cells as a level label when barely turned', () => {
    expect(ids(label(0, 200, 200, 1e-9), label(1, 200, 208, 0))).toEqual([0])
    expect(ids(label(0, 200, 200, 1e-9), label(1, 200, 232, 0))).toEqual([0, 1])
  })

  it('skips a label outside the view', () => {
    expect(ids(label(0, -300, -300, 1))).toEqual([])
  })
})
