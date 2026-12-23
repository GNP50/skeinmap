import type { NodeStyle, SceneStyles } from './styles'

/**
 * Icons of node styles. Each one is drawn once into a square tile, tinted if the style asks
 * for it; both backends then draw the tiles, so an icon looks the same on either.
 *
 * @module
 */

/** What an icon can be: a URL (`data:` included) or anything a canvas can draw. */
export type IconSource = string | HTMLImageElement | HTMLCanvasElement | ImageBitmap | OffscreenCanvas

/** Side of a tile in pixels. */
export const ICON_TILE = 128

/** An icon smaller than this on screen (CSS pixels) is left out: only the disc is drawn. */
export const MIN_ICON_PX = 6

/** Side of a style's icon as a fraction of the disc's diameter; 0 without an icon. */
export function iconScaleOf(style: NodeStyle): number {
  // 0.7: the largest square that fits inside the disc.
  return style.icon ? (style.iconScale ?? 0.7) : 0
}

export interface IconTiles {
  /** One tile per node style; null without an icon, or until its image has loaded. */
  get(styles: SceneStyles): (HTMLCanvasElement | null)[]
}

interface Entry {
  /** Null while loading, and for good if that fails. */
  image: Exclude<IconSource, string> | null
  tiles: Map<string, HTMLCanvasElement | null>
}

/** Tiles for one layer. `onLoad` is called when an image that was not ready arrives. */
export function createIconTiles(onLoad: () => void): IconTiles {
  let entries = new Map<IconSource, Entry>()

  const open = (source: IconSource): Entry => {
    const entry: Entry = { image: null, tiles: new Map() }
    let img: HTMLImageElement
    if (typeof source === 'string') {
      img = new Image()
      // WebGL refuses pixels of another origin unless they were requested with CORS.
      img.crossOrigin = 'anonymous'
      img.src = source
    } else if ('naturalWidth' in source) img = source
    else {
      entry.image = source
      return entry
    }
    if (img.complete && img.naturalWidth > 0) entry.image = img
    else {
      img.addEventListener(
        'load',
        () => {
          entry.image = img
          onLoad()
        },
        { once: true },
      )
    }
    return entry
  }

  return {
    get(styles) {
      // Only what this table uses is kept.
      const kept = new Map<IconSource, Entry>()
      const out = styles.nodes.map((s) => {
        if (!s?.icon) return null
        const entry = kept.get(s.icon) ?? entries.get(s.icon) ?? open(s.icon)
        kept.set(s.icon, entry)
        if (!entry.image) return null
        const color = s.iconColor ?? ''
        let tile = entry.tiles.get(color)
        if (tile === undefined) {
          tile = drawTile(entry.image, color)
          entry.tiles.set(color, tile)
        }
        return tile
      })
      entries = kept
      return out
    },
  }
}

/** The image, centred and fitted in a tile; with a colour, its opaque part in that colour. */
function drawTile(image: Exclude<IconSource, string>, color: string): HTMLCanvasElement | null {
  const tile = document.createElement('canvas')
  tile.width = tile.height = ICON_TILE
  const c = tile.getContext('2d')
  const iw = 'naturalWidth' in image ? image.naturalWidth : image.width
  const ih = 'naturalHeight' in image ? image.naturalHeight : image.height
  if (!c || !(iw > 0 && ih > 0)) return null
  // One pixel stays clear on every side, so that edges fade out instead of being cut.
  const fit = (ICON_TILE - 2) / Math.max(iw, ih)
  const w = iw * fit
  const h = ih * fit
  c.imageSmoothingQuality = 'high'
  c.drawImage(image, (ICON_TILE - w) / 2, (ICON_TILE - h) / 2, w, h)
  if (color) {
    c.globalCompositeOperation = 'source-in'
    c.fillStyle = color
    c.fillRect(0, 0, ICON_TILE, ICON_TILE)
  }
  return tile
}
