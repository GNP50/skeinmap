---
'skeinmap': minor
---

Level of detail in pitched views with elevations. It used to switch off as soon as heights showed,
drawing the whole scene; elements are now binned by height too. The level follows the perspective,
so the foreground and high elements stay sharp at any pitch. `LodComputer.level` and `lodFits` take
an optional `heightZoom`, and `LodGeometry` optional `unitZ` and `unitPZ`.
