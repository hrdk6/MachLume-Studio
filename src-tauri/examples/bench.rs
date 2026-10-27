//! Runs the native CPU benchmarks once and prints them: `cargo run --release --example bench [threads] [window_ms]`.

use machlume_studio_lib::bench::{self, BenchEvent, BenchRequest};
use std::sync::atomic::AtomicBool;

fn main() {
    let threads = std::env::args().nth(1).and_then(|s| s.parse().ok()).filter(|t| *t > 0);
    let window_ms = std::env::args().nth(2).and_then(|s| s.parse().ok());
    let cancel = AtomicBool::new(false);
    let out = bench::run(&BenchRequest { threads, reps: Some(7), stream_mib: None, window_ms, only: None }, &cancel, |e| {
        if let BenchEvent::Result { result: r } = e {
            match &r.stat {
                Some(s) => println!("  {:<62} {:>9.1} {:<8} CV {:>4.1}%", r.label, s.median, r.unit, s.cv * 100.0),
                None => println!("  {:<62} {} {}", r.label, r.status, r.note.unwrap_or_default()),
            }
        }
    })
    .expect("benchmark");
    println!("\n{} threads, kernels: {}, ISA: {}", out.threads, out.kernel_path, out.isa.join(" "));
    for c in &out.checks {
        println!("  check {:<52} {} ({:.1e})", c.name, if c.ok { "ok" } else { "FAILED" }, c.max_rel_err);
    }
    if let Some(t) = &out.thermal {
        println!("FMA start {:.1}, end {:.1} GFLOP/s ({:+.1}%)", t.start, t.end, -t.drop_pct * 100.0);
    }
    println!("{:.1} s in total, {} MiB working set", out.total_ms / 1e3, out.stream_bytes >> 20);
    if std::env::var_os("BENCH_JSON").is_some() {
        println!("\n{}", serde_json::to_string(&out).unwrap());
    }
}
