---
'skeinmap': patch
---

Faster first frame for large scenes on WebGL2. With the WebAssembly kernels loaded, a zoomed-out
scene is first drawn from its level of detail instead of in full, and the full scene is uploaded
right after. Levels of detail also survive a change of kernels instead of being computed again.
