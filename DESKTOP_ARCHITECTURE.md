# MachLume Studio Desktop: architecture

MachLume Studio Desktop observes the hardware of the PC it runs on, profiles AI workloads on it, predicts
their performance with the roofline model and explains the difference with measured evidence:

**Observe the hardware → profile the workload → predict → verify → explain → recommend.**

This document is the architecture. [PLAN.md](PLAN.md) is the milestone plan and its status. Everything
marked *measured* below was read on the development PC on 2026-10-24. Everything else is labelled with
how it was established.

## 1. Audit of the existing project

| Area | State | Evidence |
|---|---|---|
| Roofline model (`src/model/`) | Works, unit-tested (138 tests). GPU (WebLLM) and CPU (llama.cpp) formats, exact GGUF bytes, calibration with leave-one-out, error hypotheses | `test/unit/`, docs/MODEL.md |
| GPU microbenchmarks (WebGPU, `src/bench/`) | Works, verified on the Arc 130T in Chrome 155 | docs/evidence/measure-arc130t-chrome155.json |
| CPU microbenchmarks (WebAssembly SIMD, `src/cpu/`) | Works in Chromium | docs/evidence/measure-cpu-*.json |
| In-window inference (WebLLM, wllama) | Verified end to end in Chrome, with kernel profiles on the GPU | docs/evidence/verify-*.json |
| UI (Preact, hand-written SVG charts) | Works; responsive; tested at a wide and at the narrowest window | test/e2e |
| Native hardware telemetry | Does not exist: a page in a window cannot read it | — |

**What carries over unchanged:** the model, the benchmarks, both in-window engines, the charts and
the screens. All of it runs inside the desktop app's WebView2, which is Chromium 155 on this PC, with
WebGPU. The desktop app is this codebase plus the native parts. On Linux (since 2026-11-11) the same UI
runs in WebKitGTK, which has no WebGPU: the GPU benchmarks are Windows only, and §4b lists what the
Linux native side reads.

## 2. Framework: Tauri 2

| | Tauri 2 (chosen) | Electron |
|---|---|---|
| UI runtime | System WebView2 (Chromium 155 here, WebGPU available) | Bundled Chromium |
| Native side | Rust, direct Win32 calls through the `windows` crate | Node, needs native addons or helper processes for PDH, DXGI or IGCL |
| App size | Small (system WebView) | About 150 MB |
| Security model | Capability files allow-list every command the UI may call | Context isolation, more surface by default |
| `SharedArrayBuffer` for the CPU engine's threads | COOP/COEP set through `app.security.headers` (documented) | Possible |

**Cost:** it needs the Rust toolchain and the MSVC C++ build tools on the developer's machine. Users need
neither, and WebView2 ships with Windows 11.

## 3. Components

```mermaid
flowchart TB
  subgraph UI["Desktop UI (WebView2: the existing TypeScript app + desktop screens)"]
    OV[Overview] --- HW[Hardware] --- LM[Live monitor] --- AP[AI profiler]
    RA[Roofline / Predict vs measure] --- RC[Recommend] --- SS[Sessions] --- ST[Settings]
    WB["WebGPU and WASM benchmarks,<br/>WebLLM / wllama (existing)"]
  end
  subgraph Native["Rust core (src-tauri)"]
    CMD["Commands + channels<br/>(allow-listed by capabilities)"]
    TEL["Telemetry collector<br/>provider adapters, sampler thread,<br/>ring buffer, metric catalogue"]
    DISC["Hardware discovery<br/>CPU topology, adapters (DXGI),<br/>NPUs (DXCore, Plug and Play), memory"]
    NPUR["NPU runtimes<br/>Direct3D 12 check, Level Zero,<br/>OpenVINO benchmark (one thread)"]
    WL["Workload profiler<br/>Ollama HTTP (localhost), timestamps<br/>on the collector's clock"]
    BEN["Native CPU benchmarks<br/>llama.cpp's x86 kernels in Rust,<br/>self-checked, all threads at once"]
    STORE[("Sessions<br/>local JSON lines")]
    UPD["Updates (Tauri's updater plugin)<br/>latest.json and the installer,<br/>over HTTPS, signature checked"]
  end
  subgraph OS["Windows and drivers (read-only)"]
    PDH["Performance counters (PDH):<br/>CPU, memory, disk, network,<br/>GPU engines and memory,<br/>RAPL energy, thermal zones"]
    DXGI["DXGI adapters"]
    DXC["DXCore adapters and state<br/>(NPU engines, memory)"]
    OV["OpenVINO<br/>(user-installed)"]
    IGCL["Intel GPU Control Library<br/>(ControlLib.dll, from the driver)"]
    NVML["NVML / AMD SMI<br/>(if present)"]
  end
  OLL["Ollama (local, user-installed)"]
  GH["GitHub Releases<br/>(hrdk6/MachLume-Studio-releases)"]
  UI <--> CMD
  CMD --> TEL & DISC & WL & BEN & STORE & NPUR & UPD
  UPD --> GH
  TEL --> PDH & IGCL & NVML & DXC
  DISC --> DXGI & DXC
  NPUR --> OV
  WL --> OLL
```

### A. Desktop application
The existing screens (Measure, Predict, Verify, Recommend) stay. The desktop build adds the
Overview, Hardware, Live monitor, Your models and AI profiler screens, which call Rust.

### B. Telemetry collector
- **Provider adapters.** Every source implements one trait: `discover()` returns the metrics it can
  supply on this machine, with their availability, and `sample()` reads them. Providers:
  - `pdh`: Windows performance counters;
  - `igcl`: the Intel GPU Control Library;
  - `dxcore`: NPU engine running time and memory, from DXCore's adapter state queries;
  - later `nvml` and `amdsmi`.

  Adding a vendor adds one adapter; the UI only sees the metric catalogue.
- **Metric schema.** Every metric carries:
  - `id`, `label` and `unit`;
  - `source`, for example `PDH \Energy Meter(rapl_package0_pkg)\Power`;
  - `kind`: gauge, rate or counter;
  - `availability`: available, unavailable (with the reason), or needs permission;
  - an uncertainty note where one applies, for example "ACPI thermal zone, not the CPU die".

  Every sample carries a timestamp on one monotonic clock plus the wall-clock time.
- **Sampling.**
  - **Normal monitoring:** one sampler thread at a configurable interval (default 500 ms, minimum
    100 ms). PDH rate counters need two collections, so the first sample of a rate is reported as
    "warming up", not as zero.
  - **Readings:** a reading that missed its interval is marked stale, and freshness is shown in the UI.
  - **Cost:** the collector measures and reports its own CPU time per sample.
  - **Storage:** a ring buffer holds recent history; a recording session also writes every sample to
    disk.
- **Deep profiling** (ETW traces, vendor performance counters) is a separate, opt-in mode in a later
  milestone. It is never part of normal monitoring.

### C. GPU and CPU benchmarking
The existing WebGPU and WebAssembly suites run unchanged inside WebView2. Native runtimes such as Ollama
use the CPU's native SIMD (AVX2, AVX-VNNI), not WebAssembly. So the desktop app adds a native CPU suite in
Rust (`src-tauri/src/bench`). Its kernels are ports of the loops llama.cpp runs on x86, line for line,
in two builds as Ollama ships them: AVX2 + AVX-VNNI ("alderlake") and AVX2 ("haswell"). They are:
- the repacked 4-bit GEMM and GEMV (`q4_0x8`);
- the 4-bit and 8-bit block dot products;
- the decode attention loop (fp16 dot, online softmax, fp16 value accumulation);
- f16 and f32 dot products;
- FMA chains and a streaming read.

How it runs:
- **Checks.** Every kernel is compared with a scalar reference before it is timed, and a failed check
  marks the result failed instead of timing it.
- **Threads.** A persistent pool runs on llama.cpp's default thread count, which can be changed. All
  threads run together for 250 ms windows: a warm-up window, then K samples. Each sample sums the
  per-thread rates, since llama.cpp keeps all its threads busy (MODEL.md §11). Like llama.cpp's, the
  threads ask Windows not to throttle them, so a window behind others still measures what Ollama gets.
- **Cost.** About 25 s. It can be cancelled between samples.

The results become a CPU profile marked `native`. Predict and Recommend use it like any profile. Verify
does not, because it runs the WebAssembly engine. Its ceilings belong with native runtimes, as the
WebAssembly ceilings belong with the window's engines. Benchmarks are always active load with a start and an end, and are never shown as background
behaviour.

### D. Workload profiler
- **First runtime: Ollama.**
  - It is installed on the development PC (0.40.10) and runs llama.cpp.
  - It reports load time, prompt tokens and duration, and generated tokens and duration from its own
    counters.
  - `/api/show` returns each model's GGUF metadata and tensor table. That gives the roofline model the
    exact bytes of any model the user has, not only the catalogue's.
  - `/api/ps` reports where the model is loaded, CPU or GPU.
  - Ollama's server log (`%LOCALAPPDATA%\Ollama\server.log`) holds llama.cpp's own record of each model
    load: threads, ggml CPU build, repacked bytes, context, micro-batch, layers on the GPU. After a run
    the app extracts those fields from the newest load and nothing else, and matches the load to the
    model by the GGUF blob's sha256.
- **Clock alignment.** The Rust core sends the request and stamps request start, the first streamed
  token and the last token on the collector's clock. The workload's phases (load, prefill, decode) are
  intervals on the same timeline as every hardware sample.
- **Later runtimes:** llama.cpp's `llama-server` (Vulkan or SYCL builds use the Intel GPU) and the
  in-app WebLLM and wllama engines.

### E. Performance model
The existing model, unchanged in principle:
- pure prediction from measured ceilings;
- a calibrated prediction only after enough runs;
- every formula documented in docs/MODEL.md.

The desktop app gives it three new inputs: native CPU ceilings, exact model facts from Ollama's tensor
table (bytes, weight counts and attention widths per op class), and llama.cpp's configuration from
Ollama's log. Every profiled run gets a pure prediction of its prefill time and decode speed, made from
those alone and saved with the session, then set against Ollama's timings with both phases plotted on
the roofline.

Saved sessions also calibrate the model: per phase, fitted on the other runs and graded leave-one-out.
A new run's calibrated prediction comes from the runs saved before it, and is saved with it. The
equations and the results are in docs/MODEL.md §11 and §12.

### F. Correlation and diagnosis
For a recorded session the engine computes:
- each metric's statistics per workload phase;
- step changes, with their time;
- each metric's relation to throughput over the run, for example tokens/s against package power, CPU
  frequency, available memory and pages/s.

It then states each candidate explanation as:
- **supported:** the evidence is measured and the effect is large enough;
- **consistent:** it co-occurs, but co-occurrence does not show cause;
- **ruled out:** the metric did not change;
- **unknown:** the metric is unavailable.

It never treats high utilisation alone as proof of a bottleneck.

### G. Recommendations ("Your models")
Every model in the user's Ollama library, checked against this PC (`src/desktop/models.ts`):
- **Memory.** Weights from the tensor table, plus an fp16 KV cache at Ollama's default 4,096-token
  context, plus 0.15 GB of runtime buffers. Within 5% of what Ollama reported loading for Llama 3 8B.
  The verdict compares this against RAM and free memory:
  - comfortable;
  - tight (it will push other programs out);
  - too big (over 85% of RAM).
- **Speed.** A chat turn of 150 prompt and 300 generated tokens, predicted from the native profile and
  calibrated by the user's runs where they exist. It is labelled measured when a saved run of that model
  exists.
- **Threads.** The native GEMM and GEMV kernels are timed at the performance-core count, llama.cpp's
  default (half the logical processors) and all of them. The prediction is rescaled by the measured
  rates: prefill by GEMM, decode by GEMV. Another count is recommended only when it answers more than 5%
  faster. The profiler can then run at that count to confirm it.
- **Integrated GPU.** When Ollama's log shows it set the iGPU aside, the advice compares the GPU's
  measured WebGPU bandwidth with the CPU's, and says whether `OLLAMA_IGPU_ENABLE=1` is worth trying.

### H. NPU
NPUs are found apart from the GPUs: DXCore's NPU hardware type, the ComputeAccelerator device class,
and the NPU PCI IDs in the vendors' drivers, never the CPU model. The Hardware screen keeps three
facts apart for each NPU: detected (driver and status), measured live (DXCore counters), and ran work.
Work runs through OpenVINO, on one long-lived thread, and counts as run on the NPU only when OpenVINO
names the NPU and Windows counted NPU time for this process. Each profiled Ollama run records NPU
engine time for all programs and for Ollama's processes. Details, measurements and the list of what
is verified: [docs/NPU.md](docs/NPU.md).

## 4. What Windows exposes on the development PC (measured)

Intel Core Ultra 5 225H, Intel Arc 130T (integrated), 15.4 GB RAM, Windows 11 build 26300. Read without
administrator rights.

| Metric | Source | Status here | Notes |
|---|---|---|---|
| CPU utilisation, total and per core | PDH `Processor Information\% Processor Utility` | Available | "Utility" is frequency-aware, matching Task Manager |
| CPU frequency, % of maximum | PDH `Processor Information\Processor Frequency`, `% of Maximum Frequency` | Available | |
| Memory available, committed | PDH `Memory\Available MBytes`, `Committed Bytes` | Available | |
| Memory pressure | PDH `Memory\Pages/sec`, `Page Faults/sec` | Available | Hard faults (pages/s) are the pressure signal |
| CPU package, core and GPU power | PDH `Energy Meter(rapl_package0_pkg / pp0 / pp1)\Power` (Intel RAPL through Windows) | Available | Read 10.4 W package, 4.5 W cores, 0.08 W GPU at idle. DRAM domain reads 0, unsupported here |
| System power | PDH `Power Meter(*)\Power` | Available | Platform meter; what it covers is not documented, so it is labelled with that uncertainty |
| Temperature, throttling | PDH `Thermal Zone Information(\_TZ.TZ00)\Temperature`, `% Passive Limit`, `Throttle Reasons` | Available | ACPI zone (27.9 °C here), **not** the CPU die temperature; the throttle flags are useful |
| GPU utilisation per engine and process | PDH `GPU Engine(*)\Utilization Percentage` | Available | 3D, Compute, Copy, video and GSC engines, per process: the source Task Manager uses |
| GPU memory, dedicated and shared | PDH `GPU Adapter Memory(*)`, `GPU Process Memory(*)` | Available | The integrated GPU uses shared memory |
| Disk throughput, latency | PDH `PhysicalDisk(*)` | Available | |
| Network throughput | PDH `Network Interface(*)` | Available | For model downloads |
| GPU clock and power | Intel GPU Control Library `ctlPowerTelemetryGet` (ControlLib.dll, loaded from System32 only) | Available | Clock in MHz: 400 idle, up to 2,200 during the WebGPU benchmark on the Arc 130T. Power comes from the joule energy counter over the driver's timestamps; it agrees with RAPL's GPU domain within 0.4% (14.6 W peak on both). 0.11 ms per sample |
| GPU temperature | IGCL `gpuCurrentTemperature` | Unavailable | The driver marks it unsupported on this integrated GPU; listed as unavailable with that reason |
| GPU throttle reasons | IGCL `gpuPowerLimited` and the other limit flags | Not used | The first reading after start-up reported power, current and voltage limits at idle and the next one none, so the flags are not trusted |
| NPU busy, shared memory, per-process NPU time | DXCore `QueryState`: `AdapterEngineRunningTimeMicroseconds` (also by process), `AdapterMemoryUsageBytes` | Available | Intel AI Boost: 0% idle, 94–98% under the NPU benchmark. PDH's `GPU Engine` counters list the NPU too, by its LUID |
| NPU clock, temperature | DXCore `AdapterEngineFrequencyHertz`, `AdapterTemperatureCelsius` | Unavailable | The driver declines both queries; listed with that reason |
| NPU power | No DXCore query; no NPU domain in the Energy Meter | Unavailable | The integrated NPU is inside the package power |
| DRAM bandwidth (live) | Not in PDH; vendor uncore counters need drivers | Unavailable | Measured by benchmarks instead, and inferred from workload bytes and time |
| CPU die temperature, fan speed | Embedded controller or MSR access, which needs a kernel driver | Unavailable by design | No kernel drivers (see §6) |
| NVIDIA and AMD telemetry | NVML, AMD SMI | Not on this PC | Adapters planned; labelled unverified until run on such hardware |

**Measured prototype.** Ollama ran Llama 3 8B (Q4_0, 4.7 GB) while PowerShell sampled the counters. The
model loaded in 9.2 s, evaluated a 26-token prompt in 768 ms and decoded 48 tokens at 11.4 tok/s, 100% on
the CPU. That is about 53 GB/s of weight reads, the same as the CPU memory bandwidth measured by the
benchmarks (53–60 GB/s). Native llama.cpp decode is at the memory roof, whereas the browser's WebAssembly
build reaches about 20% (docs/METHODOLOGY.md §5). PowerShell's `Get-Counter` sampled only about once a
second, which is why the collector is native PDH in Rust.

**Measured by the app itself (milestones 3 and 4):**
- **Collector cost.** 3.8 ms of wall time per sample in the 0.2.0 release build, at most 0.8% of one
  core at 500 ms. Almost all of it is PDH: the IGCL query takes 0.11 ms.
- **Whole-app cost.** The CPU time of the app and its WebView2 processes over 60 s, release build:
  - Overview: 0.2% of one core;
  - Live monitor: 0.6%;
  - Your models: 0.3%.

  The page re-renders twice a second (one style recalculation and one layout per sample).
  - **First measurement: 32%** on the Overview. Its per-core bars animated their height on every sample,
    re-laying out the page on almost every frame. They now step to each value, which brought it to 3.2%.
  - **The 0.2.0 redesign** removed the blurred, translucent top bar and the fixed gradient page
    background. Both made every update repaint far more of the window than changed.
- **Cold run.** A cold-start Llama 3 8B run lines up on one timeline:
  - loading: 10.7 s, reading 5.0 GB from disk;
  - prefill: 44 tok/s;
  - decode: 12.5 tok/s, which is 54.5 GB/s of weights;
  - package power: from 21.7 W to 44.2 W;
  - hard page faults: from 320/s to 5,340/s with 2 GB free.
- **Warm run.** Loading took 0.03 s, prefill ran at 50 tok/s and decode at 12.8 tok/s.
- Evidence: docs/evidence/desktop-ollama-llama3-cold.json and -warm.json.

**Native CPU ceilings and predictions (milestone 5).** Measured in the app at llama.cpp's default 7 of
14 threads (docs/evidence/desktop-native-cpu.json):
- repacked 4-bit GEMM: 796 GFLOP/s;
- repacked 4-bit GEMV: 56.8 GB/s;
- streaming read: 65.7 GB/s.

The 4-bit dot products of the plain path reach 30 GB/s from memory, so the repacking that llama.cpp does
is worth about 1.9× in decode on this CPU. Llama 3 8B runs predicted from those ceilings and the tensor
table:
- **decode:** within 3.2% at prompts of 44, 119 and 427 tokens;
- **prefill:** 18%, 11% and 6% optimistic. That is a fixed cost per prefill, which calibration will fit
  (MODEL.md §11).

Ollama's log also showed that it set the Intel Arc iGPU aside (`OLLAMA_IGPU_ENABLE=1` enables it).

## 4b. What Linux exposes on the development PC (measured)

Intel Core i5-10210U (4 cores, 8 threads), Intel UHD Graphics on i915, 7.6 GB RAM, Ubuntu 26.10 with
Linux 7.3, read as a normal user on 2026-11-11 (`cargo run --example probe`). The providers are
`telemetry/linux.rs` (kernel counters), `linux_gpu.rs` (GPU drivers, DRM client statistics, NVML) and
`linux_npu.rs` (the NPU driver); docs/LINUX.md lists every source.

| Metric | Source | Status here | Notes |
|---|---|---|---|
| CPU busy, total and per logical processor | `/proc/stat` | Available | Time-based, not scaled by clock speed as Task Manager's utility is |
| CPU effective clock, % of base | `cpufreq/cpuinfo_avg_freq`, `base_frequency` | Available | 2.9 GHz, 181% of the 1.6 GHz base, at light load |
| Memory available, in use, committed, swap | `/proc/meminfo` | Available | |
| Memory pressure | `/proc/vmstat` pgmajfault, `/proc/pressure/memory` | Available | Major faults per second, not Windows' pages per second; PSI's stall share as well |
| CPU package temperature | hwmon `coretemp` "Package id 0" | Available | 70 °C: the die's own sensor, which Windows needs a kernel driver to read |
| Thermal zones | `/sys/class/thermal` | 7 available | acpitz, PCH, DPTF sensors; the policy device fixed at 20 °C and a sensor reading 0.05 °C are left out |
| Thermal throttling | `cpu0/thermal_throttle/package_throttle_total_time_ms` | Available | Share of time throttled |
| CPU package, core, iGPU, DRAM power | RAPL `energy_uj` | Unavailable | Mode 0400 root since CVE-2020-8694; listed with the reason and how to allow it |
| Battery discharge | `power_supply/BAT0` current × voltage | Available | Reads nothing on mains power |
| GPU busy share | i915 RC6 residency | Available | 41% awake with the desktop drawing |
| GPU engines | DRM `fdinfo` of the user's processes | Available | render, copy, video, video-enhance |
| GPU memory, clock | DRM `fdinfo` resident memory; `gt_act_freq_mhz` | Available | 0.34 GB; 300 MHz idle |
| GPU temperature, power | — | Unavailable | i915 reports none for an integrated GPU; its power is RAPL's uncore domain |
| DRAM bandwidth (live) | uncore PMU through perf | Unavailable | perf_event_paranoid 4 keeps it to root |
| Disk, network | `/proc/diskstats`, `/proc/net/dev` | Available | Whole disks and physical interfaces only |

40 metrics are available and 7 listed unavailable with the reason. **Collector cost:** 1.6 to 3.8 ms per
sample in a debug build. The GPU provider finds new GPU clients every 2 s (0.4 ms) and searches every
process every 30 s (5 ms); a full search every 2 s cost up to 39 ms and was changed.

## 5. Inference runtimes considered

| Runtime | Use | Why |
|---|---|---|
| Ollama | First native runtime | Installed on the development PC. Documented HTTP API with the engine's own timings. Exposes the model's GGUF metadata and tensor table. Runs on the CPU here. It reuses the KV cache of a matching prompt prefix with no way to turn that off, so the profiler starts every prompt with a unique run tag; without it, a repeated prompt reported a 1,093 tok/s "prefill". Ollama 0.40.15 still reuses what matches the previous run (the chat template's opening, the tag's first characters: 10–12 of 40 tokens on warm runs) and reports it as `prompt_eval_cached_count`; prefill speed and its prediction cover only the tokens it evaluated |
| llama.cpp `llama-server` | Next | Same timings (`timings` object) and a choice of backends (CPU, Vulkan, SYCL for Intel GPUs). Binaries are downloaded only with the user's consent |
| WebLLM, wllama (in WebView2) | Kept | Already verified; the GPU kernel profiler stays unique to WebLLM |
| OpenVINO (C API, user-installed) | NPU benchmark | Runs work on Intel NPUs through the driver's Level Zero interface. Found in the user's install, never shipped. Verified with 2026.4.1 ([docs/NPU.md](docs/NPU.md)) |
| DirectML | Checked, not run | Microsoft's DirectML can use NPUs whose drivers ship a Direct3D 12 user-mode driver. Intel's current NPU driver does not on Windows 11 24H2 and later, so the app reports why instead |

## 6. Security and privacy

- **Least privilege.**
  - The app runs as a normal user; nothing in the plan needs administrator rights.
  - No kernel drivers. That rules out LibreHardwareMonitor's WinRing0, which Microsoft Defender
    quarantines as vulnerable (CVE-2020-14979).
  - Intel Unified Telemetry, a beta that needs an administrator console, stays out of the product.
- **Allow-listed native surface.** Tauri capability files list the commands the UI may call. Network
  access from Rust is limited to the loopback interface (Ollama), where redirects are not followed, so
  whatever answers on Ollama's port cannot send a request elsewhere, and to HTTPS for updates (below). `OLLAMA_HOST` is read as Ollama
  reads it, so a changed port is followed, and 0.0.0.0 or `::` (every interface) is reached on
  `127.0.0.1`; an address that is not loopback is refused with the reason, since this PC's counters
  would not describe a run elsewhere. Version 1 spawned no subprocesses. Any later subprocess is a fixed
  binary, run by its full path, with validated arguments: on Linux, `/usr/bin/journalctl` to read
  Ollama's log from the system journal (fixed arguments, stopped after 5 s, at most 16 MiB read) and
  `/usr/bin/xdg-open` with a validated web address; later perhaps `llama-server`.
- **The window shows only the app.** A web link (http or https) that the user clicks opens in the
  default browser, through the Windows shell, or `xdg-open` on Linux. The window never navigates away from the app, and any
  other kind of address is refused.
- **Updates.** Tauri's updater plugin asks
  `https://github.com/hrdk6/MachLume-Studio-releases/releases/latest/download/latest.json`, fixed in
  `tauri.conf.json`, whether a newer version is out: when the user presses Check for updates on the About
  screen, and at most once a day while the daily check is on (the default; a switch on About turns it
  off). Measured on a local feed, each request carries three headers and nothing else: `Accept`, `Host`
  and `User-Agent: tauri-plugin-updater/2.14.0`. HTTPS is required.
  - The installer is downloaded only when the user presses Download and install, from the address in
    `latest.json`. GitHub serves release files from its download host through a redirect, which this
    client follows.
  - It runs only if its minisign signature matches the public key in `tauri.conf.json` and names the
    version `latest.json` announced (`requireSignedVersion`). It then runs in NSIS's passive mode: the
    app closes, and the installer opens the new version when it is done.
  - The private signing key is never on a customer's PC or in the repository (docs/DECISIONS.md,
    "Updates from GitHub Releases").
- **What is read:** hardware counters and the names of processes using the GPU, the same as Task Manager.
  One file is read: Ollama's own server log, for the fields listed in §3 D. No documents, no
  credentials. Everything stays local.
- **What is loaded for the NPU:** `ze_loader.dll` and `d3d12.dll` from System32 only. When the Hardware
  screen opens, OpenVINO's `openvino_c.dll` loads from the user's own install. That folder is
  user-writable, so the DLL is trusted as much as the user's own Python packages. The search loads
  only from folders no other account can change: inside the user's profile, or under Program Files.
  An OpenVINO found elsewhere (`C:\ProgramData`, or a folder at the root of a drive, which every
  account can usually write to) is named and left alone, unless `MACHLUME_OPENVINO` names its folder.
  All of it runs on one thread (docs/NPU.md).
- **What is loaded:** on a PC with an Intel GPU, the driver's `ControlLib.dll`, from System32 only
  (`LOAD_LIBRARY_SEARCH_SYSTEM32`, so a DLL planted next to the app is never picked up). Only its
  telemetry query is called. Struct sizes are checked at compile time against igcl_api.h 1.1, and the
  driver writes into buffers with slack after them. A driver reporting another major version is refused.
- **What is written:** sessions in the app's data folder, and reports the user exports, to
  `Downloads\MachLume Studio`. Report names are reduced to letters, digits, spaces, dots, dashes and
  underscores, with no leading dots, so they cannot leave that folder. An existing file is never
  overwritten (each name is created only if it does not exist yet), and a report is capped at 32 MB.
  A session is written to a temporary file and then renamed, so a crash or a power cut never leaves a
  half-written one. If the app hits an internal error (a Rust panic), it appends what failed and where
  to `%LOCALAPPDATA%\app.machlumestudio.desktop\logs\crash.log`, which starts over past 1 MB and is
  never sent anywhere.
- **Linux.** The same rules, in Linux's terms (docs/LINUX.md): everything read from `/proc` and `/sys`
  is readable by a normal user; RAPL power, root-only there, is reported unavailable with the reason.
  NVML and Level Zero are loaded by their bare names from the system's library folders; OpenVINO only
  from a folder that it, every folder above it and the library belong to the user or root and no other
  account can write. Sessions and the crash log live in `~/.local/share/app.machlumestudio.desktop`.
  An AppImage updates itself after the same signature check; a .deb or .rpm is only announced, since
  installing it needs administrator rights (docs/DECISIONS.md, "Updates on Linux").
- **The command surface (21):**
  - hardware and telemetry (6): hardware info, catalogue, subscribe, history, sampling interval, pause;
  - Ollama (3): status, model facts, profile a run;
  - native CPU benchmarks (2): run, and stop (which also stops a profiled run);
  - NPU (2): runtime check, benchmark;
  - sessions (4): save, list, load, delete;
  - reports (1): save;
  - restart (1): start the app again after an update installed in place (the AppImage);
  - updates (2, the updater plugin's): check, and download and install.

  Each command is listed in `src-tauri/capabilities/default.json`. The build generates one permission
  per command of the app's own 19 (`src-tauri/build.rs`), so a command missing from the list cannot be
  called. The updater's two are granted by the plugin's own permissions, `updater:allow-check` and
  `updater:allow-download-and-install`; its other commands are not.
- **Local by default.** Sessions are stored in the app's data folder. Nothing is uploaded. Collection can be paused, and sessions deleted or
  exported.

## 7. Data

- **Sessions** are one JSON file each, `<id>.json` in the app's data folder: the run's result with every
  sample taken during it, the model's facts, and the prediction and calibration made when it was
  recorded. At most 32 MB; a typical run is 50–80 KB.
- **Retention:** sessions are kept until the user deletes them. Nothing is deleted automatically.
- **Export:** a self-contained HTML report of a run. It carries its own content policy, so no script
  can run in it when it is opened from disk.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Collector overhead disturbs the workload | Measure the collector's own CPU time; default 500 ms interval; deep profiling opt-in |
| Counters differ between Windows builds and drivers | Discovery at start-up; every metric carries availability; nothing is assumed |
| IGCL struct layouts (C ABI) mismatch | Bind against the published header version and refuse to report on a version mismatch |
| Ollama's API changes | Version check (`/api/version`); unknown fields ignored, missing fields reported |
| Correlation read as causation | Verdict vocabulary (supported / consistent / ruled out / unknown) and the evidence shown with each |
| WebView2 differences from Chrome | The e2e suite already covers Chromium; the desktop app runs a self-check of WebGPU and cross-origin isolation at start-up |
