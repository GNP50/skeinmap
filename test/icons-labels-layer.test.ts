// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AdapterEvents, LayerElements, MapAdapter, Viewport } from '../src/adapter'
import { createGraphLayer, type GraphLayer, type GraphLayerOptions } from '../src/layer'
import { IDENTITY } from '../src/projection'
import { SceneBuilder } from '../src/scene'
import type { NodeStyle, SceneStyles } from '../src/styles'
import { contexts, flushFrames, installFakeCanvas } from './helpers/fakeCanvas'

beforeAll(() => installFakeCanvas())

const layers: GraphLayer[] = []
afterEach(() => {
  for (const l of layers.splice(0)) l.destroy()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const styles: SceneStyles = { nodes: [{ radius: 4, fill: '#333' }], edges: [{ color: '#888', width: 2 }] }

/** Nodes at (100, 100), (300, 100) and (300, 400), and the two edges between them. */
function make(options: Partial<GraphLayerOptions> = {}, view: Partial<Viewport> = {}) {
  const host = document.body.appendChild(document.createElement('div'))
  const current = { width: 800, height: 600, k: 1, centerX: 400, centerY: 300, zoom: 0, dpr: 1, ...view }
  const adapter: MapAdapter = {
    projection: IDENTITY,
    cursorTarget: host,
    getViewport: () => current,
    attach(el: LayerElements, _: AdapterEvents) {
      host.append(el.base, el.overlay, el.tooltip)
      return () => {}
    },
  }
  const b = new SceneBuilder()
  const n = [b.node(100, 100), b.node(300, 100), b.node(300, 400)]
  b.edge(n[0], n[1])
  b.edge(n[1], n[2])
  const layer = createGraphLayer(adapter, { scene: b.build(), styles, renderer: 'canvas', ...options })
  layers.push(layer)
  const ctx = (role: string) => contexts.get(host.querySelector(`canvas.skeinmap-${role}`)!)!
  const texts = () =>
    ctx('overlay')
      .calls.filter((c) => c.name === 'fillText')
      .map((c) => c.args[0])
  const images = () => ctx('base').calls.filter((c) => c.name === 'drawImage')
  return { layer, ctx, texts, images }
}

describe('edge labels', () => {
  it('draws the text above the line, turned with it', () => {
    const { ctx, texts } = make({ edgeLabel: (e) => `edge ${e}` })
    expect(texts()).toEqual(['edge 0', 'edge 1'])
    const calls = ctx('overlay').calls
    const [level, turned] = calls.filter((c) => c.name === 'fillText')
    expect(level.args).toEqual(['edge 0', 200, 95])
    expect(turned.args).toEqual(['edge 1', 0, 0])
    const m = calls[calls.indexOf(turned) - 2].args as number[]
    // Upwards, to the left of the line at x = 300.
    expect(m.map((v) => Math.round(v))).toEqual([0, -1, 1, 0, 295, 250])
  })

  it('leaves out edges without a text, too short for it, or hidden', async () => {
    const { layer, ctx, texts } = make({ edgeLabel: (e) => (e === 0 ? 'x'.repeat(40) : null) })
    expect(texts()).toEqual([])
    layer.setOptions({ edgeLabel: (e) => `edge ${e}` })
    layer.setFilter({ edges: Uint8Array.of(0, 1) })
    await flushFrames()
    expect(texts()).toEqual(['edge 1'])
    ctx('overlay').reset()
    layer.setOptions({ labels: false })
    await flushFrames()
    expect(texts()).toEqual([])
  })

  it('places nodes first at equal priority, and by priority otherwise', () => {
    // A node label 200 px wide covers the one of the edge beside it.
    const wide = { nodeLabel: (i: number) => (i === 0 ? 'n'.repeat(34) : null), edgeLabel: () => 'edge' }
    expect(make(wide).texts()).toEqual(['n'.repeat(34), 'edge'])
    expect(make({ ...wide, edgeLabelPriority: () => 2 }).texts()).toEqual(['edge', 'edge'])
  })

  it('turns with the view', () => {
    const { ctx } = make({ edgeLabel: (e) => (e === 0 ? 'edge' : null) }, { rotation: Math.PI / 2 })
    const m = ctx('overlay').calls.filter((c) => c.name === 'setTransform')[1].args as number[]
    expect(m[1]).toBeCloseTo(-1)
  })

  it('follows the path of a routed edge', () => {
    const b = new SceneBuilder()
    // Down, across and up again: the text goes on the long stretch across.
    b.edge(b.node(100, 100), b.node(500, 100), 0, [100, 100, 100, 200, 500, 200, 500, 100])
    const { ctx } = make({ scene: b.build(), edgeLabel: () => 'edge' })
    expect(ctx('overlay').calls.find((c) => c.name === 'fillText')!.args).toEqual(['edge', 300, 195])
  })
})

describe('node icons (Canvas 2D)', () => {
  const canvas = (w = 32, h = 32) => Object.assign(document.createElement('canvas'), { width: w, height: h })
  const withIcon = (extra: Partial<NodeStyle> = {}): SceneStyles => ({
    ...styles,
    nodes: [{ radius: 10, fill: '#333', icon: canvas(), ...extra }],
  })

  it('draws the icon centred over each disc', () => {
    const { images, ctx } = make({ styles: withIcon({ iconScale: 0.5 }) })
    expect(images().map((c) => c.args.slice(5))).toEqual([
      [95, 95, 10, 10],
      [295, 95, 10, 10],
      [295, 395, 10, 10],
    ])
    // Disc, icon, next disc: a node covers the icon of the one below.
    const order = ctx('base').calls.filter((c) => c.name === 'arc' || c.name === 'drawImage')
    expect(order.map((c) => c.name)).toEqual(['arc', 'drawImage', 'arc', 'drawImage', 'arc', 'drawImage'])
  })

  it('leaves out icons too small to read', () => {
    expect(make({ styles: withIcon(), scale: 0.3 }).images()).toHaveLength(0)
  })

  it('fits the image in the tile and tints it', () => {
    const { images } = make({ styles: withIcon({ icon: canvas(200, 100), iconColor: '#fff' }) })
    const tile = contexts.get(images()[0].args[0] as HTMLCanvasElement)!
    expect(tile.calls[0].args.slice(1)).toEqual([1, 32.5, 126, 63])
    expect(tile.calls[1]).toEqual({ name: 'fillRect', args: [0, 0, 128, 128] })
    expect(tile.fillStyle).toBe('#fff')
  })

  it('picks and labels an icon larger than the disc by its own size', () => {
    const options = { nodeLabel: () => 'n', hitRadius: 1 }
    const big = make({ ...options, styles: withIcon({ iconScale: 2 }) })
    expect(big.layer.pick(118, 100)).toEqual({ kind: 'node', index: 0 })
    expect(big.ctx('overlay').calls.find((c) => c.name === 'fillText')!.args).toEqual(['n', 100, 75])
    const small = make({ ...options, styles: withIcon() })
    expect(small.layer.pick(118, 100)).toEqual({ kind: 'edge', index: 0 })
  })

  it('loads a URL once, with CORS, and repaints when it arrives', async () => {
    const loading: HTMLImageElement[] = []
    vi.stubGlobal('Image', function () {
      const img = document.createElement('img')
      loading.push(img)
      return img
    })
    const { layer, images } = make({ styles: () => withIcon({ icon: 'data:image/png;base64,AAAA' }) })
    layer.restyle()
    await flushFrames()
    expect(loading).toHaveLength(1)
    expect(loading[0].crossOrigin).toBe('anonymous')
    expect(images()).toHaveLength(0)
    Object.defineProperty(loading[0], 'naturalWidth', { value: 24 })
    Object.defineProperty(loading[0], 'naturalHeight', { value: 24 })
    loading[0].dispatchEvent(new Event('load'))
    await flushFrames()
    expect(images()).toHaveLength(3)
  })
})
