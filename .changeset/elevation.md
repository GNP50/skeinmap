---
'skeinmap': minor
---

Elevation. Scenes take `nodeZ`, `edgeZ` and `pathZ`, read from GeoJSON altitudes and from a graph's
`z` attribute, and written back by `sceneToGeoJSON`. Higher elements are drawn, picked and labelled
over lower ones. The MapLibre adapter now supports pitched maps (`maxPitch: 0` is no longer needed)
and lifts elements to their elevation there; `elevationScale` exaggerates it. Custom adapters can
report a perspective view with `Viewport.camera`.
