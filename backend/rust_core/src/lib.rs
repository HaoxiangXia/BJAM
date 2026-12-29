use std::collections::{HashMap, VecDeque};
use std::f64::consts::{FRAC_1_SQRT_2, TAU};
use std::fmt::Write as _;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use flate2::write::ZlibEncoder;
use flate2::Compression;
use pyo3::exceptions::{PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use rayon::prelude::*;
use sha2::{Digest, Sha256};

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const WELD_SCALE: f64 = 1e5;
const TOP_EPS: f64 = 1e-12;
const LAYER_CEIL_EPS: f64 = 1e-6;

const SQRT_3: f64 = 1.7320508075688772;
const SQRT_3_OVER_2: f64 = 0.8660254037844386;
const INV_SQRT_3: f64 = 0.5773502691896257;
const SQRT_2_OVER_3: f64 = 0.816496580927726;
const INV_SQRT_6: f64 = 0.4082482904638631;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InfillPattern {
    Grid,
    Rectilinear,
    AlignedRectilinear,
    Triangles,
    TriHexagon,
    Honeycomb,
    Gyroid,
    Cubic,
    Honeycomb3D,
    Concentric,
    CrossHatch,
    OctagramSpiral,
}

impl InfillPattern {
    fn parse(raw: &str) -> PyResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "grid" => Ok(Self::Grid),
            "rectilinear" => Ok(Self::Rectilinear),
            "aligned_rectilinear" => Ok(Self::AlignedRectilinear),
            "triangles" => Ok(Self::Triangles),
            "tri_hexagon" => Ok(Self::TriHexagon),
            "honeycomb" => Ok(Self::Honeycomb),
            "gyroid" => Ok(Self::Gyroid),
            "cubic" => Ok(Self::Cubic),
            "3d_honeycomb" => Ok(Self::Honeycomb3D),
            "concentric" => Ok(Self::Concentric),
            "cross_hatch" => Ok(Self::CrossHatch),
            "octagram_spiral" => Ok(Self::OctagramSpiral),
            other => Err(PyValueError::new_err(format!(
                "unsupported infill_pattern: {other}"
            ))),
        }
    }
}

#[derive(Clone, Copy)]
struct TriRef {
    v0: u32,
    v1: u32,
    v2: u32,
    z_min: f64,
    z_max: f64,
}

struct BodyMesh {
    tris: Vec<TriRef>,
    z_min: f64,
    z_max: f64,
    instance_z_max: f64,
}

struct SliceGraph {
    nodes: Vec<(f64, f64)>,
    node_map: HashMap<(i64, i64), u32>,
    edges: Vec<(u32, u32)>,
}

impl SliceGraph {
    fn new() -> Self {
        Self {
            nodes: Vec::new(),
            node_map: HashMap::new(),
            edges: Vec::new(),
        }
    }

    fn intern(&mut self, x: f64, y: f64) -> u32 {
        let key = ((x * WELD_SCALE).round() as i64, (y * WELD_SCALE).round() as i64);
        if let Some(&id) = self.node_map.get(&key) {
            return id;
        }
        let id = self.nodes.len() as u32;
        self.nodes.push((x, y));
        self.node_map.insert(key, id);
        id
    }

    fn push_segment(&mut self, p0: (f64, f64), p1: (f64, f64)) {
        let a = self.intern(p0.0, p0.1);
        let b = self.intern(p1.0, p1.1);
        if a != b {
            self.edges.push((a, b));
        }
    }
}

/// Byte-aligned tight bounding-box 1-bit solid mask (`crop_bits` covers only
/// rows `r0..r1` and byte columns `b0..b1` where `b0 = c0 >> 3`, `b1 = (c1 + 7) >> 3`).
struct PackedMask {
    crop_bits: Vec<u8>,
    bbox: Option<(usize, usize, usize, usize)>,
}

impl PackedMask {
    fn empty() -> Self {
        Self {
            crop_bits: Vec::new(),
            bbox: None,
        }
    }

    fn is_empty(&self) -> bool {
        self.bbox.is_none()
    }
}

#[inline]
fn read_f64_le(bytes: &[u8], offset: usize) -> f64 {
    f64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
}

#[inline]
fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn clean_ceil_layers(thickness_mm: f64, layer_height_mm: f64) -> usize {
    if thickness_mm <= 0.0 || layer_height_mm <= 0.0 {
        return 0;
    }
    let ratio = thickness_mm / layer_height_mm;
    let nearest = ratio.round();
    let adjusted = if (ratio - nearest).abs() <= LAYER_CEIL_EPS {
        nearest
    } else {
        ratio
    };
    adjusted.ceil().max(0.0) as usize
}

#[inline]
fn intersect_edge(verts: &[[f64; 3]], u: u32, v: u32, z_mm: f64) -> (f64, f64) {
    // Canonical vertex-index order guarantees adjacent triangles sharing an
    // edge produce bit-for-bit identical intersection points.
    let (lo, hi) = if u < v { (u, v) } else { (v, u) };
    let p_lo = verts[lo as usize];
    let p_hi = verts[hi as usize];
    let denom = p_hi[2] - p_lo[2];
    let t = if denom.abs() > 0.0 {
        ((z_mm - p_lo[2]) / denom).clamp(0.0, 1.0)
    } else {
        0.5
    };
    (
        p_lo[0] + t * (p_hi[0] - p_lo[0]),
        p_lo[1] + t * (p_hi[1] - p_lo[1]),
    )
}

fn intersect_body(verts: &[[f64; 3]], body: &BodyMesh, z_mm: f64, use_ge: bool) -> SliceGraph {
    let mut graph = SliceGraph::new();
    if z_mm < body.z_min || z_mm > body.z_max {
        return graph;
    }

    for tri in &body.tris {
        if z_mm < tri.z_min || z_mm > tri.z_max {
            continue;
        }
        let z0 = verts[tri.v0 as usize][2];
        let z1 = verts[tri.v1 as usize][2];
        let z2 = verts[tri.v2 as usize][2];
        let (a0, a1, a2) = if use_ge {
            (z0 >= z_mm, z1 >= z_mm, z2 >= z_mm)
        } else {
            (z0 > z_mm, z1 > z_mm, z2 > z_mm)
        };
        if a0 == a1 && a1 == a2 {
            continue;
        }

        let mut enter: Option<(f64, f64)> = None;
        let mut exit: Option<(f64, f64)> = None;
        let cyclic = [
            (tri.v0, tri.v1, a0, a1),
            (tri.v1, tri.v2, a1, a2),
            (tri.v2, tri.v0, a2, a0),
        ];
        for (u, v, au, av) in cyclic {
            if au == av {
                continue;
            }
            let pt = intersect_edge(verts, u, v, z_mm);
            if !au && av {
                enter = Some(pt);
            } else {
                exit = Some(pt);
            }
        }
        if let (Some(p0), Some(p1)) = (enter, exit) {
            graph.push_segment(p0, p1);
        }
    }

    graph
}

/// Filter a slice graph down to edges that belong to closed loops (every active
/// node ends with even undirected degree). For watertight meshes this completes
/// immediately after the degree-1 peel. For non-watertight meshes with T-junctions
/// or open seams, remaining odd-degree components are decomposed via cycle peeling
/// so scanlines never receive an odd number of crossings.
fn filter_closed_edges(graph: &SliceGraph) -> Vec<(u32, u32)> {
    let n_nodes = graph.nodes.len();
    let n_edges = graph.edges.len();
    if n_edges == 0 {
        return Vec::new();
    }

    let mut adj: Vec<Vec<(usize, u32)>> = vec![Vec::new(); n_nodes];
    let mut degree = vec![0usize; n_nodes];
    let mut alive = vec![true; n_edges];

    for (eid, &(u, v)) in graph.edges.iter().enumerate() {
        adj[u as usize].push((eid, v));
        adj[v as usize].push((eid, u));
        degree[u as usize] += 1;
        degree[v as usize] += 1;
    }

    // Step 1: peel open boundary tails (degree 1).
    let mut queue = VecDeque::new();
    for (nid, &deg) in degree.iter().enumerate() {
        if deg == 1 {
            queue.push_back(nid);
        }
    }
    while let Some(nid) = queue.pop_front() {
        if degree[nid] != 1 {
            continue;
        }
        for &(eid, nb) in &adj[nid] {
            if !alive[eid] {
                continue;
            }
            alive[eid] = false;
            degree[nid] -= 1;
            degree[nb as usize] -= 1;
            if degree[nb as usize] == 1 {
                queue.push_back(nb as usize);
            }
            break;
        }
    }

    let has_odd = degree.iter().any(|&d| d % 2 == 1);
    if !has_odd {
        return graph
            .edges
            .iter()
            .enumerate()
            .filter_map(|(eid, &edge)| if alive[eid] { Some(edge) } else { None })
            .collect();
    }

    // Step 2 (fallback for non-watertight T-junctions): extract simple cycles
    // greedily from the remaining alive edges.
    let mut closed = Vec::new();
    let mut parent_node: Vec<Option<usize>> = vec![None; n_nodes];
    let mut parent_edge: Vec<usize> = vec![0; n_nodes];
    let mut visited_stamp = vec![0u32; n_nodes];
    let mut stamp: u32 = 0;

    for start_eid in 0..n_edges {
        if !alive[start_eid] {
            continue;
        }
        let (su, sv) = graph.edges[start_eid];
        let su = su as usize;
        let sv = sv as usize;
        alive[start_eid] = false;
        stamp = stamp.wrapping_add(1);
        if stamp == 0 {
            visited_stamp.fill(0);
            stamp = 1;
        }

        let mut bfs = VecDeque::new();
        visited_stamp[sv] = stamp;
        parent_node[sv] = None;
        bfs.push_back(sv);
        let mut found = false;

        while let Some(cur) = bfs.pop_front() {
            if cur == su {
                found = true;
                break;
            }
            for &(eid, nb) in &adj[cur] {
                if !alive[eid] {
                    continue;
                }
                let nb_idx = nb as usize;
                if visited_stamp[nb_idx] != stamp {
                    visited_stamp[nb_idx] = stamp;
                    parent_node[nb_idx] = Some(cur);
                    parent_edge[nb_idx] = eid;
                    bfs.push_back(nb_idx);
                }
            }
        }

        if found {
            closed.push((su as u32, sv as u32));
            let mut cur = su;
            while let Some(prev) = parent_node[cur] {
                let eid = parent_edge[cur];
                alive[eid] = false;
                closed.push(graph.edges[eid]);
                cur = prev;
            }
        }
    }

    closed
}

#[inline]
fn or_bit_span(row_bytes: &mut [u8], col_start: usize, col_end: usize) {
    if col_start >= col_end {
        return;
    }
    let first_byte = col_start >> 3;
    let last_byte = (col_end - 1) >> 3;
    let start_mask = 0xFFu8 >> (col_start & 7);
    let end_mask = 0xFFu8 << (7 - ((col_end - 1) & 7));
    if first_byte == last_byte {
        row_bytes[first_byte] |= start_mask & end_mask;
    } else {
        row_bytes[first_byte] |= start_mask;
        for b in &mut row_bytes[first_byte + 1..last_byte] {
            *b = 0xFF;
        }
        row_bytes[last_byte] |= end_mask;
    }
}

fn rasterize_body_into_buffer(
    buf: &mut [u8],
    stride: usize,
    row_offset: usize,
    width: usize,
    height: usize,
    mm_per_px: f64,
    graph: &SliceGraph,
    closed_edges: &[(u32, u32)],
) -> Option<(usize, usize, usize, usize)> {
    if closed_edges.is_empty() {
        return None;
    }

    let h_f = height as f64;
    let w_f = width as f64;

    // Precompute pixel coordinates matching PythonSlicer._ring_to_pixels:
    // u = x / mm_per_px, v = height - y / mm_per_px.
    let px_nodes: Vec<(f64, f64)> = graph
        .nodes
        .iter()
        .map(|&(x, y)| (x / mm_per_px, h_f - y / mm_per_px))
        .collect();

    let mut active_min = height;
    let mut active_max = 0usize;
    struct ActiveEdge {
        v_min: f64,
        v_max: f64,
        u_top: f64,
        slope: f64,
        row_start: usize,
        row_end: usize,
    }
    let mut edges = Vec::with_capacity(closed_edges.len());

    for &(n0, n1) in closed_edges {
        let (mut u0, mut v0) = px_nodes[n0 as usize];
        let (mut u1, mut v1) = px_nodes[n1 as usize];
        if v0 == v1 {
            continue;
        }
        if v0 > v1 {
            std::mem::swap(&mut u0, &mut u1);
            std::mem::swap(&mut v0, &mut v1);
        }
        let rs_f = (v0 - 0.5).ceil();
        let re_f = (v1 - 0.5).ceil();
        if rs_f >= h_f || re_f <= 0.0 {
            continue;
        }
        let row_start = rs_f.max(0.0) as usize;
        let row_end = (re_f.min(h_f) as usize).min(height);
        if row_start >= row_end {
            continue;
        }
        active_min = active_min.min(row_start);
        active_max = active_max.max(row_end);
        edges.push(ActiveEdge {
            v_min: v0,
            v_max: v1,
            u_top: u0,
            slope: (u1 - u0) / (v1 - v0),
            row_start,
            row_end,
        });
    }

    if active_min >= active_max || edges.is_empty() {
        return None;
    }

    let bucket_count = active_max - active_min;
    let mut buckets: Vec<Vec<f64>> = vec![Vec::new(); bucket_count];

    for edge in &edges {
        for row in edge.row_start..edge.row_end {
            let y_scan = row as f64 + 0.5;
            if y_scan < edge.v_min || y_scan >= edge.v_max {
                continue;
            }
            let u_cross = edge.u_top + (y_scan - edge.v_min) * edge.slope;
            buckets[row - active_min].push(u_cross);
        }
    }

    let mut min_r = height;
    let mut max_r = 0usize;
    let mut min_c = width;
    let mut max_c = 0usize;

    for (offset, xs) in buckets.iter_mut().enumerate() {
        if xs.len() < 2 {
            continue;
        }
        xs.sort_unstable_by(f64::total_cmp);
        let row = active_min + offset;
        let row_pixels = &mut buf[row * stride + row_offset..(row + 1) * stride];
        let pairs = xs.len() / 2;
        for k in 0..pairs {
            let u_left = xs[2 * k];
            let u_right = xs[2 * k + 1];
            let cs_f = (u_left - 0.5).ceil();
            let ce_f = (u_right - 0.5).ceil();
            if cs_f >= w_f || ce_f <= 0.0 {
                continue;
            }
            let mut col_start = cs_f.max(0.0) as usize;
            let mut col_end = (ce_f.min(w_f) as usize).min(width);
            while col_start < col_end && (col_start as f64 + 0.5) < u_left {
                col_start += 1;
            }
            while col_end > col_start && ((col_end - 1) as f64 + 0.5) >= u_right {
                col_end -= 1;
            }
            if col_start < col_end {
                or_bit_span(row_pixels, col_start, col_end);
                min_r = min_r.min(row);
                max_r = max_r.max(row + 1);
                min_c = min_c.min(col_start);
                max_c = max_c.max(col_end);
            }
        }
    }

    if min_r < max_r && min_c < max_c {
        Some((min_r, max_r, min_c, max_c))
    } else {
        None
    }
}

fn merge_bbox(
    a: Option<(usize, usize, usize, usize)>,
    b: Option<(usize, usize, usize, usize)>,
) -> Option<(usize, usize, usize, usize)> {
    match (a, b) {
        (None, x) | (x, None) => x,
        (Some((r0a, r1a, c0a, c1a)), Some((r0b, r1b, c0b, c1b))) => {
            Some((r0a.min(r0b), r1a.max(r1b), c0a.min(c0b), c1a.max(c1b)))
        }
    }
}

/// Exact 1D squared Euclidean distance transform (Felzenszwalb-Huttenlocher 2012).
fn edt_1d(f: &[f64], out: &mut [f64], v: &mut [usize], z: &mut [f64]) {
    let n = f.len();
    if n == 0 {
        return;
    }
    let mut k: isize = -1;
    for q in 0..n {
        let fq = f[q];
        if !fq.is_finite() {
            continue;
        }
        let mut s = f64::NEG_INFINITY;
        while k >= 0 {
            let r = v[k as usize];
            let denom = 2.0 * (q as f64 - r as f64);
            s = ((fq + (q * q) as f64) - (f[r] + (r * r) as f64)) / denom;
            if s > z[k as usize] {
                break;
            }
            k -= 1;
        }
        k += 1;
        v[k as usize] = q;
        z[k as usize] = s;
        z[k as usize + 1] = f64::INFINITY;
    }
    if k < 0 {
        out.fill(f64::INFINITY);
        return;
    }
    let mut k_idx = 0usize;
    for q in 0..n {
        let qf = q as f64;
        while z[k_idx + 1] < qf {
            k_idx += 1;
        }
        let r = v[k_idx];
        let dx = qf - r as f64;
        out[q] = dx * dx + f[r];
    }
}

struct EdtGrid {
    grid: Vec<f64>,
    r0: usize,
    c0: usize,
    bw: usize,
}

impl EdtGrid {
    #[inline]
    fn dist_mm(&self, r: usize, c: usize, mm_per_px: f64) -> f64 {
        let gy = (r - self.r0) + 1;
        let gx = (c - self.c0) + 1;
        self.grid[gy * self.bw + gx].sqrt() * mm_per_px
    }
}

/// Exact 2D inward Euclidean EDT and optional erosion on the tight bounding box
/// of `solid`. Matches `scipy.ndimage.distance_transform_edt(np.pad(mask, 1, False))[1:-1, 1:-1]`.
fn compute_edt_and_erode(
    solid: &PackedMask,
    wall_thickness_mm: f64,
    mm_per_px: f64,
    keep_edt: bool,
) -> (Vec<u8>, Option<EdtGrid>) {
    if wall_thickness_mm <= 0.0 && !keep_edt {
        return (solid.crop_bits.clone(), None);
    }
    let Some((r0, r1, c0, c1)) = solid.bbox else {
        return (Vec::new(), None);
    };

    let b0 = c0 >> 3;
    let b1 = (c1 + 7) >> 3;
    let crop_rb = b1 - b0;
    let bh = (r1 - r0) + 2;
    let bw = (c1 - c0) + 2;
    let mut grid = vec![0.0f64; bh * bw];

    for r in r0..r1 {
        let row_slice = &solid.crop_bits[(r - r0) * crop_rb..(r - r0 + 1) * crop_rb];
        let gy = (r - r0) + 1;
        let row_dst = &mut grid[gy * bw..(gy + 1) * bw];
        for c in c0..c1 {
            if ((row_slice[(c >> 3) - b0] >> (7 - (c & 7))) & 1) != 0 {
                row_dst[(c - c0) + 1] = f64::INFINITY;
            }
        }
    }

    let max_dim = bh.max(bw);
    let mut line_in = vec![0.0f64; max_dim];
    let mut line_out = vec![0.0f64; max_dim];
    let mut v = vec![0usize; max_dim];
    let mut z = vec![0.0f64; max_dim + 1];

    // Column pass.
    for x in 0..bw {
        for y in 0..bh {
            line_in[y] = grid[y * bw + x];
        }
        edt_1d(&line_in[..bh], &mut line_out[..bh], &mut v, &mut z);
        for y in 0..bh {
            grid[y * bw + x] = line_out[y];
        }
    }

    // Row pass.
    for y in 0..bh {
        let start = y * bw;
        edt_1d(&grid[start..start + bw], &mut line_out[..bw], &mut v, &mut z);
        grid[start..start + bw].copy_from_slice(&line_out[..bw]);
    }

    let eroded = if wall_thickness_mm > 0.0 {
        let r_px = wall_thickness_mm / mm_per_px;
        let r_px_sq = r_px * r_px;
        let mut out = vec![0u8; solid.crop_bits.len()];
        for r in r0..r1 {
            let gy = (r - r0) + 1;
            let row_src = &grid[gy * bw..(gy + 1) * bw];
            let row_dst = &mut out[(r - r0) * crop_rb..(r - r0 + 1) * crop_rb];
            for c in c0..c1 {
                if row_src[(c - c0) + 1] > r_px_sq {
                    row_dst[(c >> 3) - b0] |= 0x80u8 >> (c & 7);
                }
            }
        }
        out
    } else {
        solid.crop_bits.clone()
    };

    let edt_grid = if keep_edt {
        Some(EdtGrid { grid, r0, c0, bw })
    } else {
        None
    };

    (eroded, edt_grid)
}

fn intersect_cropped_mask(
    interior: &mut [u8],
    r0: usize,
    r1: usize,
    b0: usize,
    b1: usize,
    neighbor: &PackedMask,
) -> bool {
    let crop_rb = b1 - b0;
    let Some((nr0, nr1, nc0, nc1)) = neighbor.bbox else {
        interior.fill(0);
        return false;
    };
    let nb0 = nc0 >> 3;
    let nb1 = (nc1 + 7) >> 3;
    let n_rb = nb1 - nb0;
    let mut any_nonzero = false;

    for r in r0..r1 {
        let row = &mut interior[(r - r0) * crop_rb..(r - r0 + 1) * crop_rb];
        if r < nr0 || r >= nr1 {
            row.fill(0);
            continue;
        }
        let n_row = &neighbor.crop_bits[(r - nr0) * n_rb..(r - nr0 + 1) * n_rb];
        for b in b0..b1 {
            if b < nb0 || b >= nb1 {
                row[b - b0] = 0;
            } else {
                let v = row[b - b0] & n_row[b - nb0];
                row[b - b0] = v;
                if v != 0 {
                    any_nonzero = true;
                }
            }
        }
    }
    any_nonzero
}

#[inline]
fn dist_mod(t: f64, period: f64) -> f64 {
    let m = t.rem_euclid(period);
    m.min(period - m)
}

#[inline]
fn tri_wave(t: f64) -> f64 {
    1.0 - 4.0 * (t - (t + 0.5).floor()).abs()
}

#[derive(Clone, Copy)]
struct InfillParams {
    pattern: InfillPattern,
    density: f64,
    line_width: f64,
    half_w: f64,
    spacing: f64,
    apothem: f64,
    circumradius: f64,
    gyroid_k: f64,
}

impl InfillParams {
    fn new(pattern: InfillPattern, density_pct: f64, line_width_mm: f64) -> Self {
        let d = (density_pct / 100.0).clamp(0.0, 1.0);
        let w = line_width_mm.max(0.05);
        let half_w = w * 0.5;
        let d_safe = d.max(1e-6);
        let spacing = match pattern {
            InfillPattern::Rectilinear
            | InfillPattern::AlignedRectilinear
            | InfillPattern::Concentric
            | InfillPattern::CrossHatch
            | InfillPattern::OctagramSpiral => w / d_safe,
            InfillPattern::Grid | InfillPattern::Honeycomb3D => {
                w / (1.0 - (1.0 - d).sqrt()).max(1e-6)
            }
            InfillPattern::Triangles | InfillPattern::TriHexagon => {
                1.5 * w / (1.0 - (1.0 - d).sqrt()).max(1e-6)
            }
            InfillPattern::Honeycomb => w / (2.0 * (1.0 - (1.0 - d).sqrt()).max(1e-6)),
            InfillPattern::Gyroid => (3.0914 * w / d_safe).max(2.0 * w),
            InfillPattern::Cubic => w / (1.0 - (1.0 - d).cbrt()).max(1e-6),
        };
        let apothem = spacing;
        let circumradius = 2.0 * apothem / SQRT_3;
        let gyroid_k = TAU / spacing;
        Self {
            pattern,
            density: d,
            line_width: w,
            half_w,
            spacing,
            apothem,
            circumradius,
            gyroid_k,
        }
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn hit(
        &self,
        x: f64,
        y: f64,
        z: f64,
        layer_index: usize,
        dist_mm: f64,
        gyroid_xy: (f64, f64),
        gyroid_z: (f64, f64),
        gyroid_y: (f64, f64),
    ) -> bool {
        if self.density <= 0.0 {
            return false;
        }
        let _ = self.line_width;
        match self.pattern {
            InfillPattern::Rectilinear => {
                let u = if layer_index % 2 == 0 {
                    (x + y) * FRAC_1_SQRT_2
                } else {
                    (x - y) * FRAC_1_SQRT_2
                };
                dist_mod(u, self.spacing) <= self.half_w
            }
            InfillPattern::AlignedRectilinear => {
                let u = (x + y) * FRAC_1_SQRT_2;
                dist_mod(u, self.spacing) <= self.half_w
            }
            InfillPattern::Grid => {
                let u1 = (x + y) * FRAC_1_SQRT_2;
                let u2 = (x - y) * FRAC_1_SQRT_2;
                dist_mod(u1, self.spacing) <= self.half_w
                    || dist_mod(u2, self.spacing) <= self.half_w
            }
            InfillPattern::Triangles => {
                let u0 = y;
                let u1 = SQRT_3_OVER_2 * x + 0.5 * y;
                let u2 = SQRT_3_OVER_2 * x - 0.5 * y;
                dist_mod(u0, self.spacing) <= self.half_w
                    || dist_mod(u1, self.spacing) <= self.half_w
                    || dist_mod(u2, self.spacing) <= self.half_w
            }
            InfillPattern::TriHexagon => {
                let u0 = y;
                let u1 = SQRT_3_OVER_2 * x + 0.5 * y;
                let u2 = SQRT_3_OVER_2 * x - 0.5 * y + 0.5 * self.spacing;
                dist_mod(u0, self.spacing) <= self.half_w
                    || dist_mod(u1, self.spacing) <= self.half_w
                    || dist_mod(u2, self.spacing) <= self.half_w
            }
            InfillPattern::Honeycomb => {
                let a = self.circumradius;
                let qf = (SQRT_3 / 3.0 * x - y / 3.0) / a;
                let rf = (2.0 / 3.0 * y) / a;
                let sf = -qf - rf;
                let mut rq = qf.round();
                let mut rr = rf.round();
                let rs = sf.round();
                let dq = (rq - qf).abs();
                let dr = (rr - rf).abs();
                let ds = (rs - sf).abs();
                if dq > dr && dq > ds {
                    rq = -rr - rs;
                } else if dr > ds {
                    rr = -rq - rs;
                }
                let cx = a * (SQRT_3 * rq + SQRT_3_OVER_2 * rr);
                let cy = a * (1.5 * rr);
                let dx = (x - cx).abs();
                let dy = (y - cy).abs();
                let wall_dist = self.apothem - dx.max(0.5 * dx + SQRT_3_OVER_2 * dy);
                wall_dist <= self.half_w
            }
            InfillPattern::Honeycomb3D => {
                let s = self.spacing;
                let p2 = 2.0 * s;
                let alpha = 0.25 * s * tri_wave(z / p2);
                let u1 = x + alpha * tri_wave(y / p2);
                let u2 = y - alpha * tri_wave(x / p2);
                dist_mod(u1, s) <= self.half_w || dist_mod(u2, s) <= self.half_w
            }
            InfillPattern::Concentric => dist_mod(dist_mm, self.spacing) <= self.half_w,
            InfillPattern::CrossHatch => {
                let s = self.spacing;
                let band_h = s.max(0.5);
                let band = (z / band_h).floor() as i64;
                let z_shift = 0.5 * z.rem_euclid(band_h);
                let u = (if band.rem_euclid(2) == 0 {
                    x + y
                } else {
                    x - y
                }) * FRAC_1_SQRT_2
                    + z_shift;
                dist_mod(u, s) <= self.half_w
            }
            InfillPattern::OctagramSpiral => {
                let s = self.spacing;
                let tile = 4.0 * s;
                let dx = dist_mod(x, tile);
                let dy = dist_mod(y, tile);
                let r_star = dx.max(dy).min((dx + dy) * FRAC_1_SQRT_2);
                dist_mod(r_star, s) <= self.half_w
            }
            InfillPattern::Gyroid => {
                let (sx, cx) = gyroid_xy;
                let (sy, cy) = gyroid_y;
                let (sz, cz) = gyroid_z;
                let g = sx * cy + sy * cz + sz * cx;
                let gx = self.gyroid_k * (cx * cy - sz * sx);
                let gy = self.gyroid_k * (cy * cz - sx * sy);
                let gz = self.gyroid_k * (cz * cx - sy * sz);
                let grad = (gx * gx + gy * gy + gz * gz).sqrt().max(1e-6);
                g.abs() <= self.half_w * grad
            }
            InfillPattern::Cubic => {
                let u1 = SQRT_2_OVER_3 * x + INV_SQRT_3 * z;
                let u2 = -INV_SQRT_6 * x + FRAC_1_SQRT_2 * y + INV_SQRT_3 * z;
                let u3 = -INV_SQRT_6 * x - FRAC_1_SQRT_2 * y + INV_SQRT_3 * z;
                dist_mod(u1, self.spacing) <= self.half_w
                    || dist_mod(u2, self.spacing) <= self.half_w
                    || dist_mod(u3, self.spacing) <= self.half_w
            }
        }
    }
}

fn push_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(kind);
    hasher.update(data);
    out.extend_from_slice(&hasher.finalize().to_be_bytes());
}

fn encode_1bit_png(raw: &[u8], width: usize, height: usize) -> std::io::Result<Vec<u8>> {
    let mut encoder =
        ZlibEncoder::new(Vec::with_capacity(raw.len() / 16 + 256), Compression::fast());
    encoder.write_all(raw)?;
    let compressed = encoder.finish()?;

    let mut header = [0u8; 13];
    header[0..4].copy_from_slice(&(width as u32).to_be_bytes());
    header[4..8].copy_from_slice(&(height as u32).to_be_bytes());
    header[8] = 1; // bit depth = 1
    header[9] = 0; // color type = grayscale
    header[10] = 0; // compression
    header[11] = 0; // filter
    header[12] = 0; // interlace

    let mut png = Vec::with_capacity(8 + 25 + 12 + compressed.len() + 12);
    png.extend_from_slice(PNG_SIGNATURE);
    push_png_chunk(&mut png, b"IHDR", &header);
    push_png_chunk(&mut png, b"IDAT", &compressed);
    push_png_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}

// index, z_mm, coverage_pct, valid_bit_count, row_bytes, sha256
type LayerMeta = (usize, f64, f64, u64, usize, String);

// Canonical rows are MSB-first, without PNG filter bytes or compression.
fn measure_rows(raw: &mut [u8], width: usize) -> (u64, String) {
    let row_bytes = width.div_ceil(8);
    let tail_mask = 0xffu8 << (row_bytes * 8 - width);
    let mut count = 0u64;
    let mut digest = Sha256::new();
    for row in raw.chunks_exact_mut(row_bytes + 1) {
        row[row_bytes] &= tail_mask;
        let bits = &row[1..];
        count += bits.iter().map(|b| b.count_ones() as u64).sum::<u64>();
        digest.update(bits);
    }
    let mut hex = String::with_capacity(64);
    for byte in digest.finalize() {
        write!(&mut hex, "{byte:02x}").unwrap();
    }
    (count, hex)
}

fn pack_crop_bits_to_raw(
    crop_bits: &[u8],
    r0: usize,
    r1: usize,
    b0: usize,
    b1: usize,
    row_bytes: usize,
    height: usize,
) -> Vec<u8> {
    let stride = 1 + row_bytes;
    let crop_rb = b1 - b0;
    let mut raw = vec![0u8; height * stride];
    for r in r0..r1 {
        let src = &crop_bits[(r - r0) * crop_rb..(r - r0 + 1) * crop_rb];
        let dst_start = r * stride + 1 + b0;
        raw[dst_start..dst_start + crop_rb].copy_from_slice(src);
    }
    raw
}

fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("layer.png");
    let tmp = path.with_file_name(format!("{file_name}.tmp"));
    fs::write(&tmp, data)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

#[pyclass]
pub struct RustSliceSession {
    vertices: Vec<[f64; 3]>,
    bodies: Vec<BodyMesh>,
    image_width_px: usize,
    image_height_px: usize,
    mm_per_px: f64,
    output_dir: PathBuf,
    blank_png: Arc<Vec<u8>>,
    blank_sha256: String,
    wall_thickness_mm: f64,
    top_layers: usize,
    bottom_layers: usize,
    infill_density_pct: f64,
    infill_params: InfillParams,
    all_heights: Vec<f64>,
    mask_cache: Mutex<HashMap<usize, Arc<PackedMask>>>,
}

#[pymethods]
impl RustSliceSession {
    #[new]
    #[pyo3(signature = (
        vertices_f64_le,
        faces_u32_le,
        matrix_f64_le,
        image_width_px,
        image_height_px,
        mm_per_px,
        output_dir,
        body_face_ends = None,
        wall_thickness_mm = 0.0,
        top_thickness_mm = 0.0,
        bottom_thickness_mm = 0.0,
        infill_density_pct = 100.0,
        infill_pattern = "grid".to_string(),
        infill_line_width_mm = 0.4,
        layer_height_mm = 0.1,
        all_heights = None,
        body_instance_z_maxes = None,
    ))]
    #[allow(clippy::too_many_arguments)]
    fn new(
        vertices_f64_le: &[u8],
        faces_u32_le: &[u8],
        matrix_f64_le: &[u8],
        image_width_px: usize,
        image_height_px: usize,
        mm_per_px: f64,
        output_dir: String,
        body_face_ends: Option<Vec<usize>>,
        wall_thickness_mm: f64,
        top_thickness_mm: f64,
        bottom_thickness_mm: f64,
        infill_density_pct: f64,
        infill_pattern: String,
        infill_line_width_mm: f64,
        layer_height_mm: f64,
        all_heights: Option<Vec<f64>>,
        body_instance_z_maxes: Option<Vec<f64>>,
    ) -> PyResult<Self> {
        if vertices_f64_le.len() % 24 != 0 {
            return Err(PyValueError::new_err(
                "vertices_f64_le byte length must be a multiple of 24",
            ));
        }
        if faces_u32_le.len() % 12 != 0 {
            return Err(PyValueError::new_err(
                "faces_u32_le byte length must be a multiple of 12",
            ));
        }
        if matrix_f64_le.len() != 128 {
            return Err(PyValueError::new_err(
                "matrix_f64_le byte length must be exactly 128",
            ));
        }
        if image_width_px == 0 || image_height_px == 0 {
            return Err(PyValueError::new_err("image dimensions must be positive"));
        }
        if !mm_per_px.is_finite() || mm_per_px <= 0.0 {
            return Err(PyValueError::new_err("mm_per_px must be positive and finite"));
        }
        if !(0.0..=100.0).contains(&infill_density_pct) {
            return Err(PyValueError::new_err(
                "infill_density_pct must be between 0 and 100",
            ));
        }
        if [wall_thickness_mm, top_thickness_mm, bottom_thickness_mm]
            .iter()
            .any(|v| !v.is_finite() || *v < 0.0)
        {
            return Err(PyValueError::new_err(
                "shell thicknesses must be finite and non-negative",
            ));
        }
        if !layer_height_mm.is_finite() || layer_height_mm <= 0.0 {
            return Err(PyValueError::new_err("layer_height_mm must be positive and finite"));
        }
        let all_heights = all_heights.unwrap_or_default();
        if all_heights.iter().any(|z| !z.is_finite()) {
            return Err(PyValueError::new_err("layer heights must be finite"));
        }
        if !infill_line_width_mm.is_finite() || infill_line_width_mm <= 0.0 {
            return Err(PyValueError::new_err(
                "infill_line_width_mm must be positive and finite",
            ));
        }

        let pattern = InfillPattern::parse(&infill_pattern)?;
        let infill_params = InfillParams::new(pattern, infill_density_pct, infill_line_width_mm);
        let top_layers = clean_ceil_layers(top_thickness_mm, layer_height_mm);
        let bottom_layers = clean_ceil_layers(bottom_thickness_mm, layer_height_mm);

        let mut m = [[0.0f64; 4]; 4];
        for r in 0..4 {
            for c in 0..4 {
                m[r][c] = read_f64_le(matrix_f64_le, (r * 4 + c) * 8);
                if !m[r][c].is_finite() {
                    return Err(PyValueError::new_err("transform matrix must be finite"));
                }
            }
        }

        let n_verts = vertices_f64_le.len() / 24;
        let mut vertices = Vec::with_capacity(n_verts);
        for i in 0..n_verts {
            let base = i * 24;
            let vx = read_f64_le(vertices_f64_le, base);
            let vy = read_f64_le(vertices_f64_le, base + 8);
            let vz = read_f64_le(vertices_f64_le, base + 16);
            let world = [
                vx * m[0][0] + vy * m[0][1] + vz * m[0][2] + m[0][3],
                vx * m[1][0] + vy * m[1][1] + vz * m[1][2] + m[1][3],
                vx * m[2][0] + vy * m[2][1] + vz * m[2][2] + m[2][3],
            ];
            if world.iter().any(|v| !v.is_finite()) {
                return Err(PyValueError::new_err("transformed vertices must be finite"));
            }
            vertices.push(world);
        }

        let n_faces = faces_u32_le.len() / 12;
        let mut all_tris = Vec::with_capacity(n_faces);
        let mut mesh_z_max = f64::NEG_INFINITY;
        for i in 0..n_faces {
            let base = i * 12;
            let v0 = read_u32_le(faces_u32_le, base);
            let v1 = read_u32_le(faces_u32_le, base + 4);
            let v2 = read_u32_le(faces_u32_le, base + 8);
            if v0 as usize >= n_verts || v1 as usize >= n_verts || v2 as usize >= n_verts {
                return Err(PyValueError::new_err("face vertex index out of bounds"));
            }
            let z0 = vertices[v0 as usize][2];
            let z1 = vertices[v1 as usize][2];
            let z2 = vertices[v2 as usize][2];
            let z_min = z0.min(z1).min(z2);
            let z_max = z0.max(z1).max(z2);
            if z_max > mesh_z_max {
                mesh_z_max = z_max;
            }
            all_tris.push(TriRef {
                v0,
                v1,
                v2,
                z_min,
                z_max,
            });
        }
        if !mesh_z_max.is_finite() {
            mesh_z_max = 0.0;
        }
        let ranges: Vec<(usize, usize)> = match body_face_ends {
            Some(ends) => {
                if ends.last() != Some(&n_faces) {
                    return Err(PyValueError::new_err(
                        "body_face_ends must be non-empty and end at the face count",
                    ));
                }
                let mut out = Vec::with_capacity(ends.len());
                let mut prev = 0usize;
                for end in ends {
                    if end < prev || end > n_faces {
                        return Err(PyValueError::new_err(
                            "body_face_ends must be non-decreasing and <= face count",
                        ));
                    }
                    if end > prev {
                        out.push((prev, end));
                    }
                    prev = end;
                }
                out
            }
            None => {
                if n_faces > 0 {
                    vec![(0, n_faces)]
                } else {
                    Vec::new()
                }
            }
        };

        let instance_tops = match body_instance_z_maxes {
            Some(tops) if tops.len() == ranges.len() => {
                for value in &tops {
                    if !value.is_finite() {
                        return Err(PyValueError::new_err(
                            "body_instance_z_maxes must contain finite values",
                        ));
                    }
                }
                tops
            }
            Some(tops) => {
                return Err(PyValueError::new_err(format!(
                    "body_instance_z_maxes length {} must match body count {}",
                    tops.len(),
                    ranges.len()
                )));
            }
            None => vec![mesh_z_max; ranges.len()],
        };

        let mut bodies = Vec::with_capacity(ranges.len());
        for ((start, end), instance_top) in ranges.into_iter().zip(instance_tops) {
            let tris = all_tris[start..end].to_vec();
            let mut z_min = f64::INFINITY;
            let mut z_max = f64::NEG_INFINITY;
            for tri in &tris {
                if tri.z_min < z_min {
                    z_min = tri.z_min;
                }
                if tri.z_max > z_max {
                    z_max = tri.z_max;
                }
            }
            bodies.push(BodyMesh {
                tris,
                z_min,
                z_max,
                instance_z_max: instance_top,
            });
        }

        let out_path = PathBuf::from(output_dir);
        fs::create_dir_all(&out_path)
            .map_err(|e| PyRuntimeError::new_err(format!("failed to create output_dir: {e}")))?;

        let row_bytes = (image_width_px + 7) / 8;
        let mut blank_raw = vec![0u8; image_height_px * (1 + row_bytes)];
        let (_, blank_sha256) = measure_rows(&mut blank_raw, image_width_px);
        let blank_png = Arc::new(
            encode_1bit_png(&blank_raw, image_width_px, image_height_px)
                .map_err(|e| PyRuntimeError::new_err(format!("blank PNG encode failed: {e}")))?,
        );

        Ok(Self {
            vertices,
            bodies,
            image_width_px,
            image_height_px,
            mm_per_px,
            output_dir: out_path,
            blank_png,
            blank_sha256,
            wall_thickness_mm,
            top_layers,
            bottom_layers,
            infill_density_pct,
            infill_params,
            all_heights,
            mask_cache: Mutex::new(HashMap::new()),
        })
    }

    fn prewarm_masks(&self, py: Python<'_>, targets: Vec<(usize, f64)>) -> PyResult<()> {
        if targets.iter().any(|(_, z)| !z.is_finite()) {
            return Err(PyValueError::new_err("layer heights must be finite"));
        }
        if targets.is_empty() {
            return Ok(());
        }
        py.allow_threads(|| {
            let missing: Vec<(usize, f64)> = {
                let cache = self
                    .mask_cache
                    .lock()
                    .map_err(|_| "mask cache mutex poisoned".to_string())?;
                targets
                    .into_iter()
                    .filter(|(idx, _)| !cache.contains_key(idx))
                    .collect()
            };
            if missing.is_empty() {
                return Ok(());
            }
            let computed: Vec<(usize, Arc<PackedMask>)> = missing
                .into_par_iter()
                .map(|(idx, z)| (idx, Arc::new(self.compute_solid_mask(z))))
                .collect();
            let mut cache = self
                .mask_cache
                .lock()
                .map_err(|_| "mask cache mutex poisoned".to_string())?;
            for (idx, mask) in computed {
                cache.entry(idx).or_insert(mask);
            }
            Ok::<(), String>(())
        })
        .map_err(PyRuntimeError::new_err)
    }

    fn slice_chunk(
        &self,
        py: Python<'_>,
        start_index: usize,
        heights: Vec<f64>,
    ) -> PyResult<Vec<LayerMeta>> {
        if heights.iter().any(|z| !z.is_finite()) {
            return Err(PyValueError::new_err("layer heights must be finite"));
        }
        if self.infill_density_pct >= 100.0 || heights.is_empty() {
            return py
                .allow_threads(|| {
                    heights
                        .par_iter()
                        .enumerate()
                        .map(|(offset, &z_mm)| self.slice_solid_single(start_index + offset, z_mm))
                        .collect::<Result<Vec<_>, String>>()
                })
                .map_err(PyRuntimeError::new_err);
        }

        py.allow_threads(|| self.slice_shell_infill_chunk(start_index, &heights))
            .map_err(PyRuntimeError::new_err)
    }
}

impl RustSliceSession {
    fn compute_solid_mask(&self, z_mm: f64) -> PackedMask {
        let mut body_slices: Vec<(SliceGraph, Vec<(u32, u32)>)> = Vec::new();
        for body in &self.bodies {
            let use_ge = z_mm >= body.instance_z_max - TOP_EPS;
            let graph = intersect_body(&self.vertices, body, z_mm, use_ge);
            if graph.edges.is_empty() {
                continue;
            }
            let closed = filter_closed_edges(&graph);
            if !closed.is_empty() {
                body_slices.push((graph, closed));
            }
        }
        if body_slices.is_empty() {
            return PackedMask::empty();
        }

        let row_bytes = (self.image_width_px + 7) / 8;
        let mut bits = vec![0u8; self.image_height_px * row_bytes];
        let mut bbox = None;
        for (graph, closed) in &body_slices {
            let body_bbox = rasterize_body_into_buffer(
                &mut bits,
                row_bytes,
                0,
                self.image_width_px,
                self.image_height_px,
                self.mm_per_px,
                graph,
                closed,
            );
            bbox = merge_bbox(bbox, body_bbox);
        }
        let Some((r0, r1, c0, c1)) = bbox else {
            return PackedMask::empty();
        };
        let b0 = c0 >> 3;
        let b1 = (c1 + 7) >> 3;
        let crop_rb = b1 - b0;
        let mut crop_bits = vec![0u8; (r1 - r0) * crop_rb];
        for r in r0..r1 {
            let src = &bits[r * row_bytes + b0..r * row_bytes + b1];
            let dst_start = (r - r0) * crop_rb;
            crop_bits[dst_start..dst_start + crop_rb].copy_from_slice(src);
        }
        PackedMask {
            crop_bits,
            bbox: Some((r0, r1, c0, c1)),
        }
    }

    fn write_layer(
        &self,
        index: usize,
        z_mm: f64,
        mut raw: Option<Vec<u8>>,
    ) -> Result<LayerMeta, String> {
        let (count, sha256) = match raw.as_mut() {
            Some(rows) => measure_rows(rows, self.image_width_px),
            None => (0, self.blank_sha256.clone()),
        };
        let encoded;
        let png = match raw {
            Some(rows) if count > 0 => {
                encoded = encode_1bit_png(&rows, self.image_width_px, self.image_height_px)
                    .map_err(|e| format!("failed to encode PNG for layer {index}: {e}"))?;
                &encoded
            }
            _ => self.blank_png.as_ref(),
        };
        let png_path = self.output_dir.join(format!("layer_{index:06}.png"));
        write_atomic(&png_path, png)
            .map_err(|e| format!("failed to write layer {index}: {e}"))?;
        let coverage = count as f64 / (self.image_width_px * self.image_height_px) as f64 * 100.0;
        let row_bytes = self.image_width_px.div_ceil(8);
        Ok((index, z_mm, coverage, count, row_bytes, sha256))
    }

    fn slice_solid_single(&self, index: usize, z_mm: f64) -> Result<LayerMeta, String> {
        let mut body_slices: Vec<(SliceGraph, Vec<(u32, u32)>)> = Vec::new();
        for body in &self.bodies {
            let use_ge = z_mm >= body.instance_z_max - TOP_EPS;
            let graph = intersect_body(&self.vertices, body, z_mm, use_ge);
            if graph.edges.is_empty() {
                continue;
            }
            let closed = filter_closed_edges(&graph);
            if !closed.is_empty() {
                body_slices.push((graph, closed));
            }
        }

        if body_slices.is_empty() {
            return self.write_layer(index, z_mm, None);
        }

        let row_bytes = (self.image_width_px + 7) / 8;
        let stride = 1 + row_bytes;
        let mut raw = vec![0u8; self.image_height_px * stride];

        for (graph, closed) in &body_slices {
            rasterize_body_into_buffer(
                &mut raw,
                stride,
                1,
                self.image_width_px,
                self.image_height_px,
                self.mm_per_px,
                graph,
                closed,
            );
        }

        self.write_layer(index, z_mm, Some(raw))
    }

    fn slice_shell_infill_chunk(
        &self,
        start_index: usize,
        heights: &[f64],
    ) -> Result<Vec<LayerMeta>, String> {
        let chunk_end = start_index + heights.len();
        let total_layers = if !self.all_heights.is_empty() {
            self.all_heights.len()
        } else {
            chunk_end
        };

        let win_start = start_index.saturating_sub(self.bottom_layers);
        let win_end = (chunk_end + self.top_layers).min(total_layers);

        // Identify masks missing from the sliding-window cache.
        let missing: Vec<(usize, f64)> = {
            let cache = self
                .mask_cache
                .lock()
                .map_err(|_| "mask cache mutex poisoned".to_string())?;
            (win_start..win_end)
                .filter(|idx| !cache.contains_key(idx))
                .map(|idx| {
                    let z = if idx < self.all_heights.len() {
                        self.all_heights[idx]
                    } else {
                        heights[idx - start_index]
                    };
                    (idx, z)
                })
                .collect()
        };

        if !missing.is_empty() {
            let computed: Vec<(usize, Arc<PackedMask>)> = missing
                .into_par_iter()
                .map(|(idx, z)| (idx, Arc::new(self.compute_solid_mask(z))))
                .collect();
            let mut cache = self
                .mask_cache
                .lock()
                .map_err(|_| "mask cache mutex poisoned".to_string())?;
            for (idx, mask) in computed {
                cache.insert(idx, mask);
            }
        }

        // Snapshot Arcs for this window so worker threads do not hold the mutex.
        let window_masks: HashMap<usize, Arc<PackedMask>> = {
            let cache = self
                .mask_cache
                .lock()
                .map_err(|_| "mask cache mutex poisoned".to_string())?;
            (win_start..win_end)
                .filter_map(|idx| cache.get(&idx).map(|m| (idx, Arc::clone(m))))
                .collect()
        };

        let row_bytes = (self.image_width_px + 7) / 8;
        let results: Result<Vec<LayerMeta>, String> = heights
            .par_iter()
            .enumerate()
            .map(|(offset, &z_mm)| {
                let index = start_index + offset;
                let solid = window_masks
                    .get(&index)
                    .ok_or_else(|| format!("missing solid mask for layer {index}"))?;

                let Some((r0, r1, c0, c1)) = solid.bbox else {
                    return self.write_layer(index, z_mm, None);
                };
                let b0 = c0 >> 3;
                let b1 = (c1 + 7) >> 3;
                let crop_rb = b1 - b0;

                // Fast path: entire layer is guaranteed bottom or top shell.
                let full_bottom_cap = self.bottom_layers > 0 && index < self.bottom_layers;
                let full_top_cap =
                    self.top_layers > 0 && index + self.top_layers >= total_layers;
                let final_crop_bits = if full_bottom_cap || full_top_cap {
                    solid.crop_bits.clone()
                } else {
                    let need_edt = self.infill_params.pattern == InfillPattern::Concentric
                        && self.infill_density_pct > 0.0;
                    let (mut interior, edt_grid) = compute_edt_and_erode(
                        solid,
                        self.wall_thickness_mm,
                        self.mm_per_px,
                        need_edt,
                    );

                    // Intersect with upper layers for exposed top shell caps.
                    let mut has_interior = interior.iter().any(|&v| v != 0);
                    if has_interior {
                        for k in 1..=self.top_layers {
                            match window_masks.get(&(index + k)) {
                                Some(m) if !m.is_empty() => {
                                    if !intersect_cropped_mask(&mut interior, r0, r1, b0, b1, m) {
                                        has_interior = false;
                                        break;
                                    }
                                }
                                _ => {
                                    has_interior = false;
                                    break;
                                }
                            }
                        }
                    }

                    // Intersect with lower layers for exposed bottom shell caps.
                    if has_interior {
                        for k in 1..=self.bottom_layers {
                            let neighbor = index
                                .checked_sub(k)
                                .and_then(|ni| window_masks.get(&ni));
                            match neighbor {
                                Some(m) if !m.is_empty() => {
                                    if !intersect_cropped_mask(&mut interior, r0, r1, b0, b1, m) {
                                        has_interior = false;
                                        break;
                                    }
                                }
                                _ => {
                                    has_interior = false;
                                    break;
                                }
                            }
                        }
                    }

                    if !has_interior {
                        solid.crop_bits.clone()
                    } else {
                        // shell = solid & !interior; final = shell | (interior & pattern)
                        let mut out = solid.crop_bits.clone();
                        let h_f = self.image_height_px as f64;
                        let is_gyroid = self.infill_params.pattern == InfillPattern::Gyroid;
                        let gk = self.infill_params.gyroid_k;
                        let gyroid_z = if is_gyroid {
                            (gk * z_mm).sin_cos()
                        } else {
                            (0.0, 1.0)
                        };
                        let col_gyroid: Vec<(f64, f64)> =
                            if is_gyroid && self.infill_density_pct > 0.0 {
                                (c0..c1)
                                    .map(|c| (gk * (c as f64 + 0.5) * self.mm_per_px).sin_cos())
                                    .collect()
                            } else {
                                Vec::new()
                            };

                        for r in r0..r1 {
                            let base = (r - r0) * crop_rb;
                            let y_mm = (h_f - (r as f64 + 0.5)) * self.mm_per_px;
                            let gyroid_y = if is_gyroid && self.infill_density_pct > 0.0 {
                                (gk * y_mm).sin_cos()
                            } else {
                                (0.0, 1.0)
                            };

                            if self.infill_density_pct <= 0.0 {
                                for b in b0..b1 {
                                    let lb = b - b0;
                                    out[base + lb] &= !interior[base + lb];
                                }
                            } else {
                                for b in b0..b1 {
                                    let lb = b - b0;
                                    let ib = interior[base + lb];
                                    if ib == 0 {
                                        continue;
                                    }
                                    let mut pat_byte = 0u8;
                                    let col_base = b << 3;
                                    for bit in 0..8 {
                                        let mask = 0x80u8 >> bit;
                                        if (ib & mask) == 0 {
                                            continue;
                                        }
                                        let col = col_base + bit;
                                        if col < c0 || col >= c1 {
                                            continue;
                                        }
                                        let x_mm = (col as f64 + 0.5) * self.mm_per_px;
                                        let gxy = if is_gyroid {
                                            col_gyroid[col - c0]
                                        } else {
                                            (0.0, 1.0)
                                        };
                                        let dist_mm = match &edt_grid {
                                            Some(g) => g.dist_mm(r, col, self.mm_per_px),
                                            None => 0.0,
                                        };
                                        if self.infill_params.hit(
                                            x_mm, y_mm, z_mm, index, dist_mm, gxy, gyroid_z,
                                            gyroid_y,
                                        ) {
                                            pat_byte |= mask;
                                        }
                                    }
                                    out[base + lb] = (out[base + lb] & !ib) | pat_byte;
                                }
                            }
                        }
                        out
                    }
                };

                if final_crop_bits.iter().all(|&b| b == 0) {
                    return self.write_layer(index, z_mm, None);
                }

                let raw = pack_crop_bits_to_raw(
                    &final_crop_bits,
                    r0,
                    r1,
                    b0,
                    b1,
                    row_bytes,
                    self.image_height_px,
                );
                self.write_layer(index, z_mm, Some(raw))
            })
            .collect();

        // Evict masks older than the next chunk's bottom window.
        let evict_before = chunk_end.saturating_sub(self.bottom_layers);
        if let Ok(mut cache) = self.mask_cache.lock() {
            cache.retain(|&idx, _| idx >= evict_before);
        }

        results
    }
}

#[pymodule]
fn bjam_rust_core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<RustSliceSession>()?;
    Ok(())
}
