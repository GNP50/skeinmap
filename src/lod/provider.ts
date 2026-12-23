import { kernels } from '../kernels/index'
import type { LodComputer, LodGeometry, LodLevel } from '../kernels/types'
import { levelLikelyWorth } from './estimate'
import type { LodWorkerRequest, LodWorkerResponse } from './protocol'

/**
 * Hands levels of detail to the layer: computed in a Web Worker when the caller supplies
 * one, otherwise inline on a later task (so the frame that asked is not the one that
 * pays). Asynchronous either way: the layer draws the full scene until a level arrives.
 * The exception is `compute`, for a first frame that has no full scene to draw yet.
 */
export interface LodProvider {
  /** New geometry; outstanding requests for the previous one are dropped. */
  setGeometry(sceneId: number, geometry: LodGeometry): void
  /** `heightZoom`: see `LodComputer.level`. */
  request(sceneId: number, zoom: number, heightZoom?: number): void
  /** The level for `zoom` of the current geometry, now and on this thread; null when it is
   *  not likely to be worth drawing. */
  compute(zoom: number, heightZoom?: number): LodLevel | null
  /** The active kernels changed: use them for the next levels. */
  kernelsChanged(): void
  dispose(): void
}

export function createLodProvider(
  onLevel: (sceneId: number, level: LodLevel) => void,
  makeWorker?: () => Worker,
): LodProvider {
  let worker: Worker | null = null
  let inline: { sceneId: number; geometry: LodGeometry; computer: LodComputer | null } | null = null
  const inFlight: { sceneId: number; zoom: number; heightZoom?: number }[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()

  const dropComputer = () => {
    inline?.computer?.dispose()
    if (inline) inline.computer = null
  }

  /** Created on first use with whichever kernels are active then. */
  const levelOf = (g: NonNullable<typeof inline>, zoom: number, heightZoom?: number): LodLevel => {
    g.computer ??= kernels().createLod(g.geometry)
    return g.computer.level(zoom, undefined, heightZoom)
  }

  const computeInline = (sceneId: number, zoom: number, heightZoom?: number) => {
    const g = inline
    if (!g || g.sceneId !== sceneId) return
    const t = setTimeout(() => {
      timers.delete(t)
      if (inline !== g) return
      onLevel(sceneId, levelOf(g, zoom, heightZoom))
    }, 0)
    timers.add(t)
  }

  if (makeWorker) {
    try {
      worker = makeWorker()
      worker.onmessage = (e: MessageEvent<LodWorkerResponse>) => {
        const { sceneId, level } = e.data
        const i = inFlight.findIndex(
          (r) => r.sceneId === sceneId && r.zoom === level.zoom && r.heightZoom === level.heightZoom,
        )
        if (i >= 0) inFlight.splice(i, 1)
        onLevel(sceneId, level)
      }
      worker.onerror = () => {
        // A worker that cannot load (CSP worker-src, bundler output): compute inline.
        worker?.terminate()
        worker = null
        for (const r of inFlight.splice(0)) computeInline(r.sceneId, r.zoom, r.heightZoom)
      }
    } catch {
      worker = null
    }
  }

  return {
    setGeometry(sceneId, geometry) {
      dropComputer()
      inline = { sceneId, geometry, computer: null }
      if (!worker) return
      // Copies, so the layer keeps its own arrays; the copies are transferred.
      const copy: LodGeometry = {
        nodeCount: geometry.nodeCount,
        unitX: geometry.unitX.slice(0, geometry.nodeCount),
        unitY: geometry.unitY.slice(0, geometry.nodeCount),
        nodeStyle: geometry.nodeStyle.slice(0, geometry.nodeCount),
        edgeCount: geometry.edgeCount,
        edgeFrom: geometry.edgeFrom.slice(0, geometry.edgeCount),
        edgeTo: geometry.edgeTo.slice(0, geometry.edgeCount),
        edgeStyle: geometry.edgeStyle.slice(0, geometry.edgeCount),
        edgePathStart: geometry.edgePathStart?.slice(0, geometry.edgeCount),
        edgePathEnd: geometry.edgePathEnd?.slice(0, geometry.edgeCount),
        unitPX: geometry.unitPX?.slice(),
        unitPY: geometry.unitPY?.slice(),
        unitZ: geometry.unitZ?.slice(0, geometry.nodeCount),
        unitPZ: geometry.unitPZ?.slice(),
        bounds: geometry.bounds,
      }
      const transfer = [
        copy.unitX,
        copy.unitY,
        copy.nodeStyle,
        copy.edgeFrom,
        copy.edgeTo,
        copy.edgeStyle,
        copy.edgePathStart,
        copy.edgePathEnd,
        copy.unitPX,
        copy.unitPY,
        copy.unitZ,
        copy.unitPZ,
      ]
        .filter((a): a is NonNullable<typeof a> => a != null)
        .map((a) => a.buffer as ArrayBuffer)
      const msg: LodWorkerRequest = { type: 'geometry', sceneId, geometry: copy }
      worker.postMessage(msg, transfer)
    },
    request(sceneId, zoom, heightZoom) {
      if (worker) {
        inFlight.push({ sceneId, zoom, heightZoom })
        const msg: LodWorkerRequest = { type: 'level', sceneId, zoom, heightZoom }
        worker.postMessage(msg)
        return
      }
      computeInline(sceneId, zoom, heightZoom)
    },
    compute(zoom, heightZoom) {
      if (!inline || !levelLikelyWorth(inline.geometry, zoom, undefined, heightZoom)) return null
      const level = levelOf(inline, zoom, heightZoom)
      // The worker makes the next ones: do not hold a second copy of the geometry for it.
      if (worker) dropComputer()
      return level
    },
    kernelsChanged: dropComputer,
    dispose() {
      worker?.terminate()
      worker = null
      for (const t of timers) clearTimeout(t)
      timers.clear()
      dropComputer()
      inline = null
    },
  }
}
