//! The NPU workloads, written as OpenVINO IR (version 11 XML plus a weights blob) so no model file
//! is downloaded: matrix products that are compute-bound (prefill-like) and memory-bound (decode-like),
//! and a Llama-style SwiGLU feed-forward block. Weights are random f16 values from a fixed seed, and
//! a CPU reference checks the NPU's output.

/// One workload: its graph, its weights and how much work one inference is.
pub struct Workload {
    pub id: &'static str,
    pub label: String,
    /// "compute", "memory" or "model".
    pub kind: &'static str,
    pub m: usize,
    pub xml: String,
    /// Weight matrices as (rows, cols), in blob order.
    pub weights: Vec<(usize, usize)>,
    pub ffn: bool,
    /// Multiply-adds count twice.
    pub ops: f64,
    pub weight_bytes: f64,
}

impl Workload {
    pub fn input_len(&self) -> usize {
        self.m * self.weights[0].0
    }

    pub fn output_len(&self) -> usize {
        self.m * if self.ffn { self.weights[0].0 } else { self.weights[0].1 }
    }
}

fn dims(d: &[usize]) -> String {
    d.iter().map(|v| format!("<dim>{v}</dim>")).collect()
}

fn port(id: usize, d: &[usize]) -> String {
    format!(r#"<port id="{id}" precision="FP16">{}</port>"#, dims(d))
}

fn parameter(id: usize, name: &str, d: &[usize]) -> String {
    let shape = d.iter().map(usize::to_string).collect::<Vec<_>>().join(",");
    format!(r#"<layer id="{id}" name="{name}" type="Parameter" version="opset1"><data shape="{shape}" element_type="f16"/><output>{}</output></layer>"#, port(0, d))
}

fn constant(id: usize, name: &str, d: &[usize], offset: usize) -> String {
    let shape = d.iter().map(usize::to_string).collect::<Vec<_>>().join(",");
    let size = d.iter().product::<usize>() * 2;
    format!(r#"<layer id="{id}" name="{name}" type="Const" version="opset1"><data element_type="f16" shape="{shape}" offset="{offset}" size="{size}"/><output>{}</output></layer>"#, port(0, d))
}

fn matmul(id: usize, name: &str, a: &[usize], b: &[usize], out: &[usize]) -> String {
    format!(r#"<layer id="{id}" name="{name}" type="MatMul" version="opset1"><data transpose_a="false" transpose_b="false"/><input>{}{}</input><output>{}</output></layer>"#, port(0, a), port(1, b), port(2, out))
}

fn result(id: usize, d: &[usize]) -> String {
    format!(r#"<layer id="{id}" name="out" type="Result" version="opset1"><input>{}</input></layer>"#, port(0, d))
}

fn net(name: &str, layers: &[String], edges: &[(usize, usize, usize, usize)]) -> String {
    let e: String = edges.iter().map(|(fl, fp, tl, tp)| format!(r#"<edge from-layer="{fl}" from-port="{fp}" to-layer="{tl}" to-port="{tp}"/>"#)).collect();
    format!(r#"<?xml version="1.0"?><net name="{name}" version="11"><layers>{}</layers><edges>{e}</edges></net>"#, layers.concat())
}

/// y[m,n] = x[m,k] · W[k,n].
pub fn matmul_workload(id: &'static str, kind: &'static str, m: usize, k: usize, n: usize) -> Workload {
    let layers = [parameter(0, "x", &[m, k]), constant(1, "w", &[k, n], 0), matmul(2, "y", &[m, k], &[k, n], &[m, n]), result(3, &[m, n])];
    let xml = net(id, &layers, &[(0, 0, 2, 0), (1, 0, 2, 1), (2, 2, 3, 0)]);
    let label = if m == 1 { format!("Matrix-vector {k}×{n}, one token (f16)") } else { format!("Matrix multiply {m}×{k}×{n} (f16)") };
    Workload { id, label, kind, m, xml, weights: vec![(k, n)], ffn: false, ops: 2.0 * (m * k * n) as f64, weight_bytes: (k * n * 2) as f64 }
}

/// A SwiGLU feed-forward block, as in Llama: down(swish(x·Wgate) ⊙ (x·Wup)).
pub fn ffn_workload(id: &'static str, m: usize, d: usize, f: usize) -> Workload {
    let s = d * f * 2;
    let layers = [
        parameter(0, "x", &[m, d]),
        constant(1, "w_gate", &[d, f], 0),
        constant(2, "w_up", &[d, f], s),
        constant(3, "w_down", &[f, d], 2 * s),
        matmul(4, "gate", &[m, d], &[d, f], &[m, f]),
        matmul(5, "up", &[m, d], &[d, f], &[m, f]),
        format!(r#"<layer id="6" name="act" type="Swish" version="opset4"><input>{}</input><output>{}</output></layer>"#, port(0, &[m, f]), port(1, &[m, f])),
        format!(r#"<layer id="7" name="mul" type="Multiply" version="opset1"><data auto_broadcast="numpy"/><input>{}{}</input><output>{}</output></layer>"#, port(0, &[m, f]), port(1, &[m, f]), port(2, &[m, f])),
        matmul(8, "down", &[m, f], &[f, d], &[m, d]),
        result(9, &[m, d]),
    ];
    let edges = [(0, 0, 4, 0), (1, 0, 4, 1), (0, 0, 5, 0), (2, 0, 5, 1), (4, 2, 6, 0), (6, 1, 7, 0), (5, 2, 7, 1), (7, 2, 8, 0), (3, 0, 8, 1), (8, 2, 9, 0)];
    let tokens = if m == 1 { "one token".to_string() } else { format!("{m} tokens") };
    Workload {
        id,
        label: format!("Llama 3.2 1B feed-forward block, {tokens} (f16, random weights)"),
        kind: "model",
        m,
        xml: net(id, &layers, &edges),
        weights: vec![(d, f), (d, f), (f, d)],
        ffn: true,
        ops: 3.0 * 2.0 * (m * d * f) as f64,
        weight_bytes: (3 * s) as f64,
    }
}

/// The standard set, from compute-bound to memory-bound. Llama 3.2 1B: hidden 2048, FFN 8192.
pub fn standard() -> Vec<Workload> {
    vec![
        matmul_workload("npu-gemm-2048", "compute", 2048, 2048, 2048),
        matmul_workload("npu-gemm-512x4096", "compute", 512, 4096, 4096),
        matmul_workload("npu-gemv-4096x8192", "memory", 1, 4096, 8192),
        ffn_workload("npu-ffn-prefill", 128, 2048, 8192),
        ffn_workload("npu-ffn-decode", 1, 2048, 8192),
    ]
}

/// Deterministic values in [-0.5, 0.5), scaled so products stay well inside f16 range.
pub fn fill(n: usize, seed: u32, scale: f32) -> Vec<f32> {
    let mut s = seed.wrapping_mul(2654435761).max(1);
    (0..n)
        .map(|_| {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            ((s >> 8) as f32 / (1u32 << 24) as f32 - 0.5) * scale
        })
        .collect()
}

/// Rows of x[.., k] times W[k, n], with W as f16 bits converted one row at a time (so a large
/// matrix is never held in f32).
fn matmul_rows(x: &[f32], k: usize, w: &[u16], n: usize, rows: &[usize], f16: fn(u16) -> f32) -> Vec<Vec<f32>> {
    let mut out = vec![vec![0f32; n]; rows.len()];
    let mut wr = vec![0f32; n];
    for kk in 0..k {
        for (dst, src) in wr.iter_mut().zip(&w[kk * n..(kk + 1) * n]) {
            *dst = f16(*src);
        }
        for (o, &r) in out.iter_mut().zip(rows) {
            let a = x[r * k + kk];
            if a != 0.0 {
                for (y, b) in o.iter_mut().zip(&wr) {
                    *y += a * b;
                }
            }
        }
    }
    out
}

/// Reference outputs for some rows, from the f16 inputs and weights the NPU received.
pub fn reference(w: &Workload, x: &[f32], weights: &[Vec<u16>], rows: &[usize], f16: fn(u16) -> f32) -> Vec<Vec<f32>> {
    if !w.ffn {
        let (k, n) = w.weights[0];
        return matmul_rows(x, k, &weights[0], n, rows, f16);
    }
    let (d, f) = w.weights[0];
    let gate = matmul_rows(x, d, &weights[0], f, rows, f16);
    let up = matmul_rows(x, d, &weights[1], f, rows, f16);
    let h: Vec<f32> = gate.iter().zip(&up).flat_map(|(g, u)| g.iter().zip(u).map(|(g, u)| g / (1.0 + (-g).exp()) * u).collect::<Vec<_>>()).collect();
    let idx: Vec<usize> = (0..rows.len()).collect();
    matmul_rows(&h, f, &weights[2], d, &idx, f16)
}

/// Largest error relative to the largest reference value, over the checked rows.
pub fn max_rel_err(got: &[Vec<f32>], want: &[Vec<f32>]) -> f64 {
    let scale = want.iter().flatten().fold(0f32, |m, v| m.max(v.abs())).max(1e-6);
    got.iter().flatten().zip(want.iter().flatten()).fold(0f32, |m, (g, w)| m.max((g - w).abs())) as f64 / scale as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matmul_ir_is_well_formed() {
        let w = matmul_workload("t", "compute", 2, 3, 4);
        assert!(w.xml.starts_with(r#"<?xml version="1.0"?><net name="t" version="11">"#));
        assert!(w.xml.contains(r#"<data element_type="f16" shape="3,4" offset="0" size="24"/>"#));
        assert!(w.xml.contains(r#"<edge from-layer="2" from-port="2" to-layer="3" to-port="0"/>"#));
        assert_eq!((w.input_len(), w.output_len(), w.ops, w.weight_bytes), (6, 8, 48.0, 24.0));
        assert!(w.label.contains("2×3×4"));
        assert!(matmul_workload("t", "memory", 1, 8, 8).label.contains("one token"));
    }

    #[test]
    fn ffn_ir_has_three_weights_back_to_back() {
        let w = ffn_workload("f", 1, 4, 8);
        assert!(w.xml.contains(r#"name="w_up" type="Const" version="opset1"><data element_type="f16" shape="4,8" offset="64" size="64"/>"#));
        assert!(w.xml.contains(r#"name="w_down" type="Const" version="opset1"><data element_type="f16" shape="8,4" offset="128" size="64"/>"#));
        assert!(w.xml.contains(r#"type="Swish" version="opset4""#));
        assert_eq!(w.edges_count(), 10);
        assert_eq!((w.output_len(), w.ops), (4, 192.0));
    }

    /// Small integers as "f16 bits" for the tests: the value itself.
    fn ident(v: u16) -> f32 {
        v as f32
    }

    #[test]
    fn reference_matches_a_hand_computed_case() {
        // x = [1, 2], W = [[1, 0, 2], [0, 1, 3]] -> [1, 2, 8].
        let w = matmul_workload("t", "compute", 1, 2, 3);
        let r = reference(&w, &[1.0, 2.0], &[vec![1, 0, 2, 0, 1, 3]], &[0], ident);
        assert_eq!(r, vec![vec![1.0, 2.0, 8.0]]);
        // Two rows of x, checking only the second.
        let w2 = matmul_workload("t", "compute", 2, 2, 3);
        assert_eq!(reference(&w2, &[9.0, 9.0, 1.0, 2.0], &[vec![1, 0, 2, 0, 1, 3]], &[1], ident), vec![vec![1.0, 2.0, 8.0]]);
        // SwiGLU with one hidden unit: swish(1)·1 then ·2.
        let f = ffn_workload("f", 1, 1, 1);
        let r = reference(&f, &[1.0], &[vec![1], vec![1], vec![2]], &[0], ident);
        let swish1 = 1.0 / (1.0 + (-1f32).exp());
        assert!((r[0][0] - 2.0 * swish1).abs() < 1e-6);
        assert!((max_rel_err(&[vec![1.0, 2.1]], &[vec![1.0, 2.0]]) - 0.05).abs() < 1e-6);
    }

    #[test]
    fn fill_is_deterministic_and_bounded() {
        let a = fill(1000, 7, 1.0);
        assert_eq!(a, fill(1000, 7, 1.0));
        assert!(a.iter().all(|v| (-0.5..0.5).contains(v)));
        assert_ne!(a, fill(1000, 8, 1.0));
    }

    impl Workload {
        fn edges_count(&self) -> usize {
            self.xml.matches("<edge ").count()
        }
    }
}
