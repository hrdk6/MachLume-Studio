# MachLume Studio on Linux

MachLume Studio runs on Linux as it does on Windows: the same screens, the same model, the same
profiler. The native side reads Linux's own counters instead of Windows'. This page says how to install
it, what it reads, what it cannot read without a permission you may choose to give, and what is verified
on real hardware so far.

Added on 2026-11-11, at the owner's request. Measured on the development PC for Linux: an Intel Core
i5-10210U laptop (4 cores, 8 threads) with Intel UHD Graphics on i915, Ubuntu 26.10, kernel 7.3.

## Install

The packages are built on Ubuntu 22.04, so they need glibc 2.35 and WebKitGTK 4.1 or newer: Ubuntu 22.04
and later, Debian 12 and later, Fedora 36 and later, and current Arch, openSUSE Tumbleweed and their
derivatives. x86-64 only for now. Each release on
[GitHub Releases](https://github.com/hrdk6/MachLume-Studio-releases/releases) carries three of them; pick
one.

| Package | Install | Updates |
|---|---|---|
| AppImage, any distribution | `chmod +x machlume-studio_X.Y.Z_amd64.AppImage`, then run it | The app downloads the new AppImage when you ask, checks its signature, replaces the file and asks you to restart |
| .deb (Debian, Ubuntu, Mint, Pop!_OS) | `sudo apt install ./machlume-studio_X.Y.Z_amd64.deb` | The app says when a new version is out and links to its page; install the new .deb the same way |
| .rpm (Fedora, openSUSE) | `sudo dnf install ./machlume-studio-X.Y.Z-1.x86_64.rpm` | As for the .deb |

A .deb or .rpm installs system-wide, which needs administrator rights. MachLume Studio never asks for
them, so it does not install those packages itself (docs/DECISIONS.md, "Updates on Linux").

The AppImage carries GStreamer and its plugins (the media framework WebKitGTK uses), so it plays the
first-run film on any distribution; it is about 100 MB larger for it. A first build left them out and its
window stayed blank on a newer distribution, whose plugins did not match the bundled GStreamer. The .deb
and .rpm use the system's, and the .deb recommends `gstreamer1.0-libav` for the film. Without an H.264
decoder the app skips the film and shows its still instead; nothing else needs it.

## What it reads

Everything below is readable by a normal user. The Hardware screen lists every metric with its exact
source, and every missing one with the reason.

| What | Source |
|---|---|
| CPU name, instruction sets | CPUID |
| Cores, threads, caches, hybrid core types | `/sys/devices/system/cpu` (performance and efficiency cores from `/sys/devices/cpu_core` and `cpu_atom`) |
| CPU busy time, per logical processor | `/proc/stat` |
| CPU effective clock | `cpufreq/cpuinfo_avg_freq` (or `scaling_cur_freq`), weighted by each CPU's busy time |
| Memory, swap, commit, major page faults | `/proc/meminfo`, `/proc/vmstat` |
| Memory pressure | `/proc/pressure/memory` (PSI) |
| CPU package temperature | hwmon `coretemp` (Intel), `k10temp` or `zenpower` (AMD) |
| Thermal zones | `/sys/class/thermal` (firmware-defined sensors) |
| Thermal throttling | `/sys/devices/system/cpu/cpu0/thermal_throttle` (Intel) |
| Fans | hwmon `fan*_input`, where the PC exposes them |
| Battery discharge | `/sys/class/power_supply` |
| Disk, network | `/proc/diskstats` (whole physical disks), `/proc/net/dev` (physical interfaces) |
| GPU busy share | i915 and xe: time out of RC6; amdgpu: `gpu_busy_percent`; NVIDIA: NVML |
| GPU engines | DRM client statistics in `/proc/<pid>/fdinfo` (kernel `drm-usage-stats`) |
| GPU clock, memory, temperature, power | the driver's sysfs and hwmon files, or NVML |
| NPU | PCI IDs from the kernel's `intel_vpu` and `amdxdna` drivers, `/sys/class/accel`; `intel_vpu`'s `npu_busy_time_us` |
| Ollama's llama.cpp configuration | Ollama's log: the systemd journal of `ollama.service`, or a file (below) |

**What it costs.** The collector reads these every 500 ms on one thread and shows its own time per
sample. On the development PC: 1.6 to 3.8 ms per sample with every provider. The GPU provider finds new
GPU programs every 2 s (about 0.4 ms) and searches every process again every 30 s (about 5 ms).

**What it runs.** Two programs, both by their full path with fixed arguments: `/usr/bin/journalctl`, to
read Ollama's log after a profiled run (stopped after 5 s, at most 16 MiB read), and `/usr/bin/xdg-open`
(or `/usr/bin/gio open`), to open a web link you click in your browser.

**What it loads, only when present:** NVIDIA's `libnvidia-ml.so.1` (NVML) for an NVIDIA GPU; Level Zero's
`libze_loader.so.1` and OpenVINO's `libopenvino_c.so` for an Intel NPU. OpenVINO is loaded only from a
folder that no other account can change: it, every folder above it and the library itself must belong to
you or to root, and no other account may write to them. `MACHLUME_OPENVINO` names a folder to use
anyway.

## Optional permissions

Each of these is off by default. The app works without them and says, where the reading would be, what
it is missing and why. Change one only if you want that reading, and restart MachLume Studio after.

### Processor power (RAPL)

Linux lets only root read the processor's energy counters (`energy_uj`) since 2020: the PLATYPUS attack
(CVE-2020-8694) showed that a program watching them closely can infer secrets that other programs
process. So package, core, integrated-GPU and DRAM power show as unavailable, and so do the power
observations of a profiled run.

To give your account read access until the next restart, through a group of its own:

```bash
sudo groupadd --force powercap
sudo usermod -aG powercap "$USER"      # then sign out and in
sudo chgrp powercap /sys/class/powercap/intel-rapl:*/energy_uj /sys/class/powercap/intel-rapl:*/intel-rapl:*/energy_uj
sudo chmod g+r /sys/class/powercap/intel-rapl:*/energy_uj /sys/class/powercap/intel-rapl:*/intel-rapl:*/energy_uj
```

What that exposes: every program running in your account can then read the counters. On a PC only you
use, that is a small risk; on a shared machine, leave it off. To make it last across restarts, a udev
rule can run the same `chgrp` and `chmod` when the powercap devices appear; distributions differ here,
so test it on yours. AMD processors use the same `intel-rapl` interface.

### Ollama's configuration from the system journal

After a profiled run the app reads llama.cpp's configuration from Ollama's log: the threads it used, its
CPU build, the layers on the GPU, the context size. Ollama's Linux installer runs it as a system service,
`ollama.service`, as the user `ollama`, and it logs to the systemd journal. An account outside the
journal's reader groups sees none of a system service's messages, and the profiler then says so.

- Join the group that reads the system journal: `sudo usermod -aG systemd-journal "$USER"`, then sign
  out and in. Ubuntu's first account is often in `adm`, which reads it too.
- Or run Ollama yourself and keep its log in a file:
  `ollama serve 2> ~/.ollama/server.log`, and start MachLume Studio with
  `MACHLUME_OLLAMA_LOG=~/.ollama/server.log`.

The app also reads `~/.ollama/logs/server.log` when it exists, and the journal of a user service
(`systemctl --user`) when Ollama runs as one.

If Ollama's service listens on a port other than 11434, set `OLLAMA_HOST` for MachLume Studio too: the
service's own environment is not the app's.

### GPU engine time of Ollama's service

Linux shows a process's open GPU files, and so its engine time, only to its owner (and root). The GPU's
busy share comes from the driver for every program, so it covers Ollama. The per-engine figures cover
your own programs only, which leaves out an Ollama service running as the user `ollama`; their labels say
"(your programs)". To see Ollama's own engine time, run `ollama serve` as your user.

### The NPU

Intel's NPU needs three things:
- the kernel driver `intel_vpu` (Linux 6.3 and later for Meteor Lake; newer generations need newer
  kernels) and its firmware from `linux-firmware`;
- Intel's user-space NPU driver from [linux-npu-driver](https://github.com/intel/linux-npu-driver), which
  OpenVINO uses through Level Zero;
- read and write access to `/dev/accel/accel0`, usually through the `render` group:
  `sudo usermod -aG render "$USER"`, then sign out and in.

The Hardware screen checks each one and says which is missing. Then install OpenVINO
(`pip install openvino`) to run the NPU benchmark. AMD's NPUs (`amdxdna`, Linux 6.14 and later) are
detected; running work on them needs Ryzen AI Software, which the app does not drive yet.

## Where it keeps things

| What | Where |
|---|---|
| Recorded sessions | `~/.local/share/app.machlumestudio.desktop/sessions` |
| Settings and measurements of the window | WebKitGTK's storage under `~/.local/share/app.machlumestudio.desktop` |
| Exported reports | `~/Downloads/MachLume Studio` (the XDG download folder) |
| Crash log | `~/.local/share/app.machlumestudio.desktop/logs/crash.log` |

`XDG_DATA_HOME` moves the first three. Nothing is uploaded.

## Troubleshooting

- **A blank window with NVIDIA's driver.** WebKitGTK's DMA-BUF renderer shows nothing with NVIDIA's
  proprietary driver on many systems, so the app turns it off when that driver is loaded
  (`WEBKIT_DISABLE_DMABUF_RENDERER=1`). If the window is still blank, start it with
  `WEBKIT_DISABLE_COMPOSITING_MODE=1` as well.
- **No WebGPU.** WebKitGTK does not offer WebGPU, so the GPU benchmark and GPU verification in the window
  are not available on Linux; the screens say so. The native CPU benchmark, the profiler and the
  telemetry do not need it.
- **One thread in the window's CPU engine.** WebAssembly threads need cross-origin isolation; when the
  engine does not grant it, the in-window engine runs on one thread and the Verify screen says so. Ollama
  and the native CPU benchmark are not affected.
- **Links do not open.** The app hands them to `xdg-open`, from the `xdg-utils` package.
- **It stopped while starting.** The dialog names the crash log above. Run it from a terminal to see the
  same message.

## Build from source

```bash
# Debian and Ubuntu; other distributions: https://v2.tauri.app/start/prerequisites/
sudo apt install libwebkit2gtk-4.1-dev build-essential file libxdo-dev libssl-dev \
  libayatana-appindicator3-dev librsvg2-dev patchelf
npm ci
npx tauri build                       # the AppImage, .deb and .rpm in src-tauri/target/release/bundle
cargo test --lib --manifest-path src-tauri/Cargo.toml
```

`src-tauri/tauri.linux.conf.json` holds the Linux packaging: the three bundle types, the icons, the
desktop entry (`src-tauri/linux/desktop-entry.hbs`) and the AppStream metadata
(`src-tauri/linux/app.machlumestudio.desktop.metainfo.xml`).

## Verified so far

| | Status |
|---|---|
| Hardware discovery, CPU, memory, thermal, throttling, battery, disk, network telemetry | Verified on the development PC; the unit tests also run on GitHub's Ubuntu runners, which have none of the sensors |
| Intel integrated GPU on i915: busy share, engines, memory, clock | Verified on the development PC (UHD Graphics) |
| RAPL power | Verified to be reported unavailable, with the reason, without root. Reading it is the same code path as reading any counter, but has not run with access granted |
| The screens, updates per package type | Checked in Chromium against Linux-shaped native answers (test/e2e/desktop-linux.spec.ts) |
| .deb and .rpm packages | Built on the development PC |
| xe, amdgpu, NVIDIA (NVML) GPU telemetry | Written from the drivers' documentation and tested against recorded files; not yet run on such GPUs |
| Intel and AMD NPUs on Linux, OpenVINO and Level Zero on Linux | Tested against fake sysfs trees and folders; not yet run on a PC with an NPU |
| A profiled Ollama run on Linux, and Ollama's log from the journal | The log parsing is tested on Linux-shaped logs and journal output; a full run on Linux is not yet recorded |

docs/ASSUMPTIONS.md lists each unverified fact.
