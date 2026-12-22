import type * as MapLibre from 'maplibre-gl'
import type { AdapterEvents, LayerElements, MapAdapter, Viewport } from '../adapter'
import { createGraphLayer, type GraphLayer, type GraphLayerOptions } from '../layer'
import { MERCATOR, mercatorUnit, mercatorUnitsPerMeter } from '../projection'
import { sceneBounds, type Scene } from '../scene'

/**
 * MapLibre GL adapter. The canvases sit above the map's own canvas in its canvas
 * container and are repainted on every map `render` event, so they stay in step during
 * animated pans, zooms and rotations.
 *
 * Supported: any zoom (fractional), bearing (rotation), pitch, map padding. In a pitched
 * view, elements with an elevation (`Scene.nodeZ`, metres) are lifted off the ground; they
 * are drawn over the map, so terrain and extruded buildings do not hide them. Not
 * supported: the globe projection and camera roll. Set the layer's
 * `worldCopies` option to repeat the scene left and right of the main world, as MapLibre
 * repeats its tiles.
 *
 * `maplibre-gl` is not imported here (types only), so this entry adds nothing to your
 * bundle beyond the adapter itself.
 *
 * @module
 */

/** MapLibre's default vertical field of view, for versions that cannot be asked. */
const DEFAULT_FOV = 36.87

const scratchX = new Float64Array(1)
const scratchY = new Float64Array(1)

/** A {@link MapAdapter} for a MapLibre GL map. Scene coordinates are longitude/latitude. */
export function maplibreAdapter(map: MapLibre.Map): MapAdapter {
  return {
    projection: MERCATOR,
    cursorTarget: map.getCanvas(),
    getViewport(): Viewport {
      const canvas = map.getCanvas()
      const width = canvas.clientWidth || map.getContainer().clientWidth
      const height = canvas.clientHeight || map.getContainer().clientHeight
      const zoom = map.getZoom()
      // Map padding moves the centre, and the camera's axis with it, off the container's middle.
      const c = map.getCenter()
      const pad = map.getPadding()
      const fov = map.getVerticalFieldOfView?.() ?? DEFAULT_FOV
      mercatorUnit(c.lng, c.lat, scratchX, scratchY, 0)
      return {
        width,
        height,
        // MapLibre's world is 512 px at zoom 0; a unit is a pixel of a 256 px world.
        k: Math.pow(2, zoom + 1),
        centerX: scratchX[0],
        centerY: scratchY[0],
        rotation: (-map.getBearing() * Math.PI) / 180,
        zoom,
        camera: {
          pitch: (map.getPitch() * Math.PI) / 180,
          distance: height / 2 / Math.tan((fov * Math.PI) / 360),
          x: (width + (pad.left ?? 0) - (pad.right ?? 0)) / 2,
          y: (height + (pad.top ?? 0) - (pad.bottom ?? 0)) / 2,
          elevation: (map.getCenterElevation?.() ?? 0) * mercatorUnitsPerMeter(c.lat),
        },
      }
    },
    attach(elements: LayerElements, events: AdapterEvents) {
      const host = map.getCanvasContainer()
      host.appendChild(elements.base)
      host.appendChild(elements.overlay)
      const container = map.getContainer()
      container.appendChild(elements.tooltip)

      const onView = () => events.view()
      const onMove = (e: MapLibre.MapMouseEvent) => events.pointerMove(e.point.x, e.point.y)
      const onOut = () => events.pointerLeave()
      const onClick = (e: MapLibre.MapMouseEvent) => {
        if (events.click(e.point.x, e.point.y)) e.preventDefault()
      }
      map.on('render', onView)
      map.on('resize', onView)
      map.on('mousemove', onMove)
      map.on('mouseout', onOut)
      map.on('click', onClick)
      return () => {
        map.off('render', onView)
        map.off('resize', onView)
        map.off('mousemove', onMove)
        map.off('mouseout', onOut)
        map.off('click', onClick)
      }
    },
  }
}

/** Shorthand for `createGraphLayer(maplibreAdapter(map), options)`. */
export function addGraphLayer(map: MapLibre.Map, options: GraphLayerOptions): GraphLayer {
  return createGraphLayer(maplibreAdapter(map), options)
}

export interface FitOptions {
  /** Pixels kept free around the content. Default 40. */
  padding?: number
  /** Cap the zoom; a single point is shown at this zoom (default 8). */
  maxZoom?: number
  /** Animation duration in ms (0 jumps). Default 0. */
  duration?: number
}

/** Fit the map to a scene's nodes and paths. Returns false for an empty scene. */
export function fitScene(map: MapLibre.Map, scene: Scene, options: FitOptions = {}): boolean {
  const b = sceneBounds(scene)
  if (!b) return false
  const [x0, y0, x1, y1] = b
  const { padding = 40, maxZoom, duration = 0 } = options
  if (x0 === x1 && y0 === y1) {
    map.jumpTo({ center: [x0, y0], zoom: maxZoom ?? 8 })
    return true
  }
  map.fitBounds(
    [
      [x0, y0],
      [x1, y1],
    ],
    { padding, duration, ...(maxZoom !== undefined ? { maxZoom } : {}) },
  )
  return true
}
