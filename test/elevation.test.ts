// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { AdapterEvents, LayerElements, MapAdapter, Viewport } from '../src/adapter'
import { cameraOf, clipSegment, groundReach, magnification, type ViewPoint } from '../src/camera'
import { createClusterIndex } from '../src/cluster'
import { ascendingOrder, pathElevations, stackingOf } from '../src/elevation'
import { sceneFromGeoJSON, sceneFromGraph, sceneToGeoJSON } from '../src/interop'
import { createGraphLayer, type GraphLayer } from '../src/layer'
import { IDENTITY, MERCATOR, mercatorUnit, mercatorUnitsPerMeter, type Projection } from '../src/projection'
import { fullSubset } from '../src/render/webgl'
import { SceneBuilder, validateScene, type Scene } from '../src/scene'
import type { SceneStyles } from '../src/styles'
import { contexts, flushFrames, installFakeCanvas, type Recording2d } from './helpers/fakeCanvas'

beforeAll(() => installFakeCanvas())

const layers: GraphLayer[] = []
afterEach(() => {
  for (const l of layers.splice(0)) l.destroy()
  document.body.innerHTML = ''
})

const styles: SceneStyles = {
  nodes: [
    { radius: 10, fill: '#333' },
    { radius: 10, fill: '#e11' },
  ],
  edges: [{ color: '#888', width: 6 }],
}

function make(
  scene: Scene,
  view: Partial<Viewport> = {},
  opts: Partial<Parameters<typeof createGraphLayer>[1]> = {},
  projection: Projection = IDENTITY,
) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  let events: AdapterEvents | null = null
  const state = {
    view: { width: 800, height: 600, k: 1, centerX: 400, centerY: 300, zoom: 0, dpr: 1, ...view } as Viewport,
  }
  const adapter: MapAdapter = {
    projection,
    cursorTarget: host,
    getViewport: () => state.view,
    attach(el: LayerElements, ev: AdapterEvents) {
      events = ev
      host.append(el.base, el.overlay, el.tooltip)
      return () => {}
    },
  }
  const layer = createGraphLayer(adapter, { scene, styles, renderer: 'canvas', ...opts })
  layers.push(layer)
  const ctx = (role: string): Recording2d => contexts.get(host.querySelector(`canvas.skeinmap-${role}`)!)!
  return { layer, state, repaint: () => events!.view(), base: ctx('base'), overlay: ctx('overlay') }
}

const args = (c: Recording2d, name: string) => c.calls.filter((x) => x.name === name).map((x) => x.args as number[])
const arcs = (c: Recording2d) => args(c, 'arc').map((a) => a.slice(0, 2))

describe('ascendingOrder', () => {
  it('sorts like a stable numeric sort, negatives and fractions included', () => {
    const special = [0, -0, 1e-300, -1e-300, 1e300, -1e300, 0.1, 0.1, -5, 8848.86, 65536, -65536.5]
    const values = Float64Array.from({ length: 5000 }, (_, i) =>
      i < special.length ? special[i] : Math.sin(i * 12.9898) * 10 ** (i % 7) * (i % 3),
    )
    const expected = Array.from(values, (_, i) => i).sort((a, b) => values[a] - values[b] || a - b)
    expect(Array.from(ascendingOrder(values)!)).toEqual(expected)
  })

  it('is null when nothing has to move', () => {
    expect(ascendingOrder(Float64Array.of(1, 1, 2))).toBeNull()
    expect(ascendingOrder(new Float64Array(0))).toBeNull()
  })
})

describe('elevations in a scene', () => {
  it('are built only when given, and validated', () => {
    const b = new SceneBuilder()
    b.node(0, 0)
    expect(b.build().nodeZ).toBeUndefined()
    b.node(1, 1, 0, 50)
    b.edge(0, 1, 0, [
      [0, 0, 5],
      [1, 0],
      [1, 1, 50],
    ])
    const s = b.build()
    expect(Array.from(s.nodeZ!)).toEqual([0, 50])
    expect(Array.from(s.pathZ!)).toEqual([5, 0, 50])
    expect(validateScene(s)).toEqual([])
    expect(validateScene({ ...s, nodeZ: new Float64Array(1) })).toEqual(['nodeZ is shorter than the element count'])
    expect(validateScene({ ...s, pathZ: new Float64Array(1) })).toEqual(['pathZ is shorter than pathX'])
  })

  it('climb evenly along a path that has none of its own', () => {
    const b = new SceneBuilder()
    b.node(0, 0, 0, 100)
    b.node(3, 1, 0, 200)
    b.edge(0, 1, 0, [0, 0, 3, 0, 3, 1])
    expect(Array.from(pathElevations(b.build())!)).toEqual([100, 175, 200])
  })

  it('order edges by their own height, else by that of their path or ends', () => {
    const b = new SceneBuilder()
    b.node(0, 0, 0, 100)
    b.node(1, 0, 0, 0)
    b.edge(0, 1)
    b.edge(1, 1)
    const s = b.build()
    expect(Array.from(stackingOf(s, null).edgeZ!)).toEqual([50, 0])
    expect(Array.from(stackingOf(s, null).edgeOrder!)).toEqual([1, 0])
    s.edgeZ = Float64Array.of(1, 2)
    expect(stackingOf(s, null).edgeOrder).toBeNull()
  })

  it('give the GPU its instances lowest first', () => {
    const b = new SceneBuilder()
    b.node(0, 0, 0, 9)
    b.node(1, 0, 0, 1)
    b.node(2, 0, 0, NaN)
    b.edge(0, 1, 0, [0, 0, 0.5, 1, 1, 0])
    b.edge(1, 2)
    const s = b.build()
    const sub = fullSubset(s, stackingOf(s, pathElevations(s)))
    expect(Array.from(sub.nodes)).toEqual([2, 1, 0])
    expect(Array.from(sub.segEdge)).toEqual([1, 0, 0])
    expect(Array.from(sub.segP0)).toEqual([-1, 0, 1])
  })

  it('carry over to clusters as the highest member', () => {
    const b = new SceneBuilder()
    b.node(0, 0, 0, -5)
    b.node(1, 0, 0, -2)
    b.node(500, 0, 0, 7)
    const view = createClusterIndex(b.build(), { projection: 'identity' }).level(0)
    expect(Array.from(view.scene.nodeZ!)).toEqual([-2, 7])
  })
})

describe('elevations in GeoJSON and graphs', () => {
  const feature = (type: string, coordinates: unknown) => ({ type: 'Feature', geometry: { type, coordinates } })

  it('attach a line to the stacked point at its own altitude', () => {
    for (const snap of [0, 0.01]) {
      const { scene } = sceneFromGeoJSON(
        [
          feature('Point', [9, 45, 0]),
          feature('Point', [9, 45, 100]),
          feature('Point', [10, 45]),
          feature('LineString', [
            [9, 45, 98],
            [10, 45],
          ]),
          feature('LineString', [
            [9, 45],
            [10, 45],
          ]),
        ],
        { snap },
      )
      expect(scene.nodeCount).toBe(3)
      expect(Array.from(scene.nodeZ!)).toEqual([0, 100, 0])
      expect(Array.from(scene.edgeFrom)).toEqual([1, 0])
    }
  })

  it('round-trip', () => {
    const b = new SceneBuilder()
    b.node(9, 45, 0, 120)
    b.node(9, 45, 0, 300)
    b.node(10, 46, 0, 0)
    b.edge(0, 2)
    b.edge(1, 2, 0, [9, 45, 10, 45, 10, 46])
    const json = JSON.parse(JSON.stringify(sceneToGeoJSON(b.build())))
    const { scene } = sceneFromGeoJSON(json)
    expect(Array.from(scene.nodeZ!)).toEqual([120, 300, 0])
    expect(Array.from(scene.edgeFrom)).toEqual([0, 1])
    expect(Array.from(scene.pathZ!)).toEqual([300, 150, 0])
    expect(sceneToGeoJSON(scene)).toEqual(json)
  })

  it('are read from a graph attribute', () => {
    const graph = {
      forEachNode(cb: (key: string, a: object) => void) {
        cb('a', { x: 0, y: 0, z: 3 })
        cb('b', { x: 1, y: 0, z: 'high' })
      },
      forEachEdge() {},
    }
    expect(Array.from(sceneFromGraph(graph).scene.nodeZ!)).toEqual([3, 0])
    expect(sceneFromGraph(graph, { z: 'alt' }).scene.nodeZ).toBeUndefined()
  })
})

describe('stacking on a flat view', () => {
  /** Two overlapping discs, the first one higher, and one apart. */
  const pair = (z0 = 50, z1 = 10) => {
    const b = new SceneBuilder()
    b.node(100, 100, 0, z0)
    b.node(108, 100, 1, z1)
    return b.build()
  }

  it('draws the higher node last', () => {
    expect(arcs(make(pair()).base)).toEqual([
      [108, 100],
      [100, 100],
    ])
    expect(arcs(make(pair(10, 50)).base)[1]).toEqual([108, 100])
  })

  it('picks what shows: the higher disc, even nearer the other centre', () => {
    const { layer } = make(pair())
    expect(layer.pick(106, 100)).toEqual({ kind: 'node', index: 0 })
    expect(layer.pick(113, 100)).toEqual({ kind: 'node', index: 1 })
    expect(make(pair(10, 50)).layer.pick(106, 100)).toEqual({ kind: 'node', index: 1 })
  })

  it('still picks the closest centre without elevations', () => {
    const s = pair()
    delete s.nodeZ
    expect(make(s).layer.pick(106, 100)).toEqual({ kind: 'node', index: 1 })
  })

  it('picks the higher of two crossing edges', () => {
    const b = new SceneBuilder()
    b.node(100, 200, 0, 90)
    b.node(300, 200, 0, 90)
    b.node(200, 100)
    b.node(200, 300)
    b.edge(0, 1)
    b.edge(2, 3)
    const { layer } = make(b.build())
    expect(layer.pick(200.5, 202)).toEqual({ kind: 'edge', index: 0 })
  })

  it('names the higher node when two labels collide', () => {
    const { overlay } = make(pair(10, 50), {}, { nodeLabel: (i) => `node ${i}` })
    expect(args(overlay, 'fillText').map((a) => a[0] as unknown)).toEqual(['node 1'])
  })

  it('keeps the top node of a crowded pixel', () => {
    const b = new SceneBuilder()
    b.node(100, 100, 0, 3)
    b.node(100.1, 100, 1, 2)
    b.node(100.2, 100, 0, 1)
    expect(arcs(make(b.build()).base)).toEqual([
      [100.1, 100],
      [100, 100],
    ])
  })

  it('re-reads elevations on setScene', async () => {
    const s = pair()
    const { layer, base } = make(s)
    s.nodeZ!.set([10, 50])
    base.reset()
    layer.setScene(s)
    await flushFrames()
    expect(arcs(base)[1]).toEqual([108, 100])
  })
})

describe('camera', () => {
  const view = (pitch: number, extra: Partial<Viewport> = {}): Viewport => ({
    width: 800,
    height: 600,
    k: 2,
    centerX: 10,
    centerY: 20,
    zoom: 0,
    camera: { pitch, distance: 900 },
    ...extra,
  })
  const at = (v: Viewport, x: number, y: number, z: number) => {
    const cam = cameraOf(v, 1)!
    const p: ViewPoint = { x: 0, y: 0, w: 0 }
    cam.toView(x, y, z, p)
    return [cam.screenX(p.x, p.w), cam.screenY(p.y, p.w)]
  }

  it('matches the flat view on the ground at pitch 0 and lifts upwards when pitched', () => {
    expect(at(view(0), 60, -30, 0)).toEqual([500, 200])
    const [x0, y0] = at(view(1), 10, 20, 0)
    expect([x0, y0]).toEqual([400, 300])
    const [x1, y1] = at(view(1), 10, 20, 30)
    expect(x1).toBe(400)
    expect(y1).toBeLessThan(260)
  })

  it('cuts a segment at the near plane, whichever end is behind', () => {
    const cam = cameraOf(view(1), 1)!
    const a: ViewPoint = { x: 0, y: 0, w: 900 }
    const b: ViewPoint = { x: 100, y: 50, w: -900 }
    const ab = clipSegment(cam, a, b)!
    const ba = clipSegment(cam, b, a)!
    expect(ab.slice(0, 2)).toEqual([400, 300])
    expect(ab.every(Number.isFinite)).toBe(true)
    expect(ba.slice(2)).toEqual([400, 300])
    expect(ba[0]).toBeCloseTo(ab[2], 6)
    expect(clipSegment(cam, b, b)).toBeNull()
    expect(clipSegment(cam, { x: NaN, y: 0, w: NaN }, b)).toBeNull()
  })

  it('sees further when pitched, without end past the horizon', () => {
    expect(groundReach(view(0))).toBe(250)
    expect(groundReach(view(0.8))).toBeGreaterThan(250)
    expect(groundReach(view(1.4))).toBe(Infinity)
  })
})

describe('magnification', () => {
  const base: Viewport = { width: 800, height: 600, k: 2, centerX: 0, centerY: 0, zoom: 0 }

  it('is the largest scale on screen, on the ground and at the top of the scene', () => {
    expect(magnification(base, 100)).toBe(1)
    for (const top of [0, 60]) {
      const view = { ...base, camera: { pitch: 1, distance: 900, elevation: 5 } }
      const cam = cameraOf(view, 1)!
      const p: ViewPoint = { x: 0, y: 0, w: 0 }
      // Walk towards the viewer at that height, up to the bottom edge.
      let w = Infinity
      for (let y = -200; y < 400; y += 0.01) {
        cam.toView(0, y, top, p)
        if (p.w < cam.near || cam.screenY(p.y, p.w) > 600) break
        w = p.w
      }
      expect(magnification(view, top)).toBeCloseTo(900 / w, 3)
    }
  })

  it('is bounded where the scene reaches the camera', () => {
    const view = { ...base, camera: { pitch: 1, distance: 900 } }
    expect(magnification(view, 1e6)).toBe(50)
    expect(magnification(view, -1e6)).toBe(1)
    expect(magnification({ ...base, camera: { pitch: 2, distance: 900 } }, 0)).toBe(50)
  })
})

describe('a pitched view', () => {
  const camera = { pitch: Math.PI / 3, distance: 900 }

  it('lifts nodes, edges, picking and labels together', () => {
    const b = new SceneBuilder()
    b.node(400, 300, 0, 100)
    b.node(500, 300, 0, 100)
    b.edge(0, 1)
    const { layer, base, overlay } = make(b.build(), { camera }, { nodeLabel: (i) => `n${i}` })
    const [x, y] = arcs(base)[0]
    expect(x).toBe(400)
    // h sin(60°) · D / (D − h cos(60°)) above the centre.
    expect(y).toBeCloseTo(300 - (86.6025 * 900) / 850, 3)
    expect(args(base, 'moveTo')[0]).toEqual([x, y])
    expect(layer.pick(400, y)).toEqual({ kind: 'node', index: 0 })
    expect(layer.pick(450, y)).toEqual({ kind: 'edge', index: 0 })
    expect(layer.pick(400, 300)).toBeNull()
    expect(Array.from(layer.queryBox(390, y - 5, 410, y + 5))).toEqual([0])
    expect(args(overlay, 'fillText')[0].slice(1)).toEqual([400, y - 15])
  })

  it('follows a pan, and elevationScale', async () => {
    const b = new SceneBuilder()
    b.node(400, 300, 0, 100)
    const { layer, state, repaint, base } = make(b.build(), { camera })
    const y = arcs(base)[0][1]
    base.reset()
    layer.setOptions({ elevationScale: 0 })
    await flushFrames()
    expect(arcs(base)[0]).toEqual([400, 300])
    layer.setOptions({ elevationScale: 1 })
    await flushFrames()
    state.view = { ...state.view, centerX: 350 }
    base.reset()
    repaint()
    const moved = arcs(base)[0]
    expect(moved[0]).toBeCloseTo(400 + (50 * 900) / 850, 6)
    expect(moved[1]).toBe(y)
    expect(layer.pick(moved[0], moved[1])).toEqual({ kind: 'node', index: 0 })
  })

  it('draws and picks the visible part of edges that pass behind the camera', () => {
    const b = new SceneBuilder()
    b.node(400, 300)
    b.node(400, 5000)
    b.edge(0, 1)
    b.node(500, 300)
    b.node(500, 5000)
    b.edge(2, 3, 0, [500, 300, 500, 310, 500, 5000])
    const { layer, base } = make(b.build(), { camera })
    expect(arcs(base)).toHaveLength(2)
    const points = [...args(base, 'moveTo'), ...args(base, 'lineTo')]
    expect(points.flat().every(Number.isFinite)).toBe(true)
    expect(layer.pick(400, 550)).toEqual({ kind: 'edge', index: 0 })
    // The path fans out from x = 500 as it nears the camera.
    const w = 900 - 200 * Math.sin(camera.pitch)
    expect(layer.pick(400 + 90000 / w, 300 + (200 * 0.5 * 900) / w)).toEqual({ kind: 'edge', index: 1 })
  })

  it('picks on world copies', () => {
    const b = new SceneBuilder()
    b.node(-179, 0, 0, 500_000)
    const ux = new Float64Array(1)
    const uy = new Float64Array(1)
    mercatorUnit(179, 0, ux, uy, 0)
    const { layer, base } = make(
      b.build(),
      { k: 16, centerX: ux[0], centerY: uy[0], camera },
      { worldCopies: true, hitRadius: 2 },
      MERCATOR,
    )
    const [[x, y]] = arcs(base).filter(([px]) => px > 0 && px < 800)
    expect(x).toBeGreaterThan(400)
    expect(y).toBeLessThan(300 - 5)
    expect(layer.pick(x, y)).toEqual({ kind: 'node', index: 0 })
  })

  it('converts metres to units by latitude', () => {
    expect(mercatorUnitsPerMeter(0) * 40030228.88).toBeCloseTo(256, 4)
    expect(mercatorUnitsPerMeter(60) / mercatorUnitsPerMeter(0)).toBeCloseTo(2, 6)
  })
})
