import { isRouted, type Scene } from './scene'

/**
 * Stacking by elevation: which element is over which. Nodes and edges are each drawn
 * lowest first; equal elevations keep index order, so the last one is on top, as in a
 * scene without elevations.
 *
 * @module
 */

/** The value, or 0 when it is NaN or infinite: a missing elevation is the ground. */
export const finite = (v: number): number => (Number.isFinite(v) ? v : 0)

/** Elevations of a scene's elements and the order to draw them in. */
export interface Stacking {
  /** Elevation per node; null when the scene has none. */
  nodeZ: Float64Array | null
  /** Elevation per edge (see `Scene.edgeZ`); null when the scene has none. */
  edgeZ: Float64Array | null
  /** Node indices, lowest first; null when that is index order. */
  nodeOrder: Uint32Array | null
  /** Edge indices, lowest first; null when that is index order. */
  edgeOrder: Uint32Array | null
}

/**
 * The stacking of `scene`, `pathZ` being its {@link pathElevations}. Linear in its size,
 * and free when it has no elevations.
 */
export function stackingOf(scene: Scene, pathZ: Float64Array | null): Stacking {
  const { nodeCount: n, edgeCount: m, edgeFrom, edgeTo } = scene
  let nodeZ: Float64Array | null = null
  let edgeZ: Float64Array | null = null
  if (scene.nodeZ) {
    nodeZ = new Float64Array(n)
    for (let i = 0; i < n; i++) nodeZ[i] = finite(scene.nodeZ[i])
  }
  if (scene.edgeZ) {
    edgeZ = new Float64Array(m)
    for (let e = 0; e < m; e++) edgeZ[e] = finite(scene.edgeZ[e])
  } else if (nodeZ || pathZ) {
    edgeZ = new Float64Array(m)
    for (let e = 0; e < m; e++) {
      if (pathZ && isRouted(scene, e)) {
        const p0 = scene.edgePathStart![e]
        const p1 = scene.edgePathEnd![e]
        let sum = 0
        for (let p = p0; p < p1; p++) sum += pathZ[p]
        edgeZ[e] = sum / (p1 - p0)
      } else if (nodeZ) edgeZ[e] = (nodeZ[edgeFrom[e]] + nodeZ[edgeTo[e]]) / 2
    }
  }
  return {
    nodeZ,
    edgeZ,
    nodeOrder: nodeZ && ascendingOrder(nodeZ),
    edgeOrder: edgeZ && ascendingOrder(edgeZ),
  }
}

/**
 * Indices of `values` (finite numbers) in ascending order, ties in index order; null when
 * they are already ascending. A radix sort on the doubles' bits: a comparator sort of a
 * million elements would take most of a second.
 */
export function ascendingOrder(values: Float64Array): Uint32Array | null {
  const n = values.length
  let sorted = true
  for (let i = 1; i < n && sorted; i++) sorted = values[i - 1] <= values[i]
  if (sorted) return null
  const doubles = values.slice()
  // Turns -0 into 0, which would otherwise sort apart from it.
  for (let i = 0; i < n; i++) doubles[i] += 0
  const words = new Uint32Array(doubles.buffer)
  const low = new Uint8Array(new Uint16Array([1]).buffer)[0] // 1: little-endian
  // Make unsigned order match numeric order: flip the sign bit, or every bit if negative.
  for (let i = 0; i < n; i++) {
    const hi = i * 2 + low
    const lo = i * 2 + 1 - low
    if (words[hi] >>> 31) {
      words[hi] = ~words[hi]
      words[lo] = ~words[lo]
    } else words[hi] |= 0x80000000
  }
  let from = new Uint32Array(n)
  let to = new Uint32Array(n)
  for (let i = 0; i < n; i++) from[i] = i
  const count = new Uint32Array(65537)
  for (let digit = 0; digit < 4; digit++) {
    const word = digit < 2 ? 1 - low : low
    const shift = (digit & 1) * 16
    const key = (i: number) => (words[i * 2 + word] >>> shift) & 0xffff
    count.fill(0)
    for (let i = 0; i < n; i++) count[key(i) + 1]++
    if (count[key(0) + 1] === n) continue // the same digit everywhere
    for (let d = 0; d < 65536; d++) count[d + 1] += count[d]
    for (let k = 0; k < n; k++) to[count[key(from[k])]++] = from[k]
    ;[from, to] = [to, from]
  }
  return from
}

/**
 * Elevation of every path point: `pathZ`, and where it is absent or NaN the height of the
 * line that climbs evenly along the path from its first node to its second. Null when the
 * scene has no paths or no elevations.
 */
export function pathElevations(scene: Scene): Float64Array | null {
  const { pathX, pathY, pathZ, nodeZ, edgePathStart, edgePathEnd } = scene
  if (!pathX || !pathY || !edgePathStart || !edgePathEnd || !(pathZ || nodeZ)) return null
  const out = new Float64Array(pathX.length)
  if (pathZ) out.set(pathZ.subarray(0, out.length))
  for (let e = 0; e < scene.edgeCount; e++) {
    if (!isRouted(scene, e)) continue
    const p0 = edgePathStart[e]
    const p1 = edgePathEnd[e]
    if (pathZ && pathZ.subarray(p0, p1).every(Number.isFinite)) continue
    const step = (p: number) => Math.hypot(pathX[p] - pathX[p - 1], pathY[p] - pathY[p - 1])
    let total = 0
    for (let p = p0 + 1; p < p1; p++) total += step(p)
    const a = nodeZ ? finite(nodeZ[scene.edgeFrom[e]]) : 0
    const b = nodeZ ? finite(nodeZ[scene.edgeTo[e]]) : 0
    let along = 0
    for (let p = p0; p < p1; p++) {
      if (p > p0) along += step(p)
      if (pathZ && Number.isFinite(pathZ[p])) continue
      out[p] = p === p1 - 1 ? b : a + (b - a) * (total > 0 ? along / total : 0)
    }
  }
  return out
}

/** `out[k] = values[order[k]]` for a whole order. */
export function gather<T extends Float64Array | Uint32Array | Uint8Array>(out: T, values: T, order: Uint32Array): T {
  for (let k = 0; k < order.length; k++) out[k] = values[order[k]]
  return out
}
