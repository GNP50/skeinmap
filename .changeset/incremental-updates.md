---
'skeinmap': minor
---

Incremental updates. `layer.updateScene({ nodes, edges })` brings the layer in line with elements
rewritten in place or added to its scene, at the cost of what changed instead of a full reload. The
new `SceneEditor` moves, adds and removes elements of a scene and keeps the list for it. The pan/zoom
view can hand a drag over (`onDragStart`), to drag nodes, and converts pixels to scene coordinates
(`unproject`).
