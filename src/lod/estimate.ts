import type { LodGeometry } from '../kernels/types'

/** A level that keeps more than this share of the scene is not used: the full scene is drawn. */
export const LEVEL_WORTH = 0.6

/**
 * Whether a level at `zoom` is likely to leave out enough of the scene to be used, judging by
 * the nodes in about one cell in 64 and the edges that start there: a few milliseconds for a
 * million elements, against tens for the level itself. Styles and routed edges are not looked at.
 * `heightZoom`: see `LodComputer.level`.
 */
export function levelLikelyWorth(geometry: LodGeometry, zoom: number, cellPx = 2, heightZoom?: number): boolean {
  const { nodeCount, unitX, unitY, edgeCount, edgeFrom, edgeTo, edgePathStart, edgePathEnd } = geometry
  const [x0, y0, x1, y1] = geometry.bounds ?? [0, 0, 256, 256]
  const perUnit = Math.pow(2, zoom) / cellPx
  const unitZ = heightZoom === undefined ? undefined : geometry.unitZ
  const layersPerUnit = Math.pow(2, heightZoom ?? 0) / cellPx
  // Keys as in the kernels, and exact like theirs where `lodFits`.
  const rows = Math.ceil((y1 - y0) * perUnit) + 1
  const perLayer = rows * (Math.ceil((x1 - x0) * perUnit) + 1)
  const cellOf = (i: number) =>
    Math.floor((unitX[i] - x0) * perUnit) * rows +
    Math.floor((unitY[i] - y0) * perUnit) +
    (unitZ ? Math.floor(unitZ[i] * layersPerUnit) * perLayer : 0)
  const inSample = new Uint8Array(nodeCount)
  const cells = new Set<number>()
  let sampled = 0
  for (let i = 0; i < nodeCount; i++) {
    const cx = Math.floor((unitX[i] - x0) * perUnit)
    const cy = Math.floor((unitY[i] - y0) * perUnit)
    // The top bits of a multiplicative hash: neighbouring cells must not be picked together.
    if (Math.imul(Math.imul(cx, 0x9e3779b1) ^ cy, 0x85ebca6b) >>> 26 !== 0) continue
    inSample[i] = 1
    sampled++
    cells.add(cellOf(i))
  }
  const pairs = new Set<string>()
  for (let e = 0; e < edgeCount; e++) {
    if (inSample[edgeFrom[e]] !== 1) continue
    if (edgePathStart && edgePathEnd && edgePathEnd[e] - edgePathStart[e] >= 2) continue
    sampled++
    const a = cellOf(edgeFrom[e])
    const b = cellOf(edgeTo[e])
    if (a !== b) pairs.add(`${a},${b}`)
  }
  return cells.size + pairs.size <= sampled * LEVEL_WORTH
}
