# Labels

The layer can name nodes, with text centred above the disc, and edges, with text along the
line. Both have a halo so they read over any background. Labels are placed greedily on an occupancy grid, so a sparse view names every
node and a dense one only what fits without overlapping.

```ts
createGraphLayer(adapter, {
  scene,
  styles,
  nodeLabel: (i) => names[i], // null for no label
  labelPriority: (i) => (isHub[i] ? 2 : 1),
  labelFont: '12px Inter, system-ui, sans-serif',
  edgeLabel: (e) => `${km[e]} km`, // along the line, where it fits
  overlayColors: { text: '#111', halo: 'rgba(255,255,255,0.92)' },
})

layer.setOptions({ labels: false }) // toggle without rebuilding anything
```

## Priority

`labelPriority(index)` (default 1 for every node) decides who wins a collision and who is
considered at all:

| Priority | Behaviour                                                                               |
| -------- | --------------------------------------------------------------------------------------- |
| `≥ 2`    | Drawn **bold**. Stays a candidate in dense views (see the limits below)                 |
| `1`      | Normal                                                                                  |
| `≤ 0`    | Only named when the view is sparse: when the nodes in view are no more than `maxLabels` |

Higher priorities are placed first; ties go to the node with the higher
[elevation](./scene.md#elevation), then keep scene order. A label whose box overlaps one
already placed is dropped for this frame.

A typical scheme: `0` for filler nodes you never want to crowd the view, `1` for ordinary
nodes, `2` for hubs or anything highlighted, `3` for the current selection so it always
wins.

## Placement

For every node inside the viewport the layer asks for its text (`nodeLabel`), measures it
(widths are cached per string and weight), and hands the candidates to `placeLabels`:

- The view is divided into 8 px cells.
- Candidates are visited in priority order. Each claims the cells its box covers — the text
  width plus 3 px each side, 14 px high above the baseline — if they are all free;
  otherwise it is skipped.
- Placement stops after `maxLabels` labels.

`placeLabels(candidates, options)` is exported and pure (no canvas, no DOM), so the same
decluttering can drive labels you draw yourself, for example HTML markers.

## Edges

`edgeLabel(index)` returns the text of an edge, or null for none. It is drawn just above the
line, turned with it and always reading left to right:

- It is centred on the longest part of the edge in view, so a long edge keeps its label while you
  zoom into it.
- On a routed edge it goes where the line is straight enough for the text: the middle, or else a
  quarter or three quarters of the way.
- An edge too short on screen for its text, between the discs at its ends, has no label. They appear
  as you zoom in.

`edgeLabelPriority(index)` works like `labelPriority`, on the same scale. Nodes and edges share the
occupancy grid and `maxLabels`; at equal priority nodes are placed first.

```ts
createGraphLayer(adapter, {
  scene,
  styles,
  nodeLabel: (i) => names[i],
  edgeLabel: (e) => (isBackbone[e] ? lineNames[e] : null),
  edgeLabelPriority: (e) => (e === selectedEdge ? 3 : 1),
})
```

For labels of your own, `placeLabels` takes an `angle` per candidate.

## Limits

| Option               | Default             | Meaning                                                                                                        |
| -------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `maxLabels`          | 220                 | Labels per frame at most, nodes and edges together                                                             |
| `maxLabelCandidates` | 3000                | Past this many nodes in view, only priority ≥ 2 nodes are candidates; the same for edges, counted on their own |
| `labels`             | `true`              | Draw labels at all                                                                                             |
| `labelFont`          | `11px system-ui, …` | CSS font; the weight (500 or 700) is prepended                                                                 |

Labels are drawn on the 2D overlay canvas and recomputed on every paint of the overlay,
which includes every pan and zoom step. Finding the nodes in view is a pass over all node
positions, and `edgeLabel` adds one over all edges, so with hundreds of thousands of nodes labels become a noticeable part of each frame,
independent of the drawing backend. If that matters, return `null` from `nodeLabel` for nodes that will
never be named, give most nodes priority `0`, or turn labels off while the user is
navigating.

Longer descriptions belong in tooltips (see [Picking](./picking.md#tooltips)).
