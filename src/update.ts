import type { Scene } from './scene'

/**
 * Bookkeeping for incremental updates: what a caller reports as changed, and the
 * structures that find what depends on it without a pass over the whole scene.
 *
 * @module
 */

/**
 * What was rewritten in a scene's arrays, for `GraphLayer.updateScene`. Elements past the
 * counts the layer last saw are new, and need not be listed.
 */
export interface SceneChanges {
  /** Nodes whose position, style byte, colour or radius changed. Straight edges follow. */
  nodes?: Iterable<number>
  /** Edges whose ends, path points, style byte, colour or width changed. */
  edges?: Iterable<number>
}

type NumberArray = Float64Array | Float32Array | Uint32Array | Int32Array | Uint8Array

/** `array` when it holds `n` values, else a copy of it with room for half as many again. */
export function growTo<T extends NumberArray>(array: T, n: number): T {
  if (array.length >= n) return array
  const next = new (array.constructor as new (n: number) => T)(Math.ceil(n * 1.5))
  next.set(array)
  return next
}

/** The valid indices below `count` in `listed`, and all of `from .. count`. Gives up past `limit`. */
export function changedSet(
  listed: Iterable<number> | undefined,
  from: number,
  count: number,
  limit: number,
): Set<number> {
  const out = new Set<number>()
  for (let i = from; i < count; i++) out.add(i)
  for (const i of listed ?? []) {
    if (Number.isInteger(i) && i >= 0 && i < count) out.add(i)
    if (out.size > limit) break
  }
  return out
}

const OPTIONAL = [
  'edgePathStart',
  'edgePathEnd',
  'pathX',
  'pathY',
  'pathUnitX',
  'pathUnitY',
  'nodeZ',
  'edgeZ',
  'pathZ',
  'nodeColor',
  'nodeRadius',
  'edgeColor',
  'edgeWidth',
] as const satisfies readonly (keyof Scene)[]

/** Whether `next` has every optional array `prev` has, and no other. */
export function sameArrays(prev: Scene, next: Scene): boolean {
  return OPTIONAL.every((key) => !prev[key] === !next[key])
}

/**
 * The edges at each node: compressed rows for the edges there were when it was built, and
 * a list per node for those added or given other ends since. An edge that has left a node
 * may still be listed at it.
 */
export class Incidence {
  private readonly start: Uint32Array
  private readonly items: Uint32Array
  private readonly later = new Map<number, Set<number>>()
  private added = 0

  constructor(private readonly scene: Scene) {
    const { nodeCount, edgeCount, edgeFrom, edgeTo } = scene
    const start = new Uint32Array(nodeCount + 2)
    for (let e = 0; e < edgeCount; e++) {
      start[edgeFrom[e] + 2]++
      start[edgeTo[e] + 2]++
    }
    for (let i = 2; i < start.length; i++) start[i] += start[i - 1]
    const items = new Uint32Array(edgeCount * 2)
    for (let e = 0; e < edgeCount; e++) {
      items[start[edgeFrom[e] + 1]++] = e
      items[start[edgeTo[e] + 1]++] = e
    }
    this.start = start
    this.items = items
  }

  /** Whether so much was added that building it again is worth it. */
  get crowded(): boolean {
    return this.added > 4096 + this.items.length / 4
  }

  /** Edge `e` is new, or may have other ends than before. */
  add(e: number): void {
    for (const i of [this.scene.edgeFrom[e], this.scene.edgeTo[e]]) {
      let list = this.later.get(i)
      if (!list) this.later.set(i, (list = new Set()))
      if (!list.has(e)) this.added++
      list.add(e)
    }
  }

  forEach(node: number, visit: (e: number) => void): void {
    // Past the nodes it was built with, `end` is undefined and the loop does not run.
    const end = this.start[node + 1]
    for (let k = this.start[node]; k < end; k++) visit(this.items[k])
    this.later.get(node)?.forEach(visit)
  }
}
