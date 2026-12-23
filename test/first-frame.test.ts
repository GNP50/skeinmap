// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { LayerElements, MapAdapter, Viewport } from '../src/adapter'
import { initWasm, setKernelPreference } from '../src/kernels/index'
import { createGraphLayer, type GraphLayer, type GraphLayerOptions } from '../src/layer'
import { levelLikelyWorth } from '../src/lod/estimate'
import { IDENTITY } from '../src/projection'
import type { Scene } from '../src/scene'
import { flushFrames } from './helpers/fakeCanvas'
import { draws, installFakeWebgl } from './helpers/fakeWebgl'

beforeAll(async () => {
  installFakeWebgl()
  await initWasm(readFileSync('src/wasm/pkg/skeinmap_wasm_bg.wasm'))
})
beforeEach(() => void (draws.length = 0))

const NODES = 4000
const FULL = NODES + NODES - 1

/** A chain of nodes on a 100 × 40 lattice, `step` units apart. */
function lattice(step: number): Scene {
  const at = (f: (i: number) => number) => Float64Array.from({ length: NODES }, (_, i) => f(i) * step)
  return {
    nodeCount: NODES,
    nodeX: at((i) => i % 100),
    nodeY: at((i) => Math.floor(i / 100)),
    nodeStyle: new Uint8Array(NODES),
    edgeCount: NODES - 1,
    edgeFrom: Uint32Array.from({ length: NODES - 1 }, (_, e) => e),
    edgeTo: Uint32Array.from({ length: NODES - 1 }, (_, e) => e + 1),
    edgeStyle: new Uint8Array(NODES - 1),
  }
}

let layer: GraphLayer | null = null
afterEach(() => {
  layer?.destroy()
  layer = null
  setKernelPreference('auto')
})

function show(scene: Scene, options: Partial<GraphLayerOptions> = {}, camera?: Viewport['camera']) {
  const host = document.createElement('div')
  const view = { width: 800, height: 600, k: 1, centerX: 5, centerY: 2, rotation: 0, zoom: 0, dpr: 1, camera }
  let repaint = () => {}
  const adapter: MapAdapter = {
    projection: IDENTITY,
    cursorTarget: host,
    getViewport: () => view,
    attach(el: LayerElements, events) {
      host.append(el.base, el.overlay, el.tooltip)
      repaint = events.view
      return () => {}
    },
  }
  layer = createGraphLayer(adapter, {
    scene,
    styles: { nodes: [{ radius: 3, fill: '#333' }], edges: [{ color: '#888', width: 1 }] },
    lod: { minInstances: 100 },
    ...options,
  })
  return {
    layer,
    zoomTo(k: number) {
      view.k = k
      repaint()
    },
  }
}

const drawn = () => draws.reduce((a, b) => a + b, 0)

describe('first frame of a large scene (WebGL)', () => {
  it('is drawn from a level of detail, not from the full scene', () => {
    const { layer } = show(lattice(0.1))
    expect(layer.backend).toBe('webgl')
    expect(layer.stats).toMatchObject({ lodZoom: 0, instances: FULL })
    expect(drawn()).toBe(layer.stats.drawn)
    expect(drawn()).toBeLessThan(FULL / 10)
  })

  it('leaves the full scene ready for the next zoom', async () => {
    const { layer, zoomTo } = show(lattice(0.1))
    await new Promise((r) => setTimeout(r, 80))
    zoomTo(2)
    expect(layer.stats).toMatchObject({ lodZoom: null, drawn: FULL })
    await flushFrames()
    expect(layer.stats.lodZoom).toBe(1)
  })

  it('can zoom before the full scene is uploaded', () => {
    const { layer, zoomTo } = show(lattice(0.1))
    zoomTo(2)
    expect(layer.stats.lodZoom).toBe(1)
  })

  it('draws the replacement scene from its own level', async () => {
    const { layer } = show(lattice(0.1))
    draws.length = 0
    layer.setScene(lattice(0.2))
    await flushFrames()
    expect(layer.stats.lodZoom).toBe(0)
    expect(Math.max(...draws)).toBeLessThan(FULL / 5)
  })

  it('bins and estimates by height in a pitched view', () => {
    const camera = { pitch: Math.PI / 3, distance: 900 }
    const raised = (z: (i: number) => number): Scene => ({
      ...lattice(0.1),
      nodeZ: Float64Array.from({ length: NODES }, (_, i) => z(i)),
    })
    // Two storeys: twice the nodes of the ground, plus the edges between them.
    const flat = show(
      raised(() => 0),
      {},
      camera,
    ).layer
    const ground = flat.stats.drawn
    flat.destroy()
    const storeys = show(
      raised((i) => (i % 2) * 20),
      {},
      camera,
    ).layer
    expect(storeys.stats.lodZoom).not.toBeNull()
    expect(drawn()).toBeLessThan(FULL / 2)
    expect(storeys.stats.drawn).toBeGreaterThan(ground)
    storeys.destroy()
    // Every node at a height of its own: nothing to leave out, so no level comes first.
    const apart = show(
      raised((i) => ((i * 1597) % NODES) / 10),
      {},
      camera,
    ).layer
    expect(apart.stats).toMatchObject({ lodZoom: null, drawn: FULL })
  })

  it('draws the full scene at once when a level would leave little out', () => {
    const { layer } = show(lattice(5))
    expect(layer.stats).toMatchObject({ lodZoom: null, drawn: FULL })
  })

  it('draws the full scene at once on the TypeScript kernels and without levels', () => {
    setKernelPreference('ts')
    expect(show(lattice(0.1)).layer.stats).toMatchObject({ lodZoom: null, drawn: FULL })
    layer!.destroy()
    setKernelPreference('auto')
    expect(show(lattice(0.1), { lod: false }).layer.stats).toMatchObject({ lodZoom: null, drawn: FULL })
  })

  it('keeps its levels when the kernels change', async () => {
    const { layer } = show(lattice(0.1))
    setKernelPreference('ts')
    await flushFrames()
    expect(layer.stats).toMatchObject({ kernels: 'ts', lodZoom: 0 })
  })
})

describe('levelLikelyWorth', () => {
  let seed = 1
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const n = 100_000
  const base = {
    nodeCount: n,
    unitX: Float64Array.from({ length: n }, () => random() * 256),
    unitY: Float64Array.from({ length: n }, () => random() * 256),
    nodeStyle: new Uint8Array(n),
  }
  const edges = (count: number, to: (e: number) => number) => ({
    ...base,
    edgeCount: count,
    edgeFrom: Uint32Array.from({ length: count }, (_, e) => e % n),
    edgeTo: Uint32Array.from({ length: count }, (_, e) => to(e)),
    edgeStyle: new Uint8Array(count),
  })

  it('tells a crowded zoom from a sparse one', () => {
    const alone = edges(0, () => 0)
    expect(levelLikelyWorth(alone, 0)).toBe(true) // 6 nodes a cell
    expect(levelLikelyWorth(alone, 6)).toBe(false) // 670 cells a node
  })

  it('counts layers of height when they are binned', () => {
    const tall = { ...edges(0, () => 0), unitZ: Float64Array.from({ length: n }, () => random() * 256) }
    expect(levelLikelyWorth(tall, 0)).toBe(true)
    expect(levelLikelyWorth(tall, 0, 2, 0)).toBe(false) // 128 layers
    expect(levelLikelyWorth(tall, 0, 2, -8)).toBe(true) // one
  })

  it('counts the edges that would stay', () => {
    const anywhere = edges(3 * n, () => Math.floor(random() * n))
    expect(levelLikelyWorth(anywhere, 0)).toBe(false) // nodes merge, long edges do not
    expect(
      levelLikelyWorth(
        edges(3 * n, (e) => e % n),
        0,
      ),
    ).toBe(true) // within a cell
  })
})
