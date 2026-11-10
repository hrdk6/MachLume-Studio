//! Native CPU benchmarks: the inner loops llama.cpp's CPU backend runs on this machine (ported in
//! `kernels`), timed on the same number of threads the engine uses. Each kernel is checked against a
//! scalar reference before it is timed; every number is the median of K samples after a warm-up.
//! The result has the same shape as the window engines' benchmark results, so the TypeScript side stores
//! it as a CPU profile.

#[cfg(target_arch = "x86_64")]
pub mod kernels;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Barrier};
use std::time::Instant;

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BenchRequest {
    /// Threads to run on; default: llama.cpp's own default for this machine.
    pub threads: Option<usize>,
    /// Samples per benchmark (K), default 7.
    pub reps: Option<usize>,
    /// Total working set of the memory benchmarks, split across threads (MiB).
    pub stream_mib: Option<usize>,
    /// Length of one sample, during which every thread works (default 250 ms).
    pub window_ms: Option<u64>,
    /// Run only these benchmarks (ids such as "native-gemm-q4x8"); all of them when absent.
    pub only: Option<Vec<String>>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Stat {
    pub median: f64,
    pub min: f64,
    pub max: f64,
    pub mean: f64,
    /// Sample standard deviation / mean.
    pub cv: f64,
    pub n: usize,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BenchResult {
    pub id: String,
    /// "fma", "gemm", "stream" or "gemv", as in the window engines.
    pub group: String,
    pub label: String,
    pub unit: String,
    /// "ok", "failed" or "unavailable".
    pub status: String,
    pub stat: Option<Stat>,
    pub note: Option<String>,
    pub detail: BTreeMap<String, serde_json::Value>,
    pub timing: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub name: String,
    pub ok: bool,
    pub max_rel_err: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Thermal {
    pub start: f64,
    pub end: f64,
    pub drop_pct: f64,
    pub warning: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BenchOutput {
    pub results: Vec<BenchResult>,
    pub checks: Vec<Check>,
    pub thermal: Option<Thermal>,
    pub threads: usize,
    /// The ggml build these kernels correspond to: "AVX2 + AVX-VNNI" or "AVX2".
    pub kernel_path: String,
    pub isa: Vec<String>,
    pub stream_bytes: u64,
    pub total_ms: f64,
    pub cancelled: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BenchEvent {
    Progress { fraction: f64, label: String },
    Result { result: Box<BenchResult> },
}

/// llama.cpp's default thread count on Windows (common.cpp, cpu_get_num_physical_cores): half the
/// logical processors when there are more than four. Ollama's llama.cpp uses it when no thread count
/// is set; on the development PC its log reads "n_threads = 7 ... / 14".
pub fn llama_cpp_default_threads(logical: usize) -> usize {
    if logical <= 4 { logical.max(1) } else { logical / 2 }
}

/// The thread count llama.cpp picks by itself on this OS and CPU, which Ollama runs with unless a
/// thread count is set. On Windows, half the logical processors (`llama_cpp_default_threads`). On
/// Linux (common.cpp, cpu_get_num_math): one thread per physical core, and on an Intel hybrid CPU one
/// per performance core.
pub fn default_threads() -> usize {
    #[cfg(target_os = "linux")]
    if let Some(n) = linux_default_threads(std::path::Path::new("/sys")) {
        return n;
    }
    llama_cpp_default_threads(logical_processors())
}

/// llama.cpp's Linux rule, read from a sysfs tree (`/sys`, or a copy in tests): the online CPUs of
/// the performance cores when the CPU is an Intel hybrid (the kernel lists them in
/// devices/cpu_core/cpus), otherwise all online CPUs, counted once per core (cores are told apart by
/// their thread_siblings_list, as llama.cpp tells them apart by thread_siblings).
#[cfg(target_os = "linux")]
pub fn linux_default_threads(sys: &std::path::Path) -> Option<usize> {
    let read = |p: std::path::PathBuf| std::fs::read_to_string(p).ok();
    let cpu_dir = sys.join("devices/system/cpu");
    let online = crate::linux::parse_cpu_list(&read(cpu_dir.join("online"))?);
    let mut cpus = online.clone();
    if let Some(perf) = read(sys.join("devices/cpu_core/cpus")).map(|s| crate::linux::parse_cpu_list(&s))
        && !perf.is_empty()
    {
        cpus.retain(|c| perf.contains(c));
    }
    let cores: std::collections::BTreeSet<String> = cpus
        .iter()
        .map(|c| {
            let topo = cpu_dir.join(format!("cpu{c}/topology"));
            read(topo.join("thread_siblings_list")).or_else(|| read(topo.join("core_cpus_list"))).map(|s| s.trim().to_string()).unwrap_or_else(|| format!("cpu{c}"))
        })
        .collect();
    (!cores.is_empty()).then_some(cores.len())
}

/// Logical processors in every processor group. Rust's `available_parallelism` reads GetSystemInfo
/// on Windows, which counts only the calling thread's group: at most 64 on a CPU that has more.
pub fn logical_processors() -> usize {
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::{ALL_PROCESSOR_GROUPS, GetActiveProcessorCount};
        let n = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) } as usize;
        if n > 0 {
            return n;
        }
    }
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
}

/// The native machine is an Arm64 PC running this x64 build under Windows' emulator. Timing x86
/// kernels there measures the emulator, while Ollama runs llama.cpp's own Arm kernels natively.
pub fn emulated_on_arm64() -> bool {
    #[cfg(all(windows, target_arch = "x86_64"))]
    {
        use windows::Win32::System::SystemInformation::{IMAGE_FILE_MACHINE, IMAGE_FILE_MACHINE_ARM64};
        use windows::Win32::System::Threading::{GetCurrentProcess, IsWow64Process2};
        let (mut process, mut native) = (IMAGE_FILE_MACHINE::default(), IMAGE_FILE_MACHINE::default());
        if unsafe { IsWow64Process2(GetCurrentProcess(), &mut process, Some(&mut native)) }.is_ok() {
            return native == IMAGE_FILE_MACHINE_ARM64;
        }
    }
    false
}

pub fn summarize(xs: &[f64]) -> Stat {
    let n = xs.len();
    if n == 0 {
        // Nothing was timed (the run was stopped first): nothing to summarise, and nothing to index.
        return Stat { median: 0.0, min: 0.0, max: 0.0, mean: 0.0, cv: 0.0, n: 0 };
    }
    let mean = xs.iter().sum::<f64>() / n as f64;
    let var = if n > 1 { xs.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1) as f64 } else { 0.0 };
    let mut s = xs.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let median = if n % 2 == 1 { s[n / 2] } else { (s[n / 2 - 1] + s[n / 2]) / 2.0 };
    Stat { median, min: s[0], max: s[n - 1], mean, cv: if mean != 0.0 { var.sqrt() / mean.abs() } else { 0.0 }, n }
}

#[cfg(target_arch = "x86_64")]
pub fn run(req: &BenchRequest, cancel: &AtomicBool, emit: impl Fn(BenchEvent)) -> Result<BenchOutput, String> {
    x86::run(req, cancel, emit)
}

#[cfg(not(target_arch = "x86_64"))]
pub fn run(_req: &BenchRequest, _cancel: &AtomicBool, _emit: impl Fn(BenchEvent)) -> Result<BenchOutput, String> {
    Err("The native CPU benchmarks need an x86-64 CPU with AVX2 in this version.".into())
}

#[cfg(target_arch = "x86_64")]
mod x86 {
    use super::kernels::{self as k, BlockQ4_0, BlockQ4_0x8, BlockQ8_0, BlockQ8_0x4, QK};
    use super::*;
    use std::time::Duration;

    /// One sample by default: every thread runs for this long, all at the same time. Long enough for
    /// Windows to settle where the threads run on a hybrid CPU (100 ms windows gave CVs up to 19%
    /// for the GEMM at 7 of 14 threads on the development PC; 250-500 ms gave about 6%).
    const WINDOW_MS: u64 = 250;
    /// Matrix width of every matmul benchmark: the hidden size of 7-8B models.
    const K: usize = 4096;
    const NB: usize = K / QK;
    /// Prefill shape: llama.cpp evaluates prompts in micro-batches of n_ubatch = 512 tokens; each
    /// matmul chunk is a slice of weight rows against all of them (repack.cpp forward_mul_mat).
    const UBATCH: usize = 512;
    const GEMM_ROWS_PER_THREAD: usize = 512;
    /// Rows per decode chunk: ggml's mul_mat uses 64 when the activation is a single row.
    const GEMV_CHUNK_ROWS: usize = 64;
    const FMA_ITERS: usize = 16_384;
    /// Passes over the cache-resident rows per step, so each step lasts microseconds.
    const DOT_PASSES: usize = 64;
    /// Attention benchmark: 1024 cached positions of head size 128 (Llama, Qwen, Mistral), one chunk of
    /// llama.cpp's split-KV decode path, held in cache. This is the loop's compute side; its memory side
    /// is the KV bytes at the streaming rate, and the model adds the two (MODEL.md §12).
    const HEAD_DIM: usize = 128;
    const ATTN_CHUNK: usize = 1024;

    #[derive(Clone, Copy)]
    struct Isa {
        vnni: bool,
    }

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn i8_in(&mut self, lo: i32, hi: i32) -> i8 {
            (lo + (self.next() % (hi - lo + 1) as u64) as i32) as i8
        }
        fn f32_in(&mut self, lo: f32, hi: f32) -> f32 {
            lo + (hi - lo) * ((self.next() >> 40) as f32 / (1u64 << 24) as f32)
        }
    }

    fn q8_block(rng: &mut Rng) -> BlockQ8_0 {
        let mut qs = [0i8; QK];
        for q in qs.iter_mut() {
            *q = rng.i8_in(-127, 127);
        }
        BlockQ8_0 { d: k::f32_to_f16(rng.f32_in(0.004, 0.02)), qs }
    }

    fn q4_block(rng: &mut Rng) -> BlockQ4_0 {
        let vals: [i8; QK] = std::array::from_fn(|_| rng.i8_in(-8, 7));
        k::pack_q4_0(&vals, rng.f32_in(0.004, 0.02))
    }

    /// Euclidean norm of a q4_0 row with its scales applied (for Cauchy-Schwarz error bounds).
    fn q4_norm(x: &[BlockQ4_0]) -> f64 {
        x.iter()
            .map(|b| {
                let d = k::f16_to_f32(b.d) as f64;
                let s: i32 = b.qs.iter().map(|q| ((q & 0xf) as i32 - 8).pow(2) + ((q >> 4) as i32 - 8).pow(2)).sum();
                d * d * s as f64
            })
            .sum::<f64>()
            .sqrt()
    }

    fn q4x8_group(rng: &mut Rng) -> BlockQ4_0x8 {
        let b: [BlockQ4_0; 8] = std::array::from_fn(|_| q4_block(rng));
        k::repack_q4_0x8(&b)
    }

    /// What one thread works on, built on that thread. `step` does one chunk of work and returns its
    /// size (FLOPs or bytes); a cursor makes the next step continue where this one stopped, so memory
    /// kernels sweep their whole buffer before touching any of it again.
    enum Work {
        Fma,
        DotF32 { x: Vec<f32>, y: Vec<f32> },
        DotF16 { x: Vec<u16>, y: Vec<u16> },
        DotQ8 { w: Vec<BlockQ8_0>, a: Vec<BlockQ8_0> },
        DotQ4 { w: Vec<BlockQ4_0>, a: Vec<BlockQ8_0> },
        AttnF16 { q: Vec<u16>, k: Vec<u16>, v: Vec<u16>, mask: Vec<u16>, acc: Vec<u16> },
        GemvF32 { x: Vec<f32>, y: Vec<f32>, row: usize },
        GemvQ8 { w: Vec<BlockQ8_0>, a: Vec<BlockQ8_0>, row: usize },
        GemvQ4 { w: Vec<BlockQ4_0>, a: Vec<BlockQ8_0>, row: usize },
        GemvQ4x8 { w: Vec<BlockQ4_0x8>, a: Vec<BlockQ8_0>, out: Vec<f32>, group: usize },
        GemmQ4x8 { w: Vec<BlockQ4_0x8>, a: Arc<Vec<BlockQ8_0x4>>, out: Vec<f32>, tile: usize },
        Read { x: Vec<f32>, pos: usize },
        Empty,
    }

    #[derive(Clone)]
    enum Spec {
        Fma,
        DotF32 { rows: usize, len: usize },
        DotF16 { rows: usize, len: usize },
        DotQ8 { rows: usize, nb: usize },
        DotQ4 { rows: usize, nb: usize },
        /// Decode attention of one query head over one chunk of cached positions, from cache.
        AttnF16,
        /// Matrix-vector over about `bytes` of weights per thread.
        GemvF32 { bytes: usize },
        GemvQ8 { bytes: usize },
        GemvQ4 { bytes: usize },
        GemvQ4x8 { bytes: usize },
        GemmQ4x8 { a: Arc<Vec<BlockQ8_0x4>> },
        Read { bytes: usize },
    }


    /// Rows of K-wide weights that fit in `bytes`, rounded to whole decode chunks.
    fn rows_for(bytes: usize, row_bytes: usize) -> usize {
        (bytes / row_bytes / GEMV_CHUNK_ROWS).max(1) * GEMV_CHUNK_ROWS
    }

    impl Spec {
        fn build(&self, seed: u64) -> Work {
            let mut rng = Rng(seed | 1);
            let q8_row = |rng: &mut Rng| (0..NB).map(|_| q8_block(rng)).collect::<Vec<_>>();
            match self {
                Spec::Fma => Work::Fma,
                Spec::DotF32 { rows, len } => Work::DotF32 { x: (0..rows * len).map(|_| rng.f32_in(-1.0, 1.0)).collect(), y: (0..*len).map(|_| rng.f32_in(-1.0, 1.0)).collect() },
                Spec::DotF16 { rows, len } => Work::DotF16 {
                    x: (0..rows * len).map(|_| k::f32_to_f16(rng.f32_in(-1.0, 1.0))).collect(),
                    y: (0..*len).map(|_| k::f32_to_f16(rng.f32_in(-1.0, 1.0))).collect(),
                },
                Spec::DotQ8 { rows, nb } => Work::DotQ8 { w: (0..rows * nb).map(|_| q8_block(&mut rng)).collect(), a: (0..*nb).map(|_| q8_block(&mut rng)).collect() },
                Spec::DotQ4 { rows, nb } => Work::DotQ4 { w: (0..rows * nb).map(|_| q4_block(&mut rng)).collect(), a: (0..*nb).map(|_| q8_block(&mut rng)).collect() },
                Spec::AttnF16 => {
                    let mut h = |n: usize| (0..n).map(|_| k::f32_to_f16(rng.f32_in(-1.0, 1.0))).collect::<Vec<_>>();
                    Work::AttnF16 { q: h(HEAD_DIM), k: h(ATTN_CHUNK * HEAD_DIM), v: h(ATTN_CHUNK * HEAD_DIM), mask: vec![0; ATTN_CHUNK], acc: vec![0; HEAD_DIM] }
                }
                Spec::GemvF32 { bytes } => {
                    let rows = rows_for(*bytes, K * 4);
                    Work::GemvF32 { x: (0..rows * K).map(|i| (i % 7) as f32 * 0.1).collect(), y: (0..K).map(|_| rng.f32_in(-1.0, 1.0)).collect(), row: 0 }
                }
                Spec::GemvQ8 { bytes } => {
                    let rows = rows_for(*bytes, NB * 34);
                    Work::GemvQ8 { w: (0..rows * NB).map(|_| q8_block(&mut rng)).collect(), a: q8_row(&mut rng), row: 0 }
                }
                Spec::GemvQ4 { bytes } => {
                    let rows = rows_for(*bytes, NB * 18);
                    Work::GemvQ4 { w: (0..rows * NB).map(|_| q4_block(&mut rng)).collect(), a: q8_row(&mut rng), row: 0 }
                }
                Spec::GemvQ4x8 { bytes } => {
                    let groups = rows_for(*bytes, NB * 18) / 8;
                    Work::GemvQ4x8 { w: (0..groups * NB).map(|_| q4x8_group(&mut rng)).collect(), a: q8_row(&mut rng), out: vec![0.0; groups * 8], group: 0 }
                }
                Spec::GemmQ4x8 { a } => {
                    let groups = GEMM_ROWS_PER_THREAD / 8;
                    Work::GemmQ4x8 { w: (0..groups * NB).map(|_| q4x8_group(&mut rng)).collect(), a: a.clone(), out: vec![0.0; UBATCH * GEMM_ROWS_PER_THREAD], tile: 0 }
                }
                Spec::Read { bytes } => Work::Read { x: (0..(bytes / 4 / 262_144).max(1) * 262_144).map(|i| (i % 13) as f32).collect(), pos: 0 },
            }
        }
    }

    impl Work {
        /// One chunk; returns the work done (FLOPs for compute kernels, bytes read for memory kernels).
        fn step(&mut self, isa: Isa, sink: &mut f32) -> f64 {
            // SAFETY (every call below): the suite only runs after AVX2, FMA and F16C were detected,
            // and the VNNI build only when AVX-VNNI was detected too.
            match self {
                Work::Fma => {
                    *sink += unsafe { k::fma_peak(FMA_ITERS) };
                    FMA_ITERS as f64 * k::FMA_FLOPS_PER_ITER
                }
                Work::DotF32 { x, y } => {
                    for _ in 0..DOT_PASSES {
                        for row in x.chunks_exact(y.len()) {
                            *sink += unsafe { k::dot_f32(row, y) };
                        }
                    }
                    2.0 * (x.len() * DOT_PASSES) as f64
                }
                Work::DotF16 { x, y } => {
                    for _ in 0..DOT_PASSES {
                        for row in x.chunks_exact(y.len()) {
                            *sink += unsafe { k::dot_f16(row, y) };
                        }
                    }
                    2.0 * (x.len() * DOT_PASSES) as f64
                }
                Work::DotQ8 { w, a } => {
                    for _ in 0..DOT_PASSES {
                        for row in w.chunks_exact(a.len()) {
                            *sink += unsafe { if isa.vnni { k::vnni::dot_q8_0(row, a) } else { k::plain::dot_q8_0(row, a) } };
                        }
                    }
                    2.0 * (w.len() * QK * DOT_PASSES) as f64
                }
                Work::DotQ4 { w, a } => {
                    for _ in 0..DOT_PASSES {
                        for row in w.chunks_exact(a.len()) {
                            *sink += unsafe { if isa.vnni { k::vnni::dot_q4_0(row, a) } else { k::plain::dot_q4_0(row, a) } };
                        }
                    }
                    2.0 * (w.len() * QK * DOT_PASSES) as f64
                }
                Work::AttnF16 { q, k: keys, v, mask, acc } => {
                    *sink += unsafe { k::attn_decode_f16(q, keys, v, mask, acc, 1.0 / (HEAD_DIM as f32).sqrt()) };
                    // The model counts 4 · d_h FLOPs per cached position per head (Q·K and the V sum).
                    (4 * HEAD_DIM * ATTN_CHUNK) as f64
                }
                Work::GemvF32 { x, y, row } => {
                    let rows = x.len() / K;
                    for r in *row..*row + GEMV_CHUNK_ROWS {
                        *sink += unsafe { k::dot_f32(&x[r * K..(r + 1) * K], y) };
                    }
                    *row = (*row + GEMV_CHUNK_ROWS) % rows;
                    (GEMV_CHUNK_ROWS * K * 4) as f64
                }
                Work::GemvQ8 { w, a, row } => {
                    let rows = w.len() / NB;
                    for r in *row..*row + GEMV_CHUNK_ROWS {
                        let wr = &w[r * NB..(r + 1) * NB];
                        *sink += unsafe { if isa.vnni { k::vnni::dot_q8_0(wr, a) } else { k::plain::dot_q8_0(wr, a) } };
                    }
                    *row = (*row + GEMV_CHUNK_ROWS) % rows;
                    (GEMV_CHUNK_ROWS * NB * 34) as f64
                }
                Work::GemvQ4 { w, a, row } => {
                    let rows = w.len() / NB;
                    for r in *row..*row + GEMV_CHUNK_ROWS {
                        let wr = &w[r * NB..(r + 1) * NB];
                        *sink += unsafe { if isa.vnni { k::vnni::dot_q4_0(wr, a) } else { k::plain::dot_q4_0(wr, a) } };
                    }
                    *row = (*row + GEMV_CHUNK_ROWS) % rows;
                    (GEMV_CHUNK_ROWS * NB * 18) as f64
                }
                Work::GemvQ4x8 { w, a, out, group } => {
                    let groups = w.len() / NB;
                    let n = GEMV_CHUNK_ROWS / 8;
                    let (wg, og) = (&w[*group * NB..(*group + n) * NB], &mut out[*group * 8..(*group + n) * 8]);
                    unsafe { if isa.vnni { k::vnni::gemv_q4_0x8(wg, a, og) } else { k::plain::gemv_q4_0x8(wg, a, og) } };
                    *sink += og[0];
                    *group = (*group + n) % groups;
                    (n * NB * 144) as f64
                }
                Work::GemmQ4x8 { w, a, out, tile } => {
                    // One 16-token tile of the micro-batch against all of this thread's weight rows.
                    let tiles = a.len() / NB / 4;
                    let bs = w.len() / NB * 8;
                    let at = &a[*tile * 4 * NB..(*tile + 1) * 4 * NB];
                    let ot = &mut out[*tile * 16 * bs..(*tile + 1) * 16 * bs];
                    unsafe { if isa.vnni { k::vnni::gemm_q4_0x8(w, at, NB, ot, bs) } else { k::plain::gemm_q4_0x8(w, at, NB, ot, bs) } };
                    *sink += ot[0];
                    *tile = (*tile + 1) % tiles;
                    2.0 * (16 * bs * K) as f64
                }
                Work::Read { x, pos } => {
                    const STEP: usize = 262_144; // 1 MiB of f32
                    *sink += unsafe { k::read_sum(&x[*pos..*pos + STEP]) };
                    *pos = (*pos + STEP) % x.len();
                    (STEP * 4) as f64
                }
                Work::Empty => 0.0,
            }
        }
    }

    enum Job {
        Setup(Spec, u64),
        Run(Duration),
    }

    /// llama.cpp asks Windows not to throttle each of its threads (ggml_thread_apply_priority), since
    /// Windows 11 otherwise parks cores and moves a background program's threads onto a few slow ones.
    /// The benchmark threads make the same request, so they run as Ollama's do even when this window is
    /// behind others.
    #[cfg(windows)]
    fn disable_power_throttling() {
        use windows::Win32::System::Threading::{
            GetCurrentThread, SetThreadInformation, ThreadPowerThrottling, THREAD_POWER_THROTTLING_CURRENT_VERSION, THREAD_POWER_THROTTLING_EXECUTION_SPEED, THREAD_POWER_THROTTLING_STATE,
        };
        let state = THREAD_POWER_THROTTLING_STATE { Version: THREAD_POWER_THROTTLING_CURRENT_VERSION, ControlMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED, StateMask: 0 };
        // SAFETY: the pointer and size describe `state`, which outlives the call.
        let _ = unsafe { SetThreadInformation(GetCurrentThread(), ThreadPowerThrottling, &state as *const _ as *const std::ffi::c_void, std::mem::size_of::<THREAD_POWER_THROTTLING_STATE>() as u32) };
    }

    #[cfg(not(windows))]
    fn disable_power_throttling() {}

    /// A persistent pool, like llama.cpp's own threads. In a sample all threads start together at a
    /// barrier and keep working for the same window; each reports the work it did and its time.
    /// Summing the per-thread rates matches how llama.cpp hands out matmul chunks: dynamically
    /// (ggml_threadpool_chunk_add), so fast and slow cores of a hybrid CPU all stay busy.
    struct Pool {
        txs: Vec<mpsc::Sender<Job>>,
        rx: mpsc::Receiver<(f64, f64)>,
        handles: Vec<std::thread::JoinHandle<()>>,
    }

    impl Pool {
        fn new(n: usize, isa: Isa) -> Pool {
            let barrier = Arc::new(Barrier::new(n));
            let (rtx, rx) = mpsc::channel();
            let mut txs = Vec::new();
            let mut handles = Vec::new();
            for _ in 0..n {
                let (tx, jobs) = mpsc::channel::<Job>();
                let (b, out) = (barrier.clone(), rtx.clone());
                handles.push(std::thread::spawn(move || {
                    disable_power_throttling();
                    let mut work = Work::Empty;
                    let mut sink = 0f32;
                    for job in jobs {
                        match job {
                            Job::Setup(spec, seed) => {
                                // Free the previous buffers before allocating the next ones.
                                drop(std::mem::replace(&mut work, Work::Empty));
                                work = spec.build(seed);
                                let _ = out.send((0.0, 0.0));
                            }
                            Job::Run(window) => {
                                b.wait();
                                let t = Instant::now();
                                let mut done = 0.0;
                                while t.elapsed() < window {
                                    done += work.step(isa, &mut sink);
                                }
                                let _ = out.send((done, t.elapsed().as_secs_f64()));
                            }
                        }
                    }
                    std::hint::black_box(sink);
                }));
                txs.push(tx);
            }
            Pool { txs, rx, handles }
        }

        fn gather(&self) -> Vec<(f64, f64)> {
            (0..self.txs.len()).filter_map(|_| self.rx.recv().ok()).collect()
        }

        fn setup(&self, spec: &Spec) {
            for (i, tx) in self.txs.iter().enumerate() {
                let _ = tx.send(Job::Setup(spec.clone(), 0x9e37_79b9_7f4a_7c15 ^ (i as u64 * 0x1234_5678_9abc)));
            }
            self.gather();
        }

        /// One sample: the summed rate of all threads (work units per second).
        fn sample(&self, window: Duration) -> f64 {
            for tx in &self.txs {
                let _ = tx.send(Job::Run(window));
            }
            self.gather().into_iter().map(|(done, s)| if s > 0.0 { done / s } else { 0.0 }).sum()
        }
    }

    impl Drop for Pool {
        fn drop(&mut self) {
            self.txs.clear();
            for h in self.handles.drain(..) {
                let _ = h.join();
            }
        }
    }

    fn rel(got: f64, want: f64, scale: f64) -> f64 {
        (got - want).abs() / scale.max(1e-30)
    }

    /// Self-checks: each SIMD kernel against the scalar reference on fresh data.
    fn checks(isa: Isa) -> Vec<Check> {
        let mut rng = Rng(0x5eed);
        let mut out = Vec::new();
        let mut push = |name: &str, err: f64| out.push(Check { name: name.into(), ok: err < 1e-3, max_rel_err: err });
        // SAFETY: called only after the required instruction sets were detected.
        unsafe {
            let x: Vec<f32> = (0..1024).map(|_| rng.f32_in(-1.0, 1.0)).collect();
            let y: Vec<f32> = (0..1024).map(|_| rng.f32_in(-1.0, 1.0)).collect();
            let want = k::ref_dot_f32(&x, &y);
            push("Dot f32 (ggml_vec_dot_f32)", rel(k::dot_f32(&x, &y) as f64, want, k::ref_dot_f32(&x, &x).sqrt() * k::ref_dot_f32(&y, &y).sqrt()));

            let xh: Vec<u16> = x.iter().map(|v| k::f32_to_f16(*v)).collect();
            let yh: Vec<u16> = y.iter().map(|v| k::f32_to_f16(*v)).collect();
            let want = k::ref_dot_f16(&xh, &yh);
            push("Dot f16 (ggml_vec_dot_f16)", rel(k::dot_f16(&xh, &yh) as f64, want, k::ref_dot_f32(&x, &x).sqrt() * k::ref_dot_f32(&y, &y).sqrt()));

            let a: Vec<BlockQ8_0> = (0..NB).map(|_| q8_block(&mut rng)).collect();
            let w8: Vec<BlockQ8_0> = (0..NB).map(|_| q8_block(&mut rng)).collect();
            let got = if isa.vnni { k::vnni::dot_q8_0(&w8, &a) } else { k::plain::dot_q8_0(&w8, &a) };
            let want = k::ref_dot_q8_0(&w8, &a);
            push("8-bit dot (ggml_vec_dot_q8_0_q8_0)", rel(got as f64, want, k::ref_dot_q8_0(&w8, &w8).sqrt() * k::ref_dot_q8_0(&a, &a).sqrt()));

            let w4: Vec<BlockQ4_0> = (0..NB).map(|_| q4_block(&mut rng)).collect();
            let got = if isa.vnni { k::vnni::dot_q4_0(&w4, &a) } else { k::plain::dot_q4_0(&w4, &a) };
            let want = k::ref_dot_q4_0(&w4, &a);
            push("4-bit dot (ggml_vec_dot_q4_0_q8_0)", rel(got as f64, want, q4_norm(&w4) * k::ref_dot_q8_0(&a, &a).sqrt()));

            // Repacked kernels: 16 weight rows, 16 activation rows, against plain dot products.
            let rows: Vec<Vec<BlockQ4_0>> = (0..16).map(|_| (0..NB).map(|_| q4_block(&mut rng)).collect()).collect();
            let acts: Vec<Vec<BlockQ8_0>> = (0..16).map(|_| (0..NB).map(|_| q8_block(&mut rng)).collect()).collect();
            let w: Vec<BlockQ4_0x8> = (0..2).flat_map(|g| (0..NB).map(move |b| (g, b))).map(|(g, b)| k::repack_q4_0x8(&std::array::from_fn(|i| rows[g * 8 + i][b]))).collect();
            let mut s = vec![0f32; 16];
            if isa.vnni { k::vnni::gemv_q4_0x8(&w, &acts[0], &mut s) } else { k::plain::gemv_q4_0x8(&w, &acts[0], &mut s) }
            let (mut err, mut scale) = (0f64, 0f64);
            for (c, row) in rows.iter().enumerate() {
                let want = k::ref_dot_q4_0(row, &acts[0]);
                scale = scale.max(want.abs());
                err = err.max((s[c] as f64 - want).abs());
            }
            push("Repacked 4-bit GEMV (ggml_gemv_q4_0_8x8_q8_0)", err / scale.max(1e-30));

            let a4: Vec<BlockQ8_0x4> = (0..4).flat_map(|h| (0..NB).map(move |b| (h, b))).map(|(h, b)| k::interleave_q8_0x4(&std::array::from_fn(|i| acts[h * 4 + i][b]))).collect();
            let mut s = vec![0f32; 16 * 16];
            if isa.vnni { k::vnni::gemm_q4_0x8(&w, &a4, NB, &mut s, 16) } else { k::plain::gemm_q4_0x8(&w, &a4, NB, &mut s, 16) }
            let (mut err, mut scale) = (0f64, 0f64);
            for (r, act) in acts.iter().enumerate() {
                for (c, row) in rows.iter().enumerate() {
                    let want = k::ref_dot_q4_0(row, act);
                    scale = scale.max(want.abs());
                    err = err.max((s[r * 16 + c] as f64 - want).abs());
                }
            }
            push("Repacked 4-bit GEMM (ggml_gemm_q4_0_8x8_q8_0)", err / scale.max(1e-30));

            // Decode attention, against softmax attention in f64. The accumulator is fp16 as in llama.cpp,
            // so agreement is to about 1e-3 of the output's scale, not to rounding error.
            let n = 256;
            let h = |rng: &mut Rng, n: usize| (0..n).map(|_| k::f32_to_f16(rng.f32_in(-1.0, 1.0))).collect::<Vec<_>>();
            let (q, keys, vals) = (h(&mut rng, HEAD_DIM), h(&mut rng, n * HEAD_DIM), h(&mut rng, n * HEAD_DIM));
            let mut acc = vec![0u16; HEAD_DIM];
            let scale = 1.0 / (HEAD_DIM as f32).sqrt();
            let total = k::attn_decode_f16(&q, &keys, &vals, &vec![0; n], &mut acc, scale);
            let want = k::ref_attention(&q, &keys, &vals, n, scale);
            let peak = want.iter().fold(0f64, |m, x| m.max(x.abs()));
            let err = acc.iter().zip(&want).fold(0f64, |m, (a, w)| m.max((k::f16_to_f32(*a) as f64 / total as f64 - w).abs()));
            out.push(Check { name: "Attention decode (ggml flash attention, fp16)".into(), ok: err / peak < 2e-2, max_rel_err: err / peak });
        }
        out
    }

    struct Bench<'a, F: Fn(BenchEvent)> {
        pool: Pool,
        window: Duration,
        samples: usize,
        threads: usize,
        cancel: &'a AtomicBool,
        emit: F,
        results: Vec<BenchResult>,
        step: usize,
        plan: usize,
        kernel_path: String,
    }

    impl<F: Fn(BenchEvent)> Bench<'_, F> {
        fn cancelled(&self) -> bool {
            self.cancel.load(Ordering::Relaxed)
        }

        fn announce(&self, label: &str) {
            (self.emit)(BenchEvent::Progress { fraction: (self.step as f64 / self.plan as f64).min(1.0), label: label.into() });
        }

        /// A discarded warm-up window (page faults, clocks ramping), then K windows, in G units per second.
        fn measure(&self, spec: &Spec) -> Option<Stat> {
            self.pool.setup(spec);
            self.pool.sample(self.window);
            let mut samples = Vec::with_capacity(self.samples);
            for _ in 0..self.samples {
                if self.cancelled() {
                    return None;
                }
                samples.push(self.pool.sample(self.window) / 1e9);
            }
            Some(summarize(&samples))
        }

        fn push(&mut self, r: BenchResult) {
            self.step += 1;
            (self.emit)(BenchEvent::Result { result: Box::new(r.clone()) });
            self.results.push(r);
        }

        #[allow(clippy::too_many_arguments)]
        fn ok(&mut self, id: &str, group: &str, label: &str, unit: &str, stat: Stat, mut detail: BTreeMap<String, serde_json::Value>, note: Option<String>) {
            detail.insert("threads".into(), self.threads.into());
            detail.insert("kernels".into(), self.kernel_path.clone().into());
            detail.insert("windowMs".into(), (self.window.as_millis() as u64).into());
            self.push(BenchResult { id: id.into(), group: group.into(), label: label.into(), unit: unit.into(), status: "ok".into(), stat: Some(stat), note, detail, timing: "wall-clock".into() });
        }

        fn failed(&mut self, id: &str, group: &str, label: &str, unit: &str, note: &str) {
            self.push(BenchResult { id: id.into(), group: group.into(), label: label.into(), unit: unit.into(), status: "failed".into(), stat: None, note: Some(note.into()), detail: BTreeMap::new(), timing: "wall-clock".into() });
        }
    }

    pub fn run(req: &BenchRequest, cancel: &AtomicBool, emit: impl Fn(BenchEvent)) -> Result<BenchOutput, String> {
        let t0 = Instant::now();
        if emulated_on_arm64() {
            return Err("This PC has an Arm processor, and this x64 build of MachLume Studio runs on it under Windows' emulation. Ollama runs llama.cpp's own Arm kernels here, which these benchmarks do not cover yet; timing the x86 kernels would measure the emulator, so no ceilings are made.".into());
        }
        if !(is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") && is_x86_feature_detected!("f16c")) {
            return Err("This CPU lacks AVX2, FMA or F16C. llama.cpp falls back to slower kernels there, which these benchmarks do not cover.".into());
        }
        let isa = Isa { vnni: is_x86_feature_detected!("avxvnni") };
        let mut isa_list = vec!["AVX2".to_string(), "FMA".into(), "F16C".into()];
        if isa.vnni {
            isa_list.push("AVX-VNNI".into());
        }
        if is_x86_feature_detected!("avx512f") {
            isa_list.push("AVX-512F".into());
        }
        // Windows 11 runs a process's threads in every processor group, so all of them can be used.
        let logical = logical_processors();
        let threads = req.threads.unwrap_or_else(default_threads).clamp(1, logical.max(1));
        let samples = req.reps.unwrap_or(7).clamp(3, 21);
        let stream = req.stream_mib.unwrap_or(256).clamp(64, 2048) * (1 << 20);
        let share = stream / threads;
        let kernel_path = if isa.vnni { "AVX2 + AVX-VNNI" } else { "AVX2" }.to_string();

        let checks = checks(isa);
        let failed_check = |name: &str| checks.iter().any(|c| c.name.starts_with(name) && !c.ok);

        // Activations of one 512-token micro-batch, shared by all threads as in llama.cpp.
        let gemm_a = {
            let mut rng = Rng(0xa11ce);
            Arc::new(
                (0..UBATCH / 4 * NB)
                    .map(|_| {
                        let b: [BlockQ8_0; 4] = std::array::from_fn(|_| q8_block(&mut rng));
                        k::interleave_q8_0x4(&b)
                    })
                    .collect::<Vec<_>>(),
            )
        };

        let window = Duration::from_millis(req.window_ms.unwrap_or(WINDOW_MS).clamp(20, 5000));
        let mut b = Bench { pool: Pool::new(threads, isa), window, samples, threads, cancel, emit, results: Vec::new(), step: 0, plan: 13, kernel_path: kernel_path.clone() };
        let mut thermal = None;
        let detail = |pairs: &[(&str, serde_json::Value)]| pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect::<BTreeMap<_, _>>();
        let wanted = |id: &str| req.only.as_ref().is_none_or(|o| o.iter().any(|x| x == id));
        b.plan = ["native-fma-f32", "native-dot-f32", "native-dot-f16", "native-dot-q8", "native-dot-q4", "native-gemm-q4x8", "native-attn-f16", "native-read", "native-gemv-f32", "native-gemv-q8", "native-gemv-q4", "native-gemv-q4x8", "native-fma-f32-end"]
            .iter()
            .filter(|id| wanted(id))
            .count()
            .max(1);

        'suite: {
            let mut fma_start = None;
            if wanted("native-fma-f32") || wanted("native-fma-f32-end") {
                b.announce("FMA peak, f32 (AVX2)");
                let Some(stat) = b.measure(&Spec::Fma) else { break 'suite };
                if wanted("native-fma-f32") {
                    b.ok("native-fma-f32", "fma", "FMA peak, f32 (AVX2)", "GFLOP/s", stat.clone(), detail(&[("chains", 12.into())]), None);
                }
                fma_start = Some(stat);
            }

            // Cache-resident compute: the rates prefill reaches once its operands are in cache.
            let computes: [(&str, &str, &str, Spec); 6] = [
                ("native-dot-f32", "Dot products, f32 (in cache)", "Dot f32", Spec::DotF32 { rows: 16, len: 512 }),
                ("native-dot-f16", "Dot products, f16 (in cache): attention", "Dot f16", Spec::DotF16 { rows: 16, len: 1024 }),
                ("native-dot-q8", "Dot products, 8-bit (q8_0 x q8_0, in cache)", "8-bit dot", Spec::DotQ8 { rows: 16, nb: 32 }),
                ("native-dot-q4", "Dot products, 4-bit (q4_0 x q8_0, in cache)", "4-bit dot", Spec::DotQ4 { rows: 16, nb: 32 }),
                ("native-gemm-q4x8", "Repacked 4-bit GEMM (q4_0x8 x q8_0x4, 512-token prefill)", "Repacked 4-bit GEMM", Spec::GemmQ4x8 { a: gemm_a.clone() }),
                ("native-attn-f16", "Attention decode (llama.cpp flash attention, fp16 KV, in cache)", "Attention decode", Spec::AttnF16),
            ];
            for (id, label, check, spec) in computes {
                if b.cancelled() {
                    break 'suite;
                }
                if !wanted(id) {
                    continue;
                }
                b.announce(label);
                if failed_check(check) {
                    b.failed(id, "gemm", label, "GFLOP/s", "Kernel self-check failed: the result differs from the scalar reference.");
                    continue;
                }
                let Some(stat) = b.measure(&spec) else { break 'suite };
                let d = match &spec {
                    Spec::GemmQ4x8 { .. } => detail(&[("tokens", UBATCH.into()), ("rowsPerThread", GEMM_ROWS_PER_THREAD.into()), ("k", K.into())]),
                    Spec::DotF32 { rows, len } | Spec::DotF16 { rows, len } => detail(&[("rows", (*rows).into()), ("k", (*len).into())]),
                    Spec::DotQ8 { rows, nb } | Spec::DotQ4 { rows, nb } => detail(&[("rows", (*rows).into()), ("k", (nb * QK).into())]),
                    Spec::AttnF16 => detail(&[("positions", ATTN_CHUNK.into()), ("headDim", HEAD_DIM.into())]),
                    _ => BTreeMap::new(),
                };
                b.ok(id, "gemm", label, "GFLOP/s", stat, d, None);
            }

            // DRAM-resident: each thread sweeps its own buffer, far larger than any cache, in chunks.
            let mems: [(&str, &str, &str, Spec); 5] = [
                ("native-read", "Stream read", "stream", Spec::Read { bytes: share }),
                ("native-gemv-f32", "GEMV f32, DRAM", "gemv", Spec::GemvF32 { bytes: share }),
                ("native-gemv-q8", "GEMV 8-bit (q8_0), DRAM", "gemv", Spec::GemvQ8 { bytes: share }),
                ("native-gemv-q4", "GEMV 4-bit (q4_0), DRAM", "gemv", Spec::GemvQ4 { bytes: share }),
                ("native-gemv-q4x8", "Repacked 4-bit GEMV (q4_0x8), DRAM: decode", "gemv", Spec::GemvQ4x8 { bytes: share }),
            ];
            for (id, label, group, spec) in mems {
                if b.cancelled() {
                    break 'suite;
                }
                if !wanted(id) {
                    continue;
                }
                b.announce(label);
                if id == "native-gemv-q4x8" && failed_check("Repacked 4-bit GEMV") {
                    b.failed(id, group, label, "GB/s", "Kernel self-check failed: the result differs from the scalar reference.");
                    continue;
                }
                let Some(stat) = b.measure(&spec) else { break 'suite };
                b.ok(id, group, label, "GB/s", stat, detail(&[("bytesPerThread", (share as u64).into()), ("k", K.into())]), None);
            }

            let Some(fma_start) = fma_start.filter(|_| wanted("native-fma-f32-end")) else { break 'suite };
            b.announce("Thermal re-check (FMA again)");
            let Some(fma_end) = b.measure(&Spec::Fma) else { break 'suite };
            let drop = (fma_start.median - fma_end.median) / fma_start.median;
            thermal = Some(Thermal { start: fma_start.median, end: fma_end.median, drop_pct: drop, warning: drop > 0.1 });
            let note = (drop > 0.1).then(|| format!("Dropped {:.0}% since the start: likely thermal throttling.", drop * 100.0));
            b.ok("native-fma-f32-end", "fma", "FMA peak, f32 (end of run)", "GFLOP/s", fma_end, BTreeMap::new(), note);
        }

        let cancelled = b.cancelled();
        Ok(BenchOutput {
            results: std::mem::take(&mut b.results),
            checks,
            thermal,
            threads,
            kernel_path,
            isa: isa_list,
            stream_bytes: (share * threads) as u64,
            total_ms: t0.elapsed().as_secs_f64() * 1e3,
            cancelled,
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn have() -> Option<Isa> {
            (is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") && is_x86_feature_detected!("f16c")).then(|| Isa { vnni: is_x86_feature_detected!("avxvnni") })
        }

        #[test]
        fn kernels_match_their_references() {
            let Some(isa) = have() else { return };
            for c in checks(isa) {
                assert!(c.ok, "{} differs: {:e}", c.name, c.max_rel_err);
            }
            // The plain AVX2 build (Ollama's "haswell" variant) must agree too.
            for c in checks(Isa { vnni: false }) {
                assert!(c.ok, "{} (no VNNI) differs: {:e}", c.name, c.max_rel_err);
            }
        }

        #[test]
        fn fp16_round_trip() {
            for v in [0.0f32, 1.0, -2.5, 0.0123, 65504.0, 6.2e-5] {
                let back = k::f16_to_f32(k::f32_to_f16(v));
                assert!((back - v).abs() <= v.abs() * 1e-3, "{v} -> {back}");
            }
        }

        #[test]
        fn packing_matches_ggml_layouts() {
            let vals: Vec<i8> = (0..32).map(|i| (i / 2 % 16) as i8 - 8).collect();
            let b = k::pack_q4_0(&vals, 1.0);
            assert_eq!(b.qs[0], 8 << 4); // value -8 (index 0) -> 0 in the low nibble, value 0 (index 16) -> 8 in the high one
            let r = k::repack_q4_0x8(&[b; 8]);
            assert_eq!(r.qs[0], b.qs[0] ^ 0x88);
            assert_eq!(&r.qs[8..16], &r.qs[0..8]); // chunk 1 is block 1's bytes 0..8
            assert_eq!(r.qs[64], b.qs[8] ^ 0x88); // chunk 8 is block 0's bytes 8..16
        }

        #[test]
        fn chunks_sweep_the_whole_buffer() {
            let mut w = Spec::GemvQ4x8 { bytes: 4 * GEMV_CHUNK_ROWS * NB * 18 }.build(1);
            let Work::GemvQ4x8 { w: buf, .. } = &w else { unreachable!() };
            let groups = buf.len() / NB;
            assert_eq!(groups, 4 * GEMV_CHUNK_ROWS / 8);
            let Some(isa) = have() else { return };
            let mut sink = 0.0;
            let mut seen = 0.0;
            for _ in 0..4 {
                seen += w.step(isa, &mut sink);
            }
            assert_eq!(seen as usize, groups * NB * 144);
            let Work::GemvQ4x8 { group, .. } = &w else { unreachable!() };
            assert_eq!(*group, 0); // back at the start after one full sweep
        }

        #[test]
        fn defaults_and_statistics() {
            assert_eq!(llama_cpp_default_threads(14), 7);
            assert_eq!(llama_cpp_default_threads(4), 4);
            assert_eq!(llama_cpp_default_threads(1), 1);
            let d = default_threads();
            assert!(d >= 1 && d <= logical_processors(), "{d}");
            // Every processor group counts, so never fewer than the calling thread's group.
            assert!(logical_processors() >= std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1));
            let s = summarize(&[1.0, 2.0, 3.0, 4.0]);
            assert_eq!(s.median, 2.5);
            assert!((s.cv - (1.6667f64).sqrt() / 2.5).abs() < 1e-3);
        }

        #[test]
        fn a_short_suite_runs() {
            if have().is_none() {
                return;
            }
            let cancel = AtomicBool::new(false);
            let out = run(&BenchRequest { threads: Some(2), reps: Some(3), stream_mib: Some(64), window_ms: Some(30), only: None }, &cancel, |_| {}).unwrap();
            assert!(!out.cancelled);
            assert!(out.checks.iter().all(|c| c.ok));
            // Every benchmark produced a positive median (speed is checked on real runs, not in debug tests).
            assert_eq!(out.results.len(), 13);
            for r in &out.results {
                assert!(r.status == "ok" && r.stat.as_ref().is_some_and(|s| s.median > 0.0), "{} did not run", r.id);
            }
        }

        #[test]
        fn a_subset_runs_only_what_was_asked() {
            if have().is_none() {
                return;
            }
            let cancel = AtomicBool::new(false);
            let only = Some(vec!["native-gemm-q4x8".to_string(), "native-gemv-q4x8".to_string()]);
            let out = run(&BenchRequest { threads: Some(2), reps: Some(3), stream_mib: Some(64), window_ms: Some(30), only }, &cancel, |_| {}).unwrap();
            let ids: Vec<&str> = out.results.iter().map(|r| r.id.as_str()).collect();
            assert_eq!(ids, ["native-gemm-q4x8", "native-gemv-q4x8"]);
            assert!(out.thermal.is_none());
        }

        #[test]
        fn cancelling_stops_early() {
            if have().is_none() {
                return;
            }
            let cancel = AtomicBool::new(true);
            let out = run(&BenchRequest { threads: Some(1), reps: Some(3), stream_mib: Some(64), window_ms: Some(30), only: None }, &cancel, |_| {}).unwrap();
            assert!(out.cancelled);
            assert!(out.results.is_empty());
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use super::*;
    use std::path::{Path, PathBuf};

    /// A minimal sysfs tree: online CPUs, each with its thread siblings, and optionally the hybrid
    /// performance-core list.
    fn sysfs(name: &str, online: &str, siblings: &[(u32, &str)], perf: Option<&str>) -> PathBuf {
        let root = std::env::temp_dir().join(format!("machlume-threads-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let cpu = root.join("devices/system/cpu");
        std::fs::create_dir_all(&cpu).unwrap();
        std::fs::write(cpu.join("online"), format!("{online}\n")).unwrap();
        for (c, s) in siblings {
            let t = cpu.join(format!("cpu{c}/topology"));
            std::fs::create_dir_all(&t).unwrap();
            std::fs::write(t.join("thread_siblings_list"), format!("{s}\n")).unwrap();
        }
        if let Some(p) = perf {
            std::fs::create_dir_all(root.join("devices/cpu_core")).unwrap();
            std::fs::write(root.join("devices/cpu_core/cpus"), format!("{p}\n")).unwrap();
        }
        root
    }

    #[test]
    fn llama_cpp_counts_cores_on_linux() {
        // The development PC: 4 cores, 8 threads, not hybrid.
        let smt = sysfs("smt", "0-7", &[(0, "0,4"), (1, "1,5"), (2, "2,6"), (3, "3,7"), (4, "0,4"), (5, "1,5"), (6, "2,6"), (7, "3,7")], None);
        assert_eq!(linux_default_threads(&smt), Some(4));
        // A hybrid Intel CPU: 2 performance cores with 2 threads each (CPUs 0-3), 4 efficiency cores (4-7).
        let hybrid = sysfs("hybrid", "0-7", &[(0, "0-1"), (1, "0-1"), (2, "2-3"), (3, "2-3"), (4, "4"), (5, "5"), (6, "6"), (7, "7")], Some("0-3"));
        assert_eq!(linux_default_threads(&hybrid), Some(2));
        assert_eq!(linux_default_threads(Path::new("/definitely/not/sysfs")), None);
        let _ = std::fs::remove_dir_all(smt);
        let _ = std::fs::remove_dir_all(hybrid);
        assert!(linux_default_threads(Path::new("/sys")).is_some_and(|n| n >= 1), "this machine");
    }
}
