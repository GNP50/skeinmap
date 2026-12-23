// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdapterEvents, LayerElements, MapAdapter, Viewport } from '../src/adapter'
import { SceneEditor } from '../src/editor'
import { initWasm, resetWasmForTesting, tsKernels } from '../src/kernels/index'
import { createGraphLayer, type GraphLayer, type GraphLayerOptions } from '../src/layer'
import { IDENTITY, MERCATOR, mercatorUnit, type Projection } from '../src/projection'
import { rangesOf } from '../src/render/webgl'
import { HIDDEN, SceneBuilder, validateScene, type Scene } from '../src/scene'
import type { SceneStyles } from '../src/styles'
import { Incidence } from '../src/update'
import { contexts, installFakeCanvas } from './helpers/fakeCanvas'
import { FakeGl } from './helpers/fakeGl'

const gls = new WeakMap<HTMLCanvasElement, FakeGl>()
beforeAll(() => {
  installFakeCanvas()
  const proto = HTMLCanvasElement.prototype as unknown as { getContext(this: HTMLCanvasElement, kind: string): unknown }
  const get2d = proto.getContext
  proto.getContext = function (kind) {
    if (kind !== 'webgl2') return get2d.call(this, kind)
    if (!gls.has(this)) gls.set(this, FakeGl.create())
    return gls.get(this)
  }
})

const layers: GraphLayer[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  for (const l of layers.splice(0)) l.destroy()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const styles: SceneStyles = {
  nodes: [
    { radius: 4, fill: '#333' },
    { radius: 7, fill: '#e11' },
  ],
  edges: [
    { color: '#888', width: 2 },
    { color: '#08f', width: 3, arrow: 8 },
  ],
}

function make(scene: Scene, opts: Partial<GraphLayerOptions> = {}, projection: Projection = IDENTITY) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const state = {
    events: null as AdapterEvents | null,
    view: { width: 800, height: 600, k: 1, centerX: 400, centerY: 300, rotation: 0, zoom: 0, dpr: 1 } as Viewport,
  }
  if (projection === MERCATOR) Object.assign(state.view, { k: 1024, centerX: 128, centerY: 128 })
  const adapter: MapAdapter = {
    projection,
    cursorTarget: host,
    getViewport: () => state.view,
    attach(el: LayerElements, ev: AdapterEvents) {
      state.events = ev
      host.append(el.base, el.overlay, el.tooltip)
      return () => {}
    },
  }
  const layer = createGraphLayer(adapter, { scene, styles, ...opts })
  layers.push(layer)
  const canvas = host.querySelector<HTMLCanvasElement>('canvas.skeinmap-base')!
  return { layer, state, gl: gls.get(canvas)!, ctx: contexts.get(canvas)! }
}

function random(seed: number) {
  let a = seed
  return (below: number) => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0
    return (a / 2 ** 32) * below
  }
}

/** Nodes over 800 × 600 (or a few degrees), two edges each, every fifth routed. */
function randomScene(n: number, seed = 1, z = false): Scene {
  const rnd = random(seed)
  const b = new SceneBuilder()
  for (let i = 0; i < n; i++) b.node(rnd(800), rnd(600), i % 2, z ? Math.floor(rnd(50)) : undefined)
  for (let e = 0; e < n * 2; e++) {
    const path = e % 5 === 0 ? Array.from({ length: 4 }, () => [rnd(800), rnd(600)] as [number, number]) : null
    b.edge(Math.floor(rnd(n)), Math.floor(rnd(n)), e % 2, path)
  }
  return b.build()
}

const copyOf = (s: Scene): Scene =>
  Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'number' ? v : v.slice()])) as unknown as Scene

/** What shows of the instances drawn last: hidden ones, and arrows of styles without, do not. */
function picture(gl: FakeGl, state: { events: AdapterEvents | null }) {
  gl.reset()
  state.events!.view()
  const nodes = gl.rows('nodes').filter((r) => r[4] !== HIDDEN)
  const edges = gl.rows('edges').filter((r) => r[8] !== HIDDEN)
  const arrows = gl.rows('arrows').filter((r) => r[8] === 1)
  return { nodes, edges, arrows }
}

/** The layer draws and picks like one made from scratch with the same scene. */
function expectLikeNew(
  made: ReturnType<typeof make>,
  opts: Partial<GraphLayerOptions> = {},
  projection = IDENTITY as Projection,
) {
  const fresh = make(copyOf(made.layer.scene), opts, projection)
  fresh.state.view = made.state.view
  if (made.gl) expect(picture(made.gl, made.state)).toEqual(picture(fresh.gl, fresh.state))
  const rnd = random(7)
  for (let k = 0; k < 40; k++) {
    const [x, y] = [rnd(800), rnd(600)]
    expect(made.layer.pick(x, y)).toEqual(fresh.layer.pick(x, y))
  }
  expect(made.layer.queryBox(100, 100, 500, 400)).toEqual(fresh.layer.queryBox(100, 100, 500, 400))
}

describe('updateScene', () => {
  const edit = (editor: SceneEditor, rnd: (below: number) => number) => {
    const s = editor.scene
    const node = () => Math.floor(rnd(s.nodeCount))
    const edge = () => Math.floor(rnd(s.edgeCount))
    const path = (points: number) => Array.from({ length: points }, () => [rnd(800), rnd(600)] as [number, number])
    const alive = () => {
      let i = node()
      while (s.nodeStyle[i] === HIDDEN) i = node()
      return i
    }
    for (let k = 0; k < 12; k++) {
      const op = Math.floor(rnd(8))
      if (op < 3) editor.moveNode(alive(), rnd(900) - 50, rnd(700) - 50)
      else if (op === 3) editor.addEdge(alive(), editor.addNode(rnd(800), rnd(600), 1), 1)
      else if (op === 4) editor.addEdge(alive(), alive(), 1, path(4))
      else if (op === 5) editor.removeEdge(edge())
      else if (op === 6) editor.setPath(edge(), rnd(2) < 1 ? path(3) : null)
      else if (rnd(3) < 1) editor.removeNode(alive())
    }
  }

  it.each([
    ['WebGL', { renderer: 'webgl', lod: false }],
    ['Canvas 2D', { renderer: 'canvas' }],
  ] as const)('%s: draws and picks like a new layer after any edits', (_name, opts) => {
    const editor = new SceneEditor(randomScene(300))
    const made = make(editor.scene, opts)
    const rnd = random(99)
    made.layer.pick(10, 10)
    for (let round = 0; round < 25; round++) {
      edit(editor, rnd)
      made.layer.updateScene(editor.takeChanges())
      expect(validateScene(editor.scene)).toEqual([])
      if (round === 12) made.state.view = { ...made.state.view, k: 1.7, rotation: 0.3 }
      expectLikeNew(made, opts)
    }
  })

  it('keeps per-element colours and sizes, and a filter, in line', () => {
    const scene = randomScene(200)
    scene.nodeColor = Uint32Array.from({ length: 200 }, (_, i) => (i % 3 ? 0 : 0xff0000ff))
    scene.nodeRadius = Float32Array.from({ length: 200 }, (_, i) => (i % 4 ? 0 : 12))
    scene.edgeColor = new Uint32Array(400).fill(0x00ff00ff)
    scene.edgeWidth = new Float32Array(400).fill(5)
    const filter = { nodes: Uint8Array.from({ length: 200 }, (_, i) => (i % 7 ? 1 : 0)) }
    const opts = { lod: false } as const
    const editor = new SceneEditor(scene)
    const made = make(scene, opts)
    made.layer.setFilter(filter)
    const rnd = random(5)
    for (let round = 0; round < 10; round++) {
      edit(editor, rnd)
      scene.nodeRadius[3] = 20 + round
      made.layer.updateScene({ ...editor.takeChanges(), nodes: Array.from({ length: 200 }, (_, i) => i) })
      const fresh = make(copyOf(scene), opts)
      fresh.layer.setFilter(filter)
      expect(picture(made.gl, made.state)).toEqual(picture(fresh.gl, fresh.state))
      expect(made.layer.pick(300, 200)).toEqual(fresh.layer.pick(300, 200))
    }
  })

  it('moves nodes of a scene with elevations, and reloads it for a new height', () => {
    const editor = new SceneEditor(randomScene(5000, 3, true))
    const opts = { lod: false } as const
    const made = make(editor.scene, opts)
    // Pitched, so that heights show and picking goes through the camera.
    made.state.view = { ...made.state.view, camera: { pitch: 0.6, distance: 900 } }
    made.layer.pick(10, 10)
    for (let i = 0; i < 5; i++) editor.moveNode(i * 7, 100 + i * 30, 100 + i * 20)
    made.gl.reset()
    made.layer.updateScene(editor.takeChanges())
    vi.runAllTimers()
    expect(made.gl.uploaded).toBeLessThan(60_000)
    expectLikeNew(made, opts)
    editor.moveNode(5, 100, 100, 1000)
    editor.addNode(120, 100, 0, 2000)
    made.layer.updateScene(editor.takeChanges())
    expectLikeNew(made, opts)
  })

  it('works on a map projection, with paths projected by the caller', () => {
    const b = new SceneBuilder()
    for (let i = 0; i < 100; i++) b.node((i % 10) / 40 - 0.1, Math.floor(i / 10) / 40 - 0.1)
    for (let i = 1; i < 100; i++) b.edge(i - 1, i, 0, i % 3 ? null : [b.nodeCount / 1e3, 0, i / 1e3, 0.05, 0, 0])
    const scene = b.build()
    const project = () => {
      scene.pathUnitX = new Float64Array(scene.pathX!.length)
      scene.pathUnitY = new Float64Array(scene.pathX!.length)
      scene.pathX!.forEach((x, p) => mercatorUnit(x, scene.pathY![p], scene.pathUnitX!, scene.pathUnitY!, p))
    }
    project()
    const opts = { lod: false } as const
    const made = make(scene, opts, MERCATOR)
    const whole = vi.spyOn(tsKernels, 'projectMercator')
    scene.nodeX[50] = 0.07
    scene.pathY![1] = 0.09
    project()
    made.layer.updateScene({ nodes: [50], edges: [2] })
    made.state.events!.view()
    expect(whole).not.toHaveBeenCalled()
    expectLikeNew(made, opts, MERCATOR)
  })

  it('costs what changed, not what there is', () => {
    const scene = randomScene(20_000)
    const made = make(scene, { lod: false })
    made.layer.pick(10, 10)
    made.gl.reset()
    scene.nodeX[7] = 50
    made.layer.updateScene({ nodes: new Set([7]) })
    vi.runAllTimers()
    expect(made.gl.draws.length).toBeGreaterThan(0)
    expect(made.gl.uploaded).toBeLessThan(20_000)
    made.layer.setScene(scene)
    made.gl.reset()
    vi.runAllTimers()
    expect(made.gl.uploaded).toBeGreaterThan(1_000_000)
  })

  it('moves the labels of edges along', () => {
    const b = new SceneBuilder()
    b.node(100, 100)
    b.node(500, 100)
    b.edge(0, 1)
    b.edge(0, 1, 0, [100, 100, 300, 100, 500, 100])
    const editor = new SceneEditor(b.build())
    const { layer, state } = make(editor.scene, { renderer: 'canvas', edgeLabel: (e) => (e === 1 ? 'x' : null) })
    const overlay = contexts.get(document.querySelector('canvas.skeinmap-overlay')!)!
    editor.setPath(1, [100, 400, 300, 400, 500, 400])
    layer.updateScene(editor.takeChanges())
    overlay.reset()
    state.events!.view()
    const text = overlay.calls.find((c) => c.name === 'fillText')!
    expect(text.args[2]).toBeGreaterThan(380)
    expect(text.args[2]).toBeLessThan(400)
  })

  it('ignores indices that are not in the scene, and reloads for a lower count', () => {
    const scene = randomScene(50)
    const made = make(scene, { lod: false })
    made.layer.updateScene({ nodes: [-1, 50, 1.5, Number.NaN], edges: [1e9] })
    expectLikeNew(made, { lod: false })
    scene.edgeCount = 20
    made.layer.updateScene()
    expectLikeNew(made, { lod: false })
    scene.nodeColor = new Uint32Array(50).fill(0xff0000ff)
    made.layer.restyle()
    scene.nodeX[1] = 9
    made.layer.updateScene({ nodes: [1] })
    expectLikeNew(made, { lod: false })
  })

  it('keeps the hover, unless its element was removed', () => {
    const b = new SceneBuilder()
    b.node(100, 100)
    b.node(300, 100)
    const editor = new SceneEditor(b.build())
    const { layer, state } = make(editor.scene, { renderer: 'canvas', nodeTooltip: () => 'x' })
    const overlay = contexts.get(document.querySelector('canvas.skeinmap-overlay')!)!
    state.events!.pointerMove(100, 100)
    vi.runAllTimers()
    const outline = () => {
      overlay.reset()
      state.events!.view()
      return overlay.calls.filter((c) => c.name === 'arc').map((c) => c.args[0])
    }
    editor.moveNode(0, 150, 100)
    layer.updateScene(editor.takeChanges())
    expect(outline()).toEqual([150])
    editor.removeNode(0)
    layer.updateScene(editor.takeChanges())
    expect(outline()).toEqual([])
  })

  describe('with levels of detail', () => {
    // Dense enough at this zoom that a level keeps well under half.
    const dense = () => {
      const b = new SceneBuilder()
      const rnd = random(11)
      for (let i = 0; i < 4000; i++) b.node(200 + rnd(40), 200 + rnd(40))
      for (let i = 0; i < 4000; i++) b.edge(i, Math.floor(rnd(4000)))
      return b.build()
    }
    const opts = { lod: { minInstances: 100 } }

    it('draws what changed on top of a level, then bins again when it is quiet', () => {
      const editor = new SceneEditor(dense())
      const { layer, gl, state } = make(editor.scene, opts)
      const levels = vi.spyOn(tsKernels, 'createLod')
      vi.runAllTimers()
      expect(layer.stats.lodZoom).toBe(0)
      for (let step = 0; step < 5; step++) {
        editor.moveNode(3, 600 + step, 500)
        const added = editor.addNode(700, 100 + step)
        editor.addEdge(3, added)
        layer.updateScene(editor.takeChanges())
        vi.advanceTimersByTime(20)
        expect(layer.stats.lodZoom).toBe(0)
        const { nodes, edges } = picture(gl, state)
        expect(nodes.some((r) => r[0] === 600 + step && r[1] === 500)).toBe(true)
        expect(nodes.some((r) => r[0] === 600 + step - 1)).toBe(false)
        expect(nodes.some((r) => r[0] === 700 && r[1] === 100 + step)).toBe(true)
        expect(edges.filter((r) => r[0] === 600 + step && r[4] === 700)).toHaveLength(step + 1)
      }
      expect(levels).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(3000)
      expect(levels).toHaveBeenCalledTimes(2)
      expect(layer.stats.lodZoom).toBe(0)
      expect(picture(gl, state).nodes.filter((r) => r[0] === 604)).toHaveLength(1)
    })

    it('updates a first frame drawn from a level, and the full scene that comes after it', async () => {
      await initWasm(readFileSync('src/wasm/pkg/skeinmap_wasm_bg.wasm'))
      try {
        const editor = new SceneEditor(dense())
        editor.setPath(9, [200, 200, 400, 300, 500, 100])
        const made = make(editor.scene, opts)
        expect(made.layer.stats.lodZoom).toBe(0)
        const instances = made.layer.stats.instances
        expect(made.gl.uploaded).toBeLessThan(instances * 20) // all of it takes 25

        editor.moveNode(3, 600, 500)
        editor.addEdge(3, editor.addNode(700, 100), 0, [600, 500, 650, 300, 700, 100])
        made.layer.updateScene(editor.takeChanges())
        const { nodes, edges } = picture(made.gl, made.state)
        expect(made.layer.stats.lodZoom).toBe(0)
        expect(made.layer.stats.instances).toBe(instances + 3)
        expect(nodes.some((r) => r[0] === 600 && r[1] === 500)).toBe(true)
        expect(edges.some((r) => r[0] === 650 && r[4] === 700)).toBe(true)

        // A path with other points cannot be patched into the level.
        editor.setPath(9, [200, 200, 300, 550])
        made.layer.updateScene(editor.takeChanges())
        const after = picture(made.gl, made.state).edges
        expect(after.some((r) => r[4] === 300 && r[5] === 550)).toBe(true)
        expect(after.some((r) => r[0] === 400 && r[1] === 300)).toBe(false)

        made.layer.setOptions({ lod: false })
        expectLikeNew(made, { lod: false })
      } finally {
        resetWasmForTesting()
      }
    })

    it('does so in a pitched view with elevations, where levels are binned by height', () => {
      const scene = dense()
      scene.nodeZ = Float64Array.from({ length: 4000 }, (_, i) => (i % 5) * 10)
      const editor = new SceneEditor(scene)
      const { layer, gl, state } = make(scene, opts)
      state.view = { ...state.view, camera: { pitch: 0.8, distance: 900 } }
      state.events!.view()
      vi.runAllTimers()
      expect(layer.stats.lodZoom).not.toBeNull()
      const levels = vi.spyOn(tsKernels, 'createLod')
      editor.moveNode(4, 600, 500)
      layer.updateScene(editor.takeChanges())
      const { nodes, edges } = picture(gl, state)
      expect(layer.stats.lodZoom).not.toBeNull()
      expect(levels).not.toHaveBeenCalled()
      expect(nodes.some((r) => r[0] === 600 && r[1] === 500 && r[7] === 40)).toBe(true)
      expect(edges.some((r) => r[0] === 600 && r[1] === 500 && r[11] === 40)).toBe(true)
      vi.advanceTimersByTime(3000)
      expect(levels).toHaveBeenCalledTimes(1)
      expect(layer.stats.lodZoom).not.toBeNull()
    })

    it('draws everything while much of the scene keeps changing', () => {
      const scene = dense()
      const { layer } = make(scene, opts)
      vi.runAllTimers()
      const levels = vi.spyOn(tsKernels, 'createLod')
      const all = Uint32Array.from({ length: 4000 }, (_, i) => i)
      for (let step = 0; step < 30; step++) {
        // By turns over and under the share of the scene that makes `updateScene` reload it.
        for (const i of all) scene.nodeX[i] += 1
        layer.updateScene({ nodes: step % 2 ? all : all.subarray(0, 600) })
        vi.advanceTimersByTime(100)
        expect(layer.stats.lodZoom).toBeNull()
      }
      expect(levels).not.toHaveBeenCalled()
      vi.advanceTimersByTime(3000)
      expect(levels).toHaveBeenCalledTimes(1)
      expect(layer.stats.lodZoom).toBe(0)
    })
  })
})

describe('SceneEditor', () => {
  it('builds a scene from nothing', () => {
    const editor = new SceneEditor()
    const a = editor.addNode(1, 2)
    const b = editor.addNode(3, 4, 1, 50)
    editor.addEdge(a, b)
    editor.addEdge(b, a, 1, [1, 2, 5, 5, 3, 4])
    const s = editor.scene
    expect(validateScene(s)).toEqual([])
    expect([...s.nodeX, ...s.nodeZ!]).toEqual([1, 3, 0, 50])
    expect([...s.edgePathStart!, ...s.edgePathEnd!]).toEqual([0, 0, 0, 3])
    expect(editor.takeChanges()).toEqual({ nodes: Uint32Array.of(0, 1), edges: Uint32Array.of(0, 1) })
    expect(editor.takeChanges()).toEqual({ nodes: new Uint32Array(0), edges: new Uint32Array(0) })
  })

  it('removes a node with its edges, and uses their indices again', () => {
    const editor = new SceneEditor(randomScene(3))
    const s = editor.scene
    s.edgeFrom.set([0, 1, 2, 0, 1, 2])
    s.edgeTo.set([1, 2, 0, 1, 2, 0])
    editor.removeNode(1)
    // Not free before the layer has been told.
    expect(editor.addNode(0, 0)).toBe(3)
    expect([...editor.takeChanges().edges].sort()).toEqual([0, 1, 3, 4])
    expect([...s.edgeStyle].map((v) => v === HIDDEN)).toEqual([true, true, false, true, true, false])
    editor.removeNode(1)
    expect(editor.takeChanges().nodes).toHaveLength(0)
    expect(editor.addNode(5, 6)).toBe(1)
    expect(s.nodeX[1]).toBe(5)
    expect(editor.addEdge(1, 3)).toBe(0)
    expect(s.nodeCount).toBe(4)
    expect(s.edgeCount).toBe(6)
  })

  it('writes a path of the same length in place', () => {
    const editor = new SceneEditor(randomScene(10))
    const s = editor.scene
    const points = s.pathX!.length
    editor.setPath(5, [1, 2, 3, 4, 5, 6, 7, 8])
    expect(s.pathX!.length).toBe(points)
    expect(s.pathX![s.edgePathStart![5]]).toBe(1)
    editor.setPath(5, [1, 2, 3, 4])
    expect(s.pathX!.length).toBe(points + 2)
    expect(validateScene(s)).toEqual([])
  })

  it('refuses elements that do not exist', () => {
    const editor = new SceneEditor(randomScene(3))
    expect(() => editor.moveNode(3, 0, 0)).toThrow(RangeError)
    expect(() => editor.addEdge(0, 9)).toThrow(RangeError)
    expect(() => editor.setPath(-1)).toThrow(RangeError)
  })
})

describe('update helpers', () => {
  it('finds the edges of a node, those added later included', () => {
    const scene = randomScene(30)
    const at = (i: number) => {
      const out = new Set<number>()
      incidence.forEach(i, (e) => out.add(e))
      return [...out].sort((a, b) => a - b)
    }
    const incidence = new Incidence(scene)
    const expected = (i: number) =>
      Array.from({ length: scene.edgeCount }, (_, e) => e).filter(
        (e) => scene.edgeFrom[e] === i || scene.edgeTo[e] === i,
      )
    for (let i = 0; i < 30; i++) expect(at(i)).toEqual(expected(i))
    scene.edgeTo[4] = 29
    incidence.add(4)
    expect(at(29)).toEqual(expected(29))
  })

  it('joins close instances into one upload, and gives up on too many', () => {
    expect(rangesOf([500, 3, 4, 40], 10_000)).toEqual([
      [3, 41],
      [500, 501],
    ])
    expect(rangesOf([1, 2, 3], 8)).toBeNull()
  })
})
