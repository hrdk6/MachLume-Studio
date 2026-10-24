//! Ports of llama.cpp's CPU inner loops for x86-64, and the scalar references the self-checks compare
//! them with. Sources: ggml/src/ggml-cpu/arch/x86/quants.c (vec_dot), arch/x86/repack.cpp (the
//! interleaved q4_0x8 GEMV and GEMM) and vec.h / simd-mappings.h (f32 and f16 dot products), AVX2 paths.
//!
//! The int8 kernels exist twice, as ggml is built twice for these CPUs: with AVX-VNNI (`vpdpbusd`,
//! Ollama's "alderlake" build) and without it (`vpmaddubsw` + `vpmaddwd`, its "haswell" build).
//! The instruction sequence follows ggml's line by line; register allocation is rustc/LLVM's own.
//!
//! # Safety
//! Every SIMD function requires the instruction sets named in its `target_feature` attribute. The
//! suite calls them only after `is_x86_feature_detected!` confirmed those sets on this CPU.

#![allow(clippy::missing_safety_doc)]

use std::arch::x86_64::*;

/// Weights per quantization block (QK4_0 = QK8_0 = 32).
pub const QK: usize = 32;

/// block_q8_0: fp16 scale + 32 int8 values (34 bytes).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BlockQ8_0 {
    pub d: u16,
    pub qs: [i8; QK],
}

/// block_q4_0: fp16 scale + 32 4-bit values offset by 8; byte j holds values j (low) and j + 16 (high).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BlockQ4_0 {
    pub d: u16,
    pub qs: [u8; QK / 2],
}

/// block_q4_0x8: the same block of 8 consecutive weight rows, interleaved in 8-byte chunks with the
/// nibbles made signed (XOR 0x88), as ggml's CPU_REPACK buffer stores Q4_0 on AVX2 CPUs.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BlockQ4_0x8 {
    pub d: [u16; 8],
    pub qs: [u8; QK * 4],
}

/// block_q8_0x4: the same block of 4 consecutive activation rows, interleaved in 8-byte chunks.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BlockQ8_0x4 {
    pub d: [u16; 4],
    pub qs: [i8; QK * 4],
}

/* ------------------------------------------------------------------ fp16 */

pub fn f16_to_f32(h: u16) -> f32 {
    let sign = ((h >> 15) as u32) << 31;
    let exp = ((h >> 10) & 0x1f) as u32;
    let man = (h & 0x3ff) as u32;
    let bits = match exp {
        0 if man == 0 => sign,
        0 => {
            // Subnormal: normalise the mantissa.
            let mut e = 127 - 15 + 1;
            let mut m = man;
            while m & 0x400 == 0 {
                m <<= 1;
                e -= 1;
            }
            sign | (e << 23) | ((m & 0x3ff) << 13)
        }
        31 => sign | 0x7f80_0000 | (man << 13),
        _ => sign | ((exp + 127 - 15) << 23) | (man << 13),
    };
    f32::from_bits(bits)
}

/// Round-to-nearest conversion for the normal range, which is all the benchmark scales use.
pub fn f32_to_f16(x: f32) -> u16 {
    let b = x.to_bits();
    let sign = ((b >> 16) & 0x8000) as u16;
    let exp = ((b >> 23) & 0xff) as i32 - 127 + 15;
    let man = b & 0x7f_ffff;
    if exp <= 0 {
        return sign;
    }
    if exp >= 31 {
        return sign | 0x7c00;
    }
    let mut h = ((exp as u32) << 10) | (man >> 13);
    if man & 0x1000 != 0 {
        h += 1;
    }
    sign | h as u16
}

/* ------------------------------------------------------------------ packing (ggml's layouts) */

/// quantize_row_q4_0's packing of 32 values in [-8, 7].
pub fn pack_q4_0(vals: &[i8], d: f32) -> BlockQ4_0 {
    let mut qs = [0u8; QK / 2];
    for (j, q) in qs.iter_mut().enumerate() {
        *q = ((vals[j] + 8) as u8) | (((vals[j + 16] + 8) as u8) << 4);
    }
    BlockQ4_0 { d: f32_to_f16(d), qs }
}

/// make_block_q4_0x8 with blck_size_interleave = 8 (repack.cpp).
pub fn repack_q4_0x8(blocks: &[BlockQ4_0; 8]) -> BlockQ4_0x8 {
    let mut out = BlockQ4_0x8 { d: [0; 8], qs: [0; QK * 4] };
    for (i, b) in blocks.iter().enumerate() {
        out.d[i] = b.d;
    }
    for i in 0..16 {
        let src = &blocks[i % 8].qs[(i / 8) * 8..(i / 8) * 8 + 8];
        for (o, q) in out.qs[i * 8..i * 8 + 8].iter_mut().zip(src) {
            *o = q ^ 0x88;
        }
    }
    out
}

/// make_block_q8_0x4 with blck_size_interleave = 8 (repack.cpp).
pub fn interleave_q8_0x4(blocks: &[BlockQ8_0; 4]) -> BlockQ8_0x4 {
    let mut out = BlockQ8_0x4 { d: [0; 4], qs: [0; QK * 4] };
    for (i, b) in blocks.iter().enumerate() {
        out.d[i] = b.d;
    }
    for i in 0..16 {
        let src = &blocks[i % 4].qs[(i / 4) * 8..(i / 4) * 8 + 8];
        out.qs[i * 8..i * 8 + 8].copy_from_slice(src);
    }
    out
}

/* ------------------------------------------------------------------ scalar references */

pub fn ref_dot_f32(x: &[f32], y: &[f32]) -> f64 {
    x.iter().zip(y).map(|(a, b)| *a as f64 * *b as f64).sum()
}

pub fn ref_dot_f16(x: &[u16], y: &[u16]) -> f64 {
    x.iter().zip(y).map(|(a, b)| f16_to_f32(*a) as f64 * f16_to_f32(*b) as f64).sum()
}

pub fn ref_dot_q8_0(x: &[BlockQ8_0], y: &[BlockQ8_0]) -> f64 {
    x.iter()
        .zip(y)
        .map(|(a, b)| {
            let s: i32 = a.qs.iter().zip(&b.qs).map(|(p, q)| *p as i32 * *q as i32).sum();
            s as f64 * f16_to_f32(a.d) as f64 * f16_to_f32(b.d) as f64
        })
        .sum()
}

pub fn ref_dot_q4_0(x: &[BlockQ4_0], y: &[BlockQ8_0]) -> f64 {
    x.iter()
        .zip(y)
        .map(|(a, b)| {
            let mut s = 0i32;
            for j in 0..QK / 2 {
                s += ((a.qs[j] & 0xf) as i32 - 8) * b.qs[j] as i32;
                s += ((a.qs[j] >> 4) as i32 - 8) * b.qs[j + 16] as i32;
            }
            s as f64 * f16_to_f32(a.d) as f64 * f16_to_f32(b.d) as f64
        })
        .sum()
}

/* ------------------------------------------------------------------ shared SIMD helpers */

macro_rules! hsum_ps {
    ($x:expr) => {{
        let x = $x;
        let r = _mm_add_ps(_mm256_extractf128_ps::<1>(x), _mm256_castps256_ps128(x));
        let r = _mm_add_ps(r, _mm_movehl_ps(r, r));
        let r = _mm_add_ss(r, _mm_movehdup_ps(r));
        _mm_cvtss_f32(r)
    }};
}

/// GGML_CPU_FP16_TO_FP32 with F16C (`_cvtsh_ss`).
macro_rules! fp16 {
    ($h:expr) => {
        _mm_cvtss_f32(_mm_cvtph_ps(_mm_cvtsi32_si128($h as i32)))
    };
}

/// mul_sum_us8_pairs_acc_int32x8: unsigned x signed bytes, summed in groups of four into int32 lanes.
macro_rules! mul_sum_us8_acc {
    (vnni, $acc:expr, $ax:expr, $sy:expr) => {
        _mm256_dpbusd_avx_epi32($acc, $ax, $sy)
    };
    (plain, $acc:expr, $ax:expr, $sy:expr) => {
        _mm256_add_epi32($acc, _mm256_madd_epi16(_mm256_set1_epi16(1), _mm256_maddubs_epi16($ax, $sy)))
    };
}

/// mul_sum_i8_pairs_acc_int32x8: signed x signed bytes through the sign trick.
macro_rules! mul_sum_i8_acc {
    ($mode:tt, $acc:expr, $x:expr, $y:expr) => {{
        let x = $x;
        let ax = _mm256_sign_epi8(x, x);
        let sy = _mm256_sign_epi8($y, x);
        mul_sum_us8_acc!($mode, $acc, ax, sy)
    }};
}

/// One shuffle pattern of the q4_0x8 GEMM: four 8-byte steps of activations (`$l`, shuffled by `$imm`)
/// against weights (`$wv`), accumulated from the last step to the first as ggml nests them.
macro_rules! chain4 {
    ($mode:tt, $l:expr, $imm:literal, $wv:expr) => {{
        let mut t = _mm256_setzero_si256();
        t = mul_sum_i8_acc!($mode, t, _mm256_shuffle_epi32::<$imm>($l[3]), $wv[3]);
        t = mul_sum_i8_acc!($mode, t, _mm256_shuffle_epi32::<$imm>($l[2]), $wv[2]);
        t = mul_sum_i8_acc!($mode, t, _mm256_shuffle_epi32::<$imm>($l[1]), $wv[1]);
        mul_sum_i8_acc!($mode, t, _mm256_shuffle_epi32::<$imm>($l[0]), $wv[0])
    }};
}

/* ------------------------------------------------------------------ f32 / f16 kernels */

/// Twelve independent FMA chains on 8 lanes: 192 FLOP per iteration, register-only.
#[target_feature(enable = "avx2,fma")]
pub fn fma_peak(iters: usize) -> f32 {
    let a = _mm256_set1_ps(0.999_99);
    let b = _mm256_set1_ps(1e-6);
    let mut r = [_mm256_set1_ps(1.0); 12];
    for (i, v) in r.iter_mut().enumerate() {
        *v = _mm256_set1_ps(1.0 + i as f32 * 0.01);
    }
    let [mut r0, mut r1, mut r2, mut r3, mut r4, mut r5, mut r6, mut r7, mut r8, mut r9, mut r10, mut r11] = r;
    for _ in 0..iters {
        r0 = _mm256_fmadd_ps(r0, a, b);
        r1 = _mm256_fmadd_ps(r1, a, b);
        r2 = _mm256_fmadd_ps(r2, a, b);
        r3 = _mm256_fmadd_ps(r3, a, b);
        r4 = _mm256_fmadd_ps(r4, a, b);
        r5 = _mm256_fmadd_ps(r5, a, b);
        r6 = _mm256_fmadd_ps(r6, a, b);
        r7 = _mm256_fmadd_ps(r7, a, b);
        r8 = _mm256_fmadd_ps(r8, a, b);
        r9 = _mm256_fmadd_ps(r9, a, b);
        r10 = _mm256_fmadd_ps(r10, a, b);
        r11 = _mm256_fmadd_ps(r11, a, b);
    }
    let s = _mm256_add_ps(_mm256_add_ps(_mm256_add_ps(r0, r1), _mm256_add_ps(r2, r3)), _mm256_add_ps(_mm256_add_ps(r4, r5), _mm256_add_ps(r6, r7)));
    hsum_ps!(_mm256_add_ps(s, _mm256_add_ps(_mm256_add_ps(r8, r9), _mm256_add_ps(r10, r11))))
}

pub const FMA_FLOPS_PER_ITER: f64 = 12.0 * 8.0 * 2.0;

/// ggml_vec_dot_f32 (GGML_F32_STEP 32, four accumulators of 8). Length must be a multiple of 32.
#[target_feature(enable = "avx2,fma")]
pub fn dot_f32(x: &[f32], y: &[f32]) -> f32 {
    let n = x.len().min(y.len()) / 32 * 32;
    let (px, py) = (x.as_ptr(), y.as_ptr());
    let (mut s0, mut s1, mut s2, mut s3) = (_mm256_setzero_ps(), _mm256_setzero_ps(), _mm256_setzero_ps(), _mm256_setzero_ps());
    let mut i = 0;
    while i < n {
        // SAFETY: i + 32 <= n <= both lengths.
        unsafe {
            s0 = _mm256_fmadd_ps(_mm256_loadu_ps(px.add(i)), _mm256_loadu_ps(py.add(i)), s0);
            s1 = _mm256_fmadd_ps(_mm256_loadu_ps(px.add(i + 8)), _mm256_loadu_ps(py.add(i + 8)), s1);
            s2 = _mm256_fmadd_ps(_mm256_loadu_ps(px.add(i + 16)), _mm256_loadu_ps(py.add(i + 16)), s2);
            s3 = _mm256_fmadd_ps(_mm256_loadu_ps(px.add(i + 24)), _mm256_loadu_ps(py.add(i + 24)), s3);
        }
        i += 32;
    }
    hsum_ps!(_mm256_add_ps(_mm256_add_ps(s0, s1), _mm256_add_ps(s2, s3)))
}

/// ggml_vec_dot_f16: fp16 loads widened with F16C, f32 accumulation. Length a multiple of 32.
#[target_feature(enable = "avx2,fma,f16c")]
pub fn dot_f16(x: &[u16], y: &[u16]) -> f32 {
    let n = x.len().min(y.len()) / 32 * 32;
    let (px, py) = (x.as_ptr(), y.as_ptr());
    let (mut s0, mut s1, mut s2, mut s3) = (_mm256_setzero_ps(), _mm256_setzero_ps(), _mm256_setzero_ps(), _mm256_setzero_ps());
    macro_rules! ld {
        ($p:expr) => {
            _mm256_cvtph_ps(_mm_loadu_si128($p as *const __m128i))
        };
    }
    let mut i = 0;
    while i < n {
        // SAFETY: i + 32 <= n <= both lengths.
        unsafe {
            s0 = _mm256_fmadd_ps(ld!(px.add(i)), ld!(py.add(i)), s0);
            s1 = _mm256_fmadd_ps(ld!(px.add(i + 8)), ld!(py.add(i + 8)), s1);
            s2 = _mm256_fmadd_ps(ld!(px.add(i + 16)), ld!(py.add(i + 16)), s2);
            s3 = _mm256_fmadd_ps(ld!(px.add(i + 24)), ld!(py.add(i + 24)), s3);
        }
        i += 32;
    }
    hsum_ps!(_mm256_add_ps(_mm256_add_ps(s0, s1), _mm256_add_ps(s2, s3)))
}

/// ggml_vec_mad_f16: y += x · v on fp16 vectors, widened to f32 for the multiply-add and narrowed back
/// on every store (GGML_F16_STEP 32). Length a multiple of 32.
#[target_feature(enable = "avx2,fma,f16c")]
pub fn mad_f16(y: &mut [u16], x: &[u16], v: f32) {
    let n = y.len().min(x.len()) / 32 * 32;
    let vx = _mm256_set1_ps(v);
    let (py, px) = (y.as_mut_ptr(), x.as_ptr());
    let mut i = 0;
    while i < n {
        for j in [0, 8, 16, 24] {
            // SAFETY: i + j + 8 <= n <= both lengths.
            unsafe {
                let ax = _mm256_cvtph_ps(_mm_loadu_si128(px.add(i + j) as *const __m128i));
                let ay = _mm256_cvtph_ps(_mm_loadu_si128(py.add(i + j) as *const __m128i));
                _mm_storeu_si128(py.add(i + j) as *mut __m128i, _mm256_cvtps_ph::<0>(_mm256_fmadd_ps(ax, vx, ay)));
            }
        }
        i += 32;
    }
}

/// ggml_vec_scale_f16: y *= v on an fp16 vector. Length a multiple of 32.
#[target_feature(enable = "avx2,fma,f16c")]
pub fn scale_f16(y: &mut [u16], v: f32) {
    let n = y.len() / 32 * 32;
    let vx = _mm256_set1_ps(v);
    let py = y.as_mut_ptr();
    let mut i = 0;
    while i < n {
        // SAFETY: i + 8 <= n <= y.len().
        unsafe {
            let ay = _mm256_cvtph_ps(_mm_loadu_si128(py.add(i) as *const __m128i));
            _mm_storeu_si128(py.add(i) as *mut __m128i, _mm256_cvtps_ph::<0>(_mm256_mul_ps(ay, vx)));
        }
        i += 8;
    }
}

/// One query head of llama.cpp's CPU flash attention for a decoded token, with an fp16 KV cache
/// (ggml_compute_forward_flash_attn_ext_f16_one_chunk, which decode uses): for every cached position an
/// fp16 dot product with the key, the mask, the online softmax (expf, and a rescale of the accumulator
/// when a new maximum appears) and the fp16 accumulation of the value. `k` and `v` hold `mask.len()`
/// rows of `q.len()` values. Returns the softmax denominator; `acc` holds the unnormalised output.
#[target_feature(enable = "avx2,fma,f16c")]
pub fn attn_decode_f16(q: &[u16], k: &[u16], v: &[u16], mask: &[u16], acc: &mut [u16], scale: f32) -> f32 {
    let d = q.len();
    acc.fill(0);
    let mut sum = 0f32;
    let mut max = f32::NEG_INFINITY;
    for (ic, &m) in mask.iter().enumerate() {
        let mv = fp16!(m);
        if mv == f32::NEG_INFINITY {
            continue;
        }
        let s = dot_f16(&k[ic * d..(ic + 1) * d], q) * scale + mv;
        let (ms, vs) = if s > max {
            let old = max;
            max = s;
            let ms = (old - max).exp();
            scale_f16(acc, ms);
            (ms, 1.0)
        } else {
            (1.0, (s - max).exp())
        };
        mad_f16(acc, &v[ic * d..(ic + 1) * d], vs);
        sum = sum * ms + vs;
    }
    sum
}

/// Softmax attention of one query over `n` key/value rows, in f64: the reference for `attn_decode_f16`.
pub fn ref_attention(q: &[u16], k: &[u16], v: &[u16], n: usize, scale: f32) -> Vec<f64> {
    let d = q.len();
    let s: Vec<f64> = (0..n).map(|i| ref_dot_f16(&k[i * d..(i + 1) * d], q) * scale as f64).collect();
    let m = s.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let w: Vec<f64> = s.iter().map(|x| (x - m).exp()).collect();
    let total: f64 = w.iter().sum();
    (0..d).map(|j| (0..n).map(|i| w[i] * f16_to_f32(v[i * d + j]) as f64).sum::<f64>() / total).collect()
}

/// Streaming read: sums a buffer with four vector accumulators (128 bytes per iteration).
#[target_feature(enable = "avx2")]
pub fn read_sum(x: &[f32]) -> f32 {
    let n = x.len() / 32 * 32;
    let p = x.as_ptr();
    let (mut s0, mut s1, mut s2, mut s3) = (_mm256_setzero_ps(), _mm256_setzero_ps(), _mm256_setzero_ps(), _mm256_setzero_ps());
    let mut i = 0;
    while i < n {
        // SAFETY: i + 32 <= n <= x.len().
        unsafe {
            s0 = _mm256_add_ps(_mm256_loadu_ps(p.add(i)), s0);
            s1 = _mm256_add_ps(_mm256_loadu_ps(p.add(i + 8)), s1);
            s2 = _mm256_add_ps(_mm256_loadu_ps(p.add(i + 16)), s2);
            s3 = _mm256_add_ps(_mm256_loadu_ps(p.add(i + 24)), s3);
        }
        i += 32;
    }
    hsum_ps!(_mm256_add_ps(_mm256_add_ps(s0, s1), _mm256_add_ps(s2, s3)))
}

/* ------------------------------------------------------------------ int8 kernels, two builds */

macro_rules! int8_kernels {
    ($name:ident, $features:literal, $mode:tt) => {
        pub mod $name {
            use super::*;

            /// ggml_vec_dot_q8_0_q8_0, AVX2 path.
            #[target_feature(enable = $features)]
            pub fn dot_q8_0(x: &[BlockQ8_0], y: &[BlockQ8_0]) -> f32 {
                let mut acc = _mm256_setzero_ps();
                for (bx, by) in x.iter().zip(y) {
                    let d = _mm256_set1_ps(fp16!(bx.d) * fp16!(by.d));
                    // SAFETY: each qs array is 32 bytes.
                    let (qx, qy) = unsafe { (_mm256_loadu_si256(bx.qs.as_ptr() as *const __m256i), _mm256_loadu_si256(by.qs.as_ptr() as *const __m256i)) };
                    let q = _mm256_cvtepi32_ps(mul_sum_i8_acc!($mode, _mm256_setzero_si256(), qx, qy));
                    acc = _mm256_fmadd_ps(d, q, acc);
                }
                hsum_ps!(acc)
            }

            /// ggml_vec_dot_q4_0_q8_0, AVX2 path (bytes_from_nibbles_32, offset by 8).
            #[target_feature(enable = $features)]
            pub fn dot_q4_0(x: &[BlockQ4_0], y: &[BlockQ8_0]) -> f32 {
                let mut acc = _mm256_setzero_ps();
                let low = _mm256_set1_epi8(0xf);
                let off = _mm256_set1_epi8(8);
                for (bx, by) in x.iter().zip(y) {
                    let d = _mm256_set1_ps(fp16!(bx.d) * fp16!(by.d));
                    // SAFETY: qs arrays are 16 and 32 bytes.
                    let (tmp, qy) = unsafe { (_mm_loadu_si128(bx.qs.as_ptr() as *const __m128i), _mm256_loadu_si256(by.qs.as_ptr() as *const __m256i)) };
                    let qx = _mm256_sub_epi8(_mm256_and_si256(low, _mm256_set_m128i(_mm_srli_epi16::<4>(tmp), tmp)), off);
                    let q = _mm256_cvtepi32_ps(mul_sum_i8_acc!($mode, _mm256_setzero_si256(), qx, qy));
                    acc = _mm256_fmadd_ps(d, q, acc);
                }
                hsum_ps!(acc)
            }

            /// gemv_q4_b32_8x8_q8_0_lut_avx<block_q4_0x8> for one activation row: decode's matmul.
            /// `w` holds groups of 8 weight rows, `nb` blocks each; `s` receives 8 outputs per group.
            #[target_feature(enable = $features)]
            pub fn gemv_q4_0x8(w: &[BlockQ4_0x8], a: &[BlockQ8_0], s: &mut [f32]) {
                let nb = a.len();
                let groups = w.len() / nb;
                assert!(s.len() >= groups * 8);
                let lut = {
                    let l = _mm256_castsi128_si256(_mm_set_epi8(-1, -2, -3, -4, -5, -6, -7, -8, 7, 6, 5, 4, 3, 2, 1, 0));
                    _mm256_permute2f128_si256::<0>(l, l)
                };
                let m4b = _mm256_set1_epi8(0x0f);
                let finalperm = _mm256_set_epi32(7, 5, 3, 1, 6, 4, 2, 0);
                let changemask = _mm_set_epi8(15, 14, 7, 6, 13, 12, 5, 4, 11, 10, 3, 2, 9, 8, 1, 0);
                for x in 0..groups {
                    let mut acc_row = _mm256_setzero_ps();
                    for (bw, ba) in w[x * nb..(x + 1) * nb].iter().zip(a) {
                        let q = bw.qs.as_ptr() as *const __m256i;
                        // SAFETY: qs is 128 bytes (four 32-byte vectors); d is 16 bytes; a.qs is 32 bytes.
                        let (r0123_0, r4567_0, r0123_1, r4567_1, d_w, l0, l1) = unsafe {
                            (
                                _mm256_loadu_si256(q),
                                _mm256_loadu_si256(q.add(1)),
                                _mm256_loadu_si256(q.add(2)),
                                _mm256_loadu_si256(q.add(3)),
                                _mm_loadu_si128(bw.d.as_ptr() as *const __m128i),
                                _mm_loadu_si128(ba.qs.as_ptr() as *const __m128i),
                                _mm_loadu_si128(ba.qs.as_ptr().add(16) as *const __m128i),
                            )
                        };
                        let v0123_0 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r0123_0, m4b));
                        let v4567_0 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r4567_0, m4b));
                        let v0123_1 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r0123_1, m4b));
                        let v4567_1 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r4567_1, m4b));
                        let v0123_2 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r0123_0), m4b));
                        let v4567_2 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r4567_0), m4b));
                        let v0123_3 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r0123_1), m4b));
                        let v4567_3 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r4567_1), m4b));
                        let col_scale = _mm256_cvtph_ps(_mm_shuffle_epi8(d_w, changemask));
                        let row_scale = _mm256_set1_ps(fp16!(ba.d));
                        let c0 = _mm256_castsi128_si256(l0);
                        let c1 = _mm256_castsi128_si256(l1);
                        let lhs0 = _mm256_permute2f128_si256::<0>(c0, c0);
                        let lhs1 = _mm256_permute2f128_si256::<0>(c1, c1);
                        let mut iacc = _mm256_setzero_si256();
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(v0123_0, _mm256_shuffle_epi32::<177>(v4567_0)), _mm256_shuffle_epi32::<0>(lhs0));
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(_mm256_shuffle_epi32::<177>(v0123_0), v4567_0), _mm256_shuffle_epi32::<85>(lhs0));
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(v0123_1, _mm256_shuffle_epi32::<177>(v4567_1)), _mm256_shuffle_epi32::<170>(lhs0));
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(_mm256_shuffle_epi32::<177>(v0123_1), v4567_1), _mm256_shuffle_epi32::<255>(lhs0));
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(v0123_2, _mm256_shuffle_epi32::<177>(v4567_2)), _mm256_shuffle_epi32::<0>(lhs1));
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(_mm256_shuffle_epi32::<177>(v0123_2), v4567_2), _mm256_shuffle_epi32::<85>(lhs1));
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(v0123_3, _mm256_shuffle_epi32::<177>(v4567_3)), _mm256_shuffle_epi32::<170>(lhs1));
                        iacc = mul_sum_i8_acc!($mode, iacc, _mm256_blend_epi32::<170>(_mm256_shuffle_epi32::<177>(v0123_3), v4567_3), _mm256_shuffle_epi32::<255>(lhs1));
                        acc_row = _mm256_fmadd_ps(_mm256_cvtepi32_ps(iacc), _mm256_mul_ps(col_scale, row_scale), acc_row);
                    }
                    acc_row = _mm256_permutevar8x32_ps(acc_row, finalperm);
                    // SAFETY: s.len() >= groups * 8, asserted above.
                    unsafe { _mm256_storeu_ps(s.as_mut_ptr().add(x * 8), acc_row) };
                }
            }

            /// gemm_q4_b32_8x8_q8_0_lut_avx<block_q4_0x8>, AVX2 main loop: tiles of 16 activation rows
            /// x 8 weight rows, prefill's matmul. `a` holds groups of 4 activation rows (`nb` blocks each,
            /// a multiple of 4 groups); `s` is rows x (8 x weight groups), row stride `bs`.
            #[target_feature(enable = $features)]
            pub fn gemm_q4_0x8(w: &[BlockQ4_0x8], a: &[BlockQ8_0x4], nb: usize, s: &mut [f32], bs: usize) {
                let groups = w.len() / nb;
                let row_groups = a.len() / nb;
                assert!(row_groups % 4 == 0 && bs >= groups * 8 && s.len() >= row_groups * 4 * bs);
                let lut = {
                    let l = _mm256_castsi128_si256(_mm_set_epi8(-1, -2, -3, -4, -5, -6, -7, -8, 7, 6, 5, 4, 3, 2, 1, 0));
                    _mm256_permute2f128_si256::<0>(l, l)
                };
                let m4b = _mm256_set1_epi8(0x0f);
                let load_mask = _mm_blend_epi32::<3>(_mm_setzero_si128(), _mm_set1_epi32(-1));
                let required_order = _mm256_set_epi32(3, 2, 1, 0, 7, 6, 5, 4);
                let mut y = 0;
                while y < row_groups {
                    let a_rows = [&a[y * nb..], &a[(y + 1) * nb..], &a[(y + 2) * nb..], &a[(y + 3) * nb..]];
                    for x in 0..groups {
                        let b_ptr = &w[x * nb..(x + 1) * nb];
                        let mut acc = [_mm256_setzero_ps(); 16];
                        for b in 0..nb {
                            let q = b_ptr[b].qs.as_ptr() as *const __m256i;
                            // SAFETY: qs is 128 bytes; d is 16 bytes.
                            let (r0123_0, r4567_0, r0123_1, r4567_1, d_w) = unsafe {
                                (
                                    _mm256_loadu_si256(q),
                                    _mm256_loadu_si256(q.add(1)),
                                    _mm256_loadu_si256(q.add(2)),
                                    _mm256_loadu_si256(q.add(3)),
                                    _mm_loadu_si128(b_ptr[b].d.as_ptr() as *const __m128i),
                                )
                            };
                            let r0145_0 = _mm256_blend_epi32::<240>(r0123_0, _mm256_permutevar8x32_epi32(r4567_0, required_order));
                            let r2367_0 = _mm256_blend_epi32::<240>(_mm256_permutevar8x32_epi32(r0123_0, required_order), r4567_0);
                            let r0145_1 = _mm256_blend_epi32::<240>(r0123_1, _mm256_permutevar8x32_epi32(r4567_1, required_order));
                            let r2367_1 = _mm256_blend_epi32::<240>(_mm256_permutevar8x32_epi32(r0123_1, required_order), r4567_1);
                            let m0145_0 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r0145_0, m4b));
                            let m2367_0 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r2367_0, m4b));
                            let m0145_1 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r0145_1, m4b));
                            let m2367_1 = _mm256_shuffle_epi8(lut, _mm256_and_si256(r2367_1, m4b));
                            let m0145_2 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r0145_0), m4b));
                            let m2367_2 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r2367_0), m4b));
                            let m0145_3 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r0145_1), m4b));
                            let m2367_3 = _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(r2367_1), m4b));
                            let w0145_sp1 = [
                                _mm256_shuffle_epi32::<136>(m0145_0),
                                _mm256_shuffle_epi32::<136>(m0145_1),
                                _mm256_shuffle_epi32::<136>(m0145_2),
                                _mm256_shuffle_epi32::<136>(m0145_3),
                            ];
                            let w2367_sp1 = [
                                _mm256_shuffle_epi32::<136>(m2367_0),
                                _mm256_shuffle_epi32::<136>(m2367_1),
                                _mm256_shuffle_epi32::<136>(m2367_2),
                                _mm256_shuffle_epi32::<136>(m2367_3),
                            ];
                            let w0145_sp2 = [
                                _mm256_shuffle_epi32::<221>(m0145_0),
                                _mm256_shuffle_epi32::<221>(m0145_1),
                                _mm256_shuffle_epi32::<221>(m0145_2),
                                _mm256_shuffle_epi32::<221>(m0145_3),
                            ];
                            let w2367_sp2 = [
                                _mm256_shuffle_epi32::<221>(m2367_0),
                                _mm256_shuffle_epi32::<221>(m2367_1),
                                _mm256_shuffle_epi32::<221>(m2367_2),
                                _mm256_shuffle_epi32::<221>(m2367_3),
                            ];
                            let col_scale = _mm256_cvtph_ps(d_w);
                            for (rp, rows) in a_rows.iter().enumerate() {
                                let blk = &rows[b];
                                let lq = blk.qs.as_ptr() as *const __m256i;
                                // SAFETY: qs is 128 bytes; d is 4 fp16 values (8 bytes, masked load of 2 lanes).
                                let (l0, l1, l2, l3, d_a) = unsafe {
                                    (
                                        _mm256_loadu_si256(lq),
                                        _mm256_loadu_si256(lq.add(1)),
                                        _mm256_loadu_si256(lq.add(2)),
                                        _mm256_loadu_si256(lq.add(3)),
                                        _mm_maskload_epi32(blk.d.as_ptr() as *const i32, load_mask),
                                    )
                                };
                                let l01 = [
                                    _mm256_permute2f128_si256::<0>(l0, l0),
                                    _mm256_permute2f128_si256::<0>(l1, l1),
                                    _mm256_permute2f128_si256::<0>(l2, l2),
                                    _mm256_permute2f128_si256::<0>(l3, l3),
                                ];
                                let l23 = [
                                    _mm256_permute2f128_si256::<17>(l0, l0),
                                    _mm256_permute2f128_si256::<17>(l1, l1),
                                    _mm256_permute2f128_si256::<17>(l2, l2),
                                    _mm256_permute2f128_si256::<17>(l3, l3),
                                ];
                                let i00 = _mm256_add_epi32(chain4!($mode, l01, 160, w0145_sp1), chain4!($mode, l01, 245, w0145_sp2));
                                let i01 = _mm256_add_epi32(chain4!($mode, l01, 160, w2367_sp1), chain4!($mode, l01, 245, w2367_sp2));
                                let i10 = _mm256_add_epi32(chain4!($mode, l23, 160, w0145_sp1), chain4!($mode, l23, 245, w0145_sp2));
                                let i11 = _mm256_add_epi32(chain4!($mode, l23, 160, w2367_sp1), chain4!($mode, l23, 245, w2367_sp2));
                                let row0 = _mm256_blend_epi32::<204>(i00, _mm256_shuffle_epi32::<78>(i01));
                                let row1 = _mm256_blend_epi32::<204>(_mm256_shuffle_epi32::<78>(i00), i01);
                                let row2 = _mm256_blend_epi32::<204>(i10, _mm256_shuffle_epi32::<78>(i11));
                                let row3 = _mm256_blend_epi32::<204>(_mm256_shuffle_epi32::<78>(i10), i11);
                                let rs = _mm256_cvtph_ps(_mm_shuffle_epi32::<68>(d_a));
                                let k = rp * 4;
                                acc[k] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(row0), _mm256_mul_ps(col_scale, _mm256_shuffle_ps::<0>(rs, rs)), acc[k]);
                                acc[k + 1] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(row1), _mm256_mul_ps(col_scale, _mm256_shuffle_ps::<85>(rs, rs)), acc[k + 1]);
                                acc[k + 2] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(row2), _mm256_mul_ps(col_scale, _mm256_shuffle_ps::<170>(rs, rs)), acc[k + 2]);
                                acc[k + 3] = _mm256_fmadd_ps(_mm256_cvtepi32_ps(row3), _mm256_mul_ps(col_scale, _mm256_shuffle_ps::<255>(rs, rs)), acc[k + 3]);
                            }
                        }
                        for (i, v) in acc.iter().enumerate() {
                            // SAFETY: row y*4 + i < row_groups*4 and column x*8 + 8 <= bs, asserted above.
                            unsafe { _mm256_storeu_ps(s.as_mut_ptr().add((y * 4 + i) * bs + x * 8), *v) };
                        }
                    }
                    y += 4;
                }
            }
        }
    };
}

int8_kernels!(vnni, "avx2,fma,f16c,avxvnni", vnni);
int8_kernels!(plain, "avx2,fma,f16c", plain);
