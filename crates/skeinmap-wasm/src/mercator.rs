//! Spherical Mercator, mirroring `projectMercatorTs`.

use std::f64::consts::PI;

/// Latitude beyond which Mercator is clamped (degrees), as in `src/projection.ts`.
pub const MAX_MERCATOR_LAT: f64 = 85.0511287798;
/// Width and height of the Mercator world in units.
pub const MERCATOR_WORLD: f64 = 256.0;

const DEG: f64 = PI / 180.0;
const INV_4PI: f64 = 1.0 / (4.0 * PI);

/// `f64::sin` for `|x| < π/2`, bit for bit what the WebAssembly target's `sin` returns
/// there (FreeBSD's `s_sin.c`, through musl). A clamped latitude never leaves that range,
/// and the general function brings several kilobytes of argument reduction for huge angles.
///
/// ```text
/// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
/// Developed at SunPro, a Sun Microsystems, Inc. business.
/// Permission to use, copy, modify, and distribute this software is freely granted,
/// provided that this notice is preserved.
/// ```
#[allow(clippy::excessive_precision)]
fn sin_quadrant(x: f64) -> f64 {
    const S1: f64 = -1.66666666666666324348e-01;
    const S2: f64 = 8.33333333332248946124e-03;
    const S3: f64 = -1.98412698298579493134e-04;
    const S4: f64 = 2.75573137070700676789e-06;
    const S5: f64 = -2.50507602534068634195e-08;
    const S6: f64 = 1.58969099521155010221e-10;
    const C1: f64 = 4.16666666666666019037e-02;
    const C2: f64 = -1.38888888888741095749e-03;
    const C3: f64 = 2.48015872894767294178e-05;
    const C4: f64 = -2.75573143513906633035e-07;
    const C5: f64 = 2.08757232129817482790e-09;
    const C6: f64 = -1.13596475577881948265e-11;
    /// π/2 in two parts: its first 33 bits, and the rest.
    const PIO2_HI: f64 = 1.57079632673412561417e+00;
    const PIO2_LO: f64 = 6.07710050650619224932e-11;

    let a = x.abs();
    // The reference compares the high word only: |x| up to about π/4.
    if (a.to_bits() >> 32) as u32 <= 0x3fe9_21fb {
        let z = x * x;
        let w = z * z;
        let r = S2 + z * (S3 + z * S4) + z * w * (S5 + z * S6);
        return x + z * x * (S1 + z * r);
    }
    // sin(a) = cos(a − π/2), with a − π/2 = y0 + y1.
    let d = a - PIO2_HI;
    let y0 = d - PIO2_LO;
    let y1 = (d - y0) - PIO2_LO;
    let z = y0 * y0;
    let w = z * z;
    let r = z * (C1 + z * (C2 + z * C3)) + w * w * (C4 + z * (C5 + z * C6));
    let half = 0.5 * z;
    let w = 1.0 - half;
    (w + (((1.0 - w) - half) + (z * r - y0 * y1))).copysign(x)
}

/// Projects `(xs[i], ys[i])` (longitude, latitude in degrees) into units for every index
/// that all four slices share.
pub fn project_mercator(xs: &[f64], ys: &[f64], out_x: &mut [f64], out_y: &mut [f64]) {
    phase!("mercator::project");
    let n = xs.len().min(ys.len()).min(out_x.len()).min(out_y.len());
    for i in 0..n {
        let lat = ys[i];
        // `lat > MAX ? MAX : lat < -MAX ? -MAX : lat`, NaN included.
        let clamped = lat.clamp(-MAX_MERCATOR_LAT, MAX_MERCATOR_LAT);
        let sin = sin_quadrant(clamped * DEG);
        out_x[i] = MERCATOR_WORLD * (0.5 + xs[i] / 360.0);
        out_y[i] = MERCATOR_WORLD * (0.5 - ((1.0 + sin) / (1.0 - sin)).ln() * INV_4PI);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(lon: f64, lat: f64) -> (f64, f64) {
        let mut ox = [0.0];
        let mut oy = [0.0];
        project_mercator(&[lon], &[lat], &mut ox, &mut oy);
        (ox[0], oy[0])
    }

    #[test]
    fn sine_matches_the_standard_library() {
        for i in -9_000..=9_000 {
            let x = f64::from(i) * 0.01 * DEG;
            assert!((sin_quadrant(x) - x.sin()).abs() <= f64::EPSILON, "sin({x})");
        }
        assert!(sin_quadrant(f64::NAN).is_nan());
    }

    #[test]
    fn origin_maps_to_world_centre() {
        assert_eq!(one(0.0, 0.0), (128.0, 128.0));
    }

    #[test]
    fn longitude_is_linear() {
        assert_eq!(one(-180.0, 0.0).0, 0.0);
        assert_eq!(one(180.0, 0.0).0, 256.0);
        assert_eq!(one(90.0, 0.0).0, 192.0);
    }

    #[test]
    fn latitude_is_clamped() {
        let (_, top) = one(0.0, 89.9);
        let (_, edge) = one(0.0, MAX_MERCATOR_LAT);
        assert_eq!(top, edge);
        assert!(top.abs() < 1e-6, "top of the world is y = 0, got {top}");
        let (_, bottom) = one(0.0, -90.0);
        assert!((bottom - 256.0).abs() < 1e-6);
    }

    #[test]
    fn nan_propagates_and_lengths_are_respected() {
        let (x, y) = one(f64::NAN, f64::NAN);
        assert!(x.is_nan() && y.is_nan());
        let mut ox = [7.0; 3];
        let mut oy = [7.0; 3];
        project_mercator(&[0.0, 0.0], &[0.0, 0.0], &mut ox, &mut oy);
        assert_eq!(ox, [128.0, 128.0, 7.0]);
        project_mercator(&[], &[], &mut [], &mut []);
    }
}
