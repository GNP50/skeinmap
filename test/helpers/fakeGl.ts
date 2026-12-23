/**
 * A WebGL2 context that keeps buffers and vertex arrays for real and draws nothing: each
 * instanced draw is recorded as the attribute values its instances would have.
 */
export interface Draw {
  /** Attribute 0's buffer length tells quads (nodes, edges) from triangles (arrows). */
  kind: 'nodes' | 'edges' | 'arrows'
  /** Per instance, the values of attributes 1 and up, in order of location. */
  rows: number[][]
}

interface Attribute {
  buffer: { bytes: Uint8Array }
  size: number
  type: string
  stride: number
  offset: number
}

type Vao = Map<number, Attribute & { on: boolean }>

export class FakeGl {
  draws: Draw[] = []
  /** Bytes sent to buffers. */
  uploaded = 0
  private bound: { bytes: Uint8Array } | null = null
  private readonly noVao: Vao = new Map()
  private vao: Vao = this.noVao
  private program: { sources: string[] } | null = null

  static create(): FakeGl & WebGL2RenderingContext {
    return new Proxy(new FakeGl(), {
      get(target, key) {
        if (key in target) return (target as unknown as Record<PropertyKey, unknown>)[key]
        // Constants are their own names; anything else does nothing.
        return typeof key === 'string' && /^[A-Z][A-Z0-9_]+$/.test(key) ? key : () => null
      },
    }) as FakeGl & WebGL2RenderingContext
  }

  isContextLost = () => false
  createShader = () => ({})
  createProgram = () => ({ sources: [] as string[] })
  shaderSource = (shader: { source?: string }, source: string) => {
    shader.source = source
  }
  attachShader = (program: { sources: string[] }, shader: { source: string }) => {
    program.sources.push(shader.source)
  }
  getShaderParameter = () => true
  getProgramParameter = () => true
  useProgram = (program: { sources: string[] }) => {
    this.program = program
  }

  createBuffer = () => ({ bytes: new Uint8Array(0) })
  bindBuffer = (_target: unknown, buffer: { bytes: Uint8Array }) => {
    this.bound = buffer
  }
  bufferData = (_target: unknown, data: number | ArrayBufferView) => {
    if (typeof data === 'number') this.bound!.bytes = new Uint8Array(data)
    else {
      this.bound!.bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
      this.uploaded += data.byteLength
    }
  }
  bufferSubData = (_target: unknown, at: number, data: ArrayBufferView) => {
    if (at + data.byteLength > this.bound!.bytes.length) throw new Error('bufferSubData past the end of the buffer')
    this.bound!.bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), at)
    this.uploaded += data.byteLength
  }

  createVertexArray = (): Vao => new Map()
  bindVertexArray = (vao: Vao | null) => {
    this.vao = vao ?? this.noVao
  }
  private enable(loc: number, on: boolean) {
    const a = this.vao.get(loc)
    if (a) a.on = on
    else if (on)
      this.vao.set(loc, { buffer: { bytes: new Uint8Array(0) }, size: 0, type: '', stride: 0, offset: 0, on })
  }
  enableVertexAttribArray = (loc: number) => this.enable(loc, true)
  disableVertexAttribArray = (loc: number) => this.enable(loc, false)
  vertexAttribPointer = (
    loc: number,
    size: number,
    type: string,
    _normalized: boolean,
    stride: number,
    offset: number,
  ) => {
    this.vao.set(loc, { buffer: this.bound!, size, type, stride, offset, on: this.vao.get(loc)?.on ?? false })
  }
  vertexAttribIPointer = (loc: number, size: number, type: string, stride: number, offset: number) =>
    this.vertexAttribPointer(loc, size, type, false, stride, offset)

  drawArraysInstanced = (_mode: string, _first: number, vertices: number, count: number) => {
    const rows: number[][] = []
    for (let i = 0; i < count; i++) {
      const row: number[] = []
      for (let loc = 1; loc <= 6; loc++) {
        const a = this.vao.get(loc)
        if (!a?.on) {
          row.push(0)
          continue
        }
        const width = a.type === 'FLOAT' ? 4 : 1
        const at = i * (a.stride || a.size * width) + a.offset
        if (at + a.size * width > a.buffer.bytes.length) throw new Error(`attribute ${loc} read past its buffer`)
        const view = new DataView(a.buffer.bytes.buffer, a.buffer.bytes.byteOffset)
        for (let c = 0; c < a.size; c++)
          row.push(width === 4 ? view.getFloat32(at + c * 4, true) : view.getUint8(at + c))
      }
      rows.push(row)
    }
    const isNodes = this.program!.sources.some((s) => s.includes('u_strokeW'))
    this.draws.push({ kind: vertices === 3 ? 'arrows' : isNodes ? 'nodes' : 'edges', rows })
  }

  /** The instances of `kind` drawn since the last {@link reset}, in order. */
  rows(kind: Draw['kind']): number[][] {
    return this.draws.filter((d) => d.kind === kind).flatMap((d) => d.rows)
  }
  reset(): void {
    this.draws = []
    this.uploaded = 0
  }
}
