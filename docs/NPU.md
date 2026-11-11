# The NPU in MachLume Studio Desktop

The desktop app treats a neural processing unit (NPU) as its own accelerator, next to the CPU and
the GPU. It reports three separate facts about each NPU, and never lets one stand in for another:

1. **Detected:** Windows lists the device, and its driver is running.
2. **Measured live:** Windows gives counters for it (how busy it is, the memory it uses).
3. **Ran work:** a workload ran on it, confirmed by the runtime that ran it and by Windows' own
   counters.

Everything below was measured on the development laptop: Intel Core Ultra 5 225H, Intel AI Boost
(PCI 8086:7D1D), NPU driver 32.0.100.4778 (28 April 2026), Windows 11 build 26300.
On Linux the same three facts come from the kernel instead (section "On Linux" at the end).

## Why the NPU was missing

Hardware discovery listed adapters through DXGI only (`IDXGIFactory1::EnumAdapters1`). DXGI returns
graphics adapters, and an NPU is a compute-only device on Microsoft's Compute Driver Model (MCDM), so
DXGI never returns it. Nothing else enumerated NPUs, and the hardware record had no place for one.

The NPU was already visible to Windows' performance counters. The `GPU Engine` counters list its LUID
(`luid_0x00000000_0x0000fd7a`) with one Compute engine, but the counter provider routed only the
LUIDs of DXGI adapters, so those readings were dropped. It was not a display problem in the UI: the
native side never found the device.

## How an NPU is found

Discovery (`src-tauri/src/hardware/npu.rs`) reads three Windows sources and merges them per device:

| Source | What it gives | Documentation |
|---|---|---|
| DXCore adapters with `DXCORE_HARDWARE_TYPE_ATTRIBUTE_NPU` | The LUID that live counters use, PCI IDs, memory sizes, the runtime attributes the driver declares | [DXCore adapter attribute GUIDs](https://learn.microsoft.com/en-us/windows/win32/dxcore/dxcore-adapter-attribute-guids), [enumerating NPUs with DXCore](https://learn.microsoft.com/en-us/windows/win32/dxcore/dxcore-enum-adapters) |
| Plug and Play devices of the ComputeAccelerator class `{f01a9d53-3ff6-48d2-9f97-c8a7004be10c}` | Name, manufacturer, hardware IDs, driver provider, version, date and package, device status | [MCDM implementation guidelines](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/mcdm-implementation-guidelines) |
| Present PCI devices whose IDs are NPUs in the vendors' own drivers | An NPU with a missing or failed driver, which has no class and no DXCore adapter | Intel's `npu.inf` (32.0.100.4778) and Linux `ivpu_drv.h`; Linux `amdxdna_pci_drv.c` |

- DXCore lists for the machine-learning and core-compute attributes are read too, so Windows builds
  without hardware-type attributes still find compute-only adapters. Adapters that support graphics
  are GPUs and are skipped, as ONNX Runtime and Chromium do in their own NPU discovery.
- Driver status comes from `CM_Get_DevNode_Status`: working, no driver (problem 28), disabled
  (problem 22), or another Device Manager problem code, in words.
- A device is called an NPU when DXCore types it as one, or when its PCI ID is in the table. Any other
  ComputeAccelerator device is listed as a compute accelerator, not an NPU.
- **The CPU model never decides whether there is an NPU.** It only picks the vendor's published peak
  for an NPU that was found. When none was found but the processor's specification lists one, the
  Hardware screen says an NPU is expected and how to look for it (firmware setup, Device Manager).

On the development PC all three sources agree, and three runtimes report the same LUID: DXCore, Level
Zero (its LUID extension) and OpenVINO (`DEVICE_LUID`).

## Published peak figures

`src-tauri/src/hardware/npu_specs.rs` holds each vendor's own NPU figure per processor model, read on
2026-10-25 from:

- 83 Intel processors, from Intel's product specification pages ("NPU Peak TOPS (Int8)"): Core Ultra
  Series 1, 2 and 3, and Core Series 3;
- 32 AMD processors, from AMD's product pages ("NPU TOPS");
- 19 Qualcomm parts, from the Snapdragon laptop comparison table ("Tera Operations Per Second").

Rules:

- A figure is shown only for an exact processor match, and only next to an NPU from the processor's
  own vendor.
- It is labelled as the vendor's theoretical peak at INT8, with a link to its source.
- Processors whose vendor page gives no NPU figure (AMD's Ryzen 9 7940HS and Ryzen 7 8700G, for
  example) get none, rather than one from elsewhere.

OpenVINO's NPU plugin reports its own theoretical peak (`DEVICE_GOPS`), computed from the NPU's clock
and size: 13.1 TOPS INT8 and 6.55 TOPS FP16 here. The app shows it as a separate line from the
published figure (13 TOPS INT8 for the 225H) and from its own measurement.

## Live telemetry

`src-tauri/src/telemetry/dxcore.rs` reads DXCore's adapter state queries (dxcore_interface.h, Windows
SDK 10.0.26100) once per sample. The driver answers `IsQueryStateSupported` for each one.

| Metric | Source | On the development PC |
|---|---|---|
| NPU busy (%) | Change in `AdapterEngineRunningTimeMicroseconds` (all processes) over the interval, busiest engine | Available. Reads 0% at idle and 94–98% during the benchmark, as it should |
| Shared memory in use | `AdapterMemoryUsageBytes`, shared, committed | Available |
| Dedicated memory in use | Same, dedicated | Not listed: the NPU has no dedicated memory |
| NPU time per process | `AdapterEngineRunningTimeByProcessMicroseconds` | Available. Used to attribute NPU time to Ollama and to verify the benchmark |
| Clock | `AdapterEngineFrequencyHertz` | Unavailable: the driver declines the query. Level Zero's 1,600 MHz is a fixed figure, shown with the runtimes, not as a live clock |
| Temperature | `AdapterTemperatureCelsius` | Unavailable: the driver declines the query |
| Power | No DXCore query; no NPU domain in Windows' Energy Meter | Unavailable. The integrated NPU's power is part of the CPU package power (RAPL) |

The Overview, the Live monitor and the top bar show NPU busy, and the Hardware screen lists every
metric with its source, or the reason it is missing.

## Running work on the NPU

The Hardware screen tests each runtime when it opens (`src-tauri/src/npu/`):

| Runtime | On the development PC |
|---|---|
| **DirectML** (Direct3D 12 at feature level 1_0_CORE or 1_0_GENERIC) | **Unavailable.** `D3D12CreateDevice` returns `DXGI_ERROR_UNSUPPORTED`. Intel's driver INF installs its Direct3D 12 user-mode driver only on Windows builds before 26100 (the `_26100` install sections leave out `npu_d3d12_umd.dll`). The registry still names that DLL in a folder from an earlier driver, which no longer exists. DXCore still lists the ML attribute, which is why the app tests instead of trusting attributes |
| **Intel Level Zero NPU driver** (`ze_loader.dll`, initialised for NPUs only) | **Ready.** API 1.14, driver build 1004778, 2 compute slices. The clock field, which has no unit in the specification, reads 1,600,000,000, so it is taken as hertz |
| **OpenVINO** (the user's own install; 2026.4.1 from pip here) | **Ready.** Its NPU plugin sees architecture 3720, the same LUID |
| AMD Ryzen AI Software, Qualcomm AI Engine Direct | Named on those PCs with the reason they cannot be used: MachLume Studio does not drive them yet |

### The NPU benchmark

The app builds each workload as OpenVINO IR in code, so nothing is downloaded. Weights are random
FP16 values from a fixed seed. Each workload is compiled for `NPU`, run once to warm up, and timed
for 1.5 s. Its output is checked against the same computation on the CPU, and three things must hold
for it to count as run on the NPU:

1. OpenVINO's `EXECUTION_DEVICES` for the compiled model is `NPU`.
2. Windows counted NPU engine time for MachLume Studio's own process during the timed loop.
3. The output matches the CPU reference (a relative error of 2% is allowed for FP16 rounding).

Release build, development PC ([evidence](evidence/desktop-npu-bench.json)):

| Workload | Median latency | Throughput | Weights read | NPU busy | Output error |
|---|---|---|---|---|---|
| Matrix multiply 2048×2048×2048 | 5.48 ms | 3.13 TOPS | 1.5 GB/s | 98% | 0.033% |
| Matrix multiply 512×4096×4096 | 6.09 ms | 2.82 TOPS | 5.5 GB/s | 98% | 0.039% |
| Matrix-vector 4096×8192, one token | 1.27 ms | 52.7 GOPS | 52.7 GB/s | 94% | 0.037% |
| Llama 3.2 1B feed-forward block, 128 tokens | 5.04 ms | 2.55 TOPS | 20.0 GB/s | 97% | 0.059% |
| Llama 3.2 1B feed-forward block, one token | 1.87 ms | 53.7 GOPS | 53.7 GB/s | 96% | 0.058% |

What it shows:

- **Compute.** FP16 matrix multiplication reaches 3.13 TOPS, 48% of OpenVINO's FP16 peak. The INT8
  peaks (13 TOPS) need a quantised model, which these workloads are not, so they stay unmeasured.
- **Memory.** One-token work streams weights at 53.7 GB/s. That is the same DRAM the CPU uses:
  Llama 3 decode in Ollama streamed 50.9 GB/s on the CPU the same day. For generating tokens on this
  PC, the NPU is limited by the same memory as the CPU.
- **Host overhead.** NPU busy time per inference is within a few percent of the wall latency, so
  calling the NPU through OpenVINO from Rust costs little. The first prototype, in Python, measured
  1.05 TOPS for the same 2048³ multiply, because of array copies on the host.
- **Compiler.** OpenVINO 2026.4's model format (version 8.4) is newer than the format this driver's
  built-in compiler accepts (8.1). The app falls back to OpenVINO's own NPU compiler and says so.

### Ollama and the NPU

Every profiled run records NPU engine time over the run, from all programs and from Ollama's own
processes (found by name, `ollama*.exe`). A Llama 3 8B run on the development PC
([evidence](evidence/desktop-npu-ollama-llama3.json)) recorded:

- 0 ms of NPU time in a 16.4 s run, none of it from Ollama's two processes;
- NPU busy at 0% in every sample.

The observation reads "The NPU was idle: this run did not use it". The app does not assume either
way. If Ollama or another program uses the NPU during a run, the observation says which.

### A crash found and fixed

OpenVINO's NPU plugin keeps per-thread state. In the app, the runtime check ran on one worker thread,
which then ended, and the benchmark on another. Reading the `NPU_MAX_TILES` property on the first
thread and compiling on the second crashed the process with an access violation inside OpenVINO.
The app now runs all NPU runtime work on one thread that lives as long as the app
(`npu::on_npu_thread`), and no longer reads that property. A regression test repeats the two-thread
sequence: `npu_bench_after_check_on_another_thread`.

## What is verified, what needs hardware, what is unsupported

**Verified on the development PC** (Intel AI Boost, Arrow Lake H):

- Detection from all three sources, with driver version, date, package and status. The LUID matches
  across DXCore, Level Zero and OpenVINO.
- Live NPU busy, shared memory and per-process NPU time. Busy rose from 0% to 94–98% under load.
- The DirectML check, and its reason: no Direct3D 12 user-mode driver.
- The Level Zero properties.
- NPU execution through OpenVINO, verified three ways, from the UI and from tests.
- An Ollama run measured as not using the NPU.
- The published-peak lookup for the Core Ultra 5 225H.

**Implemented, but needs testing on physical hardware:**

- AMD XDNA and XDNA 2 NPUs: PCI IDs, DXCore typing, published figures, and the vendor runtime named.
- Qualcomm Hexagon NPUs: ACPI vendor IDs, part-number lookup, Windows on Arm. The app is an x64 build,
  so it runs there under emulation; the processor name then comes from the registry.
- Other Intel NPU generations (Lunar Lake 643E, Panther Lake B03E, Wildcat Lake FD3E), and other
  driver versions.
- An NPU without a driver, or disabled in Device Manager. The merge logic is unit-tested, not seen
  on a real device.
- PCs with several NPUs or compute accelerators (unit-tested).
- NPUs whose drivers support DirectML, or DXCore's clock, temperature or dedicated-memory queries.
- OpenVINO versions other than 2026.4.1. The C API's element-type numbers are the same from 2025.3
  on, and a tensor's byte size is checked at run time, so an OpenVINO that numbers them differently
  fails with a message instead of misreading memory.
- Windows 10 and Windows 11 before 24H2, which have no hardware-type attributes in DXCore.

**Not supported:**

- Running work on AMD (VitisAI) and Qualcomm (QNN) NPUs, and through Windows ML's execution
  providers.
- INT8 workloads: only FP16 is measured.
- NPU clock, temperature and power, where the driver does not report them, as on the development PC.
- OpenVINO is not shipped with the app. The user installs it (for example `pip install openvino`). The
  app finds it:
  - in a folder named by `MACHLUME_OPENVINO` (`ROOFLINE_OPENVINO`, its name before 0.3.0, still works);
  - in an OpenVINO archive install (`INTEL_OPENVINO_DIR`, or Program Files);
  - in the package folders of the usual Windows Python layouts (python.org per user and system wide,
    the Python install manager, the Microsoft Store build, `pip install --user`);
  - then in Pythons found elsewhere: those registered with Windows (PEP 514, which covers custom install
    folders), those on `PATH`, conda environments (from conda's own list, with conda-forge's
    `Library\bin`), pyenv-win versions and Poetry environments.

  A virtual environment inside a project folder cannot be found this way; `MACHLUME_OPENVINO` names it.

## Permissions

- **Loaded from System32 only:** `ze_loader.dll` (Level Zero) and `d3d12.dll`. A DLL placed next to the
  app is never picked up.
- **Loaded from the user's OpenVINO install** when the Hardware screen opens: `openvino_c.dll`, from a
  folder the user can write to. It runs with the user's rights, so it is trusted as much as the user's
  own Python packages.
- **Two new commands,** so 18 in all:
  - `npu_runtimes`, the runtime check;
  - `bench_npu`, which shares the CPU benchmark's lock and stop flag, so only one benchmark runs at a
    time.
- **Nothing new is written.** The benchmark's result is kept with the app's other local state.

## On Linux

Added 2026-11-11 (docs/LINUX.md, docs/DECISIONS.md "Linux"). The same three facts, from Linux's own
sources. Tested against fake sysfs trees and folders; not yet run on a PC with an NPU (ASSUMPTIONS.md
A-43, A-44).

- **Detected:** PCI devices whose IDs are NPUs in the kernel's own `intel_vpu` and `amdxdna` drivers (the
  same table Windows uses), and other processing accelerators (PCI class 0x12), each matched to the
  device the kernel made for it in `/sys/class/accel`. The status says what is missing: no driver bound
  (with the kernel versions that bring one), a driver bound but no device made (firmware), or a device
  this account cannot open (the `render` group).
- **Measured live:** `intel_vpu` reports busy time (`npu_busy_time_us`), and on newer kernels memory in
  use and the clock; each one missing is listed with the reason. The driver asks that busy time be read
  at most about once a second, so the reading changes once a second. Linux does not split NPU time by
  process, so a profiled run records the NPU's time for every program, and the benchmark's NPU time is
  the device's, which the benchmark dominates while it runs.
- **Ran work:** OpenVINO and Level Zero load with dlopen (`libopenvino_c.so`, `libze_loader.so.1`), and
  the benchmark is the same as on Windows. OpenVINO is found in the user's Pythons, virtual
  environments, conda, pyenv, Poetry and pipx folders, the system's Python packages, `/opt/intel` and
  `INTEL_OPENVINO_DIR`, and loaded only from a folder no other account can change. DirectML does not
  exist on Linux and is not listed. Intel's NPU also needs its user-space driver from
  [linux-npu-driver](https://github.com/intel/linux-npu-driver).
