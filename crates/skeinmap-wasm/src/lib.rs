//! WebAssembly kernels for skeinmap.
//!
//! Every function mirrors its TypeScript counterpart in `src/kernels/ts.ts` operation for
//! operation, so both produce the same output (the test suite compares them). The pure
//! Rust kernels live in their own modules and are tested on the host with `cargo test`;
//! this file only adds the thin `wasm-bindgen` layer used by `src/kernels/wasm.ts`.

/// Marks a named phase of a kernel. It expands to nothing here; the native profiling
/// harness in `crates/skeinmap-profile` compiles the same modules with a `phase!` that
/// opens a spanscope span until the end of the enclosing block.
macro_rules! phase {
    ($name:literal) => {};
}

pub mod cluster;
pub mod grid;
pub mod lod;
pub mod mercator;
pub mod simplify;
mod table;

use wasm_bindgen::prelude::*;

/// Spherical Mercator: longitude/latitude in degrees into units (world 256).
#[wasm_bindgen]
pub fn project_mercator(xs: &[f64], ys: &[f64], out_x: &mut [f64], out_y: &mut [f64]) {
    mercator::project_mercator(xs, ys, out_x, out_y);
}

/// Douglas–Peucker over the ranges `[starts[e], ends[e])`, marking kept points in `keep`.
#[wasm_bindgen]
pub fn simplify_paths(xs: &[f64], ys: &[f64], starts: &[u32], ends: &[u32], tolerance: f64, keep: &mut [u8]) {
    simplify::simplify_paths(xs, ys, starts, ends, tolerance, keep);
}

/// Geometry held in WASM memory between level-of-detail calls.
#[wasm_bindgen]
pub struct LodGeometry {
    inner: lod::Geometry,
}

#[wasm_bindgen]
impl LodGeometry {
    /// Empty path arrays mean no routed edges, empty heights mean 0. `bx0, by0, bx1, by1` are
    /// the left, top, right and bottom of the bounds the cells are counted from.
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        unit_x: Vec<f64>,
        unit_y: Vec<f64>,
        node_style: Vec<u8>,
        edge_from: Vec<u32>,
        edge_to: Vec<u32>,
        edge_style: Vec<u8>,
        path_start: Vec<u32>,
        path_end: Vec<u32>,
        unit_px: Vec<f64>,
        unit_py: Vec<f64>,
        unit_z: Vec<f64>,
        unit_pz: Vec<f64>,
        bx0: f64,
        by0: f64,
        bx1: f64,
        by1: f64,
    ) -> LodGeometry {
        LodGeometry {
            inner: lod::Geometry::new(lod::GeometryInput {
                unit_x,
                unit_y,
                node_style,
                edge_from,
                edge_to,
                edge_style,
                path_start,
                path_end,
                unit_px,
                unit_py,
                unit_z,
                unit_pz,
                bounds: [bx0, by0, bx1, by1],
            }),
        }
    }

    /// The level with cells `cell` units wide and, if `layer` is above 0, `layer` units tall: `[nodes, seg_edge, seg_p0, seg_p1]`, the last
    /// two as the bits of `i32`s.
    pub fn level(&self, cell: f64, layer: f64) -> Arrays {
        let l = self.inner.level(cell, layer);
        let bits = |v: Vec<i32>| v.into_iter().map(|p| p as u32).collect();
        Arrays::new([l.nodes, l.seg_edge, bits(l.seg_p0), bits(l.seg_p1)], [])
    }
}

/// The arrays a kernel returns. One type for every kernel: each exported function that
/// returns an array costs a few hundred bytes of binary.
#[wasm_bindgen]
pub struct Arrays {
    u32s: Vec<Vec<u32>>,
    f64s: Vec<Vec<f64>>,
}

impl Arrays {
    fn new<const U: usize, const F: usize>(u32s: [Vec<u32>; U], f64s: [Vec<f64>; F]) -> Arrays {
        Arrays {
            u32s: u32s.into(),
            f64s: f64s.into(),
        }
    }
}

#[wasm_bindgen]
impl Arrays {
    /// Moves integer array `i` out (a second call, or an unknown `i`, returns it empty).
    pub fn take_u32(&mut self, i: usize) -> Vec<u32> {
        self.u32s.get_mut(i).map(std::mem::take).unwrap_or_default()
    }
    /// Moves float array `i` out (a second call, or an unknown `i`, returns it empty).
    pub fn take_f64(&mut self, i: usize) -> Vec<f64> {
        self.f64s.get_mut(i).map(std::mem::take).unwrap_or_default()
    }
}

/// A scene topology held in WASM memory between hit-test grid builds.
#[wasm_bindgen]
pub struct GridBuilder {
    node_count: usize,
    edge_from: Vec<u32>,
    edge_to: Vec<u32>,
}

#[wasm_bindgen]
impl GridBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new(node_count: u32, edge_from: Vec<u32>, edge_to: Vec<u32>) -> GridBuilder {
        GridBuilder {
            node_count: node_count as usize,
            edge_from,
            edge_to,
        }
    }

    /// The grid over the window `(x0, y0)–(x1, y1)` with cells `cell` wide. `edge_box`
    /// holds `[x0, y0, x1, y1]` per edge (NaN in slot 0 for a straight edge), or nothing.
    /// Returns `[[cols, rows], node_start, node_items, edge_start, edge_items, long_edges]`.
    #[allow(clippy::too_many_arguments)]
    pub fn build(
        &self,
        proj_x: &[f64],
        proj_y: &[f64],
        edge_box: &[f64],
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        cell: f64,
    ) -> Arrays {
        let g = grid::build_grid(
            self.node_count,
            &self.edge_from,
            &self.edge_to,
            proj_x,
            proj_y,
            edge_box,
            grid::Window { x0, y0, x1, y1 },
            cell,
        );
        Arrays::new(
            [
                vec![g.cols, g.rows],
                g.node_start,
                g.node_items,
                g.edge_start,
                g.edge_items,
                g.long_edges,
            ],
            [],
        )
    }
}

/// Polylines held in WASM memory between simplifications (copied once).
#[wasm_bindgen]
pub struct PathSet(simplify::PathSet);

#[wasm_bindgen]
impl PathSet {
    /// Points `xs`/`ys`, ranges `[starts[e], ends[e])`.
    #[wasm_bindgen(constructor)]
    pub fn new(xs: Vec<f64>, ys: Vec<f64>, starts: Vec<u32>, ends: Vec<u32>) -> PathSet {
        PathSet(simplify::PathSet::new(xs, ys, starts, ends))
    }

    /// Whether the ranges cover `lo ..` without a gap, inside the points: then `simplify`
    /// applies, otherwise `simplify_into`.
    #[wasm_bindgen(getter)]
    pub fn contiguous(&self) -> bool {
        self.0.contiguous()
    }

    /// First covered point index.
    #[wasm_bindgen(getter)]
    pub fn lo(&self) -> u32 {
        self.0.lo() as u32
    }

    /// The keep mask of the covered span, to copy into the caller's mask at `lo`.
    pub fn simplify(&self, tolerance: f64) -> Vec<u8> {
        self.0.simplify(tolerance)
    }

    /// Writes the keep mask into `keep` directly (any layout).
    pub fn simplify_into(&self, tolerance: f64, keep: &mut [u8]) {
        self.0.simplify_into(tolerance, keep);
    }
}

/// Positions held in WASM memory between clusterings (copied once).
#[wasm_bindgen]
pub struct Clusterer(cluster::Clusterer);

#[wasm_bindgen]
impl Clusterer {
    /// `count` nodes; `bx0, by0, bx1, by1` are the bounds the cells are counted from.
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        unit_x: Vec<f64>,
        unit_y: Vec<f64>,
        node_style: Vec<u8>,
        count: u32,
        bx0: f64,
        by0: f64,
        bx1: f64,
        by1: f64,
    ) -> Clusterer {
        Clusterer(cluster::Clusterer::new(
            unit_x,
            unit_y,
            node_style,
            count as usize,
            [bx0, by0, bx1, by1],
        ))
    }

    /// The clusters with cells `cell` units wide: `[cluster_of, count]` and `[x, y]`.
    pub fn level(&self, cell: f64) -> Arrays {
        let l = self.0.level(cell);
        Arrays::new([l.cluster_of, l.count], [l.x, l.y])
    }
}
