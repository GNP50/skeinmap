import { NEAR } from '../camera'
import type { Stacking } from '../elevation'
import { ICON_TILE, MIN_ICON_PX, iconScaleOf } from '../icons'
import { HIDDEN, isRouted, type Scene } from '../scene'
import { growTo } from '../update'
import { FALLBACK_EDGE_STYLE, FALLBACK_NODE_STYLE, MAX_STYLES, parseCssColor, type SceneStyles } from '../styles'
import { baseRadius } from './canvas2d'

/**
 * WebGL2 backend: the whole scene lives on the GPU, and a pan or zoom is a handful of
 * uniforms plus two instanced draw calls, so the per-frame cost no longer grows with the
 * number of elements.
 *
 * - Nodes are instanced quads; the fragment shader draws the disc and its stroke with
 *   antialiasing, matching the Canvas 2D look (stroke centred on the radius).
 * - Edges are instanced quads per segment (a routed edge is one instance per segment);
 *   the fragment shader measures the distance to the segment, so caps are round and the
 *   width is exact. Dashed styles use the Canvas 2D pattern (2 on, 4 off).
 * - Positions are uploaded once per scene in units, split into a float32 high and low
 *   part: float32 alone has ~1.5e-5 units of precision, a few pixels at street zoom on a
 *   Mercator map; subtracting the view centre in both parts keeps it sub-pixel.
 * - Styles are uniform arrays indexed by the per-element style byte, so a selection is a
 *   byte write plus re-uploading the style bytes, never the positions.
 * - Icons are layers of a texture array, one per node style, sampled by a second build of the
 *   node program that exists only once a style has an icon.
 *
 * Draw order follows the scene (edges, then nodes, each by elevation, then index). One difference
 * from Canvas 2D: overlapping segments of a translucent style accumulate opacity.
 *
 * @module
 */

/** The view as the GPU needs it. */
export interface GlView {
  /** View centre in units. */
  centerX: number
  centerY: number
  /** Pixels per unit. */
  k: number
  rotation: number
  /** Container size in CSS pixels. */
  width: number
  height: number
  dpr: number
  /** Radius/width multiplier. */
  scale: number
  /** Container pixel of the view centre. */
  anchorX: number
  anchorY: number
  /** Perspective (see `ViewCamera`); null draws flat and ignores heights. */
  camera: { pitch: number; distance: number; elevation?: number } | null
  /** Multiplies every height. */
  zScale: number
}

/** Instances to draw: a node subset and edge segments (see `LodLevel`). */
export interface InstanceSubset {
  nodes: Uint32Array
  segEdge: Uint32Array
  segP0: Int32Array
  segP1: Int32Array
}

/** A scene's positions in units: nodes, path points, and their heights when it has any. */
export interface UnitPositions {
  x: Float64Array
  y: Float64Array
  z: Float64Array | null
  px: Float64Array
  py: Float64Array
  pz: Float64Array | null
}

export interface GlRenderer {
  setGeometry(scene: Scene, units: UnitPositions, stacking: Stacking): void
  /**
   * Bring `nodes` and `edges` in line with the scene last given to `setGeometry`, whose arrays
   * and counts may have changed since; elements past the old counts are appended. False when
   * that takes a new `setGeometry` (an edge has other path points than before).
   */
  update(units: UnitPositions, styles: SceneStyles, nodes: Iterable<number>, edges: Iterable<number>): boolean
  setStyles(scene: Scene, styles: SceneStyles): void
  /** One icon tile per node style (see `IconTiles`). */
  setIcons(styles: SceneStyles, tiles: readonly (HTMLCanvasElement | null)[]): void
  /** Store a level under a key of the caller's; null when it is not worth drawing. */
  setLevel(key: string, subset: InstanceSubset | null): void
  hasLevel(key: string): boolean
  dropLevels(): void
  setOverlay(subset: InstanceSubset): void
  /** Instances in the full scene, uploaded or not. */
  readonly fullSize: number
  /** Whether the full scene is on the GPU. `setGeometry` leaves it out: a level of detail
   *  can make the first frame without it. */
  readonly hasFull: boolean
  /** Put the full scene on the GPU; `draw` does it when it needs it. */
  uploadFull(): void
  readonly lastDrawn: number
  /** Draw; `copies` are unit x offsets at which the scene is drawn again (world copies). */
  draw(view: GlView, level?: string | null, copies?: readonly number[]): void
  dispose(): void
  readonly lost: boolean
}

/**
 * Units to container pixels, shared by the vertex shaders. With a camera (`u_cam.z`, its
 * distance, above 0) positions go through view space — pixels from the anchor and depth —
 * exactly as in `camera.ts`; `toView` is then in front of the camera when `z >= near()`.
 */
const VIEW = `uniform vec2 u_centerHi;
uniform vec2 u_centerLo;
uniform float u_k;
uniform vec2 u_rot;
uniform vec2 u_size;
uniform float u_scale;
uniform vec2 u_anchor;
uniform vec4 u_cam;
uniform float u_zScale;
vec3 toView(vec4 pos, float z) {
  vec2 d = ((pos.xy - u_centerHi) + (pos.zw - u_centerLo)) * u_k;
  vec2 g = vec2(u_rot.x * d.x - u_rot.y * d.y, u_rot.y * d.x + u_rot.x * d.y);
  if (u_cam.z <= 0.0) return vec3(g, 1.0);
  float h = (z * u_zScale - u_cam.w) * u_k;
  return vec3(g.x, g.y * u_cam.y - h * u_cam.x, u_cam.z - g.y * u_cam.x - h * u_cam.y);
}
float near() { return u_cam.z / ${NEAR}.0; }
vec2 toScreen(vec3 v) { return (u_cam.z > 0.0 ? v.xy * (u_cam.z / v.z) : v.xy) + u_anchor; }
bool clipNear(inout vec3 a, inout vec3 b) {
  float n = near();
  if (a.z < n && b.z < n) return false;
  if (a.z < n) a = mix(a, b, (n - a.z) / (b.z - a.z));
  else if (b.z < n) b = mix(b, a, (n - b.z) / (a.z - b.z));
  return true;
}`

/** The node shaders; `icons` adds the icon over the disc. */
const nodeVs = (icons: boolean) => `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_pos;
layout(location=2) in uint a_style;
layout(location=3) in vec4 a_color;
layout(location=4) in float a_size;
layout(location=5) in float a_z;
uniform float u_radius[${MAX_STYLES}];
uniform float u_strokeW[${MAX_STYLES}];
uniform vec4 u_fill[${MAX_STYLES}];
uniform vec4 u_stroke[${MAX_STYLES}];
out vec2 v_local;
flat out float v_r;
flat out float v_sw;
flat out vec4 v_fill;
flat out vec4 v_stroke;
${
  icons
    ? `uniform float u_icon[${MAX_STYLES}];
flat out vec2 v_icon;`
    : ''
}
${VIEW}
void main() {
  v_local = vec2(0.0);
  v_r = 0.0;
  v_sw = 0.0;
  v_fill = vec4(0.0);
  v_stroke = vec4(0.0);
  ${icons ? 'v_icon = vec2(0.0);' : ''}
  vec3 v = toView(a_pos, a_z);
  if (a_style == ${HIDDEN}u || v.z < near()) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 px = toScreen(v);
  uint s = min(a_style, ${MAX_STYLES - 1}u);
  float r = max(1.0, (a_size > 0.0 ? a_size : u_radius[s]) * u_scale);
  float sw = u_strokeW[s];
  float outer = r + sw * 0.5 + 1.0;
  ${
    icons
      ? `float side = 2.0 * r * u_icon[s];
  if (side >= ${MIN_ICON_PX}.0) {
    v_icon = vec2(side, float(s));
    outer = max(outer, side * 0.5);
  }`
      : ''
  }
  v_local = a_corner * outer;
  v_r = r;
  v_sw = sw;
  v_fill = a_color.a > 0.0 ? a_color : u_fill[s];
  v_stroke = u_stroke[s];
  vec2 p = px + v_local;
  gl_Position = vec4(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0, 0.0, 1.0);
}`

const nodeFs = (icons: boolean) => `#version 300 es
precision highp float;
${icons ? 'precision highp sampler2DArray;\nuniform sampler2DArray u_icons;\nflat in vec2 v_icon;' : ''}
in vec2 v_local;
flat in float v_r;
flat in float v_sw;
flat in vec4 v_fill;
flat in vec4 v_stroke;
out vec4 o;
void main() {
  float dist = length(v_local);
  float fillCov = clamp(v_r + 0.5 - dist, 0.0, 1.0);
  vec4 c = vec4(v_fill.rgb * v_fill.a, v_fill.a) * fillCov;
  if (v_sw > 0.0) {
    float strokeCov = clamp(v_sw * 0.5 + 0.5 - abs(dist - v_r), 0.0, 1.0) * v_stroke.a;
    c = vec4(v_stroke.rgb, 1.0) * strokeCov + c * (1.0 - strokeCov);
  }
  ${
    icons
      ? `vec2 dx = dFdx(v_local);
  vec2 dy = dFdy(v_local);
  vec2 uv = v_local / max(v_icon.x, 1.0) + 0.5;
  if (v_icon.x > 0.0 && uv == clamp(uv, 0.0, 1.0)) {
    vec4 t = textureGrad(u_icons, vec3(uv, v_icon.y), dx / v_icon.x, dy / v_icon.x);
    c = t + c * (1.0 - t.a);
  }`
      : ''
  }
  if (c.a <= 0.0) discard;
  o = c;
}`

const EDGE_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_a;
layout(location=2) in vec4 a_b;
layout(location=3) in uint a_style;
layout(location=4) in vec4 a_color;
layout(location=5) in float a_width;
layout(location=6) in vec2 a_z;
uniform vec4 u_color[${MAX_STYLES}];
uniform float u_width[${MAX_STYLES}];
uniform float u_dashed[${MAX_STYLES}];
out vec2 v_local;
flat out float v_len;
flat out float v_halfW;
flat out float v_dashed;
flat out vec4 v_color;
${VIEW}
void main() {
  v_local = vec2(0.0);
  v_len = 0.0;
  v_halfW = 0.0;
  v_dashed = 0.0;
  v_color = vec4(0.0);
  vec3 va = toView(a_a, a_z.x);
  vec3 vb = toView(a_b, a_z.y);
  if (a_style == ${HIDDEN}u || !clipNear(va, vb)) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 pa = toScreen(va);
  vec2 pb = toScreen(vb);
  vec2 dir = pb - pa;
  float len = length(dir);
  vec2 t = len > 1e-6 ? dir / len : vec2(1.0, 0.0);
  vec2 n = vec2(-t.y, t.x);
  uint s = min(a_style, ${MAX_STYLES - 1}u);
  float halfW = max(0.5, (a_width > 0.0 ? a_width : u_width[s]) * u_scale) * 0.5;
  float ext = halfW + 1.0;
  float along = mix(-ext, len + ext, a_corner.x);
  float across = a_corner.y * ext;
  vec2 p = pa + t * along + n * across;
  v_local = vec2(along, across);
  v_len = len;
  v_halfW = halfW;
  v_dashed = u_dashed[s];
  v_color = a_color.a > 0.0 ? a_color : u_color[s];
  gl_Position = vec4(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0, 0.0, 1.0);
}`

const EDGE_FS = `#version 300 es
precision highp float;
in vec2 v_local;
flat in float v_len;
flat in float v_halfW;
flat in float v_dashed;
flat in vec4 v_color;
out vec4 o;
void main() {
  float along = v_local.x;
  float dist = along < 0.0 ? length(v_local)
    : along > v_len ? length(v_local - vec2(v_len, 0.0))
    : abs(v_local.y);
  float cov = clamp(v_halfW + 0.5 - dist, 0.0, 1.0);
  if (v_dashed > 0.5 && mod(along, 6.0) > 2.0) discard;
  float a = v_color.a * cov;
  if (a <= 0.0) discard;
  o = vec4(v_color.rgb * a, a);
}`

/** Arrowheads: one triangle per edge whose style has `arrow`, tip on the target's rim. */
const ARROW_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_tip;
layout(location=2) in vec4 a_from;
layout(location=3) in uint a_style;
layout(location=4) in vec4 a_color;
layout(location=5) in float a_nodeR;
layout(location=6) in vec2 a_z;
uniform vec4 u_color[${MAX_STYLES}];
uniform float u_arrow[${MAX_STYLES}];
flat out vec4 v_color;
${VIEW}
void main() {
  v_color = vec4(0.0);
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  if (a_style == ${HIDDEN}u) return;
  uint s = min(a_style, ${MAX_STYLES - 1}u);
  float len = u_arrow[s] * u_scale;
  vec3 vt = toView(a_tip, a_z.x);
  vec3 vf = toView(a_from, a_z.y);
  if (vt.z < near() || !clipNear(vt, vf)) return;
  vec2 tip = toScreen(vt);
  vec2 d = tip - toScreen(vf);
  float dist = length(d);
  float r = max(1.0, a_nodeR * u_scale);
  if (len <= 0.0 || dist < len * 1.5 + r) return;
  vec2 t = d / dist;
  vec2 n = vec2(-t.y, t.x);
  vec2 p = tip - t * (r + len * a_corner.x) + n * (len * 0.45 * a_corner.y);
  v_color = a_color.a > 0.0 ? a_color : u_color[s];
  gl_Position = vec4(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0, 0.0, 1.0);
}`

const ARROW_FS = `#version 300 es
precision highp float;
flat in vec4 v_color;
out vec4 o;
void main() {
  if (v_color.a <= 0.0) discard;
  o = vec4(v_color.rgb * v_color.a, v_color.a);
}`

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const program = gl.createProgram()
  if (!program) throw new Error('createProgram failed')
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const sh = gl.createShader(type)
    if (!sh) throw new Error('createShader failed')
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(sh)}`)
    gl.attachShader(program, sh)
    gl.deleteShader(sh)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`program: ${gl.getProgramInfoLog(program)}`)
  return program
}

/** `(x, y)` as float32 high parts and the float32 of what they miss. */
function splitInto(out: Float32Array, at: number, x: number, y: number): void {
  const hx = Math.fround(x)
  const hy = Math.fround(y)
  out[at] = hx
  out[at + 1] = hy
  out[at + 2] = x - hx
  out[at + 3] = y - hy
}

type Uniforms = Record<string, WebGLUniformLocation | null>

function uniforms(gl: WebGL2RenderingContext, p: WebGLProgram, names: string[]): Uniforms {
  const out: Uniforms = {}
  for (const n of names) out[n] = gl.getUniformLocation(p, n)
  return out
}

interface InstanceSet {
  /** Its arrays may be longer than the counts below. */
  subset: InstanceSubset
  nodeCount: number
  segCount: number
  /** Instances the buffers have room for. */
  nodeRoom: number
  segRoom: number
  /** First instance of an element, or -1. Made by the first update that asks. */
  findNode: Finder | null
  findSeg: Finder | null
  nodePos: WebGLBuffer
  nodeStyle: WebGLBuffer
  edgePos: WebGLBuffer
  edgeStyle: WebGLBuffer
  nodeColor: WebGLBuffer
  nodeSize: WebGLBuffer
  edgeColor: WebGLBuffer
  edgeWidth: WebGLBuffer
  nodeZ: WebGLBuffer
  edgeZ: WebGLBuffer
  nodeVao: WebGLVertexArrayObject
  edgeVao: WebGLVertexArrayObject
}

type Finder = (element: number) => number

/** Finds the first position of an element in `list`: by halves when it is ascending, else
 *  through a table. */
function finder(list: Uint32Array, count: number, ascending: boolean): Finder {
  if (ascending) {
    return (element) => {
      let lo = 0
      let hi = count
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (list[mid] < element) lo = mid + 1
        else hi = mid
      }
      return lo < count && list[lo] === element ? lo : -1
    }
  }
  let size = 0
  for (let k = 0; k < count; k++) size = Math.max(size, list[k] + 1)
  const first = new Int32Array(size).fill(-1)
  for (let k = count - 1; k >= 0; k--) first[list[k]] = k
  return (element) => (element < size ? first[element] : -1)
}

/** Instances `[from, to)` of a set. */
type Range = readonly [from: number, to: number]

/**
 * Ranges covering `slots`, of `count`: close ones are joined, since uploading a few
 * instances that did not change costs less than another call. Null: upload everything.
 */
export function rangesOf(slots: number[], count: number): Range[] | null {
  if (slots.length > count / 4) return null
  const gap = 128 // instances written in about the time a call takes
  const out: [number, number][] = []
  for (const s of slots.sort((a, b) => a - b)) {
    const last = out[out.length - 1]
    if (last && s - last[1] < gap) last[1] = Math.max(last[1], s + 1)
    else out.push([s, s + 1])
  }
  return out
}

/** Segments of the edges from `from` on: one per straight edge, one per step of a routed one. */
function segmentCount(sc: Scene, from = 0): number {
  const starts = sc.edgePathStart
  const ends = sc.edgePathEnd
  if (!starts || !ends) return sc.edgeCount - from
  let segs = 0
  for (let e = from; e < sc.edgeCount; e++) segs += Math.max(1, ends[e] - starts[e] - 1)
  return segs
}

/** The full scene's instances: every node, one segment per straight edge and one per
 *  polyline segment of a routed edge, in drawing order. */
export function fullSubset(sc: Scene, stacking?: Stacking): InstanceSubset {
  const edgeOrder = stacking?.edgeOrder
  const starts = sc.edgePathStart
  const ends = sc.edgePathEnd
  const routed = (e: number) => starts !== undefined && ends !== undefined && ends[e] - starts[e] >= 2
  const segs = segmentCount(sc)
  const segEdge = new Uint32Array(segs)
  const segP0 = new Int32Array(segs)
  const segP1 = new Int32Array(segs)
  let s = 0
  for (let k = 0; k < sc.edgeCount; k++) {
    const e = edgeOrder ? edgeOrder[k] : k
    if (routed(e)) {
      for (let p = starts![e]; p < ends![e] - 1; p++) {
        segEdge[s] = e
        segP0[s] = p
        segP1[s] = p + 1
        s++
      }
    } else {
      segEdge[s] = e
      segP0[s] = -1
      segP1[s] = -1
      s++
    }
  }
  let nodes = stacking?.nodeOrder
  if (!nodes) {
    nodes = new Uint32Array(sc.nodeCount)
    for (let i = 0; i < sc.nodeCount; i++) nodes[i] = i
  }
  return { nodes, segEdge, segP0, segP1 }
}

/** `0xRRGGBBAA` colours of `indices` as RGBA bytes (alpha 0 = "use the style"). */
function gatherColors(colors: Uint32Array, indices: Uint32Array): Uint8Array {
  const n = indices.length
  const out = new Uint8Array(n * 4)
  for (let k = 0; k < n; k++) {
    const c = colors[indices[k]]
    out[k * 4] = c >>> 24
    out[k * 4 + 1] = (c >>> 16) & 255
    out[k * 4 + 2] = (c >>> 8) & 255
    out[k * 4 + 3] = c & 255
  }
  return out
}

function gatherFloats(values: Float32Array | Float64Array, indices: Uint32Array): Float32Array {
  const n = indices.length
  const out = new Float32Array(n)
  for (let k = 0; k < n; k++) out[k] = values[indices[k]]
  return out
}

function gatherBytes(values: Uint8Array, indices: Uint32Array): Uint8Array {
  const out = new Uint8Array(indices.length)
  for (let k = 0; k < out.length; k++) out[k] = values[indices[k]]
  return out
}

/** Returns null when WebGL2 is unavailable or the shaders do not compile; the caller
 *  then draws with Canvas 2D. */
export function createGlRenderer(canvas: HTMLCanvasElement): GlRenderer | null {
  let context: WebGL2RenderingContext | null
  try {
    context = canvas.getContext('webgl2', {
      premultipliedAlpha: true,
      antialias: false,
      alpha: true,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    })
  } catch {
    context = null
  }
  if (!context) return null
  const gl: WebGL2RenderingContext = context

  let nodeProgram: WebGLProgram
  let edgeProgram: WebGLProgram
  let arrowProgram: WebGLProgram
  try {
    nodeProgram = compile(gl, nodeVs(false), nodeFs(false))
    edgeProgram = compile(gl, EDGE_VS, EDGE_FS)
    arrowProgram = compile(gl, ARROW_VS, ARROW_FS)
  } catch {
    return null
  }
  const common = ['u_centerHi', 'u_centerLo', 'u_k', 'u_rot', 'u_size', 'u_scale', 'u_anchor', 'u_cam', 'u_zScale']
  const nodeNames = [...common, 'u_radius', 'u_strokeW', 'u_fill', 'u_stroke']
  const nodeU = uniforms(gl, nodeProgram, nodeNames)
  const edgeU = uniforms(gl, edgeProgram, [...common, 'u_color', 'u_width', 'u_dashed'])
  const arrowU = uniforms(gl, arrowProgram, [...common, 'u_color', 'u_arrow'])
  // Per-element attributes read this constant when a scene has none: 0 = "use the style".
  for (const loc of [3, 4, 5, 6]) gl.vertexAttrib4f(loc, 0, 0, 0, 0)

  let lost = false
  const onLost = (e: Event) => {
    e.preventDefault()
    lost = true
  }
  canvas.addEventListener('webglcontextlost', onLost)

  const nodeCorners = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, nodeCorners)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const edgeCorners = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, edgeCorners)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 1, -1, 0, 1, 1, 1]), gl.STATIC_DRAW)
  const arrowCorners = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowCorners)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 1, 1, -1]), gl.STATIC_DRAW)

  let scene: Scene | null = null
  let unitX: Float64Array = new Float64Array(0)
  let unitY: Float64Array = new Float64Array(0)
  let unitPX: Float64Array = new Float64Array(0)
  let unitPY: Float64Array = new Float64Array(0)
  let unitZ: Float64Array | null = null
  let unitPZ: Float64Array | null = null
  let edgeOrder: Uint32Array | null = null
  let order: Stacking | undefined
  let fullSize = 0

  /**
   * Fill `buf`, which has room for `room` instances, with the data of all of them (`range`
   * null), or replace the data of a range. Buffers get spare room once something is added.
   */
  function put(buf: WebGLBuffer, data: ArrayBufferView, count: number, room: number, range: Range | null) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    if (!range && room <= count) {
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
      return
    }
    const stride = data.byteLength / Math.max(1, count)
    if (!range) gl.bufferData(gl.ARRAY_BUFFER, room * stride, gl.DYNAMIC_DRAW)
    if (count > 0) gl.bufferSubData(gl.ARRAY_BUFFER, range ? range[0] * stride : 0, data)
  }

  /** Style bytes and per-element colours and sizes, of all nodes or a range. */
  function uploadNodeStyles(set: InstanceSet, range: Range | null = null) {
    const sc = scene!
    const list = set.subset.nodes.subarray(...(range ?? [0, set.nodeCount]))
    put(set.nodeStyle, gatherBytes(sc.nodeStyle, list), list.length, set.nodeRoom, range)
    const colors = sc.nodeColor && gatherColors(sc.nodeColor, list)
    attribute(set.nodeVao, 3, set.nodeColor, colors, list.length, set.nodeRoom, range)
    const sizes = sc.nodeRadius && gatherFloats(sc.nodeRadius, list)
    attribute(set.nodeVao, 4, set.nodeSize, sizes, list.length, set.nodeRoom, range)
  }

  /** The same for edge segments. */
  function uploadSegStyles(set: InstanceSet, range: Range | null = null) {
    const sc = scene!
    const list = set.subset.segEdge.subarray(...(range ?? [0, set.segCount]))
    put(set.edgeStyle, gatherBytes(sc.edgeStyle, list), list.length, set.segRoom, range)
    const colors = sc.edgeColor && gatherColors(sc.edgeColor, list)
    attribute(set.edgeVao, 4, set.edgeColor, colors, list.length, set.segRoom, range)
    const widths = sc.edgeWidth && gatherFloats(sc.edgeWidth, list)
    attribute(set.edgeVao, 5, set.edgeWidth, widths, list.length, set.segRoom, range)
  }

  function uploadStyleBytes(set: InstanceSet) {
    uploadNodeStyles(set)
    uploadSegStyles(set)
  }

  /** An optional attribute: colours as bytes or `float`s. Without data it stays at the
   *  constant 0 ("use the style", or on the ground). */
  function attribute(
    vao: WebGLVertexArrayObject,
    loc: number,
    buf: WebGLBuffer,
    data: Uint8Array | Float32Array | undefined,
    count: number,
    room: number,
    range: Range | null,
    size = 1,
  ) {
    if (data) put(buf, data, count, room, range)
    if (range) return
    gl.bindVertexArray(vao)
    if (!data) gl.disableVertexAttribArray(loc)
    else {
      gl.enableVertexAttribArray(loc)
      if (data instanceof Uint8Array) gl.vertexAttribPointer(loc, 4, gl.UNSIGNED_BYTE, true, 0, 0)
      else gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(loc, 1)
    }
    gl.bindVertexArray(null)
  }

  /** Positions, heights and styles of all nodes or a range. */
  function uploadNodes(set: InstanceSet, range: Range | null = null) {
    const list = set.subset.nodes.subarray(...(range ?? [0, set.nodeCount]))
    const n = list.length
    const np = new Float32Array(n * 4)
    for (let k = 0; k < n; k++) splitInto(np, k * 4, unitX[list[k]], unitY[list[k]])
    put(set.nodePos, np, n, set.nodeRoom, range)
    attribute(set.nodeVao, 5, set.nodeZ, unitZ ? gatherFloats(unitZ, list) : undefined, n, set.nodeRoom, range)
    uploadNodeStyles(set, range)
  }

  /** The same for edge segments. */
  function uploadSegs(set: InstanceSet, range: Range | null = null) {
    const sc = scene!
    const { segEdge, segP0, segP1 } = set.subset
    const [from, to] = range ?? [0, set.segCount]
    const n = to - from
    const ep = new Float32Array(n * 8)
    const zs = unitZ || unitPZ ? new Float32Array(n * 2) : undefined
    for (let k = 0; k < n; k++) {
      const s = from + k
      const p0 = segP0[s]
      const e = segEdge[s]
      if (p0 < 0) {
        const a = sc.edgeFrom[e]
        const b = sc.edgeTo[e]
        splitInto(ep, k * 8, unitX[a], unitY[a])
        splitInto(ep, k * 8 + 4, unitX[b], unitY[b])
      } else {
        const p1 = segP1[s]
        splitInto(ep, k * 8, unitPX[p0], unitPY[p0])
        splitInto(ep, k * 8 + 4, unitPX[p1], unitPY[p1])
      }
      if (zs) heightsOf(zs, k * 2, e, p0, segP1[s])
    }
    put(set.edgePos, ep, n, set.segRoom, range)
    attribute(set.edgeVao, 6, set.edgeZ, zs, n, set.segRoom, range, 2)
    uploadSegStyles(set, range)
  }

  /** Heights of the ends of a segment: path points `p0`, `p1`, or edge `e`'s nodes when -1. */
  function heightsOf(out: Float32Array, at: number, e: number, p0: number, p1: number) {
    if (p0 < 0) {
      out[at] = unitZ ? unitZ[scene!.edgeFrom[e]] : 0
      out[at + 1] = unitZ ? unitZ[scene!.edgeTo[e]] : 0
    } else {
      out[at] = unitPZ ? unitPZ[p0] : 0
      out[at + 1] = unitPZ ? unitPZ[p1] : 0
    }
  }

  const upload = (set: InstanceSet, slots: number[], count: number, write: typeof uploadNodes) => {
    const ranges = rangesOf(slots, count)
    if (ranges) for (const range of ranges) write(set, range)
    else write(set)
  }

  const segFinder = (set: InstanceSet): Finder => (set.findSeg ??= finder(set.subset.segEdge, set.segCount, !edgeOrder))

  /** Upload again the instances of `nodes` and `edges` that `set` has. */
  const refresh = (set: InstanceSet, nodes: Iterable<number>, edges: Iterable<number>) => {
    const { subset, nodeCount, segCount } = set
    set.findNode ??= finder(subset.nodes, nodeCount, !order?.nodeOrder)
    const findSeg = segFinder(set)
    const slots: number[] = []
    for (const i of nodes) {
      const s = set.findNode(i)
      if (s >= 0) slots.push(s)
    }
    upload(set, slots, nodeCount, uploadNodes)
    const segs: number[] = []
    for (const e of edges) {
      const first = findSeg(e)
      if (first >= 0) for (let s = first; s < segCount && subset.segEdge[s] === e; s++) segs.push(s)
    }
    upload(set, segs, segCount, uploadSegs)
  }

  /** Whether the segments the sets hold for edge `e` are still on its path. */
  const keepsSegs = (e: number): boolean => {
    const routed = isRouted(scene!, e)
    const start = routed ? scene!.edgePathStart![e] : -1
    const last = routed ? scene!.edgePathEnd![e] - 1 : -1
    for (const set of [full, overlay, ...levels.values()]) {
      if (!set) continue
      const { segEdge, segP0, segP1 } = set.subset
      let s = segFinder(set)(e)
      if (s < 0) continue // a level may leave the edge out
      // The full scene has every segment: its first and last tell of any change.
      const first = segP0[s]
      let end = first
      for (; s < set.segCount && segEdge[s] === e; s++) {
        if (segP0[s] < start || segP1[s] > last || segP0[s] < 0 !== !routed) return false
        end = segP1[s]
      }
      if (set === full && (first !== start || end !== last)) return false
    }
    return true
  }

  /** Add the scene's elements past those of `set`, a full one in index order. */
  const append = (set: InstanceSet, edgesBefore: number) => {
    const sc = scene!
    const sub = set.subset
    const n0 = set.nodeCount
    if (sc.nodeCount > n0) {
      const n = (set.nodeCount = sc.nodeCount)
      sub.nodes = growTo(sub.nodes, n)
      for (let i = n0; i < n; i++) sub.nodes[i] = i
      set.findNode = null
      const fits = n <= set.nodeRoom
      if (!fits) set.nodeRoom = sub.nodes.length
      uploadNodes(set, fits ? [n0, n] : null)
    }
    if (sc.edgeCount > edgesBefore) {
      const s0 = set.segCount
      let s = s0
      for (let e = edgesBefore; e < sc.edgeCount; e++) {
        const routed = isRouted(sc, e)
        const start = routed ? sc.edgePathStart![e] : -1
        const segs = routed ? sc.edgePathEnd![e] - start - 1 : 1
        sub.segEdge = growTo(sub.segEdge, s + segs)
        sub.segP0 = growTo(sub.segP0, s + segs)
        sub.segP1 = growTo(sub.segP1, s + segs)
        for (let k = 0; k < segs; k++, s++) {
          sub.segEdge[s] = e
          sub.segP0[s] = routed ? start + k : -1
          sub.segP1[s] = routed ? start + k + 1 : -1
        }
      }
      set.segCount = s
      set.findSeg = null
      const fits = s <= set.segRoom
      if (!fits) set.segRoom = sub.segEdge.length
      uploadSegs(set, fits ? [s0, s] : null)
    }
  }

  const createSet = (subset: InstanceSubset): InstanceSet => {
    const nodePos = gl.createBuffer()
    const nodeStyle = gl.createBuffer()
    const edgePos = gl.createBuffer()
    const edgeStyle = gl.createBuffer()
    const nodeColor = gl.createBuffer()
    const nodeSize = gl.createBuffer()
    const edgeColor = gl.createBuffer()
    const edgeWidth = gl.createBuffer()
    const nodeZ = gl.createBuffer()
    const edgeZ = gl.createBuffer()

    const nodeVao = gl.createVertexArray()
    gl.bindVertexArray(nodeVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, nodeCorners)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, nodePos)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.bindBuffer(gl.ARRAY_BUFFER, nodeStyle)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_BYTE, 0, 0)
    gl.vertexAttribDivisor(2, 1)

    const edgeVao = gl.createVertexArray()
    gl.bindVertexArray(edgeVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeCorners)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, edgePos)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0)
    gl.vertexAttribDivisor(1, 1)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16)
    gl.vertexAttribDivisor(2, 1)
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeStyle)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_BYTE, 0, 0)
    gl.vertexAttribDivisor(3, 1)
    gl.bindVertexArray(null)

    const set: InstanceSet = {
      subset,
      nodeCount: subset.nodes.length,
      segCount: subset.segEdge.length,
      nodeRoom: 0,
      segRoom: 0,
      findNode: null,
      findSeg: null,
      nodePos,
      nodeStyle,
      edgePos,
      edgeStyle,
      nodeColor,
      nodeSize,
      edgeColor,
      edgeWidth,
      nodeZ,
      edgeZ,
      nodeVao,
      edgeVao,
    }
    uploadNodes(set)
    uploadSegs(set)
    return set
  }

  const deleteSet = (set: InstanceSet | null) => {
    if (!set) return
    for (const b of [
      set.nodePos,
      set.nodeStyle,
      set.edgePos,
      set.edgeStyle,
      set.nodeColor,
      set.nodeSize,
      set.edgeColor,
      set.edgeWidth,
      set.nodeZ,
      set.edgeZ,
    ])
      gl.deleteBuffer(b)
    gl.deleteVertexArray(set.nodeVao)
    gl.deleteVertexArray(set.edgeVao)
  }

  let full: InstanceSet | null = null
  let overlay: InstanceSet | null = null
  const levels = new Map<string, InstanceSet | null>()

  // Arrowheads: rebuilt with the styles (which edges carry one depends on them).
  const arrowPos = gl.createBuffer()
  const arrowStyle = gl.createBuffer()
  const arrowColor = gl.createBuffer()
  const arrowNodeR = gl.createBuffer()
  const arrowZ = gl.createBuffer()
  const arrowVao = gl.createVertexArray()
  let arrowCount = 0
  gl.bindVertexArray(arrowVao)
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowCorners)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowPos)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0)
  gl.vertexAttribDivisor(1, 1)
  gl.enableVertexAttribArray(2)
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16)
  gl.vertexAttribDivisor(2, 1)
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowStyle)
  gl.enableVertexAttribArray(3)
  gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_BYTE, 0, 0)
  gl.vertexAttribDivisor(3, 1)
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowNodeR)
  gl.enableVertexAttribArray(5)
  gl.vertexAttribPointer(5, 1, gl.FLOAT, false, 0, 0)
  gl.vertexAttribDivisor(5, 1)
  gl.bindVertexArray(null)

  /** Edges with an arrowhead, in drawing order: one instance each. */
  let arrowEdges = new Uint32Array(0)
  let arrowRoom = 0
  let findArrow: Finder | null = null

  const hasArrow = (styles: SceneStyles, e: number): boolean => {
    const si = scene!.edgeStyle[e]
    return si !== HIDDEN && ((styles.edges[si] ?? FALLBACK_EDGE_STYLE).arrow ?? 0) > 0
  }

  const rebuildArrows = (styles: SceneStyles) => {
    arrowCount = 0
    findArrow = null
    const sc = scene
    if (!sc || !styles.edges.some((st) => st && (st.arrow ?? 0) > 0)) return
    const list: number[] = []
    for (let j = 0; j < sc.edgeCount; j++) {
      const e = edgeOrder ? edgeOrder[j] : j
      if (hasArrow(styles, e)) list.push(e)
    }
    arrowEdges = Uint32Array.from(list)
    arrowCount = arrowRoom = list.length
    uploadArrows(styles)
  }

  /** Bring the arrowheads of `edges` in line. One that lost its arrow keeps an instance, which
   *  its style hides. */
  const updateArrows = (styles: SceneStyles, edges: Iterable<number>) => {
    if (!styles.edges.some((st) => st && (st.arrow ?? 0) > 0)) return
    findArrow ??= finder(arrowEdges, arrowCount, !edgeOrder)
    const slots: number[] = []
    const added: number[] = []
    for (const e of edges) {
      const s = findArrow(e)
      if (s >= 0) slots.push(s)
      else if (hasArrow(styles, e)) added.push(e)
    }
    const ranges = rangesOf(slots, arrowCount)
    if (ranges) for (const range of ranges) uploadArrows(styles, range)
    else uploadArrows(styles)
    if (added.length === 0) return
    added.sort((a, b) => a - b)
    if (edgeOrder || (arrowCount > 0 && added[0] < arrowEdges[arrowCount - 1])) {
      rebuildArrows(styles)
      return
    }
    const from = arrowCount
    arrowCount += added.length
    arrowEdges = growTo(arrowEdges, arrowCount)
    arrowEdges.set(added, from)
    findArrow = null
    const fits = arrowCount <= arrowRoom
    if (!fits) arrowRoom = arrowEdges.length
    uploadArrows(styles, fits ? [from, arrowCount] : null)
  }

  const uploadArrows = (styles: SceneStyles, range: Range | null = null) => {
    const sc = scene!
    const list = arrowEdges.subarray(...(range ?? [0, arrowCount]))
    const n = list.length
    const pos = new Float32Array(n * 8)
    const nr = new Float32Array(n)
    const zs = new Float32Array(n * 2)
    for (let k = 0; k < n; k++) {
      const e = list[k]
      const to = sc.edgeTo[e]
      splitInto(pos, k * 8, unitX[to], unitY[to])
      zs[k * 2] = unitZ ? unitZ[to] : 0
      if (isRouted(sc, e)) {
        const p = sc.edgePathEnd![e] - 2
        splitInto(pos, k * 8 + 4, unitPX[p], unitPY[p])
        zs[k * 2 + 1] = unitPZ ? unitPZ[p] : 0
      } else {
        const from = sc.edgeFrom[e]
        splitInto(pos, k * 8 + 4, unitX[from], unitY[from])
        zs[k * 2 + 1] = unitZ ? unitZ[from] : 0
      }
      nr[k] = baseRadius(sc, styles, to)
    }
    put(arrowPos, pos, n, arrowRoom, range)
    put(arrowStyle, gatherBytes(sc.edgeStyle, list), n, arrowRoom, range)
    put(arrowNodeR, nr, n, arrowRoom, range)
    const colors = sc.edgeColor && gatherColors(sc.edgeColor, list)
    attribute(arrowVao, 4, arrowColor, colors, n, arrowRoom, range)
    attribute(arrowVao, 6, arrowZ, zs, n, arrowRoom, range, 2)
  }
  const arrowTable = new Float32Array(MAX_STYLES)

  const nodeTable = {
    radius: new Float32Array(MAX_STYLES),
    strokeW: new Float32Array(MAX_STYLES),
    fill: new Float32Array(MAX_STYLES * 4),
    stroke: new Float32Array(MAX_STYLES * 4),
  }
  const edgeTable = {
    color: new Float32Array(MAX_STYLES * 4),
    width: new Float32Array(MAX_STYLES),
    dashed: new Float32Array(MAX_STYLES),
  }

  // Icons: nothing exists until a style has one. `false`: the program does not compile here.
  let iconProgram: { program: WebGLProgram; u: Uniforms } | null | false = null
  let iconTexture: WebGLTexture | null = null
  const iconTable = new Float32Array(MAX_STYLES)
  let uploadedTiles: (HTMLCanvasElement | null)[] = []

  let lastDrawn = 0
  /** The scene's counts at the last `setGeometry` or `update`. */
  let knownNodes = 0
  let knownEdges = 0

  const setUnits = (units: UnitPositions) => {
    unitX = units.x
    unitY = units.y
    unitZ = units.z
    unitPX = units.px
    unitPY = units.py
    unitPZ = units.pz
  }

  const uploadFull = () => {
    if (!full && scene) full = createSet(fullSubset(scene, order))
  }

  const dropLevels = () => {
    for (const set of levels.values()) deleteSet(set)
    levels.clear()
  }

  const drawSet = (set: InstanceSet, what: 'nodes' | 'edges') => {
    if (what === 'edges' && set.segCount > 0) {
      gl.bindVertexArray(set.edgeVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, set.segCount)
    }
    if (what === 'nodes' && set.nodeCount > 0) {
      gl.bindVertexArray(set.nodeVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, set.nodeCount)
    }
  }

  return {
    get lost() {
      return lost || gl.isContextLost()
    },
    get fullSize() {
      return fullSize
    },
    get hasFull() {
      return full !== null
    },
    uploadFull,
    get lastDrawn() {
      return lastDrawn
    },
    setGeometry(sc, units, stacking) {
      scene = sc
      setUnits(units)
      order = stacking
      edgeOrder = stacking.edgeOrder
      fullSize = sc.nodeCount + segmentCount(sc)
      knownNodes = sc.nodeCount
      knownEdges = sc.edgeCount
      deleteSet(full)
      full = null
      deleteSet(overlay)
      overlay = null
      dropLevels()
      arrowCount = 0
    },
    update(units, styles, nodes, edges) {
      if (!scene) return false
      setUnits(units)
      for (const e of edges) if (e < knownEdges && !keepsSegs(e)) return false
      for (const set of [full, overlay, ...levels.values()]) if (set) refresh(set, nodes, edges)
      if (full) append(full, knownEdges)
      fullSize += scene.nodeCount - knownNodes + segmentCount(scene, knownEdges)
      knownNodes = scene.nodeCount
      knownEdges = scene.edgeCount
      updateArrows(styles, edges)
      return true
    },
    setStyles(sc, styles) {
      nodeTable.fill.fill(0)
      nodeTable.stroke.fill(0)
      nodeTable.radius.fill(0)
      nodeTable.strokeW.fill(0)
      for (let i = 0; i < MAX_STYLES; i++) {
        const s = styles.nodes[i] ?? FALLBACK_NODE_STYLE
        nodeTable.radius[i] = s.radius
        const hasStroke = !!s.stroke && (s.strokeWidth ?? 0) > 0
        nodeTable.strokeW[i] = hasStroke ? s.strokeWidth! : 0
        nodeTable.fill.set(parseCssColor(s.fill), i * 4)
        if (hasStroke) nodeTable.stroke.set(parseCssColor(s.stroke!), i * 4)
      }
      for (let i = 0; i < MAX_STYLES; i++) {
        const s = styles.edges[i] ?? FALLBACK_EDGE_STYLE
        const c = parseCssColor(s.color)
        edgeTable.color.set([c[0], c[1], c[2], c[3] * (s.opacity ?? 1)], i * 4)
        edgeTable.width[i] = s.width
        edgeTable.dashed[i] = s.dashed ? 1 : 0
        arrowTable[i] = s.arrow ?? 0
      }
      if (sc !== scene) return
      rebuildArrows(styles)
      if (full) uploadStyleBytes(full)
      if (overlay) uploadStyleBytes(overlay)
      for (const set of levels.values()) if (set) uploadStyleBytes(set)
    },
    setIcons(styles, tiles) {
      iconTable.fill(0)
      if (lost || !tiles.some((t) => t)) return
      if (iconProgram === null) {
        try {
          const program = compile(gl, nodeVs(true), nodeFs(true))
          iconProgram = { program, u: uniforms(gl, program, [...nodeNames, 'u_icon', 'u_icons']) }
        } catch {
          iconProgram = false
        }
      }
      if (!iconProgram) return
      const target = gl.TEXTURE_2D_ARRAY
      if (!iconTexture) {
        iconTexture = gl.createTexture()
        gl.bindTexture(target, iconTexture)
        gl.texStorage3D(target, Math.log2(ICON_TILE) + 1, gl.RGBA8, ICON_TILE, ICON_TILE, MAX_STYLES)
        gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
        gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      }
      gl.bindTexture(target, iconTexture)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
      let changed = false
      for (let i = 0; i < Math.min(tiles.length, MAX_STYLES); i++) {
        const tile = tiles[i]
        if (!tile) continue
        if (uploadedTiles[i] !== tile) {
          try {
            gl.texSubImage3D(target, 0, 0, 0, i, ICON_TILE, ICON_TILE, 1, gl.RGBA, gl.UNSIGNED_BYTE, tile)
          } catch {
            // An image of another origin loaded without CORS: WebGL may not read it.
            continue
          }
          uploadedTiles[i] = tile
          changed = true
        }
        iconTable[i] = iconScaleOf(styles.nodes[i])
      }
      if (changed) gl.generateMipmap(target)
    },
    setLevel(key, subset) {
      deleteSet(levels.get(key) ?? null)
      levels.set(key, subset && scene ? createSet(subset) : null)
    },
    hasLevel(key) {
      return levels.has(key)
    },
    dropLevels,
    setOverlay(subset) {
      deleteSet(overlay)
      overlay = scene && (subset.nodes.length > 0 || subset.segEdge.length > 0) ? createSet(subset) : null
    },
    draw(view, levelKey, copies) {
      if (lost || !scene) return
      const level = levelKey != null ? levels.get(levelKey) : null
      if (!level) uploadFull()
      const base = (level ?? full)!
      const w = Math.round(view.width * view.dpr)
      const h = Math.round(view.height * view.dpr)
      gl.viewport(0, 0, w, h)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

      lastDrawn = base.nodeCount + base.segCount + (overlay ? overlay.nodeCount + overlay.segCount : 0)

      const cos = Math.cos(view.rotation)
      const sin = Math.sin(view.rotation)
      const offsets = copies && copies.length > 0 ? copies : [0]
      for (const dx of offsets) {
        // Drawing the scene shifted by +dx units is drawing it from a centre shifted by −dx.
        const cx = view.centerX - dx
        const hx = Math.fround(cx)
        const hy = Math.fround(view.centerY)
        const setCommon = (u: Uniforms) => {
          gl.uniform2f(u.u_centerHi, hx, hy)
          gl.uniform2f(u.u_centerLo, cx - hx, view.centerY - hy)
          gl.uniform1f(u.u_k, view.k)
          gl.uniform2f(u.u_rot, cos, sin)
          gl.uniform2f(u.u_size, view.width, view.height)
          gl.uniform1f(u.u_scale, view.scale)
          gl.uniform2f(u.u_anchor, view.anchorX, view.anchorY)
          gl.uniform1f(u.u_zScale, view.zScale)
          const c = view.camera
          if (c) gl.uniform4f(u.u_cam, Math.sin(c.pitch), Math.cos(c.pitch), c.distance, c.elevation ?? 0)
          else gl.uniform4f(u.u_cam, 0, 1, 0, 0)
        }

        gl.useProgram(edgeProgram)
        setCommon(edgeU)
        gl.uniform4fv(edgeU.u_color, edgeTable.color)
        gl.uniform1fv(edgeU.u_width, edgeTable.width)
        gl.uniform1fv(edgeU.u_dashed, edgeTable.dashed)
        drawSet(base, 'edges')
        if (overlay) drawSet(overlay, 'edges')

        if (arrowCount > 0) {
          gl.useProgram(arrowProgram)
          setCommon(arrowU)
          gl.uniform4fv(arrowU.u_color, edgeTable.color)
          gl.uniform1fv(arrowU.u_arrow, arrowTable)
          gl.bindVertexArray(arrowVao)
          gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, arrowCount)
        }

        const withIcons = iconProgram && iconTable.some((s) => s > 0) ? iconProgram : null
        const u = withIcons ? withIcons.u : nodeU
        gl.useProgram(withIcons ? withIcons.program : nodeProgram)
        setCommon(u)
        gl.uniform1fv(u.u_radius, nodeTable.radius)
        gl.uniform1fv(u.u_strokeW, nodeTable.strokeW)
        gl.uniform4fv(u.u_fill, nodeTable.fill)
        gl.uniform4fv(u.u_stroke, nodeTable.stroke)
        if (withIcons) {
          gl.uniform1fv(u.u_icon, iconTable)
          gl.uniform1i(u.u_icons, 0)
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, iconTexture)
        }
        drawSet(base, 'nodes')
        if (overlay) drawSet(overlay, 'nodes')
      }
      gl.bindVertexArray(null)
    },
    dispose() {
      canvas.removeEventListener('webglcontextlost', onLost)
      deleteSet(full)
      deleteSet(overlay)
      dropLevels()
      full = null
      overlay = null
      for (const b of [nodeCorners, edgeCorners, arrowCorners, arrowPos, arrowStyle, arrowColor, arrowNodeR, arrowZ]) {
        gl.deleteBuffer(b)
      }
      gl.deleteVertexArray(arrowVao)
      gl.deleteProgram(nodeProgram)
      if (iconProgram) gl.deleteProgram(iconProgram.program)
      gl.deleteTexture(iconTexture)
      uploadedTiles = []
      gl.deleteProgram(edgeProgram)
      gl.deleteProgram(arrowProgram)
      // Hand the context back now rather than at garbage collection: browsers cap live
      // WebGL contexts, and a page that recreates layers would otherwise hit the cap.
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}
