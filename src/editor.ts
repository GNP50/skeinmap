import { HIDDEN, emptyScene, pathPoints, type EdgePath, type Scene } from './scene'
import { growTo, type SceneChanges } from './update'

/** The arrays with one entry per node, per edge and per path point. */
const NODE_ARRAYS = ['nodeX', 'nodeY', 'nodeStyle', 'nodeZ', 'nodeColor', 'nodeRadius'] as const
const EDGE_ARRAYS = [
  'edgeFrom',
  'edgeTo',
  'edgeStyle',
  'edgePathStart',
  'edgePathEnd',
  'edgeZ',
  'edgeColor',
  'edgeWidth',
] as const
const PATH_ARRAYS = ['pathX', 'pathY', 'pathZ'] as const

type ArrayKey = (typeof NODE_ARRAYS)[number] | (typeof EDGE_ARRAYS)[number] | (typeof PATH_ARRAYS)[number]
type AnyArray = Float64Array | Float32Array | Uint32Array | Uint8Array

/**
 * Changes a scene in place, one element at a time, and keeps the list of what changed for
 * `GraphLayer.updateScene`:
 *
 * ```ts
 * const editor = new SceneEditor(scene) // the scene the layer draws
 * editor.moveNode(12, 9.2, 45.5)
 * const i = editor.addNode(9.3, 45.4)
 * editor.addEdge(12, i)
 * layer.updateScene(editor.takeChanges())
 * ```
 *
 * Indices never move: a removed element is hidden (style {@link HIDDEN}), and its index is
 * given to an element added after the next {@link SceneEditor.takeChanges}. Arrays grow
 * with room to spare, so the scene's array objects are replaced now and then: read them
 * from `scene`, do not keep them.
 */
export class SceneEditor {
  private readonly nodes = new Set<number>()
  private readonly edges = new Set<number>()
  /** Removed since the last `takeChanges`: their indices are not free yet. */
  private readonly goneNodes = new Set<number>()
  private readonly goneEdges = new Set<number>()
  private readonly freeNodes = new Set<number>()
  private readonly freeEdges = new Set<number>()
  /** The storage behind the arrays grown here, longer than what the scene shows of it. */
  private readonly backing = new Map<ArrayKey, AnyArray>()

  /** `scene` is modified in place; hand the same object to the layer. */
  constructor(readonly scene: Scene = emptyScene()) {}

  /** Move a node; `z` is its elevation, unchanged when left out. */
  moveNode(node: number, x: number, y: number, z?: number): void {
    const s = this.scene
    this.check(node, s.nodeCount, 'node')
    s.nodeX[node] = x
    s.nodeY[node] = y
    if (z !== undefined) {
      s.nodeZ ??= new Float64Array(s.nodeCount)
      s.nodeZ[node] = z
    }
    this.nodes.add(node)
  }

  /** Add a node; returns its index, which may be that of a removed one. */
  addNode(x: number, y: number, style = 0, z?: number): number {
    const s = this.scene
    const i = take(this.freeNodes) ?? s.nodeCount++
    for (const key of NODE_ARRAYS) this.put(key, i, 0)
    s.nodeStyle[i] = style
    this.moveNode(i, x, y, z)
    return i
  }

  /** Remove a node and, when the changes are taken, the edges that end at it. */
  removeNode(node: number): void {
    this.check(node, this.scene.nodeCount, 'node')
    if (this.freeNodes.has(node)) return
    this.scene.nodeStyle[node] = HIDDEN
    this.goneNodes.add(node)
    this.nodes.add(node)
  }

  /** Add an edge; returns its index, which may be that of a removed one. `path` as in `SceneBuilder.edge`. */
  addEdge(from: number, to: number, style = 0, path?: EdgePath | null): number {
    const s = this.scene
    this.check(from, s.nodeCount, 'node')
    this.check(to, s.nodeCount, 'node')
    const reused = take(this.freeEdges)
    const e = reused ?? s.edgeCount++
    for (const key of EDGE_ARRAYS) {
      // A reused index keeps its path range, so that a path as long as the old one replaces it.
      if (reused === undefined || !key.startsWith('edgePath')) this.put(key, e, 0)
    }
    s.edgeFrom[e] = from
    s.edgeTo[e] = to
    s.edgeStyle[e] = style
    this.setPath(e, path)
    return e
  }

  /**
   * Give an edge another path, or a straight line. A path with as many points as the one it
   * replaces is written over it, which is the cheap case; any other takes new storage.
   */
  setPath(edge: number, path?: EdgePath | null): void {
    const s = this.scene
    this.check(edge, s.edgeCount, 'edge')
    this.edges.add(edge)
    const points: [number, number, number][] = []
    const hasZ = path ? pathPoints(path, (x, y, z) => points.push([x, y, z])) : false
    if (points.length === 0 && !s.pathX) return
    // Points projected by the caller no longer match.
    delete s.pathUnitX
    delete s.pathUnitY
    s.pathX ??= new Float64Array(0)
    s.pathY ??= new Float64Array(0)
    if (hasZ) s.pathZ ??= new Float64Array(s.pathX.length).fill(Number.NaN)
    s.edgePathStart ??= new Uint32Array(s.edgeCount)
    s.edgePathEnd ??= new Uint32Array(s.edgeCount)
    let at = s.edgePathStart[edge]
    if (s.edgePathEnd[edge] - at !== points.length) at = s.pathX.length
    points.forEach((point, k) => PATH_ARRAYS.forEach((key, axis) => this.put(key, at + k, point[axis])))
    s.edgePathStart[edge] = at
    s.edgePathEnd[edge] = at + points.length
  }

  removeEdge(edge: number): void {
    this.check(edge, this.scene.edgeCount, 'edge')
    if (this.freeEdges.has(edge)) return
    this.scene.edgeStyle[edge] = HIDDEN
    this.goneEdges.add(edge)
    this.edges.add(edge)
  }

  /** What changed since the last call, for `GraphLayer.updateScene`. */
  takeChanges(): Required<SceneChanges> {
    const { edgeFrom, edgeTo, edgeCount } = this.scene
    if (this.goneNodes.size > 0) {
      const gone = new Uint8Array(this.scene.nodeCount)
      for (const i of this.goneNodes) gone[i] = 1
      for (let e = 0; e < edgeCount; e++) if (gone[edgeFrom[e]] | gone[edgeTo[e]]) this.removeEdge(e)
    }
    const changes = { nodes: Uint32Array.from(this.nodes), edges: Uint32Array.from(this.edges) }
    for (const i of this.goneNodes) this.freeNodes.add(i)
    for (const e of this.goneEdges) this.freeEdges.add(e)
    for (const set of [this.nodes, this.edges, this.goneNodes, this.goneEdges]) set.clear()
    return changes
  }

  private check(i: number, count: number, what: string): void {
    if (!(Number.isInteger(i) && i >= 0 && i < count)) throw new RangeError(`no ${what} ${i}`)
  }

  /** Write `value` at `i` of an array the scene has, making it longer when `i` is past its end. */
  private put(key: ArrayKey, i: number, value: number): void {
    const array = this.scene[key]
    if (!array) return
    if (i < array.length) {
      array[i] = value
      return
    }
    let store = this.backing.get(key)
    // Not the array grown here last time: the caller has set another.
    if (!store || store.buffer !== array.buffer) store = array
    store = growTo(store as Float64Array, Math.max(16, i + 1))
    this.backing.set(key, store)
    store[i] = value
    ;(this.scene as unknown as Record<ArrayKey, AnyArray>)[key] = store.subarray(0, i + 1)
  }
}

/** Remove and return the first of `set`, undefined when it is empty. */
function take(set: Set<number>): number | undefined {
  const [first] = set
  if (first !== undefined) set.delete(first)
  return first
}
