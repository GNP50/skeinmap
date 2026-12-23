// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdapterEvents, LayerElements, MapAdapter, Viewport } from '../src/adapter'
import { createGraphLayer, type GraphLayer, type GraphLayerOptions } from '../src/layer'
import { IDENTITY } from '../src/projection'
import type { InstanceSubset } from '../src/render/webgl'
import { SceneBuilder, type Scene } from '../src/scene'
import { flushFrames, installFakeCanvas } from './helpers/fakeCanvas'

/** What the layer handed to the GPU: jsdom has none, so the renderer is a recorder. */
const gpu = vi.hoisted(() => ({
  levels: new Map<string, unknown>(),
  drops: 0,
}))

vi.mock('../src/render/webgl', async (original) => ({
  ...(await original<object>()),
  createGlRenderer: () => {
    let full = 0
    return {
      lost: false,
      hasFull: true,
      uploadFull() {},
      setIcons() {},
      lastDrawn: 0,
      get fullSize() {
        return full
      },
      setGeometry(scene: Scene) {
        full = scene.nodeCount + scene.edgeCount
        gpu.levels.clear()
      },
      setStyles() {},
      setLevel: (key: string, subset: unknown) => gpu.levels.set(key, subset),
      hasLevel: (key: string) => gpu.levels.has(key),
      dropLevels() {
        gpu.drops++
        gpu.levels.clear()
      },
      setOverlay() {},
      draw() {},
      dispose() {},
    }
  },
}))

beforeAll(() => installFakeCanvas())
beforeEach(() => {
  gpu.levels.clear()
  gpu.drops = 0
})
const layers: GraphLayer[] = []
afterEach(() => {
  for (const l of layers.splice(0)) l.destroy()
  document.body.innerHTML = ''
})

/** Three towers of nodes, 100 units tall: 200 nodes each, all within a pixel on the ground. */
function towers(): Scene {
  const b = new SceneBuilder()
  for (const x of [100, 200, 300]) {
    for (let i = 0; i < 200; i++) b.node(x + (i % 3) * 0.1, 100, 0, (i * 100) / 199)
  }
  return b.build()
}

const tilted = { pitch: Math.PI / 3, distance: 900 }

function make(scene: Scene, view: Partial<Viewport> = {}, opts: Partial<GraphLayerOptions> = {}) {
  const host = document.createElement('div')
  let events: AdapterEvents | null = null
  const state = {
    view: { width: 800, height: 600, k: 1, centerX: 200, centerY: 100, zoom: 0, dpr: 1, ...view } as Viewport,
  }
  const adapter: MapAdapter = {
    projection: IDENTITY,
    cursorTarget: host,
    getViewport: () => state.view,
    attach(el: LayerElements, ev: AdapterEvents) {
      events = ev
      host.append(el.base, el.overlay, el.tooltip)
      return () => {}
    },
  }
  const layer = createGraphLayer(adapter, {
    scene,
    styles: { nodes: [{ radius: 3, fill: '#333' }], edges: [] },
    renderer: 'webgl',
    lod: { minInstances: 10 },
    ...opts,
  })
  layers.push(layer)
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 5))
    await flushFrames()
  }
  const look = async (next: Partial<Viewport>) => {
    state.view = { ...state.view, ...next }
    events!.view()
    await settle()
  }
  const nodes = () => [...gpu.levels.values()].map((l) => (l as InstanceSubset | null)?.nodes.length)
  return { layer, settle, look, nodes }
}

describe('level of detail through a camera', () => {
  it('bins heights that show, and only then', async () => {
    const { layer, settle, look, nodes } = make(towers())
    await settle()
    expect(layer.stats.lodZoom).toBe(0)
    expect(nodes()).toEqual([3])

    await look({ camera: tilted })
    // Twice as large at the bottom edge and at the top of the towers: one level finer.
    expect(layer.stats.lodZoom).toBe(1)
    // 100 units in layers of 1, and the very top.
    expect(nodes()).toEqual([3, 3 * 101])

    // Back to the flat view: its level is still there.
    await look({ camera: undefined })
    expect(layer.stats.lodZoom).toBe(0)
    expect(gpu.levels.size).toBe(2)
  })

  it('uses the level of the ground while heights are below a pixel', async () => {
    const { layer, settle, nodes } = make(towers(), { camera: tilted }, { elevationScale: 0.001 })
    await settle()
    expect(layer.stats.lodZoom).toBe(0)
    expect(nodes()).toEqual([3])
  })

  it('gets finer as the camera nears the top of the scene', async () => {
    const { layer, settle, look } = make(towers(), { camera: tilted })
    await settle()
    expect(layer.stats.lodZoom).toBe(1)
    await look({ camera: { ...tilted, distance: 300 } })
    expect(layer.stats.lodZoom).toBe(3)
  })

  it('re-bins for another elevation scale only past a power of two', async () => {
    const { layer, settle, nodes } = make(towers(), { camera: tilted }, { elevationScale: 0.6 })
    await settle()
    const [before] = nodes()
    layer.setOptions({ elevationScale: 0.9 })
    await settle()
    await settle()
    expect(layer.stats.lodZoom).toBe(0)
    expect(nodes()).toEqual([before])
    const drops = gpu.drops
    layer.setOptions({ elevationScale: 0.4 })
    await settle()
    await settle()
    expect(gpu.drops).toBe(drops + 1)
    expect(layer.stats.lodZoom).toBe(0)
    expect(nodes()).toHaveLength(1)
    expect(nodes()[0]).toBeLessThan(before!)
  })

  it('keeps the highest node of a cell', async () => {
    const b = new SceneBuilder()
    for (let i = 0; i < 100; i++) b.node(100, 100, 0, 20 + ((i * 37) % 100) / 100)
    const { settle } = make(b.build(), { camera: tilted })
    await settle()
    const [level] = [...gpu.levels.values()] as InstanceSubset[]
    // Heights 20 to 20.99: one layer, whose top is i = 27 (27 · 37 = 999).
    expect(Array.from(level.nodes)).toEqual([27])
  })
})
