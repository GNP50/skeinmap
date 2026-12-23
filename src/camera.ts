import type { Viewport } from './adapter'

/**
 * The perspective of a pitched view, on the CPU. The vertex shaders in `render/webgl.ts`
 * do the same arithmetic; keep them in step.
 *
 * @module
 */

/** A point in view space: pixels right of and below the anchor, and its depth. */
export interface ViewPoint {
  x: number
  y: number
  /** Distance from the camera along its axis, in pixels. */
  w: number
}

/** Points closer to the camera than `distance / NEAR` (or behind it) are clipped. */
export const NEAR = 50

/** Projects units to view space and view space to container pixels. */
export interface Camera {
  near: number
  /** The unit position `(ux, uy)` at height `uz` (units) in view space. */
  toView(ux: number, uy: number, uz: number, out: ViewPoint): void
  /** Container pixel of a view-space coordinate at depth `w`. */
  screenX(x: number, w: number): number
  screenY(y: number, w: number): number
}

/** The camera of `view`, or null when it has none. `zScale` multiplies heights. */
export function cameraOf(view: Viewport, zScale: number): Camera | null {
  const c = view.camera
  if (!c) return null
  const { k, centerX, centerY } = view
  const rotation = view.rotation ?? 0
  const cos = Math.cos(rotation) * k
  const sin = Math.sin(rotation) * k
  const cosP = Math.cos(c.pitch)
  const sinP = Math.sin(c.pitch)
  const [ax, ay] = anchorOf(view)
  const d = c.distance
  const base = c.elevation ?? 0
  return {
    near: d / NEAR,
    toView(ux, uy, uz, out) {
      const dx = ux - centerX
      const dy = uy - centerY
      const y = sin * dx + cos * dy
      const h = (uz * zScale - base) * k
      out.x = cos * dx - sin * dy
      out.y = y * cosP - h * sinP
      out.w = d - y * sinP - h * cosP
    },
    screenX: (x, w) => (x * d) / w + ax,
    screenY: (y, w) => (y * d) / w + ay,
  }
}

/** Container pixel at which the view's centre is drawn. */
export function anchorOf(view: Viewport): [number, number] {
  return [view.camera?.x ?? view.width / 2, view.camera?.y ?? view.height / 2]
}

/**
 * The screen segment `[ax, ay, bx, by]` between two view-space points, cut where it
 * passes the near plane; null when none of it is in front of the camera.
 */
export function clipSegment(cam: Camera, a: ViewPoint, b: ViewPoint): [number, number, number, number] | null {
  const n = cam.near
  // Written so that NaN fails it.
  if (!(a.w >= n || b.w >= n)) return null
  const cut = (p: ViewPoint, q: ViewPoint): [number, number] => {
    if (p.w >= n) return [cam.screenX(p.x, p.w), cam.screenY(p.y, p.w)]
    const t = (n - p.w) / (q.w - p.w)
    return [cam.screenX(p.x + (q.x - p.x) * t, n), cam.screenY(p.y + (q.y - p.y) * t, n)]
  }
  return [...cut(a, b), ...cut(b, a)]
}

/**
 * How many times larger than at the view's centre the scene can appear in it: at the bottom
 * edge, `top` (units, heights already scaled) being its highest point. At least 1, and
 * {@link NEAR} at most, once the scene reaches up to the camera.
 */
export function magnification(view: Viewport, top: number): number {
  const c = view.camera
  if (!c) return 1
  const cosP = Math.cos(c.pitch)
  // What is left of the camera's altitude above the highest point.
  const room = 1 - ((top - (c.elevation ?? 0)) * view.k) / (c.distance * cosP)
  if (!(cosP > 0 && room > 0)) return NEAR
  const ground = 1 + ((view.height - anchorOf(view)[1]) * Math.tan(c.pitch)) / c.distance
  return Math.min(NEAR, Math.max(1, ground / room))
}

/** How far from the centre the ground is visible, in units (Infinity past the horizon). */
export function groundReach(view: Viewport): number {
  const flat = Math.hypot(view.width, view.height) / 2 / view.k
  const c = view.camera
  if (!c || c.pitch === 0) return flat
  const [ax, ay] = anchorOf(view)
  const up = c.distance * Math.cos(c.pitch) - ay * Math.sin(c.pitch)
  if (up <= 0) return Infinity
  const y = (ay * c.distance) / up
  const x = (Math.max(ax, view.width - ax) * (c.distance + y * Math.sin(c.pitch))) / c.distance
  return Math.max(flat, Math.hypot(x, y) / view.k)
}
