//! Command-line check of discovery and telemetry, without the UI:
//!   cargo run --example probe            (hardware, metric catalogue and 6 samples)
//!   cargo run --example probe -- facts llama3:latest   (model facts from Ollama)

use roofline_lab_lib::{hardware, telemetry, workload};
use std::time::Duration;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("facts") {
        let name = args.get(2).cloned().unwrap_or_else(|| "llama3:latest".into());
        match workload::model_facts(&name) {
            Ok(f) => println!("{}", serde_json::to_string_pretty(&f).unwrap()),
            Err(e) => eprintln!("error: {e}"),
        }
        return;
    }
    let hw = hardware::discover();
    println!("{}", serde_json::to_string_pretty(&hw).unwrap());
    let state = telemetry::start(telemetry::providers(&hw));
    std::thread::sleep(Duration::from_millis(3200));
    let c = state.lock().unwrap();
    println!("\n{} metrics available, {} unavailable:", c.catalog.metrics.len(), c.catalog.unavailable.len());
    for u in &c.catalog.unavailable {
        println!("  unavailable: {} ({}) -- {}", u.label, u.source, u.reason);
    }
    let last = c.history.back().expect("samples");
    println!("\nLatest sample (t = {:.0} ms, collector {:.2} ms):", last.t_ms, last.collector_us / 1e3);
    for (m, v) in c.catalog.metrics.iter().zip(&last.values) {
        if m.group == "core" {
            continue;
        }
        let v = v.map(|x| format!("{x:.2}")).unwrap_or_else(|| "--".into());
        println!("  {:<58} {:>12} {}", m.id, v, m.unit);
    }
    let cores: Vec<String> = c.catalog.metrics.iter().zip(&last.values).filter(|(m, _)| m.group == "core").map(|(_, v)| v.map(|x| format!("{x:.0}")).unwrap_or("--".into())).collect();
    println!("  per logical processor (%): {}", cores.join(" "));
    let costs: Vec<f64> = c.history.iter().map(|s| s.collector_us / 1e3).collect();
    println!("\nSamples: {}, collector time per sample (ms): {:?}", c.history.len(), costs.iter().map(|x| (x * 100.0).round() / 100.0).collect::<Vec<_>>());
}
