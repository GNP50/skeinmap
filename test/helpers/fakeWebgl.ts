import { installFakeCanvas } from './fakeCanvas'

/** Instances asked for by each instanced draw call, in order. */
export const draws: number[] = []

/**
 * A WebGL2 context that accepts everything and draws nothing, on top of `installFakeCanvas`:
 * enough for the layer to run its WebGL backend and for a test to see what it draws.
 */
export function installFakeWebgl(): void {
  installFakeCanvas()
  const proto = HTMLCanvasElement.prototype as unknown as {
    getContext(this: HTMLCanvasElement, kind: string): unknown
  }
  const get2d = proto.getContext
  const contexts = new WeakMap<HTMLCanvasElement, unknown>()
  proto.getContext = function (this: HTMLCanvasElement, kind: string) {
    if (kind !== 'webgl2') return get2d.call(this, kind)
    let c = contexts.get(this)
    if (!c) {
      c = new Proxy(
        {},
        {
          get(_, name) {
            if (name === 'isContextLost') return () => false
            if (name === 'getExtension') return () => null
            if (name === 'drawArraysInstanced') return (...a: number[]) => void draws.push(a[3])
            // Constants are upper case; every other method returns something truthy.
            return /^[A-Z0-9_]+$/.test(String(name)) ? 1 : () => ({})
          },
        },
      )
      contexts.set(this, c)
    }
    return c
  }
}
