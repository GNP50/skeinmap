---
'skeinmap': patch
---

Smaller and faster WebAssembly kernels: the `.wasm` file shrinks from 59 kB to 46 kB (22 kB to
17 kB with brotli). On a scene of a million nodes, the picking grid and the levels of detail are
faster to build. At fractional zooms, levels of detail and clusters now use exactly the same
cell width as the TypeScript kernels.
