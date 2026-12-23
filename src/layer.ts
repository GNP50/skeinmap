import type { AdapterEvents, LayerElements, MapAdapter, Viewport } from './adapter'
import { anchorOf, cameraOf, clipSegment, groundReach, magnification, type Camera, type ViewPoint } from './camera'
import { anchorOnLine } from './edge-labels'
import { finite, gather, pathElevations, stackingOf, type Stacking } from './elevation'
import { SceneGrid, segmentDistance2 } from './grid'
import { createIconTiles, iconScaleOf } from './icons'
import { kernels, onKernelsChange } from './kernels/index'
import { lodFits, type GridBuilder, type LodGeometry, type LodLevel, type Simplifier } from './kernels/types'
import { placeLabels, type LabelCandidate } from './labels'
import { LEVEL_WORTH } from './lod/estimate'
import { createLodProvider, type LodProvider } from './lod/provider'
import { MERCATOR_WORLD, mercatorUnit, mercatorUnitsPerMeter } from './projection'
import { baseRadius, baseWidth, drawCanvas2d, tracePath, type ClipEdge } from './render/canvas2d'
import { createGlRenderer, type GlRenderer, type InstanceSubset } from './render/webgl'
import { HIDDEN, emptyScene, isRouted, type Scene } from './scene'
import type { SceneStyles } from './styles'
import { Incidence, changedSet, growTo, sameArrays, type SceneChanges } from './update'

/**
 * The layer: one scene, drawn on one canvas, with picking, hover, tooltips and labels.
 *
 * Positions are kept at two levels. *Units* are computed once per scene (the projection
 * — spherical Mercator, identity or custom — runs here, through the WASM or TypeScript
 * kernels). *Absolute pixels* are units times the view's scale and rotation, computed
 * once per zoom: they do not change when the view pans, so a pan only shifts the offset
 * everything is drawn and hit-tested at. The WebGL backend does the multiply on the GPU
 * and needs absolute pixels only for picking and labels.
 *
 * A view with a camera (a pitched map) has no such pan-invariant positions: the same
 * arrays then hold container pixels, recomputed whenever the view changes.
 *
 * @module
 */

/** What a pick found. */
export interface PickResult {
  kind: 'node' | 'edge'
  index: number
}

/** Colours of the 2D overlay (labels, hover outline). */
export interface OverlayColors {
  /** Label text. Default `#111`. */
  text?: string
  /** Halo around label text. Default `rgba(255,255,255,0.92)`. */
  halo?: string
  /** Hover outline. Default `#2563eb`. */
  accent?: string
}

/** Level-of-detail settings for the WebGL backend. */
export interface LodOptions {
  /** Below this many instances (nodes + segments) the whole scene is always drawn. Default 50 000. */
  minInstances?: number
  /** No levels past this zoom (in `log2(k)`). Default 15. */
  maxZoom?: number
  /** Compute levels in a worker made by this factory (see `skeinmap/lod-worker`). */
  worker?: () => Worker
}

export interface GraphLayerOptions {
  /** The scene to draw. Replace it later with {@link GraphLayer.setScene}. */
  scene?: Scene
  /** The style table, or a function returning it (re-read by {@link GraphLayer.restyle}). */
  styles: SceneStyles | (() => SceneStyles)
  /** Multiplies every radius and width — a number, or a function of the view (for
   *  example {@link zoomScale}). Default 1. */
  scale?: number | ((view: Viewport) => number)
  /**
   * Multiplies the scene's elevations in a view with a camera (a pitched map), where
   * metres are often too small to see. Default 1.
   */
  elevationScale?: number
  /** `auto` (default) uses WebGL2 when available and Canvas 2D otherwise. */
  renderer?: 'auto' | 'webgl' | 'canvas'
  /** Pick radius in pixels around a node's disc and along an edge. Default 8. */
  hitRadius?: number
  /** Click on a node. Edges are only tested when no node is hit. */
  onNodeClick?: (index: number) => void
  onEdgeClick?: (index: number) => void
  /** The element under the pointer changed (null: nothing). */
  onHover?: (hit: PickResult | null) => void
  /** Hover text for a node; null for none. */
  nodeTooltip?: (index: number) => string | null
  edgeTooltip?: (index: number) => string | null
  /** Treat tooltip strings as HTML. You must escape every value (see `escapeHtml`). Default false. */
  tooltipHtml?: boolean
  /** Class of the tooltip element. Default `skeinmap-tooltip` (styled by `skeinmap/style.css`). */
  tooltipClassName?: string
  /** Name drawn above a node when it fits; null for never. */
  nodeLabel?: (index: number) => string | null
  /** Higher wins a label collision; ≥ 2 is bold and stays a candidate in dense views;
   *  ≤ 0 is only named when the view is sparse. Default 1. */
  labelPriority?: (index: number) => number
  /** Text drawn along an edge where it fits; null for none. */
  edgeLabel?: (index: number) => string | null
  /** As {@link GraphLayerOptions.labelPriority}, for edges; at equal priority nodes go
   *  first. Default 1. */
  edgeLabelPriority?: (index: number) => number
  /** Draw labels. Default true. */
  labels?: boolean
  /** CSS font for labels (the weight is prepended). Default `11px system-ui, sans-serif`. */
  labelFont?: string
  /** Labels per frame at most, nodes and edges together. Default 220. */
  maxLabels?: number
  /** Past this many nodes in view, only priority ≥ 2 nodes are label candidates; the same
   *  goes for edges. Default 3000. */
  maxLabelCandidates?: number
  overlayColors?: OverlayColors | (() => OverlayColors)
  /** Outline the element under the pointer and show a pointer cursor over what a click
   *  would pick. Default true. */
  hoverHighlight?: boolean
  /** Level of detail on the WebGL backend. Default on; `false` turns it off. */
  lod?: boolean | LodOptions
  /** Douglas–Peucker simplification of polylines per zoom on the Canvas 2D backend. Default true. */
  simplify?: boolean
  /** Draw the scene again on the world copies left and right of the main one, like web
   *  maps repeat their tiles (Mercator adapters only). Default false. */
  worldCopies?: boolean
}

/**
 * Show only part of a scene without rebuilding it: hidden elements are not drawn,
 * picked, labelled or queried. Costs one byte per element and a style upload.
 */
export interface LayerFilter {
  /** `1` visible, `0` hidden, one per node. Absent: every node visible. */
  nodes?: Uint8Array | null
  /** `1` visible, `0` hidden, one per edge. Absent: every edge visible. */
  edges?: Uint8Array | null
  /** Also hide edges with a hidden end. Default true. */
  hideDanglingEdges?: boolean
}

/** Diagnostics. */
export interface LayerStats {
  backend: 'webgl' | 'canvas'
  /** Kernels active now (projection, picking index, levels of detail, simplification). */
  kernels: 'wasm' | 'ts'
  /** Instances in the full scene (WebGL) or elements in the scene (Canvas 2D). */
  instances: number
  /** Instances or elements drawn by the last frame. */
  drawn: number
  /** Level-of-detail zoom used by the last frame (null: full scene). */
  lodZoom: number | null
  /** Milliseconds spent in the last paint (CPU side). */
  frameMs: number
}

export interface GraphLayer {
  /** The scene being drawn (as passed in: filters do not touch it). */
  readonly scene: Scene
  /** Replace the scene (re-projects; style bytes and coordinates may also have been
   *  rewritten in place in the same object). The repaint is coalesced onto the next frame. */
  setScene(scene: Scene): void
  /**
   * Bring the layer in line with `scene` after some of its elements were rewritten in place,
   * or added past its old counts: the cost is that of the elements given in `changes` (and
   * the edges at them), not of the scene. Its arrays may have been replaced by longer ones.
   * Remove an element by giving it the style {@link HIDDEN}. `SceneEditor` does all of
   * this. Hover is kept, since indices keep their meaning.
   *
   * Some changes still reload everything, as {@link GraphLayer.setScene} does: a lower count,
   * an optional array that appears or goes away, new heights or new elements in a scene with
   * elevations, and more than a quarter of the scene at once.
   */
  updateScene(changes?: SceneChanges): void
  /** Re-read the style table and the style bytes, without touching geometry: the cheap
   *  path for a selection or a theme switch. Coalesced onto the next frame. */
  restyle(styles?: SceneStyles | (() => SceneStyles)): void
  /** Repaint only (labels toggled, scale changed). Coalesced onto the next frame. */
  redraw(): void
  /** Change options; callbacks take effect at once, without rebuilding anything. */
  setOptions(options: Partial<GraphLayerOptions>): void
  /** What is under container pixel `(x, y)`. */
  pick(x: number, y: number): PickResult | null
  /** Visible nodes whose centre lies in the container-pixel box (corners in any order). */
  queryBox(x0: number, y0: number, x1: number, y1: number): Uint32Array
  /** Visible nodes whose centre lies inside the polygon (container pixels; a lasso). */
  queryPolygon(points: readonly (readonly [number, number])[]): Uint32Array
  /** Show only part of the scene (see {@link LayerFilter}); `null` shows everything. */
  setFilter(filter: LayerFilter | null): void
  readonly backend: 'webgl' | 'canvas'
  readonly stats: LayerStats
  /** Remove the layer and release its resources. */
  destroy(): void
}

const DEFAULT_FONT = '11px system-ui, -apple-system, "Segoe UI", sans-serif'
const LABEL_HEIGHT = 14
/** Pointer queries look through this many changed elements before the grid is built again. */
const MAX_LOOSE = 4096
/** Levels of detail are binned again once the scene has not changed for this long (ms). */
const LOD_QUIET = 1000
/** The least time between two binnings that updates force. */
const LOD_INTERVAL = 2000
/** An edge shorter than this on screen (pixels) is not asked for its label. */
const MIN_LABELLED_EDGE = 16
const EMPTY_SUBSET: InstanceSubset = {
  nodes: new Uint32Array(0),
  segEdge: new Uint32Array(0),
  segP0: new Int32Array(0),
  segP1: new Int32Array(0),
}

const raf: (cb: () => void) => number =
  typeof requestAnimationFrame === 'function'
    ? (cb) => requestAnimationFrame(cb)
    : (cb) => setTimeout(cb, 16) as unknown as number
const caf: (id: number) => void =
  typeof cancelAnimationFrame === 'function' ? (id) => cancelAnimationFrame(id) : (id) => clearTimeout(id)
/** Run `cb` once the browser has shown the current frame and has time to spare. */
const whenIdle: (cb: () => void) => () => void =
  typeof requestIdleCallback === 'function'
    ? (cb) => {
        const id = requestIdleCallback(cb, { timeout: 500 })
        return () => cancelIdleCallback(id)
      }
    : (cb) => {
        const id = setTimeout(cb, 50)
        return () => clearTimeout(id)
      }
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

/**
 * Draw `options.scene` on whatever `adapter` stands for. See {@link GraphLayerOptions}.
 *
 * ```ts
 * const layer = createGraphLayer(adapter, {
 *   scene,
 *   styles: { nodes: [{ radius: 3, fill: '#0ea5e9' }], edges: [{ color: '#64748b', width: 1 }] },
 *   onNodeClick: (i) => console.log('node', i),
 * })
 * ```
 */
export function createGraphLayer(adapter: MapAdapter, initial: GraphLayerOptions): GraphLayer {
  const opts: GraphLayerOptions = { ...initial }
  const doc = typeof document !== 'undefined' ? document : null
  if (!doc) throw new Error('createGraphLayer needs a DOM')

  const makeCanvas = (role: string): HTMLCanvasElement => {
    const c = doc.createElement('canvas')
    c.className = `skeinmap-canvas skeinmap-${role}`
    c.style.position = 'absolute'
    c.style.left = '0'
    c.style.top = '0'
    c.style.pointerEvents = 'none'
    return c
  }

  const tooltip = doc.createElement('div')
  tooltip.className = opts.tooltipClassName ?? 'skeinmap-tooltip'
  tooltip.style.position = 'absolute'
  tooltip.style.left = '0'
  tooltip.style.top = '0'
  tooltip.style.pointerEvents = 'none'
  tooltip.style.display = 'none'
  tooltip.style.zIndex = '1000'
  const elements: LayerElements = { base: makeCanvas('base'), overlay: makeCanvas('overlay'), tooltip }

  let gl: GlRenderer | null = null
  let ctx: CanvasRenderingContext2D | null = null
  const wantGl = (opts.renderer ?? 'auto') !== 'canvas'
  if (wantGl) gl = createGlRenderer(elements.base)
  if (!gl) {
    // A canvas that was asked for WebGL cannot hand out a 2D context.
    if (wantGl) elements.base = makeCanvas('base')
    ctx = elements.base.getContext('2d')
  }
  const octx = elements.overlay.getContext('2d')

  /** The caller's scene, and the one drawn: a shallow copy whose style bytes are the
   *  caller's, or a filtered copy of them. Stable per `setScene`, so caches keyed on it
   *  survive a filter change. */
  let source: Scene = opts.scene ?? emptyScene()
  let scene: Scene = { ...source }
  let filter: LayerFilter | null = null
  let filteredNodes = new Uint8Array(0)
  let filteredEdges = new Uint8Array(0)
  let lodRebin = false
  /** `restyle` brought or took away a per-element array since the last upload. */
  let attributesChanged = false
  /** Bring the drawn scene's style bytes and per-element arrays in line with the source. */
  const syncView = () => {
    attributesChanged ||= !sameArrays(scene, source)
    scene.nodeColor = source.nodeColor
    scene.nodeRadius = source.nodeRadius
    scene.edgeColor = source.edgeColor
    scene.edgeWidth = source.edgeWidth
    if (!filter) {
      scene.nodeStyle = source.nodeStyle
      scene.edgeStyle = source.edgeStyle
      return
    }
    const n = source.nodeCount
    const m = source.edgeCount
    if (filteredNodes.length < n) filteredNodes = new Uint8Array(n)
    if (filteredEdges.length < m) filteredEdges = new Uint8Array(m)
    for (let i = 0; i < n; i++) filterNode(filter, i)
    for (let e = 0; e < m; e++) filterEdge(filter, e)
    scene.nodeStyle = filteredNodes
    scene.edgeStyle = filteredEdges
  }
  const filterNode = (f: LayerFilter, i: number) => {
    filteredNodes[i] = f.nodes?.[i] === 0 ? HIDDEN : source.nodeStyle[i]
  }
  const filterEdge = (f: LayerFilter, e: number) => {
    const hidden =
      f.edges?.[e] === 0 ||
      (f.hideDanglingEdges !== false &&
        (filteredNodes[source.edgeFrom[e]] === HIDDEN || filteredNodes[source.edgeTo[e]] === HIDDEN))
    filteredEdges[e] = hidden ? HIDDEN : source.edgeStyle[e]
  }
  const resolveStyles = (): SceneStyles => (typeof opts.styles === 'function' ? opts.styles() : opts.styles)
  let styles = resolveStyles()
  const icons = createIconTiles(() => {
    loadIcons()
    scheduleRedraw()
  })
  let iconTiles = icons.get(styles)
  let glIconsStale = true
  const loadIcons = () => {
    iconTiles = icons.get(styles)
    glIconsStale = true
  }
  const loadStyles = () => {
    styles = resolveStyles()
    loadIcons()
  }
  let glGeometryStale = true
  let glStylesStale = true
  /** Changed by `updateScene` since the last paint: what the GPU has to be told. */
  const glNodes = new Set<number>()
  const glEdges = new Set<number>()
  let destroyed = false

  // ── Positions ──────────────────────────────────────────────────────────────
  let unitX: Float64Array = new Float64Array(0)
  let unitY: Float64Array = new Float64Array(0)
  let unitPX: Float64Array = new Float64Array(0)
  let unitPY: Float64Array = new Float64Array(0)
  let unitPAdopted = false
  /** Heights in units, null without elevations, and their range (the ground included). */
  let unitZ: Float64Array | null = null
  let unitPZ: Float64Array | null = null
  let unitZLow = 0
  let unitZHigh = 0
  let stacking: Stacking = { nodeZ: null, edgeZ: null, nodeOrder: null, edgeOrder: null }
  let unitScene: Scene | null = null
  let unitBounds: [number, number, number, number] = [0, 0, MERCATOR_WORLD, MERCATOR_WORLD]
  let projX: Float64Array = new Float64Array(0)
  let projY: Float64Array = new Float64Array(0)
  let projPX: Float64Array = new Float64Array(0)
  let projPY: Float64Array = new Float64Array(0)
  let edgeBox: Float64Array | undefined
  let projScene: Scene | null = null
  let projK = Number.NaN
  let projRot = Number.NaN
  let projCamera = ''
  /** Set when the camera has points behind it: their positions are NaN. */
  let clip: ClipEdge | null = null
  let grid: SceneGrid | null = null
  let gridBuilder: GridBuilder | null = null
  let gridBuilderScene: Scene | null = null
  /** Changed since the grid was built: looked at by every pick, next to the grid's finds. */
  const looseNodes = new Set<number>()
  const looseEdges = new Set<number>()
  /** Edges by node, made by the first `updateScene` that needs them. */
  let incidence: Incidence | null = null
  let pathKeep: Uint8Array | null = null
  let pathKeepKey = ''
  /** Douglas–Peucker over this scene's polylines, held per scene (WASM copies the points once). */
  let simplifier: Simplifier | null = null
  let simplifierScene: Scene | null = null
  const dropSimplifier = () => {
    simplifier?.dispose()
    simplifier = null
    simplifierScene = null
  }
  const canvasScratch = { cells: new Uint32Array(0) }
  const labelScratch = { cells: new Uint8Array(0) }
  const labelWidths = new Map<string, number>()

  const projectUnits = () => {
    if (unitScene === scene) return
    const k = kernels()
    const n = scene.nodeCount
    if (unitX.length < n) {
      unitX = new Float64Array(n)
      unitY = new Float64Array(n)
    }
    const proj = adapter.projection
    const pn = scene.pathX?.length ?? 0
    const point = { x: 0, y: 0 }
    const run = (xs: Float64Array, ys: Float64Array, ox: Float64Array, oy: Float64Array, count: number) => {
      if (proj.kind === 'mercator') k.projectMercator(xs, ys, ox, oy, count)
      else if (proj.kind === 'identity') {
        ox.set(xs.subarray(0, count))
        oy.set(ys.subarray(0, count))
      } else {
        for (let i = 0; i < count; i++) {
          proj.project(xs[i], ys[i], point)
          ox[i] = point.x
          oy[i] = point.y
        }
      }
    }
    run(scene.nodeX, scene.nodeY, unitX, unitY, n)
    if (proj.kind === 'mercator' && scene.pathUnitX && scene.pathUnitY && scene.pathUnitX.length >= pn) {
      // Pre-projected by the scene builder: adopted, not copied.
      unitPX = scene.pathUnitX
      unitPY = scene.pathUnitY
      unitPAdopted = true
    } else {
      // Never project into an array adopted from a scene: it belongs to that scene.
      if (unitPX.length < pn || unitPAdopted) {
        unitPX = new Float64Array(pn)
        unitPY = new Float64Array(pn)
        unitPAdopted = false
      }
      if (pn > 0) run(scene.pathX!, scene.pathY!, unitPX, unitPY, pn)
    }
    if (proj.kind === 'mercator') unitBounds = [0, 0, MERCATOR_WORLD, MERCATOR_WORLD]
    else {
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity
      const grow = (xs: Float64Array, ys: Float64Array, c: number) => {
        for (let i = 0; i < c; i++) {
          if (xs[i] < x0) x0 = xs[i]
          if (xs[i] > x1) x1 = xs[i]
          if (ys[i] < y0) y0 = ys[i]
          if (ys[i] > y1) y1 = ys[i]
        }
      }
      grow(unitX, unitY, n)
      grow(unitPX, unitPY, pn)
      unitBounds = x0 === Infinity ? [0, 0, 1, 1] : [x0, y0, Math.max(x1, x0 + 1e-9), Math.max(y1, y0 + 1e-9)]
    }
    projectHeights()
    unitScene = scene
  }

  const heightInUnits = (z: number, lat: number) =>
    adapter.projection.kind === 'mercator' ? z * finite(mercatorUnitsPerMeter(lat)) : z

  const projectHeights = () => {
    const pathZ = pathElevations(scene)
    stacking = stackingOf(scene, pathZ)
    let lo = 0
    let hi = 0
    const toUnits = (zs: Float64Array | null, lat: Float64Array | undefined): Float64Array | null => {
      if (!zs || !lat) return null
      const out = new Float64Array(zs.length)
      for (let i = 0; i < zs.length; i++) {
        const z = heightInUnits(zs[i], lat[i])
        out[i] = z
        if (z < lo) lo = z
        if (z > hi) hi = z
      }
      return out
    }
    unitZ = toUnits(stacking.nodeZ, scene.nodeY)
    unitPZ = toUnits(pathZ, scene.pathY)
    unitZLow = lo
    unitZHigh = hi
  }

  const zScaleOf = () => opts.elevationScale ?? 1

  /** The view's camera, or null when the picture would be the flat one anyway. */
  const cameraFor = (view: Viewport): Camera | null =>
    view.camera && (view.camera.pitch !== 0 || (unitZHigh - unitZLow) * zScaleOf() !== 0)
      ? cameraOf(view, zScaleOf())
      : null

  /** Container pixels through the camera; NaN behind it. */
  const projectCamera = (view: Viewport, cam: Camera) => {
    const c = view.camera!
    const key = [
      ...[view.k, view.rotation, view.centerX, view.centerY, view.width, view.height, zScaleOf()],
      ...[c.pitch, c.distance, c.x, c.y, c.elevation],
    ].join()
    if (projScene === scene && projCamera === key) return
    const n = scene.nodeCount
    const pn = scene.pathX?.length ?? 0
    let behind = false
    const v: ViewPoint = { x: 0, y: 0, w: 0 }
    const run = (
      count: number,
      [ux, uy, uz]: [Float64Array, Float64Array, Float64Array | null],
      ox: Float64Array,
      oy: Float64Array,
    ) => {
      for (let i = 0; i < count; i++) {
        cam.toView(ux[i], uy[i], uz ? uz[i] : 0, v)
        const visible = v.w >= cam.near
        if (!visible) behind = true
        ox[i] = visible ? cam.screenX(v.x, v.w) : Number.NaN
        oy[i] = visible ? cam.screenY(v.y, v.w) : Number.NaN
      }
    }
    run(n, [unitX, unitY, unitZ], projX, projY)
    run(pn, [unitPX, unitPY, unitPZ], projPX, projPY)
    clip = behind
      ? (e, p) => {
          const a: ViewPoint = { x: 0, y: 0, w: 0 }
          const b: ViewPoint = { x: 0, y: 0, w: 0 }
          if (p < 0) {
            const i = scene.edgeFrom[e]
            const j = scene.edgeTo[e]
            cam.toView(unitX[i], unitY[i], unitZ ? unitZ[i] : 0, a)
            cam.toView(unitX[j], unitY[j], unitZ ? unitZ[j] : 0, b)
          } else {
            cam.toView(unitPX[p], unitPY[p], unitPZ ? unitPZ[p] : 0, a)
            cam.toView(unitPX[p + 1], unitPY[p + 1], unitPZ ? unitPZ[p + 1] : 0, b)
          }
          return clipSegment(cam, a, b)
        }
      : null
    boxEdges()
    projScene = scene
    projCamera = key
    projK = Number.NaN
    grid = null
  }

  /** Boxes of the edges the hit-test grid cannot index by their two nodes: routed edges
   *  (a path can bow far outside the chord) and straight ones cut by the camera. */
  const boxEdges = () => {
    const pn = scene.pathX?.length ?? 0
    if (pn === 0 && !clip) {
      edgeBox = undefined
      return
    }
    if (!edgeBox || edgeBox.length < scene.edgeCount * 4) edgeBox = new Float64Array(scene.edgeCount * 4)
    for (let e = 0; e < scene.edgeCount; e++) boxEdge(edgeBox, e)
  }

  const boxEdge = (out: Float64Array, e: number) => {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity
    const grow = (x: number, y: number) => {
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
    const growBy = (seg: [number, number, number, number] | null) => {
      if (!seg) return
      grow(seg[0], seg[1])
      grow(seg[2], seg[3])
    }
    if (isRouted(scene, e)) {
      const s1 = scene.edgePathEnd![e]
      for (let p = scene.edgePathStart![e]; p < s1; p++) {
        grow(projPX[p], projPY[p])
        if (clip && p + 1 < s1 && Number.isNaN(projPX[p] + projPX[p + 1])) growBy(clip(e, p))
      }
    } else if (clip && Number.isNaN(projX[scene.edgeFrom[e]] + projX[scene.edgeTo[e]])) {
      growBy(clip(e, -1))
    }
    // A straight edge in full view, or nothing to see: NaN, "use the two nodes".
    out[e * 4] = x0 === Infinity && !isRouted(scene, e) ? Number.NaN : x0
    out[e * 4 + 1] = y0
    out[e * 4 + 2] = x1
    out[e * 4 + 3] = y1
  }

  /** Absolute pixels at the view's scale and rotation (CPU side: 2D, picking, labels);
   *  container pixels when it has a camera. */
  const projectAbs = (view: Viewport) => {
    projectUnits()
    const n = scene.nodeCount
    const pn = scene.pathX?.length ?? 0
    if (projX.length < n) {
      projX = new Float64Array(n)
      projY = new Float64Array(n)
      projScene = null
    }
    if (projPX.length < pn) {
      projPX = new Float64Array(pn)
      projPY = new Float64Array(pn)
      projScene = null
    }
    const cam = cameraFor(view)
    if (cam) {
      projectCamera(view, cam)
      return
    }
    const rot = view.rotation ?? 0
    if (projScene === scene && projK === view.k && projRot === rot) return
    const k = view.k
    const cos = Math.cos(rot) * k
    const sin = Math.sin(rot) * k
    for (let i = 0; i < n; i++) {
      const ux = unitX[i]
      const uy = unitY[i]
      projX[i] = cos * ux - sin * uy
      projY[i] = sin * ux + cos * uy
    }
    for (let i = 0; i < pn; i++) {
      const ux = unitPX[i]
      const uy = unitPY[i]
      projPX[i] = cos * ux - sin * uy
      projPY[i] = sin * ux + cos * uy
    }
    clip = null
    boxEdges()
    projScene = scene
    projK = view.k
    projRot = rot
    projCamera = ''
    grid = null
  }

  /** Absolute pixel of the container's top-left corner. */
  const offsetOf = (view: Viewport): [number, number] => {
    projectUnits()
    if (cameraFor(view)) return [0, 0]
    const [ax, ay] = anchorOf(view)
    const rot = view.rotation ?? 0
    const cos = Math.cos(rot) * view.k
    const sin = Math.sin(rot) * view.k
    return [cos * view.centerX - sin * view.centerY - ax, sin * view.centerX + cos * view.centerY - ay]
  }

  const scaleOf = (view: Viewport): number => {
    const s = opts.scale
    return typeof s === 'function' ? s(view) : (s ?? 1)
  }

  /** `floor(log2(k))`: the zoom whose levels of detail and simplification apply. */
  const levelZoomOf = (k: number) => Math.floor(Math.log2(k) + 1e-9)

  /** Unit x offsets of the world copies in view (Mercator only, `worldCopies` on). */
  const copiesOf = (view: Viewport): number[] => {
    if (!opts.worldCopies || adapter.projection.kind !== 'mercator') return [0]
    const reach = groundReach(view)
    const first = Math.floor((view.centerX - reach) / MERCATOR_WORLD)
    const last = Math.floor((view.centerX + reach) / MERCATOR_WORLD)
    const out: number[] = []
    // At most 9 copies: past that the whole world is a few pixels wide anyway.
    const mid = Math.floor(view.centerX / MERCATOR_WORLD)
    for (let n = Math.max(first, mid - 4); n <= Math.min(last, mid + 4); n++) out.push(n * MERCATOR_WORLD)
    return out.length > 0 ? out : [0]
  }

  /** A unit x offset as an absolute-pixel offset at this view. */
  const absShift = (view: Viewport, dx: number): [number, number] => {
    const rot = view.rotation ?? 0
    return [Math.cos(rot) * view.k * dx, Math.sin(rot) * view.k * dx]
  }

  /** The view in which the main world is drawn where `view` has the copy `dx` units off. */
  const copyView = (view: Viewport, dx: number): Viewport => (dx === 0 ? view : { ...view, centerX: view.centerX - dx })

  /** Unit x offsets of the world copies that can be under container pixel `(cx, cy)`. */
  const copiesAt = (view: Viewport, cx: number, cy: number): number[] => {
    if (!opts.worldCopies || adapter.projection.kind !== 'mercator') return [0]
    const [offX, offY] = offsetOf(view)
    // Through a camera, a lifted element is not over its own ground: try them all.
    if (cameraFor(view)) return copiesOf(view)
    const rot = view.rotation ?? 0
    const ux = (Math.cos(rot) * (cx + offX) + Math.sin(rot) * (cy + offY)) / view.k
    return [Math.floor(ux / MERCATOR_WORLD) * MERCATOR_WORLD]
  }

  const lodOptions = (): LodOptions | null => {
    if (opts.lod === false) return null
    return opts.lod === true || opts.lod === undefined ? {} : opts.lod
  }

  // ── Level of detail (WebGL) ────────────────────────────────────────────────
  let lod: LodProvider | null = null
  let lodSceneId = 0
  let lodStyles: { node: Uint8Array; edge: Uint8Array } | null = null
  /** With elevations, levels are binned over the scene listed from the top down: the first
   *  element of a cell is kept, and that must be the one that shows. */
  let lodOrder: { nodes: Uint32Array; edges: Uint32Array } | null = null
  /** Keys of the levels asked for (see {@link levelKey}). */
  const lodPending = new Set<string>()
  /** Zoom levels between a unit on the ground and a unit of height in the levels held. */
  let lodHeightShift: number | null = null
  let lastLevel: number | null = null
  /** Moved or added since the levels were binned, so drawn on top of them. */
  const movedNodes = new Set<number>()
  const movedEdges = new Set<number>()
  /** Everything drawn on top: the above, and what was restyled. */
  let overNodes = new Set<number>()
  let overEdges = new Set<number>()
  /** Runs when it is time to bin the levels again after updates. */
  let lodTimer: ReturnType<typeof setTimeout> | undefined
  let lodStarted = -Infinity

  /** Levels for a view that shows heights are kept apart from those binned on the ground. */
  const levelKey = (zoom: number, heightZoom?: number) => `${zoom}/${heightZoom ?? ''}`

  const startLod = () => {
    forgetMoves()
    if (!gl) return
    const lo = lodOptions()
    if (!lo) return
    lodStarted = now()
    if (!lod) lod = createLodProvider(onLodLevel, lo.worker)
    lodSceneId++
    lodPending.clear()
    gl.dropLevels()
    gl.setOverlay(EMPTY_SUBSET)
    lodStyles = {
      node: scene.nodeStyle.slice(0, scene.nodeCount),
      edge: scene.edgeStyle.slice(0, scene.edgeCount),
    }
    const geometry: LodGeometry = {
      nodeCount: scene.nodeCount,
      unitX,
      unitY,
      nodeStyle: lodStyles.node,
      edgeCount: scene.edgeCount,
      edgeFrom: scene.edgeFrom,
      edgeTo: scene.edgeTo,
      edgeStyle: lodStyles.edge,
      edgePathStart: scene.pathX ? scene.edgePathStart : undefined,
      edgePathEnd: scene.pathX ? scene.edgePathEnd : undefined,
      unitPX: scene.pathX ? unitPX : undefined,
      unitPY: scene.pathX ? unitPY : undefined,
      unitZ: unitZ ?? undefined,
      unitPZ: unitPZ ?? undefined,
      bounds: unitBounds,
    }
    lodOrder = null
    if (stacking.nodeOrder || stacking.edgeOrder) {
      const topDown = (order: Uint32Array | null, n: number) =>
        order ? order.slice().reverse() : Uint32Array.from({ length: n }, (_, i) => n - 1 - i)
      const nodes = topDown(stacking.nodeOrder, scene.nodeCount)
      const edges = topDown(stacking.edgeOrder, scene.edgeCount)
      const rank = new Uint32Array(nodes.length)
      for (let k = 0; k < nodes.length; k++) rank[nodes[k]] = k
      const { edgePathStart, edgePathEnd } = geometry
      const n = nodes.length
      const m = edges.length
      geometry.unitX = gather(new Float64Array(n), unitX, nodes)
      geometry.unitY = gather(new Float64Array(n), unitY, nodes)
      geometry.unitZ = unitZ ? gather(new Float64Array(n), unitZ, nodes) : undefined
      geometry.nodeStyle = gather(new Uint8Array(n), scene.nodeStyle, nodes)
      geometry.edgeFrom = gather(new Uint32Array(m), rank, gather(new Uint32Array(m), scene.edgeFrom, edges))
      geometry.edgeTo = gather(new Uint32Array(m), rank, gather(new Uint32Array(m), scene.edgeTo, edges))
      geometry.edgeStyle = gather(new Uint8Array(m), scene.edgeStyle, edges)
      geometry.edgePathStart = edgePathStart && gather(new Uint32Array(m), edgePathStart, edges)
      geometry.edgePathEnd = edgePathEnd && gather(new Uint32Array(m), edgePathEnd, edges)
      lodOrder = { nodes, edges }
    }
    lod.setGeometry(lodSceneId, geometry)
  }

  const forgetMoves = () => {
    clearTimeout(lodTimer)
    lodTimer = undefined
    for (const set of [movedNodes, movedEdges, overNodes, overEdges]) set.clear()
  }

  const startLodLater = () => {
    clearTimeout(lodTimer)
    lodTimer = setTimeout(() => {
      lodTimer = undefined
      // With an upload due, the paint that does it sees to the levels.
      if (glGeometryStale) return
      startLod()
      scheduleRedraw()
    }, LOD_QUIET)
  }

  /** Draw the full scene until the updates stop: they change more than is worth binning. */
  const pauseLod = () => {
    forgetMoves()
    lodSceneId++ // levels on their way are of no use
    lodStyles = null
    lodPending.clear()
    gl?.dropLevels()
    gl?.setOverlay(EMPTY_SUBSET)
    startLodLater()
  }

  /** `nodes` and `edges` were updated on the GPU: keep the levels drawing them right. */
  const updateLod = (nodes: Set<number>, edges: Set<number>) => {
    const lo = lodOptions()
    if (!gl || !lo) return
    if (!lodStyles) {
      // Paused, unless the scene has only now become large enough for levels.
      if (lodTimer === undefined && gl.fullSize > (lo.minInstances ?? 50_000)) startLod()
      return
    }
    const before = overNodes.size + overEdges.size
    for (const i of nodes) {
      movedNodes.add(i)
      overNodes.add(i)
    }
    for (const e of edges) {
      movedEdges.add(e)
      overEdges.add(e)
    }
    const size = overNodes.size + overEdges.size
    if (size > overlayLimit()) {
      if (now() - lodStarted > LOD_INTERVAL) startLod()
      else pauseLod()
      return
    }
    if (size > before) uploadOverlay()
    startLodLater()
  }

  const stopLod = () => {
    forgetMoves()
    lod?.dispose()
    lod = null
    lodStyles = null
    lodPending.clear()
    gl?.dropLevels()
    gl?.setOverlay(EMPTY_SUBSET)
  }

  function onLodLevel(sceneId: number, level: LodLevel) {
    if (!gl || sceneId !== lodSceneId) return
    // Not awaited any more: binned for another elevation scale.
    if (!lodPending.delete(levelKey(level.zoom, level.heightZoom))) return
    addLevel(gl, level)
    scheduleRedraw()
  }

  const addLevel = (gl: GlRenderer, level: LodLevel) => {
    const key = levelKey(level.zoom, level.heightZoom)
    if (lodOrder) {
      const { nodes, edges } = lodOrder
      level = {
        zoom: level.zoom,
        nodes: level.nodes.map((k) => nodes[k]).reverse(),
        segEdge: level.segEdge.map((k) => edges[k]).reverse(),
        segP0: level.segP0.slice().reverse(),
        segP1: level.segP1.slice().reverse(),
      }
    }
    // A level that barely shrinks the scene is not worth a second copy on the GPU.
    const size = level.nodes.length + level.segEdge.length
    gl.setLevel(key, size < gl.fullSize * LEVEL_WORTH ? level : null)
  }

  let cancelFullUpload: (() => void) | null = null
  /** After a first frame drawn from a level of detail: upload the full scene, so that the
   *  next zoom can draw it while its own level is computed. */
  const scheduleFullUpload = () => {
    cancelFullUpload?.()
    cancelFullUpload = whenIdle(() => {
      cancelFullUpload = null
      // A new scene is about to be painted: its positions may already be in our arrays.
      // After an update the paint asks for this again.
      if (gl && !glGeometryStale && glNodes.size + glEdges.size === 0) gl.uploadFull()
    })
  }

  /** Elements restyled since the levels were binned are drawn on top, so a selection
   *  can never be binned away. */
  const refreshOverlay = () => {
    if (!gl || !lodStyles) return
    overNodes = new Set(movedNodes)
    for (let i = 0; i < scene.nodeCount; i++) if (scene.nodeStyle[i] !== lodStyles.node[i]) overNodes.add(i)
    overEdges = new Set(movedEdges)
    for (let e = 0; e < scene.edgeCount; e++) if (scene.edgeStyle[e] !== lodStyles.edge[e]) overEdges.add(e)
    // A wholesale restyle: re-bin rather than drawing most of the scene twice.
    if (overNodes.size + overEdges.size > overlayLimit()) startLod()
    else uploadOverlay()
  }

  const overlayLimit = () => (scene.nodeCount + scene.edgeCount) * 0.05

  /** The members of `set`, lowest first. */
  const inOrder = (set: Set<number>, order: Uint32Array | null): Uint32Array =>
    order && set.size > 0 ? order.filter((i) => set.has(i)) : Uint32Array.from(set).sort()

  const uploadOverlay = () => {
    const edges = inOrder(overEdges, stacking.edgeOrder)
    const segEdge: number[] = []
    const segP0: number[] = []
    const segP1: number[] = []
    for (const e of edges) {
      if (isRouted(scene, e)) {
        for (let p = scene.edgePathStart![e]; p < scene.edgePathEnd![e] - 1; p++) {
          segEdge.push(e)
          segP0.push(p)
          segP1.push(p + 1)
        }
      } else {
        segEdge.push(e)
        segP0.push(-1)
        segP1.push(-1)
      }
    }
    gl?.setOverlay({
      nodes: inOrder(overNodes, stacking.nodeOrder),
      segEdge: Uint32Array.from(segEdge),
      segP0: Int32Array.from(segP0),
      segP1: Int32Array.from(segP1),
    })
  }

  // ── Hover, labels ──────────────────────────────────────────────────────────
  let hoverNode = -1
  let hoverEdge = -1

  const colors = (): Required<OverlayColors> => {
    const c = typeof opts.overlayColors === 'function' ? opts.overlayColors() : (opts.overlayColors ?? {})
    return { text: c.text ?? '#111', halo: c.halo ?? 'rgba(255,255,255,0.92)', accent: c.accent ?? '#2563eb' }
  }

  const nodeRadius = (i: number, scale: number) => Math.max(1, baseRadius(scene, styles, i) * scale)
  /** Unit x offset of the world copy the hovered element was picked on. */
  let hoverCopy = 0

  /** Width of a label; `bold` as it is drawn from priority 2. Cached per string. */
  const measureLabel = (c: CanvasRenderingContext2D, text: string, bold: boolean): number => {
    const key = bold ? `b\u0000${text}` : text
    let w = labelWidths.get(key)
    if (w === undefined) {
      const f = labelFontOf(bold)
      if (measuredFont !== f) {
        c.font = f
        measuredFont = f
      }
      if (labelWidths.size > 20_000) labelWidths.clear()
      w = c.measureText(text).width
      labelWidths.set(key, w)
    }
    return w
  }
  let measuredFont = ''
  const labelFontOf = (bold: boolean) => `${bold ? 700 : 500} ${opts.labelFont ?? DEFAULT_FONT}`

  const nodeLabelCandidates = (
    c: CanvasRenderingContext2D,
    view: Viewport,
    scale: number,
    label: (index: number) => string | null,
  ): LabelCandidate[] => {
    const maxCand = opts.maxLabelCandidates ?? 3000
    const prio = opts.labelPriority
    let cand: number[] = []
    const important: number[] = []
    // Candidates with their positions: a node near a world-copy seam can be in view twice.
    let candAt: number[] = []
    const importantAt: number[] = []
    for (const dx of copiesOf(view)) {
      const v = copyView(view, dx)
      projectAbs(v)
      const [ox, oy] = offsetOf(v)
      for (let i = 0; i < scene.nodeCount; i++) {
        const x = projX[i] - ox
        const y = projY[i] - oy
        if (!(x >= 0 && y >= 0 && x <= view.width && y <= view.height)) continue
        if (scene.nodeStyle[i] === HIDDEN) continue
        if (cand.length <= maxCand) {
          cand.push(i)
          candAt.push(x, y)
        }
        if (prio && important.length < maxCand && prio(i) >= 2) {
          important.push(i)
          importantAt.push(x, y)
        }
      }
    }
    if (cand.length > maxCand) {
      cand = important
      candAt = importantAt
    }
    const sparse = cand.length <= (opts.maxLabels ?? 220)
    const list: LabelCandidate[] = []
    for (let ci = 0; ci < cand.length; ci++) {
      const i = cand[ci]
      const p = prio ? prio(i) : 1
      if (p <= 0 && !sparse) continue
      const text = label(i)
      if (!text) continue
      list.push({
        id: i,
        x: candAt[ci * 2],
        baseline: candAt[ci * 2 + 1] - nodeRadius(i, scale) - 5,
        width: measureLabel(c, text, p >= 2),
        priority: p,
      })
    }
    // Ties in priority go to the first: the label of the node on top.
    const nodeZ = stacking.nodeZ
    if (nodeZ) list.sort((a, b) => nodeZ[b.id] - nodeZ[a.id])
    return list
  }

  /** Visible segments of edge `e` in container pixels, four numbers each. */
  const edgeSegments = (e: number, offX: number, offY: number): number[] => {
    if (!isRouted(scene, e)) {
      const seg = straightEdge(e, offX, offY)
      return Number.isNaN(seg[0] + seg[2]) ? [] : seg
    }
    const out: number[] = []
    const last = scene.edgePathEnd![e] - 1
    let from = scene.edgePathStart![e]
    for (let p = from + 1; p <= last; p++) {
      const ax = projPX[from] - offX
      const ay = projPY[from] - offY
      const bx = projPX[p] - offX
      const by = projPY[p] - offY
      if (clip && Number.isNaN(ax + bx)) {
        const cut = clip(e, p - 1)
        if (cut) out.push(...cut)
      } else if (p < last && Math.abs(bx - ax) + Math.abs(by - ay) < 1) {
        // Closer than a pixel to the last point kept.
        continue
      } else out.push(ax, ay, bx, by)
      from = p
    }
    return out
  }

  /** As for nodes, with `nodeCount + e` as the id of edge `e`. */
  const edgeLabelCandidates = (
    c: CanvasRenderingContext2D,
    view: Viewport,
    scale: number,
    label: (index: number) => string | null,
  ): LabelCandidate[] => {
    const maxCand = opts.maxLabelCandidates ?? 3000
    const prio = opts.edgeLabelPriority
    // Edges long enough in view, with the world copy they were found on.
    let cand: number[] = []
    let candCopy: number[] = []
    const important: number[] = []
    const importantCopy: number[] = []
    for (const dx of copiesOf(view)) {
      const v = copyView(view, dx)
      projectAbs(v)
      const [ox, oy] = offsetOf(v)
      for (let e = 0; e < scene.edgeCount; e++) {
        if (scene.edgeStyle[e] === HIDDEN) continue
        // The box of the edge, from its two nodes unless `boxEdges` made one.
        let x0: number, y0: number, x1: number, y1: number
        if (edgeBox && !Number.isNaN(edgeBox[e * 4])) {
          x0 = edgeBox[e * 4]
          y0 = edgeBox[e * 4 + 1]
          x1 = edgeBox[e * 4 + 2]
          y1 = edgeBox[e * 4 + 3]
        } else {
          const a = scene.edgeFrom[e]
          const b = scene.edgeTo[e]
          x0 = Math.min(projX[a], projX[b])
          y0 = Math.min(projY[a], projY[b])
          x1 = Math.max(projX[a], projX[b])
          y1 = Math.max(projY[a], projY[b])
        }
        if (!(x1 - x0 + y1 - y0 >= MIN_LABELLED_EDGE)) continue
        if (!(x1 >= ox && y1 >= oy && x0 <= ox + view.width && y0 <= oy + view.height)) continue
        if (cand.length <= maxCand) {
          cand.push(e)
          candCopy.push(dx)
        }
        if (prio && important.length < maxCand && prio(e) >= 2) {
          important.push(e)
          importantCopy.push(dx)
        }
      }
    }
    if (cand.length > maxCand) {
      cand = important
      candCopy = importantCopy
    }
    const sparse = cand.length <= (opts.maxLabels ?? 220)
    const list: LabelCandidate[] = []
    let copy = Number.NaN
    let offX = 0
    let offY = 0
    for (let ci = 0; ci < cand.length; ci++) {
      const e = cand[ci]
      const p = prio ? prio(e) : 1
      if (p <= 0 && !sparse) continue
      const text = label(e)
      if (!text) continue
      if (candCopy[ci] !== copy) {
        copy = candCopy[ci]
        const v = copyView(view, copy)
        projectAbs(v)
        ;[offX, offY] = offsetOf(v)
      }
      const width = measureLabel(c, text, p >= 2)
      // Clear of the discs at both ends.
      const trimFrom = nodeRadius(scene.edgeFrom[e], scale) + 4
      const trimTo = nodeRadius(scene.edgeTo[e], scale) + 4
      const at = anchorOnLine(edgeSegments(e, offX, offY), view, width, trimFrom, trimTo)
      if (!at) continue
      const above = Math.max(0.5, baseWidth(scene, styles, e) * scale) / 2 + 4
      list.push({
        id: scene.nodeCount + e,
        x: at.x + Math.sin(at.angle) * above,
        baseline: at.y - Math.cos(at.angle) * above,
        width,
        priority: p,
        angle: at.angle,
      })
    }
    const edgeZ = stacking.edgeZ
    if (edgeZ) list.sort((a, b) => edgeZ[b.id - scene.nodeCount] - edgeZ[a.id - scene.nodeCount])
    return list
  }

  const drawLabels = (c: CanvasRenderingContext2D, view: Viewport, scale: number, dpr: number) => {
    if (opts.labels === false) return
    const { nodeLabel, edgeLabel } = opts
    measuredFont = ''
    const list = nodeLabel ? nodeLabelCandidates(c, view, scale, nodeLabel) : []
    // After the nodes: they win ties in priority.
    if (edgeLabel) for (const l of edgeLabelCandidates(c, view, scale, edgeLabel)) list.push(l)
    if (list.length === 0) return
    const placed = placeLabels(list, {
      width: view.width,
      height: view.height,
      lineHeight: LABEL_HEIGHT,
      maxLabels: opts.maxLabels ?? 220,
      scratch: labelScratch,
    })
    const palette = colors()
    c.textAlign = 'center'
    c.textBaseline = 'alphabetic'
    c.lineJoin = 'round'
    c.lineWidth = 3
    c.strokeStyle = palette.halo
    c.fillStyle = palette.text
    let current = ''
    for (const l of placed) {
      const f = labelFontOf(l.priority >= 2)
      if (f !== current) {
        c.font = f
        current = f
      }
      const text = l.id < scene.nodeCount ? nodeLabel!(l.id)! : edgeLabel!(l.id - scene.nodeCount)!
      if (l.angle) {
        const cos = Math.cos(l.angle) * dpr
        const sin = Math.sin(l.angle) * dpr
        c.setTransform(cos, sin, -sin, cos, l.x * dpr, l.baseline * dpr)
        c.strokeText(text, 0, 0)
        c.fillText(text, 0, 0)
        c.setTransform(dpr, 0, 0, dpr, 0, 0)
      } else {
        c.strokeText(text, l.x, l.baseline)
        c.fillText(text, l.x, l.baseline)
      }
    }
  }

  /** Ends of straight edge `e` less an offset, cut by the camera; NaN when out of sight. */
  const straightEdge = (e: number, offX: number, offY: number): [number, number, number, number] => {
    const a = scene.edgeFrom[e]
    const b = scene.edgeTo[e]
    const cut = clip && Number.isNaN(projX[a] + projX[b]) ? clip(e, -1) : null
    return cut ?? [projX[a] - offX, projY[a] - offY, projX[b] - offX, projY[b] - offY]
  }

  const drawHover = (c: CanvasRenderingContext2D, baseView: Viewport, scale: number) => {
    if (hoverNode < 0 && hoverEdge < 0) return
    const view = copyView(baseView, hoverCopy)
    projectAbs(view)
    const [offX, offY] = offsetOf(view)
    const palette = colors()
    c.lineCap = 'round'
    c.lineJoin = 'round'
    if (hoverEdge >= 0 && hoverEdge < scene.edgeCount) {
      const e = hoverEdge
      const width = Math.max(0.5, baseWidth(scene, styles, e) * scale)
      c.beginPath()
      if (isRouted(scene, e)) {
        tracePath(c, scene, e, projPX, projPY, offX, offY, null, clip)
      } else {
        const [ax, ay, bx, by] = straightEdge(e, offX, offY)
        c.moveTo(ax, ay)
        c.lineTo(bx, by)
      }
      c.strokeStyle = palette.accent
      c.globalAlpha = 0.25
      c.lineWidth = width + 8
      c.stroke()
      c.globalAlpha = 1
      c.lineWidth = width + 1.5
      c.stroke()
    }
    if (hoverNode >= 0 && hoverNode < scene.nodeCount) {
      const x = projX[hoverNode] - offX
      const y = projY[hoverNode] - offY
      const r = nodeRadius(hoverNode, scale) + 3.5
      c.beginPath()
      c.arc(x, y, r, 0, Math.PI * 2)
      c.strokeStyle = palette.accent
      c.globalAlpha = 0.25
      c.lineWidth = 7
      c.stroke()
      c.globalAlpha = 1
      c.lineWidth = 2
      c.stroke()
    }
  }

  /** Repaint the overlay alone — all a hover change needs. */
  const drawOverlay = (view: Viewport) => {
    if (!octx) return
    const dpr = elements.overlay.width / Math.max(1, view.width)
    octx.setTransform(dpr, 0, 0, dpr, 0, 0)
    octx.clearRect(0, 0, view.width, view.height)
    const wantLabels = (!!opts.nodeLabel || !!opts.edgeLabel) && opts.labels !== false
    if (!wantLabels && hoverNode < 0 && hoverEdge < 0) return
    const scale = scaleOf(view)
    if (opts.hoverHighlight !== false) drawHover(octx, view, scale)
    drawLabels(octx, view, scale, dpr)
  }

  // ── Paint ──────────────────────────────────────────────────────────────────
  let frame = 0
  /** The upload due is for an `updateScene`, and more may follow. */
  let updating = false
  let frameMs = 0
  let lastDrawn = 0

  const fallBackTo2d = () => {
    stopLod()
    glNodes.clear()
    glEdges.clear()
    gl?.dispose()
    gl = null
    const next = makeCanvas('base')
    elements.base.replaceWith(next)
    elements.base = next
    ctx = next.getContext('2d')
  }

  const pathKeepFor = (zoom: number): Uint8Array | null => {
    if (opts.simplify === false || !scene.pathX || !scene.edgePathStart || !scene.edgePathEnd) return null
    const key = `${zoom}`
    if (pathKeep && pathKeepKey === key) return pathKeep
    const n = scene.pathX.length
    if (!pathKeep || pathKeep.length < n) pathKeep = new Uint8Array(n)
    pathKeep.fill(1, 0, n)
    if (!simplifier || simplifierScene !== scene) {
      dropSimplifier()
      const k = kernels()
      simplifier = k.createSimplifier(unitPX, unitPY, scene.edgePathStart, scene.edgePathEnd, scene.edgeCount)
      simplifierScene = scene
    }
    simplifier.simplify(0.5 / Math.pow(2, zoom), pathKeep)
    pathKeepKey = key
    return pathKeep
  }

  const paint = () => {
    if (frame) {
      caf(frame)
      frame = 0
    }
    if (destroyed) return
    const t0 = now()
    if (gl?.lost) fallBackTo2d()
    const view = adapter.getViewport()
    const dpr = view.dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)
    for (const c of [elements.base, elements.overlay]) {
      const w = Math.max(1, Math.round(view.width * dpr))
      const h = Math.max(1, Math.round(view.height * dpr))
      if (c.width !== w || c.height !== h) {
        c.width = w
        c.height = h
        c.style.width = `${view.width}px`
        c.style.height = `${view.height}px`
      }
    }
    adapter.beforePaint?.(elements)
    drawOverlay(view)

    if (gl) {
      projectUnits()
      const units = { x: unitX, y: unitY, z: unitZ, px: unitPX, py: unitPY, pz: unitPZ }
      if (!glGeometryStale && glNodes.size + glEdges.size > 0) {
        if (!attributesChanged && gl.update(units, styles, glNodes, glEdges)) updateLod(glNodes, glEdges)
        else glGeometryStale = updating = true
      }
      glNodes.clear()
      glEdges.clear()
      if (glGeometryStale) {
        gl.setGeometry(scene, units, stacking)
        glGeometryStale = false
        glStylesStale = true
        lodStyles = null
        const lo = lodOptions()
        if (!lo || gl.fullSize <= (lo.minInstances ?? 50_000)) stopLod()
        else if (updating) pauseLod()
        else startLod()
        updating = false
      }
      if (glStylesStale) {
        gl.setStyles(scene, styles)
        attributesChanged = false
        glStylesStale = false
        // A filter change re-bins: a hidden element must not stand in for visible ones.
        if (lodStyles && lodRebin) startLod()
        else if (lodStyles) refreshOverlay()
        lodRebin = false
      }
      if (glIconsStale) {
        gl.setIcons(styles, iconTiles)
        glIconsStale = false
      }
      let level: string | null = null
      lastLevel = null
      const lo = lodOptions()
      const camera = cameraFor(view)
      if (lod && lodStyles && lo) {
        const zScale = zScaleOf()
        // A camera magnifies what is close to it: the level must hold there too.
        const k = camera ? view.k * magnification(view, Math.max(unitZLow * zScale, unitZHigh * zScale)) : view.k
        const z = levelZoomOf(k)
        // Heights that show (a pixel or more) pull the elements of a spot on the ground apart:
        // bin them by height too. By powers of two, so that a change of scale rarely re-bins.
        const lifted = camera !== null && (unitZHigh - unitZLow) * Math.abs(zScale) * k >= 1
        let heightZoom: number | undefined
        if (lifted) {
          const shift = Math.ceil(Math.log2(Math.abs(zScale)))
          if (lodHeightShift !== null && lodHeightShift !== shift) {
            gl.dropLevels()
            lodPending.clear()
          }
          lodHeightShift = shift
          heightZoom = z + shift
        }
        const key = levelKey(z, heightZoom)
        const height = lifted ? Math.max(-unitZLow, unitZHigh) : 0
        if (
          !gl.hasLevel(key) &&
          !lodPending.has(key) &&
          z <= (lo.maxZoom ?? 15) &&
          lodFits(unitBounds, z, undefined, height, heightZoom)
        ) {
          // With no full scene on the GPU yet, the level comes first: the WebAssembly kernels
          // compute it in about the time it takes to upload the scene (TypeScript is slower).
          const first = !gl.hasFull && kernels().name === 'wasm' ? lod.compute(z, heightZoom) : null
          if (first) addLevel(gl, first)
          else {
            lodPending.add(key)
            lod.request(lodSceneId, z, heightZoom)
          }
        }
        if (gl.hasLevel(key)) {
          level = key
          lastLevel = z
        }
      }
      const [anchorX, anchorY] = anchorOf(view)
      gl.draw(
        {
          centerX: view.centerX,
          centerY: view.centerY,
          k: view.k,
          rotation: view.rotation ?? 0,
          width: view.width,
          height: view.height,
          dpr,
          scale: scaleOf(view),
          anchorX,
          anchorY,
          camera: camera && view.camera!,
          zScale: zScaleOf(),
        },
        level,
        copiesOf(view),
      )
      lastDrawn = gl.lastDrawn
      if (!gl.hasFull) scheduleFullUpload()
    } else if (ctx) {
      projectUnits()
      const camera = cameraFor(view)
      const copies = copiesOf(view)
      lastLevel = null
      lastDrawn = 0
      // Flat, a world copy is a shift of the same positions; through a camera each has its own.
      for (const [pass, dx] of (camera ? copies : [0]).entries()) {
        const v = copyView(view, dx)
        projectAbs(v)
        const [offX, offY] = offsetOf(v)
        lastDrawn += drawCanvas2d({
          ctx,
          scene,
          styles,
          projX,
          projY,
          projPX,
          projPY,
          edgeBox,
          // Simplification only knows the ground plan of a path.
          pathKeep: camera && unitPZ ? null : pathKeepFor(levelZoomOf(view.k)),
          offX,
          offY,
          width: view.width,
          height: view.height,
          dpr,
          scale: scaleOf(view),
          copies: camera ? undefined : copies.map((d) => absShift(view, d)),
          nodeOrder: stacking.nodeOrder,
          edgeOrder: stacking.edgeOrder,
          clip,
          keep: pass > 0,
          icons: iconTiles,
          scratch: canvasScratch,
        })
      }
    }
    frameMs = now() - t0
  }

  /** Repaint on the next frame instead of now: a scene change and a restyle in the same
   *  tick land in one paint. View changes still repaint synchronously. */
  const scheduleRedraw = () => {
    if (frame || destroyed) return
    frame = raf(() => {
      frame = 0
      paint()
    })
  }

  // ── Picking ────────────────────────────────────────────────────────────────
  const gridFor = (view: Viewport, x: number, y: number, r: number): SceneGrid => {
    projectAbs(view)
    if (grid && grid.covers(x, y, r)) return grid
    if (!gridBuilder || gridBuilderScene !== scene) {
      gridBuilder?.dispose()
      const k = kernels()
      gridBuilder = k.createGridBuilder({
        nodeCount: scene.nodeCount,
        edgeCount: scene.edgeCount,
        edgeFrom: scene.edgeFrom,
        edgeTo: scene.edgeTo,
      })
      gridBuilderScene = scene
    }
    const [offX, offY] = offsetOf(view)
    // The viewport plus half a screen each side: a drag stays inside it for a while. A
    // point outside it (a world copy) gets a window of the same size around itself.
    const mx = view.width / 2
    const my = view.height / 2
    let win = { x0: offX - mx, y0: offY - my, x1: offX + view.width + mx, y1: offY + view.height + my }
    if (x - r < win.x0 || x + r > win.x1 || y - r < win.y0 || y + r > win.y1) {
      win = { x0: x - view.width, y0: y - view.height, x1: x + view.width, y1: y + view.height }
    }
    grid = new SceneGrid(gridBuilder.build({ projX, projY, edgeBox }, win, 32))
    looseNodes.clear()
    looseEdges.clear()
    return grid
  }

  /** Unit x offset of the world copy the last pick looked at. */
  let pickCopy = 0
  let maxOwnRadiusCache: { arr: Float32Array; value: number } | null = null
  const maxOwnRadius = (): number => {
    const arr = scene.nodeRadius!
    if (maxOwnRadiusCache && maxOwnRadiusCache.arr === arr) return maxOwnRadiusCache.value
    let m = 0
    for (let i = 0; i < scene.nodeCount; i++) if (arr[i] > m) m = arr[i]
    maxOwnRadiusCache = { arr, value: m }
    return m
  }

  /** Visible nodes whose (copy-shifted) container position passes `inside`. */
  const queryNodes = (inside: (x: number, y: number) => boolean): Uint32Array => {
    const view = adapter.getViewport()
    const hits = new Set<number>()
    projectUnits()
    for (const dx of copiesOf(view)) {
      const v = copyView(view, dx)
      projectAbs(v)
      const [offX, offY] = offsetOf(v)
      for (let i = 0; i < scene.nodeCount; i++) {
        if (scene.nodeStyle[i] === HIDDEN) continue
        if (inside(projX[i] - offX, projY[i] - offY)) hits.add(i)
      }
    }
    return Uint32Array.from([...hits].sort((a, b) => a - b))
  }

  /** Run `find` on each world copy under container pixel `(cx, cy)` until one has a hit;
   *  `x`, `y` are the pixel in the coordinates of `projX` / `projY`. */
  const pickOn = (cx: number, cy: number, find: (view: Viewport, x: number, y: number) => number): number => {
    const view = adapter.getViewport()
    projectUnits()
    for (const dx of copiesAt(view, cx, cy)) {
      const v = copyView(view, dx)
      const [offX, offY] = offsetOf(v)
      pickCopy = dx
      const hit = find(v, cx + offX, cy + offY)
      if (hit >= 0) return hit
    }
    return -1
  }

  /**
   * Keeps the best hit: the closest one. With elevations, what is drawn under the pointer
   * beats what is merely near it, and of several under it the one on top wins.
   */
  const bestHit = (zs: Float64Array | null) => {
    let best = -1
    let bestD2 = Infinity
    let bestOn = false
    return {
      add(i: number, d2: number, drawn: number) {
        const on = zs !== null && d2 <= drawn * drawn
        const wins =
          on !== bestOn || best < 0
            ? on || best < 0
            : on
              ? zs![i] > zs![best] || (zs![i] === zs![best] && i > best)
              : d2 < bestD2
        if (!wins) return
        best = i
        bestD2 = d2
        bestOn = on
      },
      get index() {
        return best
      },
    }
  }

  const nodeAt = (cx: number, cy: number): number =>
    pickOn(cx, cy, (view, x, y) => {
      const scale = scaleOf(view)
      const hitRadius = opts.hitRadius ?? 8
      let maxR = hitRadius
      const own = scene.nodeRadius ? maxOwnRadius() : 0
      maxR = Math.max(maxR, own * scale + 3)
      for (const s of styles.nodes) {
        if (s) maxR = Math.max(maxR, Math.max(s.radius, own) * Math.max(1, iconScaleOf(s)) * scale + 3)
      }
      const hit = bestHit(stacking.nodeZ)
      const visit = (i: number) => {
        if (scene.nodeStyle[i] === HIDDEN) return
        const dx = projX[i] - x
        const dy = projY[i] - y
        const drawn = baseRadius(scene, styles, i) * scale
        const r = Math.max(hitRadius, drawn + 3)
        const d2 = dx * dx + dy * dy
        if (d2 <= r * r) hit.add(i, d2, drawn)
      }
      gridFor(view, x, y, maxR).forNodesNear(x, y, maxR, visit)
      looseNodes.forEach(visit)
      return hit.index
    })

  const edgeAt = (cx: number, cy: number): number =>
    pickOn(cx, cy, (view, x, y) => {
      const scale = scaleOf(view)
      const hitRadius = opts.hitRadius ?? 8
      const hit = bestHit(stacking.edgeZ)
      const visit = (e: number) => {
        if (scene.edgeStyle[e] === HIDDEN) return
        let d2 = Infinity
        if (isRouted(scene, e)) {
          for (let p = scene.edgePathStart![e]; p < scene.edgePathEnd![e] - 1; p++) {
            const cut = clip && Number.isNaN(projPX[p] + projPX[p + 1]) ? clip(e, p) : null
            const d = cut
              ? segmentDistance2(x, y, ...cut)
              : segmentDistance2(x, y, projPX[p], projPY[p], projPX[p + 1], projPY[p + 1])
            if (d < d2) d2 = d
          }
        } else d2 = segmentDistance2(x, y, ...straightEdge(e, 0, 0))
        if (d2 < hitRadius * hitRadius) hit.add(e, d2, (baseWidth(scene, styles, e) * scale) / 2)
      }
      gridFor(view, x, y, hitRadius).forEdgesNear(x, y, hitRadius, visit)
      looseEdges.forEach(visit)
      return hit.index
    })

  const showTooltip = (text: string | null, x: number, y: number) => {
    if (!text) {
      tooltip.style.display = 'none'
      return
    }
    if (opts.tooltipHtml) tooltip.innerHTML = text
    else tooltip.textContent = text
    tooltip.style.display = 'block'
    // Keep the card inside the view: flip to the other side of the pointer near an edge.
    const view = adapter.getViewport()
    const w = tooltip.offsetWidth
    const h = tooltip.offsetHeight
    const tx = x + 14 + w > view.width ? Math.max(0, x - 14 - w) : x + 14
    const ty = y + 14 + h > view.height ? Math.max(0, y - 14 - h) : y + 14
    tooltip.style.transform = `translate(${tx}px, ${ty}px)`
  }

  const setHover = (node: number, edge: number) => {
    if (node === hoverNode && edge === hoverEdge) return
    hoverNode = node
    hoverEdge = edge
    hoverCopy = pickCopy
    opts.onHover?.(node >= 0 ? { kind: 'node', index: node } : edge >= 0 ? { kind: 'edge', index: edge } : null)
    if (opts.hoverHighlight === false) return
    const pickable = (node >= 0 && !!opts.onNodeClick) || (edge >= 0 && !!opts.onEdgeClick)
    adapter.cursorTarget.style.cursor = pickable ? 'pointer' : ''
    drawOverlay(adapter.getViewport())
  }

  let hoverFrame = 0
  let hoverAt: [number, number] = [0, 0]
  const events: AdapterEvents = {
    view: paint,
    pointerMove(x, y) {
      const wantNode = !!opts.nodeTooltip || !!opts.onNodeClick || !!opts.onHover
      const wantEdge = !!opts.edgeTooltip || !!opts.onEdgeClick || !!opts.onHover
      if (!wantNode && !wantEdge) return
      hoverAt = [x, y]
      if (hoverFrame) return
      hoverFrame = raf(() => {
        hoverFrame = 0
        if (destroyed) return
        const [px, py] = hoverAt
        const ni = wantNode ? nodeAt(px, py) : -1
        const ei = ni < 0 && wantEdge ? edgeAt(px, py) : -1
        setHover(ni, ei)
        const text = ni >= 0 ? opts.nodeTooltip?.(ni) : ei >= 0 ? opts.edgeTooltip?.(ei) : null
        showTooltip(text ?? null, px, py)
      })
    },
    pointerLeave() {
      setHover(-1, -1)
      showTooltip(null, 0, 0)
    },
    click(x, y) {
      if (opts.onNodeClick) {
        const ni = nodeAt(x, y)
        if (ni >= 0) {
          opts.onNodeClick(ni)
          return true
        }
      }
      if (opts.onEdgeClick) {
        const ei = edgeAt(x, y)
        if (ei >= 0) {
          opts.onEdgeClick(ei)
          return true
        }
      }
      return false
    },
  }

  // ── Scene changes ──────────────────────────────────────────────────────────
  /** Take `next` as the scene, and everything made from the last one as out of date. */
  const reload = (next: Scene) => {
    source = next
    scene = { ...next }
    syncView()
    maxOwnRadiusCache = null
    // Re-project even for the same object: coordinates may have been rewritten in place.
    unitScene = null
    projScene = null
    grid = null
    gridBuilderScene = null
    incidence = null
    dropSimplifier()
    pathKeepKey = ''
    glGeometryStale = true
    scheduleRedraw()
  }

  /** Bring everything made from the scene in line with `changes` alone. False, with nothing
   *  done, when that would not be right or not be worth it. */
  const patch = (changes: SceneChanges): boolean => {
    const n0 = scene.nodeCount
    const m0 = scene.edgeCount
    const p0 = scene.pathX?.length ?? 0
    const { nodeCount: n, edgeCount: m } = source
    const pn = source.pathX?.length ?? 0
    if (unitScene !== scene || n0 === 0 || n < n0 || m < m0 || pn < p0 || !sameArrays(scene, source)) return false
    if (unitPAdopted && source.pathUnitX!.length < pn) return false
    const limit = Math.max(1000, (n + m) / 4)
    if (n - n0 + m - m0 > limit) return false
    const nodes = changedSet(changes.nodes, n0, n, limit)
    const edges = changedSet(changes.edges, m0, m, limit)
    if (nodes.size + edges.size > limit) return false
    const zs = source.nodeZ
    if (zs || source.edgeZ || source.pathZ) {
      // Other heights may be another drawing order.
      if (n > n0 || edges.size > 0) return false
      if (zs) for (const i of nodes) if (finite(zs[i]) !== stacking.nodeZ![i]) return false
    }

    Object.assign(scene, source)
    if (incidence?.crowded) incidence = null
    const known = incidence
    if (nodes.size > 0) incidence ??= new Incidence(scene)
    // Made just now, it has the changed edges already.
    if (known) for (const e of edges) known.add(e)
    const listed = [...edges]
    // The new nodes' edges are new too, or listed.
    for (const i of nodes) if (i < n0) incidence!.forEach(i, (e) => edges.add(e))

    if (filter) {
      filteredNodes = growTo(filteredNodes, n)
      filteredEdges = growTo(filteredEdges, m)
      for (const i of nodes) filterNode(filter, i)
      for (const e of edges) filterEdge(filter, e)
      scene.nodeStyle = filteredNodes
      scene.edgeStyle = filteredEdges
    }
    if (maxOwnRadiusCache && scene.nodeRadius) {
      let { value } = maxOwnRadiusCache
      for (const i of nodes) value = Math.max(value, scene.nodeRadius[i])
      maxOwnRadiusCache = { arr: scene.nodeRadius, value }
    }

    // Positions in units, and in pixels when those are up to date and do not hang on a camera.
    const flat = projScene === scene && !projCamera
    if (!flat) projScene = grid = null
    const cos = Math.cos(projRot) * projK
    const sin = Math.sin(projRot) * projK
    const at = { x: 0, y: 0 }
    const place = (
      [xs, ys]: [Float64Array, Float64Array],
      [ux, uy]: [Float64Array, Float64Array],
      [px, py]: [Float64Array, Float64Array],
      i: number,
      projected = false,
    ) => {
      const proj = adapter.projection
      if (projected) {
        // Adopted from the scene.
      } else if (proj.kind === 'mercator') mercatorUnit(xs[i], ys[i], ux, uy, i)
      else {
        if (proj.kind === 'identity') {
          at.x = xs[i]
          at.y = ys[i]
        } else proj.project(xs[i], ys[i], at)
        ux[i] = at.x
        uy[i] = at.y
        const [x0, y0, x1, y1] = unitBounds
        if (at.x < x0 || at.y < y0 || at.x > x1 || at.y > y1) {
          unitBounds = [Math.min(x0, at.x), Math.min(y0, at.y), Math.max(x1, at.x), Math.max(y1, at.y)]
        }
      }
      if (!flat) return
      px[i] = cos * ux[i] - sin * uy[i]
      py[i] = sin * ux[i] + cos * uy[i]
    }
    unitX = growTo(unitX, n)
    unitY = growTo(unitY, n)
    if (flat) {
      projX = growTo(projX, n)
      projY = growTo(projY, n)
      projPX = growTo(projPX, pn)
      projPY = growTo(projPY, pn)
    }
    for (const i of nodes) {
      place([scene.nodeX, scene.nodeY], [unitX, unitY], [projX, projY], i)
      if (unitZ) {
        unitZ[i] = heightInUnits(stacking.nodeZ![i], scene.nodeY[i])
        unitZLow = Math.min(unitZLow, unitZ[i])
        unitZHigh = Math.max(unitZHigh, unitZ[i])
      }
    }
    if (scene.pathX && scene.pathY) {
      if (unitPAdopted) {
        unitPX = scene.pathUnitX!
        unitPY = scene.pathUnitY!
      } else {
        unitPX = growTo(unitPX, pn)
        unitPY = growTo(unitPY, pn)
      }
      const points = (from: number, to: number) => {
        for (let p = from; p < to; p++) {
          place([scene.pathX!, scene.pathY!], [unitPX, unitPY], [projPX, projPY], p, unitPAdopted)
        }
        // Until the next zoom simplifies them, all the points are drawn.
        pathKeep?.fill(1, from, to)
      }
      points(p0, pn)
      for (const e of listed) if (isRouted(scene, e)) points(scene.edgePathStart![e], scene.edgePathEnd![e])
      if (listed.length > 0 || pn > p0) dropSimplifier()
    }
    if (flat && edgeBox) {
      edgeBox = growTo(edgeBox, m * 4)
      for (const e of edges) boxEdge(edgeBox, e)
    }

    if (listed.length > 0 || n > n0) gridBuilderScene = null
    if (grid) {
      for (const i of nodes) looseNodes.add(i)
      for (const e of edges) looseEdges.add(e)
      if (looseNodes.size + looseEdges.size > MAX_LOOSE) grid = null
    }
    if (gl && !glGeometryStale) {
      for (const i of nodes) glNodes.add(i)
      for (const e of edges) glEdges.add(e)
    }
    return true
  }

  const detach = adapter.attach(elements, events)

  // When the WebAssembly kernels arrive (or a preference changes), rebuild what they make.
  const offKernels = onKernelsChange(() => {
    gridBuilder?.dispose()
    gridBuilder = null
    grid = null
    dropSimplifier()
    pathKeepKey = ''
    // Levels made by the other kernels are the same: keep them.
    lod?.kernelsChanged()
    scheduleRedraw()
  })

  paint()

  return {
    get scene() {
      return source
    },
    get backend() {
      return gl ? 'webgl' : 'canvas'
    },
    get stats(): LayerStats {
      return {
        backend: gl ? 'webgl' : 'canvas',
        kernels: kernels().name,
        instances: gl ? gl.fullSize : scene.nodeCount + scene.edgeCount,
        drawn: lastDrawn,
        lodZoom: lastLevel,
        frameMs,
      }
    },
    setScene(next) {
      updating = false
      reload(next)
      // Indices of the old scene mean nothing in the new one.
      hoverNode = -1
      hoverEdge = -1
      loadStyles()
    },
    updateScene(changes = {}) {
      if (!patch(changes)) {
        // An upload already due for a `setScene` stays that.
        updating ||= !glGeometryStale
        reload(source)
      }
      if (hoverNode >= scene.nodeCount || scene.nodeStyle[hoverNode] === HIDDEN) hoverNode = -1
      if (hoverEdge >= scene.edgeCount || scene.edgeStyle[hoverEdge] === HIDDEN) hoverEdge = -1
      scheduleRedraw()
    },
    restyle(next) {
      if (next) opts.styles = next
      syncView()
      maxOwnRadiusCache = null
      loadStyles()
      glStylesStale = true
      scheduleRedraw()
    },
    redraw: scheduleRedraw,
    setOptions(next) {
      const lodChanged = 'lod' in next && next.lod !== opts.lod
      Object.assign(opts, next)
      if (next.tooltipClassName) tooltip.className = next.tooltipClassName
      if ('styles' in next) {
        loadStyles()
        glStylesStale = true
      }
      if (lodChanged) {
        stopLod()
        glGeometryStale = true
      }
      scheduleRedraw()
    },
    queryBox(x0, y0, x1, y1) {
      const lx = Math.min(x0, x1)
      const hx = Math.max(x0, x1)
      const ly = Math.min(y0, y1)
      const hy = Math.max(y0, y1)
      return queryNodes((x, y) => x >= lx && x <= hx && y >= ly && y <= hy)
    },
    queryPolygon(points) {
      if (points.length < 3) return new Uint32Array(0)
      return queryNodes((x, y) => pointInPolygon(x, y, points))
    },
    setFilter(next) {
      filter = next && (next.nodes || next.edges) ? { ...next } : null
      syncView()
      hoverNode = -1
      hoverEdge = -1
      glStylesStale = true
      lodRebin = true
      scheduleRedraw()
    },
    pick(x, y) {
      const ni = nodeAt(x, y)
      if (ni >= 0) return { kind: 'node', index: ni }
      const ei = edgeAt(x, y)
      return ei >= 0 ? { kind: 'edge', index: ei } : null
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      if (frame) caf(frame)
      if (hoverFrame) caf(hoverFrame)
      cancelFullUpload?.()
      offKernels()
      detach()
      adapter.cursorTarget.style.cursor = ''
      stopLod()
      gl?.dispose()
      gl = null
      gridBuilder?.dispose()
      gridBuilder = null
      dropSimplifier()
      elements.base.remove()
      elements.overlay.remove()
      tooltip.remove()
    },
  }
}

/** Even–odd rule: whether `(x, y)` is inside the polygon. */
export function pointInPolygon(x: number, y: number, points: readonly (readonly [number, number])[]): boolean {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i]
    const [xj, yj] = points[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/**
 * A radius/width multiplier for a zoom: 1 from `full` up, shrinking linearly to `min` at
 * `low` and below — keeps a dense map legible when zoomed out. Defaults: full size from
 * zoom 8, half size at zoom 3. Pass as `scale: (v) => zoomScale(v.zoom)`.
 */
export function zoomScale(
  zoom: number,
  { min = 0.5, low = 3, full = 8 }: { min?: number; low?: number; full?: number } = {},
): number {
  if (full <= low) return 1
  return Math.max(min, Math.min(1, min + ((zoom - low) * (1 - min)) / (full - low)))
}
