use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use flate2::write::ZlibEncoder;
use flate2::Compression;
use pyo3::exceptions::{PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use rayon::prelude::*;

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const WELD_SCALE: f64 = 1e5;
const TOP_EPS: f64 = 1e-12;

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

#[inline]
fn read_f64_le(bytes: &[u8], offset: usize) -> f64 {
    f64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
}

#[inline]
fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

#[inline]
fn intersect_edge(
    verts: &[[f64; 3]],
    u: u32,
    v: u32,
    z_mm: f64,
) -> (f64, f64) {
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
        // Temporarily hide start_eid and find a path sv -> su.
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

fn rasterize_body_into_raw(
    raw: &mut [u8],
    stride: usize,
    width: usize,
    height: usize,
    mm_per_px: f64,
    graph: &SliceGraph,
    closed_edges: &[(u32, u32)],
) {
    if closed_edges.is_empty() {
        return;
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

    // Find active row range [min_row, max_row) to keep bucket allocation small.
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
        return;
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

    for (offset, xs) in buckets.iter_mut().enumerate() {
        if xs.len() < 2 {
            continue;
        }
        xs.sort_unstable_by(f64::total_cmp);
        let row = active_min + offset;
        let row_pixels = &mut raw[row * stride + 1..(row + 1) * stride];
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
            or_bit_span(row_pixels, col_start, col_end);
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
    let mut encoder = ZlibEncoder::new(Vec::with_capacity(raw.len() / 16 + 256), Compression::fast());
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
    mesh_z_max: f64,
    image_width_px: usize,
    image_height_px: usize,
    mm_per_px: f64,
    output_dir: PathBuf,
    blank_png: Arc<Vec<u8>>,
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
        body_face_ends = None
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
            return Err(PyValueError::new_err(
                "image dimensions must be positive",
            ));
        }
        if !mm_per_px.is_finite() || mm_per_px <= 0.0 {
            return Err(PyValueError::new_err("mm_per_px must be positive and finite"));
        }

        let mut m = [[0.0f64; 4]; 4];
        for r in 0..4 {
            for c in 0..4 {
                m[r][c] = read_f64_le(matrix_f64_le, (r * 4 + c) * 8);
            }
        }

        let n_verts = vertices_f64_le.len() / 24;
        let mut vertices = Vec::with_capacity(n_verts);
        for i in 0..n_verts {
            let base = i * 24;
            let vx = read_f64_le(vertices_f64_le, base);
            let vy = read_f64_le(vertices_f64_le, base + 8);
            let vz = read_f64_le(vertices_f64_le, base + 16);
            vertices.push([
                vx * m[0][0] + vy * m[0][1] + vz * m[0][2] + m[0][3],
                vx * m[1][0] + vy * m[1][1] + vz * m[1][2] + m[1][3],
                vx * m[2][0] + vy * m[2][1] + vz * m[2][2] + m[2][3],
            ]);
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
            Some(ends) if !ends.is_empty() => {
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
            _ => {
                if n_faces > 0 {
                    vec![(0, n_faces)]
                } else {
                    Vec::new()
                }
            }
        };

        let mut bodies = Vec::with_capacity(ranges.len());
        for (start, end) in ranges {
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
            bodies.push(BodyMesh { tris, z_min, z_max });
        }

        let out_path = PathBuf::from(output_dir);
        fs::create_dir_all(&out_path)
            .map_err(|e| PyRuntimeError::new_err(format!("failed to create output_dir: {e}")))?;

        let row_bytes = (image_width_px + 7) / 8;
        let blank_raw = vec![0u8; image_height_px * (1 + row_bytes)];
        let blank_png = Arc::new(
            encode_1bit_png(&blank_raw, image_width_px, image_height_px)
                .map_err(|e| PyRuntimeError::new_err(format!("blank PNG encode failed: {e}")))?,
        );

        Ok(Self {
            vertices,
            bodies,
            mesh_z_max,
            image_width_px,
            image_height_px,
            mm_per_px,
            output_dir: out_path,
            blank_png,
        })
    }

    fn slice_chunk(
        &self,
        py: Python<'_>,
        start_index: usize,
        heights: Vec<f64>,
    ) -> PyResult<Vec<(usize, f64, f64)>> {
        py.allow_threads(|| {
            heights
                .par_iter()
                .enumerate()
                .map(|(offset, &z_mm)| self.slice_single(start_index + offset, z_mm))
                .collect::<Result<Vec<_>, String>>()
        })
        .map_err(PyRuntimeError::new_err)
    }
}

impl RustSliceSession {
    fn slice_single(&self, index: usize, z_mm: f64) -> Result<(usize, f64, f64), String> {
        let png_path = self.output_dir.join(format!("layer_{index:06}.png"));
        let use_ge = z_mm >= self.mesh_z_max - TOP_EPS;

        let mut body_slices: Vec<(SliceGraph, Vec<(u32, u32)>)> = Vec::new();
        for body in &self.bodies {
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
            write_atomic(&png_path, &self.blank_png)
                .map_err(|e| format!("failed to write blank layer {index}: {e}"))?;
            return Ok((index, z_mm, 0.0));
        }

        let row_bytes = (self.image_width_px + 7) / 8;
        let stride = 1 + row_bytes;
        let mut raw = vec![0u8; self.image_height_px * stride];

        for (graph, closed) in &body_slices {
            rasterize_body_into_raw(
                &mut raw,
                stride,
                self.image_width_px,
                self.image_height_px,
                self.mm_per_px,
                graph,
                closed,
            );
        }

        // Byte 0 of every scanline is PNG filter type 0 (None) and bits >= width
        // are never set, so counting set bits across `raw` gives exact coverage.
        let solid_pixels: u64 = raw.iter().map(|b| b.count_ones() as u64).sum();
        if solid_pixels == 0 {
            write_atomic(&png_path, &self.blank_png)
                .map_err(|e| format!("failed to write blank layer {index}: {e}"))?;
            return Ok((index, z_mm, 0.0));
        }

        let total_pixels = (self.image_width_px as u64) * (self.image_height_px as u64);
        let coverage_pct = (solid_pixels as f64) / (total_pixels as f64) * 100.0;
        let png = encode_1bit_png(&raw, self.image_width_px, self.image_height_px)
            .map_err(|e| format!("failed to encode PNG for layer {index}: {e}"))?;
        write_atomic(&png_path, &png)
            .map_err(|e| format!("failed to write layer {index}: {e}"))?;

        Ok((index, z_mm, coverage_pct))
    }
}

#[pymodule]
fn bjam_rust_core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<RustSliceSession>()?;
    Ok(())
}
