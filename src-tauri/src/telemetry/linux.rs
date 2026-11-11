//! Live telemetry on Linux from the kernel's own counters (/proc and /sys): CPU, memory, power,
//! temperature, disk and network. Everything is read as a normal user. What the kernel keeps for root
//! (the RAPL energy counters, since CVE-2020-8694) is listed as unavailable with the reason.
//!
//! Each file is opened once and read again from offset 0 at every sample (procfs and sysfs produce
//! fresh contents for such a read), so a sample costs one read per file and spawns nothing. The
//! parsers work on text and are tested with fixtures. A rate is the change of a cumulative counter
//! over the time between two readings of it; its first reading gives no value.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::HardwareInfo;
use crate::linux::{parse_cpu_list, read, read_u64, readable};
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::{Duration, Instant};

/// How often the physical disks and network interfaces are listed again: USB drives and adapters come
/// and go. A device that appears counts from its second reading.
const RESCAN: Duration = Duration::from_secs(10);

/// A sensor whose fastest of three reads at start takes longer than this is left out: the firmware runs
/// code to answer each read, and sampling it would delay every other metric.
const SLOW_SENSOR: Duration = Duration::from_millis(2);

/// No RAPL domain draws this much. A larger reading comes from a counter that was reset (as on resume
/// from suspend) and is dropped.
const MAX_RAPL_WATTS: f64 = 2000.0;

const RAPL_ROOT_ONLY: &str = "Linux lets only root read the processor's energy counters (RAPL) since a 2020 security fix (CVE-2020-8694); MachLume Studio runs without root, so it does not read them; docs/LINUX.md explains how to give your account read access and what that exposes.";

/// The RAPL domains read, by kind (see `rapl_domain`): (kind, metric id, label, note).
const RAPL_DOMAINS: [(&str, &str, &str, &str); 5] = [
    ("package", "power.package", "CPU package power", "Whole processor package: cores, integrated GPU, uncore."),
    ("core", "power.cores", "CPU core power", "The CPU cores (RAPL power plane 0)."),
    ("uncore", "power.igpu", "Integrated GPU power", "The integrated graphics (RAPL power plane 1, which Linux names uncore) on client processors."),
    ("dram", "power.dram", "DRAM power", "Memory power as the processor reports it; some processors list this domain and read 0."),
    ("psys", "power.platform", "Platform power (RAPL psys)", "The platform domain: what it covers depends on how the PC maker wired the power sensing, usually more than the processor package."),
];

/* ------------------------------------------------------------------ the provider */

/// CPU, memory, power, temperature, disk and network from /proc and /sys.
pub struct SysProvider {
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
    cpu: Option<CpuStat>,
    freq: Option<CpuFreq>,
    /// The base frequency's slot and value (MHz), a constant reported at every sample.
    base: Option<(usize, f64)>,
    perf: Option<usize>,
    mem: Option<Memory>,
    faults: Option<Counter>,
    pressure: Option<Counter>,
    rapl: Vec<Rapl>,
    battery: Option<Battery>,
    /// Temperatures and fans.
    gauges: Vec<Gauge>,
    throttle: Option<Counter>,
    disk: Option<Traffic>,
    net: Option<Traffic>,
}

impl SysProvider {
    pub fn new(hw: &HardwareInfo) -> Self {
        Self::at(hw, Path::new("/proc"), Path::new("/sys"))
    }

    /// The provider over a procfs and a sysfs tree: the real ones, or copies in tests.
    fn at(hw: &HardwareInfo, proc_root: &Path, sys: &Path) -> Self {
        let mut cat = Catalogue::default();
        let cpu_dir = sys.join("devices/system/cpu");
        // Linux CPU numbers, in the order of hw.cpu.logical_ids: the UI pairs core metric i with
        // logical_classes[i] by position.
        let listed: Option<Vec<u32>> = hw.cpu.logical_ids.iter().map(|s| s.parse().ok()).collect();
        let mut cpus = listed.filter(|l| !l.is_empty()).unwrap_or_else(|| read(cpu_dir.join("online")).map(|s| parse_cpu_list(&s)).unwrap_or_default());
        cpus.retain(|&c| c < 1 << 16);
        let first = cpus.first().copied().unwrap_or(0);

        /* ---------- CPU ---------- */
        let stat_path = proc_root.join("stat");
        let mut stat_file = Source::new(stat_path.clone());
        let stat_ok = stat_file.read().is_some_and(|t| t.starts_with("cpu"));
        let util = if stat_ok {
            Some(cat.add(
                "cpu.util",
                "CPU utilisation",
                "cpu",
                "%",
                format!("{} line \"cpu\": user + nice + system + irq + softirq + steal, as a share of those plus idle + iowait", show(&stat_path)),
                Some("Share of time the processors were busy, from the kernel's time accounting. Unlike Task Manager's figure on Windows, it is not scaled by clock speed."),
            ))
        } else {
            cat.missing("CPU utilisation", "cpu", show(&stat_path), "/proc/stat cannot be read.");
            None
        };

        let cpufreq = cpu_dir.join(format!("cpu{first}/cpufreq"));
        let freq = match ["cpuinfo_avg_freq", "scaling_cur_freq"].into_iter().find(|f| cpufreq.join(f).exists()) {
            Some(name) => {
                let weights = if stat_ok { format!(", weighted by each CPU's busy time in {}", show(&stat_path)) } else { String::new() };
                let note = if name == "cpuinfo_avg_freq" {
                    "The clock each CPU ran at as the hardware measured it over the last few milliseconds (cpuinfo_avg_freq), averaged over the CPUs with each CPU's busy time in the interval as its weight, so idle CPUs (which report a fallback value) do not pull it down."
                } else {
                    "The frequency the cpufreq driver reports for each CPU (scaling_cur_freq: measured by the hardware on most x86 processors, otherwise the last frequency requested), averaged over the CPUs with each CPU's busy time in the interval as its weight."
                };
                let slot = cat.add("cpu.freq", "CPU effective frequency", "cpu", "GHz", format!("{} (kHz){weights}", show(&cpu_dir.join(format!("cpu*/cpufreq/{name}")))), Some(note));
                let files = cpus.iter().map(|c| Source::new(cpu_dir.join(format!("cpu{c}/cpufreq/{name}")))).collect();
                Some(CpuFreq { slot, files, readings: Vec::with_capacity(cpus.len()) })
            }
            None => {
                cat.missing("CPU effective frequency", "cpu", show(&cpufreq), "The kernel has no cpufreq driver for this processor (the cpufreq folder is missing), as in most virtual machines.");
                None
            }
        };

        let base_files = [(cpufreq.join("base_frequency"), 1e-3, "kHz"), (cpu_dir.join(format!("cpu{first}/acpi_cppc/nominal_freq")), 1.0, "MHz")];
        let base = match base_files.iter().find_map(|(p, scale, unit)| read_u64(p).filter(|&v| v > 0).map(|v| (v as f64 * scale, format!("{} ({unit})", show(p))))) {
            Some((mhz, source)) => Some((cat.add("cpu.base_freq", "CPU base frequency", "cpu", "MHz", source, Some("Nominal frequency, not the current clock.")), mhz)),
            None => {
                cat.missing(
                    "CPU base frequency",
                    "cpu",
                    show(&base_files[0].0),
                    "Neither cpufreq's base_frequency (intel_pstate, amd-pstate) nor ACPI CPPC's nominal_freq reports it on this PC, so the performance relative to base is not shown either.",
                );
                None
            }
        };
        let perf = (freq.is_some() && base.is_some())
            .then(|| cat.add("cpu.perf", "CPU performance vs base", "cpu", "%", "cpu.freq over cpu.base_freq".into(), Some("Average clock relative to the base frequency; above 100% means turbo.")));

        let cpu = util.map(|util| {
            let mut position = vec![None; cpus.iter().max().map_or(0, |&m| m as usize + 1)];
            let mut cores = Vec::with_capacity(cpus.len());
            for (i, &c) in cpus.iter().enumerate() {
                position[c as usize] = Some(i);
                cores.push(cat.add(&format!("core.{i}"), &format!("Logical processor {c}"), "core", "%", format!("{} line \"cpu{c}\"", show(&stat_path)), None));
            }
            CpuStat { file: stat_file, util, position, cores, all: None, prev: vec![None; cpus.len()], busy: vec![None; cpus.len()] }
        });

        /* ---------- Memory ---------- */
        let meminfo = proc_root.join("meminfo");
        let info = read(&meminfo).map(|t| parse_meminfo(&t)).unwrap_or_default();
        let mem = if info.total.is_some() && info.available.is_some() {
            let available = cat.add(
                "mem.available",
                "Memory available",
                "memory",
                "GB",
                format!("{} MemAvailable", show(&meminfo)),
                Some("The kernel's estimate of the memory new programs can use without swapping, counting reclaimable cache."),
            );
            let used_pct = cat.add("mem.used_pct", "Memory in use", "memory", "%", format!("{}: 100 × (1 − MemAvailable / MemTotal)", show(&meminfo)), None);
            let committed = cat.add("mem.committed", "Memory committed", "memory", "GB", format!("{} Committed_AS", show(&meminfo)), Some("Virtual memory promised to programs. Linux overcommits, so it can exceed RAM plus swap."));
            Some(Memory { file: Source::new(meminfo.clone()), available, used_pct, committed, swap: None })
        } else {
            cat.missing("Memory available", "memory", show(&meminfo), "/proc/meminfo cannot be read or has no MemAvailable.");
            None
        };

        let vmstat = proc_root.join("vmstat");
        let faults = if read(&vmstat).and_then(|t| vmstat_major_faults(&t)).is_some() {
            let slot = cat.add(
                "mem.hard_faults",
                "Hard page faults",
                "memory",
                "faults/s",
                format!("{} pgmajfault", show(&vmstat)),
                Some("Major page faults per second, each a read from disk (a mapped model file or swap): the memory-pressure signal. Windows counts pages instead."),
            );
            Some(Counter { slot, file: Source::new(vmstat), parse: vmstat_major_faults, rate: Rate::default(), scale: 1.0, cap: f64::INFINITY })
        } else {
            cat.missing("Hard page faults", "memory", show(&vmstat), "/proc/vmstat has no pgmajfault counter.");
            None
        };

        let mut mem = mem;
        if let Some(m) = &mut mem
            && info.swap_total.unwrap_or(0) > 0
        {
            m.swap = Some(cat.add(
                "mem.swap_used",
                "Swap in use",
                "memory",
                "GB",
                format!("{}: SwapTotal − SwapFree", show(&meminfo)),
                Some("Memory moved out to swap. It stays up after the pressure has passed, until those pages are needed again."),
            ));
        }

        let psi = proc_root.join("pressure/memory");
        let pressure = if read(&psi).and_then(|t| psi_some_total(&t)).is_some() {
            let slot = cat.add(
                "mem.pressure",
                "Memory pressure (PSI)",
                "memory",
                "%",
                format!("{} \"some\" total (µs)", show(&psi)),
                Some("Share of time at least one task was stalled waiting for memory (pressure stall information)."),
            );
            Some(Counter { slot, file: Source::new(psi), parse: psi_some_total, rate: Rate::default(), scale: 1e-4, cap: 100.0 })
        } else {
            cat.missing(
                "Memory pressure (PSI)",
                "memory",
                show(&psi),
                "This kernel does not report pressure stall information: /proc/pressure/memory is missing (the kernel was built without it, or it is turned off; the boot option psi=1 turns it on).",
            );
            None
        };

        cat.missing(
            "DRAM bandwidth (live)",
            "memory",
            "Uncore performance counters (perf)".into(),
            "Needs the processor's uncore performance counters, which Linux opens only to root (or CAP_PERFMON) unless kernel.perf_event_paranoid is lowered; the benchmarks measure it instead.",
        );

        /* ---------- Power: RAPL through powercap, and the battery ---------- */
        let powercap = sys.join("class/powercap");
        let mut zones: Vec<(String, &str)> = std::fs::read_dir(&powercap)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let zone = e.file_name().to_str()?.to_string();
                let kind = rapl_domain(&zone, &read(powercap.join(&zone).join("name"))?)?;
                Some((zone, kind))
            })
            .collect();
        zones.sort();
        if !zones.iter().any(|z| z.1 == "package") {
            cat.missing("CPU package power", "power", show(&powercap), "This processor or kernel exposes no RAPL energy counters (/sys/class/powercap).");
        }
        let mut rapl = Vec::new();
        for (kind, id, label, note) in RAPL_DOMAINS {
            let dirs: Vec<PathBuf> = zones.iter().filter(|z| z.1 == kind).map(|z| powercap.join(&z.0)).collect();
            if dirs.is_empty() {
                continue;
            }
            let source = dirs.iter().map(|d| show(&d.join("energy_uj"))).collect::<Vec<_>>().join(" + ");
            if !dirs.iter().all(|d| readable(d.join("energy_uj"))) {
                cat.missing(label, "power", source, RAPL_ROOT_ONLY);
                continue;
            }
            let slot = cat.add(id, label, "power", "W", format!("{source} (µJ, wrapping at max_energy_range_uj)"), Some(note));
            let domains = dirs.iter().map(|d| (Source::new(d.join("energy_uj")), read_u64(d.join("max_energy_range_uj")), Rate::default())).collect();
            rapl.push(Rapl { slot, domains });
        }

        let supplies = sys.join("class/power_supply");
        let mut found_battery = false;
        let mut batteries = Vec::new();
        let mut sources = Vec::new();
        let mut supply_dirs: Vec<PathBuf> = std::fs::read_dir(&supplies).into_iter().flatten().flatten().map(|e| e.path()).collect();
        supply_dirs.sort();
        for dir in supply_dirs {
            // Peripherals (a wireless mouse, a game controller) report their batteries with scope "Device".
            if read(dir.join("type")).as_deref() != Some("Battery") || read(dir.join("scope")).as_deref() == Some("Device") {
                continue;
            }
            found_battery = true;
            let status = Source::new(dir.join("status"));
            if dir.join("power_now").exists() {
                sources.push(format!("{} (µW)", show(&dir.join("power_now"))));
                batteries.push(BatteryFiles { status, draw: Draw::Power(Source::new(dir.join("power_now"))) });
            } else if dir.join("current_now").exists() && dir.join("voltage_now").exists() {
                sources.push(format!("{} (µA) × voltage_now (µV)", show(&dir.join("current_now"))));
                batteries.push(BatteryFiles { status, draw: Draw::CurrentVoltage(Source::new(dir.join("current_now")), Source::new(dir.join("voltage_now"))) });
            }
        }
        let battery = if !batteries.is_empty() {
            let slot = cat.add(
                "power.battery",
                "Battery discharge power",
                "power",
                "W",
                format!("{}, while status is Discharging", sources.join(" + ")),
                Some("The whole PC's draw from the battery. Reads nothing on mains power."),
            );
            Some(Battery { slot, list: batteries })
        } else {
            if found_battery {
                cat.missing("Battery discharge power", "power", show(&supplies), "The battery driver reports neither power_now nor current_now and voltage_now.");
            }
            None
        };

        /* ---------- Temperature, throttling and fans ---------- */
        let hwmons: Vec<(PathBuf, String)> = numbered(&sys.join("class/hwmon"), "hwmon").into_iter().filter_map(|(_, dir)| Some((read(dir.join("name"))?, dir))).map(|(name, dir)| (dir, name)).collect();
        // (package, input file, driver, label)
        let mut packages: Vec<(u32, PathBuf, &str, String)> = Vec::new();
        let mut amd = 0;
        for (dir, driver) in &hwmons {
            let labels: Vec<(u32, String)> = hwmon_inputs(dir, "temp").into_iter().filter_map(|n| Some((n, read(dir.join(format!("temp{n}_label")))?))).collect();
            match driver.as_str() {
                "coretemp" => {
                    for (n, label) in &labels {
                        if let Some(p) = coretemp_package(label) {
                            packages.push((p, dir.join(format!("temp{n}_input")), driver, label.clone()));
                        }
                    }
                }
                "k10temp" | "zenpower" => {
                    if let Some((n, label)) = amd_die_input(&labels) {
                        packages.push((amd, dir.join(format!("temp{n}_input")), driver, label.to_string()));
                        amd += 1;
                    }
                }
                _ => {}
            }
        }
        packages.sort_by_key(|p| p.0);
        let mut gauges = Vec::new();
        if packages.is_empty() {
            cat.missing(
                "CPU package temperature",
                "thermal",
                show(&sys.join("class/hwmon")),
                "No processor temperature driver is loaded (coretemp for Intel, k10temp or zenpower for AMD), so there is no package sensor; virtual machines have none.",
            );
        }
        for (p, input, driver, label) in &packages {
            let (id, name) = if *p == 0 { ("thermal.cpu_package.temp".to_string(), "CPU package temperature".to_string()) } else { (format!("thermal.cpu_package{p}.temp"), format!("CPU package {p} temperature")) };
            let source = format!("{} ({driver} \"{label}\", m°C)", show(input));
            let Some((file, _, took)) = probe(input.clone()) else {
                cat.missing(&name, "thermal", source, "The sensor could not be read.");
                continue;
            };
            if took > SLOW_SENSOR {
                cat.missing(&name, "thermal", source, &slow(took));
                continue;
            }
            let note = match label.as_str() {
                "Tctl" => "The processor's own sensor (Tctl, the control temperature: on some Ryzen models it reads a fixed offset above the die temperature).",
                "Tdie" => "The processor's own sensor (Tdie, the die temperature).",
                _ => "The processor's own digital sensor.",
            };
            let slot = cat.add(&id, &name, "thermal", "°C", source, Some(note));
            gauges.push(Gauge { slot, file, scale: 1e-3 });
        }

        for (n, dir) in numbered(&sys.join("class/thermal"), "thermal_zone") {
            let Some(kind) = read(dir.join("type")) else { continue };
            let temp = dir.join("temp");
            let probed = probe(temp.clone());
            if !keep_zone(&kind, probed.as_ref().map(|p| p.1), !packages.is_empty()) {
                continue;
            }
            let Some((file, _, took)) = probed else { continue };
            let label = format!("Thermal zone {n} ({kind})");
            let source = format!("{} (m°C)", show(&temp));
            if took > SLOW_SENSOR {
                cat.missing(&label, "thermal", source, &slow(took));
                continue;
            }
            let slot = cat.add(
                &format!("thermal.zone{n}.temp"),
                &label,
                "thermal",
                "°C",
                source,
                Some("A firmware-defined sensor; what it measures depends on the PC maker (acpitz zones are not the CPU die)."),
            );
            gauges.push(Gauge { slot, file, scale: 1e-3 });
        }

        let throttle_dir = cpu_dir.join(format!("cpu{first}/thermal_throttle"));
        let throttle = match ["package_throttle_total_time_ms", "core_throttle_total_time_ms"].into_iter().map(|f| throttle_dir.join(f)).find(|p| read_u64(p).is_some()) {
            Some(path) => {
                let slot = cat.add(
                    "thermal.cpu.throttle",
                    "CPU thermal throttling",
                    "thermal",
                    "%",
                    format!("{} (ms)", show(&path)),
                    Some("Share of time the processor was throttled for heat (PROCHOT), from the kernel's thermal_throttle counters (Intel). The kernel adds an episode's time when it ends, so a long episode shows late and in one piece, capped at 100%."),
                );
                Some(Counter { slot, file: Source::new(path), parse: plain_number, rate: Rate::default(), scale: 0.1, cap: 100.0 })
            }
            None => {
                cat.missing(
                    "CPU thermal throttling",
                    "thermal",
                    show(&throttle_dir),
                    "The kernel keeps no thermal throttling counters for this processor (the thermal_throttle folder is missing; only Intel processors have them).",
                );
                None
            }
        };

        let mut fans = 0;
        for (dir, driver) in &hwmons {
            for n in hwmon_inputs(dir, "fan") {
                let input = dir.join(format!("fan{n}_input"));
                let Some((file, _, took)) = probe(input.clone()) else { continue };
                fans += 1;
                let label = format!("Fan {fans} ({driver})");
                if took > SLOW_SENSOR {
                    cat.missing(&label, "thermal", show(&input), &slow(took));
                    continue;
                }
                let slot = cat.add(&format!("thermal.fan{fans}.rpm"), &label, "thermal", "RPM", show(&input), Some("0 can mean the fan is stopped."));
                gauges.push(Gauge { slot, file, scale: 1.0 });
            }
        }

        /* ---------- Disk and network ---------- */
        let disk = Traffic::new(
            &mut cat,
            proc_root.join("diskstats"),
            sys.join("block"),
            diskstats_line,
            512.0,
            [("disk.read", "Disk read", "sectors read (field 6)"), ("disk.write", "Disk write", "sectors written (field 10)")],
            "disk",
            "Whole physical disks only: partitions, loop, RAM, zram, device-mapper and RAID devices are left out, since their traffic is counted on the disks beneath.",
        );
        let net = Traffic::new(
            &mut cat,
            proc_root.join("net/dev"),
            sys.join("class/net"),
            net_dev_line,
            1.0,
            [("net.rx", "Network received", "bytes received"), ("net.tx", "Network sent", "bytes sent")],
            "network",
            "Physical interfaces only: loopback, bridges, veth and VPN tunnels are left out, since their traffic never leaves the PC or is counted on a physical interface.",
        );

        SysProvider { metrics: cat.metrics, unavailable: cat.unavailable, cpu, freq, base, perf, mem, faults, pressure, rapl, battery, gauges, throttle, disk, net }
    }
}

impl Provider for SysProvider {
    fn name(&self) -> &'static str {
        "Linux kernel counters"
    }
    fn metrics(&self) -> &[MetricInfo] {
        &self.metrics
    }
    fn unavailable(&self) -> &[UnavailableMetric] {
        &self.unavailable
    }
    fn sample(&mut self, out: &mut Vec<Option<f64>>) {
        let start = out.len();
        out.resize(start + self.metrics.len(), None);
        let v = &mut out[start..];
        if let Some(cpu) = &mut self.cpu {
            cpu.sample(v);
        }
        let busy = self.cpu.as_ref().map_or(&[][..], |c| c.busy.as_slice());
        let ghz = self.freq.as_mut().and_then(|f| f.sample(v, busy));
        if let Some((slot, mhz)) = self.base {
            v[slot] = Some(mhz);
            if let (Some(perf), Some(ghz)) = (self.perf, ghz) {
                v[perf] = Some(ghz * 1e5 / mhz);
            }
        }
        if let Some(mem) = &mut self.mem {
            mem.sample(v);
        }
        for c in [&mut self.faults, &mut self.pressure, &mut self.throttle].into_iter().flatten() {
            c.sample(v);
        }
        for r in &mut self.rapl {
            r.sample(v);
        }
        if let Some(b) = &mut self.battery {
            b.sample(v);
        }
        for g in &mut self.gauges {
            g.sample(v);
        }
        for t in [&mut self.disk, &mut self.net].into_iter().flatten() {
            t.sample(v);
        }
    }
}

/* ------------------------------------------------------------------ catalogue */

#[derive(Default)]
struct Catalogue {
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
}

impl Catalogue {
    /// Adds a metric and returns its position in every sample.
    fn add(&mut self, id: &str, label: &str, group: &str, unit: &str, source: String, note: Option<&str>) -> usize {
        self.metrics.push(MetricInfo { id: id.into(), label: label.into(), group: group.into(), unit: unit.into(), source, note: note.map(Into::into) });
        self.metrics.len() - 1
    }

    fn missing(&mut self, label: &str, group: &str, source: String, reason: &str) {
        self.unavailable.push(UnavailableMetric { label: label.into(), group: group.into(), source, reason: reason.into() });
    }
}

fn show(path: &Path) -> String {
    path.display().to_string()
}

fn slow(took: Duration) -> String {
    format!(
        "Each reading took {:.1} ms on this PC (the firmware runs code to answer it), too slow to sample live without delaying every other metric.",
        took.as_secs_f64() * 1e3
    )
}

/* ------------------------------------------------------------------ files and counters */

/// A procfs or sysfs file kept open and read again from offset 0 at each sample.
struct Source {
    path: PathBuf,
    file: Option<File>,
    buf: Vec<u8>,
}

impl Source {
    fn new(path: PathBuf) -> Source {
        Source { path, file: None, buf: Vec::new() }
    }

    /// The file's contents now; `None` when it cannot be read (it is opened again next time).
    fn read(&mut self) -> Option<&str> {
        if self.file.is_none() {
            self.file = File::open(&self.path).ok();
        }
        let file = self.file.as_ref()?;
        let mut n = 0;
        loop {
            if n == self.buf.len() {
                // No file this module reads comes near this size.
                if n >= 1 << 24 {
                    self.file = None;
                    return None;
                }
                self.buf.resize((n * 2).max(4096), 0);
            }
            match file.read_at(&mut self.buf[n..], n as u64) {
                Ok(0) => break,
                Ok(k) => n += k,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => {
                    self.file = None;
                    return None;
                }
            }
        }
        std::str::from_utf8(&self.buf[..n]).ok()
    }

    /// The file as one number, as sysfs attributes hold it.
    fn number<T: FromStr>(&mut self) -> Option<T> {
        self.read()?.trim().parse().ok()
    }
}

/// Opens a sensor file and reads it up to three times: the file, its value and the fastest read.
/// `None` when it cannot be read as a number. A read over 50 ms ends the probe at once.
fn probe(path: PathBuf) -> Option<(Source, i64, Duration)> {
    let mut file = Source::new(path);
    let (mut value, mut best) = (0, Duration::MAX);
    for _ in 0..3 {
        let t = Instant::now();
        value = file.number::<i64>()?;
        let took = t.elapsed();
        best = best.min(took);
        if took > Duration::from_millis(50) {
            break;
        }
    }
    Some((file, value, best))
}

/// The previous reading of a cumulative counter, for its rate of change.
#[derive(Default)]
struct Rate(Option<(u64, Instant)>);

impl Rate {
    /// The counter's increase per second since the previous reading. `None` on the first reading, when
    /// no time has passed, and when the counter went backwards (see `counter_delta`).
    fn per_sec(&mut self, value: u64, at: Instant, wrap: Option<u64>) -> Option<f64> {
        let (v0, t0) = self.0.replace((value, at))?;
        let dt = at.checked_duration_since(t0)?.as_secs_f64();
        let dv = counter_delta(v0, value, wrap)?;
        (dt > 0.0).then(|| dv as f64 / dt)
    }
}

/// How much a counter grew from `prev` to `now`. A counter that wraps at `max` (RAPL's energy_uj, at
/// max_energy_range_uj) starts again from 0. Without a known `max`, a counter that went backwards was
/// reset: `None`.
fn counter_delta(prev: u64, now: u64, max: Option<u64>) -> Option<u64> {
    if now >= prev {
        return Some(now - prev);
    }
    let max = max.filter(|&m| m >= prev)?;
    (max - prev).checked_add(now)
}

/// A cumulative counter in one file, shown as a rate: `parse` finds the counter in the file's text, and
/// the rate per second is multiplied by `scale` and capped at `cap`.
struct Counter {
    slot: usize,
    file: Source,
    parse: fn(&str) -> Option<u64>,
    rate: Rate,
    scale: f64,
    cap: f64,
}

impl Counter {
    fn sample(&mut self, v: &mut [Option<f64>]) {
        let value = self.file.read().and_then(self.parse);
        let at = Instant::now();
        v[self.slot] = value.and_then(|x| self.rate.per_sec(x, at, None)).map(|r| (r * self.scale).min(self.cap));
    }
}

/// A sensor holding one number, shown multiplied by `scale` (millidegrees to degrees, for example).
struct Gauge {
    slot: usize,
    file: Source,
    scale: f64,
}

impl Gauge {
    fn sample(&mut self, v: &mut [Option<f64>]) {
        v[self.slot] = self.file.number::<i64>().map(|x| x as f64 * self.scale);
    }
}

fn plain_number(text: &str) -> Option<u64> {
    text.trim().parse().ok()
}

/* ------------------------------------------------------------------ CPU */

/// Busy and total time of one /proc/stat "cpu" line, in clock ticks (USER_HZ).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct CpuTimes {
    busy: u64,
    total: u64,
}

/// One "cpu" line of /proc/stat: `None` as the CPU for the aggregate line, `Some(n)` for "cpu<n>". The
/// fields are user nice system idle iowait irq softirq steal guest guest_nice; guest time is already
/// inside user and nice, so it is not added again. Older kernels write fewer fields (missing ones count
/// as 0).
fn parse_cpu_line(line: &str) -> Option<(Option<u32>, CpuTimes)> {
    let mut fields = line.split_ascii_whitespace();
    let name = fields.next()?.strip_prefix("cpu")?;
    let cpu = if name.is_empty() { None } else { Some(name.parse().ok()?) };
    let mut t = [0u64; 8];
    let mut n = 0;
    for (slot, field) in t.iter_mut().zip(fields) {
        *slot = field.parse().ok()?;
        n += 1;
    }
    if n < 4 {
        return None;
    }
    let [user, nice, system, idle, iowait, irq, softirq, steal] = t;
    let busy = [user, nice, system, irq, softirq, steal].iter().fold(0u64, |a, &x| a.saturating_add(x));
    Some((cpu, CpuTimes { busy, total: busy.saturating_add(idle).saturating_add(iowait) }))
}

/// The busy share between two readings of the same line, in percent. `None` when no time passed or a
/// counter went backwards.
fn busy_pct(prev: CpuTimes, now: CpuTimes) -> Option<f64> {
    let total = now.total.checked_sub(prev.total)?;
    let busy = now.busy.checked_sub(prev.busy)?;
    (total > 0).then(|| (busy as f64 / total as f64 * 100.0).min(100.0))
}

/// CPU time from /proc/stat: the busy share of all CPUs and of each one.
struct CpuStat {
    file: Source,
    util: usize,
    /// Position in the CPU list, by Linux CPU number.
    position: Vec<Option<usize>>,
    /// The slot of each CPU's metric, by position.
    cores: Vec<usize>,
    all: Option<CpuTimes>,
    prev: Vec<Option<CpuTimes>>,
    /// Each CPU's busy ticks over the last interval, by position: the weights of the frequency.
    busy: Vec<Option<u64>>,
}

impl CpuStat {
    fn sample(&mut self, v: &mut [Option<f64>]) {
        self.busy.fill(None);
        let Some(text) = self.file.read() else { return };
        // The "cpu" lines come first; the rest (interrupt counts, mostly) is not needed.
        for line in text.lines().take_while(|l| l.starts_with("cpu")) {
            let Some((cpu, now)) = parse_cpu_line(line) else { continue };
            match cpu {
                None => {
                    if let Some(prev) = self.all.replace(now) {
                        v[self.util] = busy_pct(prev, now);
                    }
                }
                Some(n) => {
                    // A CPU that is offline has no line, and its metric reads as missing.
                    let Some(&Some(i)) = self.position.get(n as usize) else { continue };
                    if let Some(prev) = self.prev[i].replace(now) {
                        v[self.cores[i]] = busy_pct(prev, now);
                        self.busy[i] = now.busy.checked_sub(prev.busy);
                    }
                }
            }
        }
    }
}

/// The effective frequency from each CPU's cpufreq reading (kHz).
struct CpuFreq {
    slot: usize,
    /// By position in the CPU list.
    files: Vec<Source>,
    readings: Vec<(f64, Option<u64>)>,
}

impl CpuFreq {
    /// Writes the frequency (GHz) and returns it; `busy` holds each CPU's busy ticks, by position.
    fn sample(&mut self, v: &mut [Option<f64>], busy: &[Option<u64>]) -> Option<f64> {
        self.readings.clear();
        for (i, f) in self.files.iter_mut().enumerate() {
            if let Some(khz) = f.number::<u64>() {
                self.readings.push((khz as f64 / 1e6, busy.get(i).copied().flatten()));
            }
        }
        let ghz = weighted_freq(&self.readings);
        v[self.slot] = ghz;
        ghz
    }
}

/// The mean of per-CPU frequencies with each CPU's busy ticks in the interval as its weight, so an idle
/// CPU's reading (the kernel's fallback value, often the lowest frequency) does not pull the figure
/// down. The plain mean when no CPU was busy or the busy times are not known yet.
fn weighted_freq(readings: &[(f64, Option<u64>)]) -> Option<f64> {
    if readings.is_empty() {
        return None;
    }
    let (sum, weight) = readings.iter().filter_map(|&(f, b)| b.map(|b| (f * b as f64, b as f64))).fold((0.0, 0.0), |a, x| (a.0 + x.0, a.1 + x.1));
    Some(if weight > 0.0 { sum / weight } else { readings.iter().map(|r| r.0).sum::<f64>() / readings.len() as f64 })
}

/* ------------------------------------------------------------------ memory */

/// The /proc/meminfo fields read, in kB (KiB).
#[derive(Debug, Default, PartialEq)]
struct MemInfo {
    total: Option<u64>,
    available: Option<u64>,
    committed: Option<u64>,
    swap_total: Option<u64>,
    swap_free: Option<u64>,
}

/// "MemTotal:        7426476 kB" lines.
fn parse_meminfo(text: &str) -> MemInfo {
    let mut m = MemInfo::default();
    for line in text.lines() {
        let Some((key, rest)) = line.split_once(':') else { continue };
        let field = match key {
            "MemTotal" => &mut m.total,
            "MemAvailable" => &mut m.available,
            "Committed_AS" => &mut m.committed,
            "SwapTotal" => &mut m.swap_total,
            "SwapFree" => &mut m.swap_free,
            _ => continue,
        };
        *field = rest.split_ascii_whitespace().next().and_then(|v| v.parse().ok());
    }
    m
}

fn kib_to_gb(kib: u64) -> f64 {
    kib as f64 * 1024.0 / 1e9
}

/// The pgmajfault counter of /proc/vmstat ("pgmajfault 43216").
fn vmstat_major_faults(text: &str) -> Option<u64> {
    text.lines().find_map(|l| l.strip_prefix("pgmajfault ")?.trim().parse().ok())
}

/// The total stall time (µs) of the "some" line of a /proc/pressure file:
/// "some avg10=0.00 avg60=0.00 avg300=0.00 total=730743".
fn psi_some_total(text: &str) -> Option<u64> {
    let line = text.lines().find(|l| l.starts_with("some "))?;
    line.split_ascii_whitespace().find_map(|f| f.strip_prefix("total="))?.parse().ok()
}

struct Memory {
    file: Source,
    available: usize,
    used_pct: usize,
    committed: usize,
    swap: Option<usize>,
}

impl Memory {
    fn sample(&mut self, v: &mut [Option<f64>]) {
        let Some(text) = self.file.read() else { return };
        let m = parse_meminfo(text);
        v[self.available] = m.available.map(kib_to_gb);
        v[self.used_pct] = m.total.zip(m.available).filter(|&(t, _)| t > 0).map(|(t, a)| (100.0 * (1.0 - a as f64 / t as f64)).max(0.0));
        v[self.committed] = m.committed.map(kib_to_gb);
        if let Some(slot) = self.swap {
            v[slot] = m.swap_total.zip(m.swap_free).map(|(t, f)| kib_to_gb(t.saturating_sub(f)));
        }
    }
}

/* ------------------------------------------------------------------ power */

/// Which RAPL domain a powercap zone is: a top-level zone ("intel-rapl:<p>") named "package-<p>" (or
/// "package-<p>-die-<d>") or "psys", or a subzone ("intel-rapl:<p>:<d>") named "core", "uncore" or
/// "dram". AMD processors use the same interface. The MMIO copy ("intel-rapl-mmio:<p>") repeats the
/// package domain and is not read.
fn rapl_domain(zone: &str, name: &str) -> Option<&'static str> {
    let parts: Vec<&str> = zone.strip_prefix("intel-rapl:")?.split(':').collect();
    if parts.len() > 2 || !parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    match (parts.len(), name) {
        (1, n) if n.starts_with("package-") => Some("package"),
        (1, "psys") => Some("psys"),
        (_, "core") => Some("core"),
        (_, "uncore") => Some("uncore"),
        (_, "dram") => Some("dram"),
        _ => None,
    }
}

/// One RAPL power metric: the sum of its domains (one per processor package).
struct Rapl {
    slot: usize,
    /// energy_uj, max_energy_range_uj and the previous reading.
    domains: Vec<(Source, Option<u64>, Rate)>,
}

impl Rapl {
    fn sample(&mut self, v: &mut [Option<f64>]) {
        let mut sum = Some(0.0);
        for (file, max, rate) in &mut self.domains {
            let energy = file.number::<u64>();
            let at = Instant::now();
            let watts = energy.and_then(|e| rate.per_sec(e, at, *max)).map(|uw| uw * 1e-6).filter(|&w| w <= MAX_RAPL_WATTS);
            sum = sum.zip(watts).map(|(a, b)| a + b);
        }
        v[self.slot] = sum;
    }
}

enum Draw {
    /// power_now (µW).
    Power(Source),
    /// current_now (µA) and voltage_now (µV).
    CurrentVoltage(Source, Source),
}

struct BatteryFiles {
    status: Source,
    draw: Draw,
}

impl BatteryFiles {
    /// The battery's discharge power (W), or `None` while it is not discharging.
    fn watts(&mut self) -> Option<f64> {
        if self.status.read()?.trim() != "Discharging" {
            return None;
        }
        // Some drivers report a discharging battery's current or power as negative.
        match &mut self.draw {
            Draw::Power(p) => Some(p.number::<i64>()?.unsigned_abs() as f64 / 1e6),
            Draw::CurrentVoltage(c, u) => {
                let (c, u) = (c.number::<i64>()?.unsigned_abs() as f64, u.number::<i64>()?.unsigned_abs() as f64);
                Some(c * u / 1e12)
            }
        }
    }
}

struct Battery {
    slot: usize,
    list: Vec<BatteryFiles>,
}

impl Battery {
    fn sample(&mut self, v: &mut [Option<f64>]) {
        let mut total = None;
        for b in &mut self.list {
            if let Some(w) = b.watts() {
                *total.get_or_insert(0.0) += w;
            }
        }
        v[self.slot] = total;
    }
}

/* ------------------------------------------------------------------ temperature */

/// Numbered entries of a sysfs folder ("thermal_zone3", "hwmon5"), in number order.
fn numbered(dir: &Path, prefix: &str) -> Vec<(u32, PathBuf)> {
    let mut list: Vec<(u32, PathBuf)> = std::fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|e| Some((e.file_name().to_str()?.strip_prefix(prefix)?.parse().ok()?, e.path()))).collect();
    list.sort();
    list
}

/// The numbers N of a hwmon device's "<prefix><N>_input" files, in order ("temp" finds temp1_input...).
fn hwmon_inputs(dir: &Path, prefix: &str) -> Vec<u32> {
    let mut list: Vec<u32> = std::fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|e| e.file_name().to_str()?.strip_prefix(prefix)?.strip_suffix("_input")?.parse().ok()).collect();
    list.sort_unstable();
    list
}

/// coretemp labels each package's sensor "Package id <p>" (and each core's "Core <c>").
fn coretemp_package(label: &str) -> Option<u32> {
    label.trim().strip_prefix("Package id ")?.trim().parse().ok()
}

/// k10temp and zenpower label the die temperature "Tdie" where it differs from the control temperature
/// "Tctl", which is the die temperature otherwise. Gives the input number and its label.
fn amd_die_input(labels: &[(u32, String)]) -> Option<(u32, &str)> {
    let find = |name: &str| labels.iter().find(|(_, l)| l.trim() == name);
    find("Tdie").or_else(|| find("Tctl")).map(|(n, l)| (*n, l.trim()))
}

/// Whether a thermal zone is sampled: not a copy of the package sensor (x86_pkg_temp), not a DPTF
/// policy device with a fixed reading (INT3400), not the Wi-Fi card, and reading a plausible
/// temperature (1 to 125 °C, in m°C) at start.
fn keep_zone(kind: &str, millideg: Option<i64>, have_package: bool) -> bool {
    if kind == "INT3400 Thermal" || kind.starts_with("iwlwifi") || (have_package && kind == "x86_pkg_temp") {
        return false;
    }
    millideg.is_some_and(|m| (1000..=125_000).contains(&m))
}

/* ------------------------------------------------------------------ disk and network */

/// One /proc/diskstats line: the device and its sectors read and written (fields 6 and 10, in units of
/// 512 bytes whatever the disk's own sector size).
fn diskstats_line(line: &str) -> Option<(&str, [u64; 2])> {
    let mut f = line.split_ascii_whitespace();
    let name = f.nth(2)?;
    let read = f.nth(2)?.parse().ok()?;
    let written = f.nth(3)?.parse().ok()?;
    Some((name, [read, written]))
}

/// One /proc/net/dev line: the interface and its bytes received and sent (the first and ninth numbers
/// after the colon). The two header lines have no colon.
fn net_dev_line(line: &str) -> Option<(&str, [u64; 2])> {
    let (name, rest) = line.split_once(':')?;
    let mut f = rest.split_ascii_whitespace();
    let rx = f.next()?.parse().ok()?;
    let tx = f.nth(7)?.parse().ok()?;
    Some((name.trim(), [rx, tx]))
}

/// The entries of a sysfs folder that sit on hardware (they have a "device" link): whole disks in
/// /sys/block, network adapters in /sys/class/net.
fn physical(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).into_iter().flatten().flatten().filter(|e| e.path().join("device").exists()).filter_map(|e| e.file_name().to_str().map(str::to_string)).collect();
    names.sort();
    names
}

/// Bytes moved by the physical devices of a kernel table with one line per device (/proc/diskstats,
/// /proc/net/dev): read and written, or received and sent.
/// Parses one line of such a table: the device's name and its two cumulative counters.
type ParseLine = fn(&str) -> Option<(&str, [u64; 2])>;

struct Traffic {
    file: Source,
    parse_line: ParseLine,
    /// Bytes per unit of the table's counters: 512 for disk sectors, 1 for network bytes.
    unit: f64,
    slots: [usize; 2],
    /// The folder whose entries with a "device" link are the physical devices.
    dir: PathBuf,
    devices: Vec<String>,
    listed: Instant,
    /// Each counted device's counters and the sample that read them.
    prev: Vec<(String, [u64; 2], u64)>,
    count: u64,
    last: Option<Instant>,
}

impl Traffic {
    #[allow(clippy::too_many_arguments)]
    fn new(
        cat: &mut Catalogue,
        table: PathBuf,
        dir: PathBuf,
        parse_line: ParseLine,
        unit: f64,
        metrics: [(&str, &str, &str); 2],
        group: &str,
        note: &str,
    ) -> Option<Traffic> {
        let mut file = Source::new(table.clone());
        if file.read().is_none() {
            cat.missing(&format!("{} and {}", metrics[0].1, metrics[1].1.to_lowercase()), group, show(&table), "The kernel's table cannot be read.");
            return None;
        }
        let devices = physical(&dir);
        let now = if devices.is_empty() { "none at start".to_string() } else { format!("at start: {}", devices.join(", ")) };
        let slots = metrics.map(|(id, label, what)| {
            let bytes = if unit == 1.0 { String::new() } else { format!(" × {unit} bytes") };
            cat.add(id, label, group, "MB/s", format!("{} {what}{bytes}, summed over the entries of {} with a device link ({now})", show(&table), show(&dir)), Some(note))
        });
        Some(Traffic { file, parse_line, unit, slots, dir, devices, listed: Instant::now(), prev: Vec::new(), count: 0, last: None })
    }

    fn sample(&mut self, v: &mut [Option<f64>]) {
        if self.listed.elapsed() >= RESCAN {
            self.devices = physical(&self.dir);
            self.listed = Instant::now();
        }
        let Some(text) = self.file.read() else { return };
        let at = Instant::now();
        self.count += 1;
        let mut moved = [0u64; 2];
        for (name, counters) in text.lines().filter_map(self.parse_line) {
            if !self.devices.iter().any(|d| d == name) {
                continue;
            }
            match self.prev.iter_mut().find(|p| p.0 == name) {
                Some(p) => {
                    // A counter that went backwards (the device was replaced) adds nothing this time.
                    for ((m, now), before) in moved.iter_mut().zip(counters).zip(p.1) {
                        *m = m.saturating_add(now.saturating_sub(before));
                    }
                    p.1 = counters;
                    p.2 = self.count;
                }
                None => self.prev.push((name.to_string(), counters, self.count)),
            }
        }
        let count = self.count;
        self.prev.retain(|p| p.2 == count);
        if let Some(t0) = self.last.replace(at) {
            let dt = at.duration_since(t0).as_secs_f64();
            if dt > 0.0 {
                for (&slot, m) in self.slots.iter().zip(moved) {
                    v[slot] = Some(m as f64 * self.unit / dt / 1e6);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_stat() {
        let text = "cpu  37782 125193 35772 21714498 14779 0 571 0 900 0\ncpu0 4843 15314 4239 2713488 2064 0 21 0 0 0\ncpu12 1 2 3 4\nintr 12345 0 0\n";
        let mut lines = text.lines();
        let (cpu, all) = parse_cpu_line(lines.next().unwrap()).unwrap();
        assert_eq!(cpu, None);
        // Guest time (900) is inside user already and is not added again.
        assert_eq!(all, CpuTimes { busy: 37782 + 125193 + 35772 + 571, total: 37782 + 125193 + 35772 + 571 + 21714498 + 14779 });
        assert_eq!(parse_cpu_line(lines.next().unwrap()).unwrap().0, Some(0));
        assert_eq!(parse_cpu_line(lines.next().unwrap()), Some((Some(12), CpuTimes { busy: 6, total: 10 })), "an old kernel's four fields");
        assert_eq!(parse_cpu_line(lines.next().unwrap()), None);
        assert_eq!(parse_cpu_line("cpu0 1 2"), None);
        assert_eq!(parse_cpu_line("cpux 1 2 3 4"), None);
        assert_eq!(parse_cpu_line("cpu0 1 2 x 4"), None);
        assert_eq!(parse_cpu_line(&format!("cpu {} {} 0 0", u64::MAX, u64::MAX)).unwrap().1.busy, u64::MAX, "no overflow on junk");

        let a = CpuTimes { busy: 100, total: 1000 };
        assert_eq!(busy_pct(a, CpuTimes { busy: 150, total: 1200 }), Some(25.0));
        assert_eq!(busy_pct(a, a), None, "no time passed");
        assert_eq!(busy_pct(a, CpuTimes { busy: 90, total: 1200 }), None, "a counter went backwards");
    }

    #[test]
    fn parses_memory_files() {
        let meminfo = "MemTotal:        7426476 kB\nMemFree:          500000 kB\nMemAvailable:    4805732 kB\nSwapTotal:       4194300 kB\nSwapFree:        4185768 kB\nCommitted_AS:    7309224 kB\nHugePages_Total:       0\n";
        assert_eq!(
            parse_meminfo(meminfo),
            MemInfo { total: Some(7426476), available: Some(4805732), committed: Some(7309224), swap_total: Some(4194300), swap_free: Some(4185768) }
        );
        assert_eq!(parse_meminfo("MemTotal: x kB\n"), MemInfo::default());
        assert!((kib_to_gb(1_000_000) - 1.024).abs() < 1e-12);

        assert_eq!(vmstat_major_faults("pgfault 9000\npgmajfault 43216\npgmajfault_s 1\n"), Some(43216));
        assert_eq!(vmstat_major_faults("pgfault 9000\n"), None);

        let psi = "some avg10=0.00 avg60=0.00 avg300=0.00 total=730743\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=645277\n";
        assert_eq!(psi_some_total(psi), Some(730743));
        assert_eq!(psi_some_total("full avg10=0.00 total=5\n"), None);
    }

    #[test]
    fn parses_disk_and_network_tables() {
        let disks = "   8       0 sda 134273 35208 9545596 94971 32473 38405 9496994 314955 0 176975 451390 0 0 0 0 3443 41463\n   8       1 sda1 10 0 80 0 0 0 0 0 0 0 0\n 259 0 nvme0n1 1 2 3\n";
        let rows: Vec<_> = disks.lines().filter_map(diskstats_line).collect();
        assert_eq!(rows, vec![("sda", [9545596, 9496994]), ("sda1", [80, 0])], "a short line is skipped");

        let net = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: 46543655    9624    0    0    0     0          0         0 46543655    9624    0    0    0     0       0          0\nenx1af243dcbed8: 25827310   39155    1    0    0     1          0         0  8208392   31521    0    0    0     0       0          0\n";
        let rows: Vec<_> = net.lines().filter_map(net_dev_line).collect();
        assert_eq!(rows, vec![("lo", [46543655, 46543655]), ("enx1af243dcbed8", [25827310, 8208392])]);
    }

    #[test]
    fn reads_sensor_labels_and_zones() {
        assert_eq!(coretemp_package("Package id 0"), Some(0));
        assert_eq!(coretemp_package("Package id 1\n"), Some(1));
        assert_eq!(coretemp_package("Core 0"), None);
        let ryzen = vec![(1, "Tctl".to_string()), (2, "Tdie".to_string()), (3, "Tccd1".to_string())];
        assert_eq!(amd_die_input(&ryzen), Some((2, "Tdie")));
        assert_eq!(amd_die_input(&ryzen[..1]), Some((1, "Tctl")));
        assert_eq!(amd_die_input(&ryzen[2..]), None);

        assert!(keep_zone("acpitz", Some(61000), true));
        assert!(!keep_zone("acpitz", Some(50), true), "a bogus sensor (SEN1 reads 0.05 °C)");
        assert!(!keep_zone("acpitz", None, true), "unreadable");
        assert!(!keep_zone("INT3400 Thermal", Some(20000), true));
        assert!(!keep_zone("iwlwifi_1", Some(39000), true));
        assert!(!keep_zone("x86_pkg_temp", Some(59000), true), "a copy of the package sensor");
        assert!(keep_zone("x86_pkg_temp", Some(59000), false), "the only processor sensor there is");

        assert_eq!(rapl_domain("intel-rapl:0", "package-0"), Some("package"));
        assert_eq!(rapl_domain("intel-rapl:1", "package-0-die-1"), Some("package"));
        assert_eq!(rapl_domain("intel-rapl:0:0", "core"), Some("core"));
        assert_eq!(rapl_domain("intel-rapl:0:1", "uncore"), Some("uncore"));
        assert_eq!(rapl_domain("intel-rapl:0:2", "dram"), Some("dram"));
        assert_eq!(rapl_domain("intel-rapl:1", "psys"), Some("psys"));
        assert_eq!(rapl_domain("intel-rapl-mmio:0", "package-0"), None, "the MMIO copy");
        assert_eq!(rapl_domain("intel-rapl", "package-0"), None);
        assert_eq!(rapl_domain("intel-rapl:0:0", "package-0"), None, "a package is a top-level zone");
        assert_eq!(rapl_domain("intel-rapl:0:0:1", "core"), None);
    }

    #[test]
    fn rates_and_wraps() {
        assert_eq!(counter_delta(10, 25, None), Some(15));
        assert_eq!(counter_delta(25, 10, None), None, "reset");
        // RAPL's energy_uj wraps at max_energy_range_uj.
        let max = 262_143_328_850;
        assert_eq!(counter_delta(max - 1_000_000, 500_000, Some(max)), Some(1_500_000));
        assert_eq!(counter_delta(max + 5, 500_000, Some(max)), None, "a reading above the range is no wrap");

        let t0 = Instant::now();
        let mut r = Rate::default();
        assert_eq!(r.per_sec(1000, t0, None), None, "first reading");
        assert_eq!(r.per_sec(1500, t0 + Duration::from_millis(500), None), Some(1000.0));
        assert_eq!(r.per_sec(1500, t0 + Duration::from_millis(500), None), None, "no time passed");
        assert_eq!(r.per_sec(100, t0 + Duration::from_millis(1000), None), None, "went backwards");
        assert_eq!(r.per_sec(600, t0 + Duration::from_millis(1500), None), Some(1000.0), "counts again from the reset");
        let mut e = Rate::default();
        e.per_sec(max - 2_000_000, t0, Some(max));
        assert_eq!(e.per_sec(3_000_000, t0 + Duration::from_secs(1), Some(max)), Some(5_000_000.0), "5 W across the wrap");

        assert_eq!(weighted_freq(&[]), None);
        assert_eq!(weighted_freq(&[(4.0, None), (1.0, None)]), Some(2.5), "no weights yet: the plain mean");
        assert_eq!(weighted_freq(&[(4.0, Some(0)), (1.0, Some(0))]), Some(2.5), "all idle: the plain mean");
        assert_eq!(weighted_freq(&[(4.0, Some(100)), (1.0, Some(50)), (0.4, Some(0))]), Some(3.0), "an idle CPU's fallback value carries no weight");
    }

    fn put(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    /// A laptop like the development PC, as files: two CPUs, RAPL, a battery, coretemp, thermal zones, a
    /// fan, a disk and an Ethernet adapter, plus devices that must be left out.
    fn fake_pc(root: &Path) {
        let files = [
            ("proc/stat", "cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 60 0 20 400 20 0 0 0 0 0\ncpu1 40 0 30 400 30 0 0 0 0 0\nintr 12345 0 0\nctxt 999\n"),
            ("proc/meminfo", "MemTotal:       8000000 kB\nMemFree:          1000 kB\nMemAvailable:   2000000 kB\nSwapTotal:      1000000 kB\nSwapFree:        250000 kB\nCommitted_AS:   9000000 kB\n"),
            ("proc/vmstat", "pgfault 100\npgmajfault 10\n"),
            ("proc/pressure/memory", "some avg10=0.00 avg60=0.00 avg300=0.00 total=1000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=500\n"),
            ("proc/diskstats", "   8       0 sda 100 0 1000 0 50 0 2000 0 0 0 0 0 0 0 0 0 0\n   8       1 sda1 100 0 1000 0 50 0 2000 0 0 0 0 0 0 0 0 0 0\n   7       0 loop0 10 0 80 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n"),
            ("proc/net/dev", "Inter-| Receive | Transmit\n face |bytes packets|bytes packets\n    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0\n  eth0: 5000 50 0 0 0 0 0 0 7000 70 0 0 0 0 0 0\n"),
            ("sys/devices/system/cpu/online", "0-1\n"),
            ("sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_avg_freq", "4000000\n"),
            ("sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq", "3900000\n"),
            ("sys/devices/system/cpu/cpu0/cpufreq/base_frequency", "2000000\n"),
            ("sys/devices/system/cpu/cpu1/cpufreq/cpuinfo_avg_freq", "1000000\n"),
            ("sys/devices/system/cpu/cpu0/thermal_throttle/package_throttle_total_time_ms", "100\n"),
            ("sys/devices/system/cpu/cpu0/thermal_throttle/core_throttle_total_time_ms", "50\n"),
            ("sys/class/powercap/intel-rapl:0/name", "package-0\n"),
            ("sys/class/powercap/intel-rapl:0/energy_uj", "1000000\n"),
            ("sys/class/powercap/intel-rapl:0/max_energy_range_uj", "262143328850\n"),
            ("sys/class/powercap/intel-rapl:0:0/name", "core\n"),
            ("sys/class/powercap/intel-rapl:0:0/energy_uj", "500000\n"),
            ("sys/class/powercap/intel-rapl:0:0/max_energy_range_uj", "262143328850\n"),
            ("sys/class/powercap/intel-rapl:0:1/name", "uncore\n"),
            ("sys/class/powercap/intel-rapl:0:1/energy_uj", "262143000000\n"),
            ("sys/class/powercap/intel-rapl:0:1/max_energy_range_uj", "262143328850\n"),
            ("sys/class/powercap/intel-rapl-mmio:0/name", "package-0\n"),
            ("sys/class/powercap/intel-rapl-mmio:0/energy_uj", "7\n"),
            ("sys/class/power_supply/ADP1/type", "Mains\n"),
            ("sys/class/power_supply/BAT0/type", "Battery\n"),
            ("sys/class/power_supply/BAT0/status", "Discharging\n"),
            ("sys/class/power_supply/BAT0/current_now", "1000000\n"),
            ("sys/class/power_supply/BAT0/voltage_now", "12000000\n"),
            ("sys/class/power_supply/hidpp_battery_0/type", "Battery\n"),
            ("sys/class/power_supply/hidpp_battery_0/scope", "Device\n"),
            ("sys/class/power_supply/hidpp_battery_0/status", "Discharging\n"),
            ("sys/class/power_supply/hidpp_battery_0/power_now", "5000000\n"),
            ("sys/class/hwmon/hwmon0/name", "acpitz\n"),
            ("sys/class/hwmon/hwmon0/temp1_input", "45000\n"),
            ("sys/class/hwmon/hwmon1/name", "coretemp\n"),
            ("sys/class/hwmon/hwmon1/temp1_label", "Package id 0\n"),
            ("sys/class/hwmon/hwmon1/temp1_input", "55000\n"),
            ("sys/class/hwmon/hwmon1/temp2_label", "Core 0\n"),
            ("sys/class/hwmon/hwmon1/temp2_input", "53000\n"),
            ("sys/class/hwmon/hwmon2/name", "thinkpad\n"),
            ("sys/class/hwmon/hwmon2/fan1_input", "2400\n"),
            ("sys/class/thermal/thermal_zone0/type", "acpitz\n"),
            ("sys/class/thermal/thermal_zone0/temp", "45000\n"),
            ("sys/class/thermal/thermal_zone1/type", "INT3400 Thermal\n"),
            ("sys/class/thermal/thermal_zone1/temp", "20000\n"),
            ("sys/class/thermal/thermal_zone2/type", "SEN1\n"),
            ("sys/class/thermal/thermal_zone2/temp", "50\n"),
            ("sys/class/thermal/thermal_zone3/type", "x86_pkg_temp\n"),
            ("sys/class/thermal/thermal_zone3/temp", "56000\n"),
            ("sys/class/thermal/thermal_zone4/type", "iwlwifi_1\n"),
            ("sys/class/thermal/thermal_zone4/temp", "40000\n"),
            ("sys/class/thermal/thermal_zone10/type", "B0D4\n"),
            ("sys/class/thermal/thermal_zone10/temp", "57050\n"),
            ("sys/block/sda/device/vendor", "ATA\n"),
            ("sys/block/loop0/size", "0\n"),
            ("sys/class/net/eth0/device/vendor", "0x8086\n"),
            ("sys/class/net/lo/mtu", "65536\n"),
        ];
        for (rel, text) in files {
            put(root, rel, text);
        }
    }

    #[test]
    fn reads_a_fake_pc() {
        let root = std::env::temp_dir().join(format!("machlume-sys-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        fake_pc(&root);
        let (proc_root, sys) = (root.join("proc"), root.join("sys"));
        let hw = HardwareInfo { cpu: crate::hardware::CpuInfo { logical_ids: vec!["0".into(), "1".into()], ..Default::default() }, ..Default::default() };
        let mut p = SysProvider::at(&hw, &proc_root, &sys);
        let ids: Vec<String> = p.metrics().iter().map(|m| m.id.clone()).collect();
        assert_eq!(
            ids,
            [
                "cpu.util", "cpu.freq", "cpu.base_freq", "cpu.perf", "core.0", "core.1", "mem.available", "mem.used_pct", "mem.committed", "mem.hard_faults", "mem.swap_used", "mem.pressure", "power.package",
                "power.cores", "power.igpu", "power.battery", "thermal.cpu_package.temp", "thermal.zone0.temp", "thermal.zone10.temp", "thermal.cpu.throttle", "thermal.fan1.rpm", "disk.read",
                "disk.write", "net.rx", "net.tx"
            ]
        );
        let labels: Vec<&str> = p.unavailable().iter().map(|u| u.label.as_str()).collect();
        assert_eq!(labels, ["DRAM bandwidth (live)"]);
        let m = |id: &str| p.metrics().iter().find(|m| m.id == id).unwrap().clone();
        let freq_source = format!("cpu*/cpufreq/cpuinfo_avg_freq (kHz), weighted by each CPU's busy time in {}", show(&proc_root.join("stat")));
        assert!(m("cpu.freq").source.ends_with(&freq_source), "{}", m("cpu.freq").source);
        assert_eq!(m("power.package").source, format!("{} (µJ, wrapping at max_energy_range_uj)", show(&sys.join("class/powercap/intel-rapl:0/energy_uj"))));
        assert_eq!(m("thermal.zone10.temp").label, "Thermal zone 10 (B0D4)");
        assert_eq!((m("thermal.cpu_package.temp").unit.as_str(), m("thermal.fan1.rpm").label.as_str()), ("°C", "Fan 1 (thinkpad)"));
        assert!(m("disk.read").source.contains("(at start: sda)"), "{}", m("disk.read").source);
        assert!(m("net.rx").source.contains("(at start: eth0)"), "{}", m("net.rx").source);
        let at = |vals: &[Option<f64>], id: &str| vals[ids.iter().position(|i| i == id).unwrap()];

        let mut first = Vec::new();
        p.sample(&mut first);
        assert_eq!(first.len(), ids.len());
        for (id, want) in [
            ("cpu.freq", 2.5),
            ("cpu.base_freq", 2000.0),
            ("cpu.perf", 125.0),
            ("mem.used_pct", 75.0),
            ("power.battery", 12.0),
            ("thermal.cpu_package.temp", 55.0),
            ("thermal.zone0.temp", 45.0),
            ("thermal.zone10.temp", 57.05),
            ("thermal.fan1.rpm", 2400.0),
        ] {
            let got = at(&first, id).unwrap_or_else(|| panic!("{id} has a value"));
            assert!((got - want).abs() < 1e-9, "{id}: {got} != {want}");
        }
        assert!((at(&first, "mem.available").unwrap() - 2.048).abs() < 1e-9);
        assert!((at(&first, "mem.committed").unwrap() - 9.216).abs() < 1e-9);
        assert!((at(&first, "mem.swap_used").unwrap() - 0.768).abs() < 1e-9);
        for id in ["cpu.util", "core.0", "mem.hard_faults", "mem.pressure", "power.package", "thermal.cpu.throttle", "disk.read", "net.tx"] {
            assert_eq!(at(&first, id), None, "{id}: a rate's first reading");
        }

        let changes = [
            ("proc/stat", "cpu  200 0 100 850 50 0 0 0 0 0\ncpu0 150 0 30 400 20 0 0 0 0 0\ncpu1 50 0 70 450 30 0 0 0 0 0\nintr 12346 0 0\n"),
            ("proc/vmstat", "pgfault 100\npgmajfault 60\n"),
            ("proc/pressure/memory", "some avg10=0.00 avg60=0.00 avg300=0.00 total=21000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=500\n"),
            ("proc/diskstats", "   8       0 sda 100 0 3000 0 50 0 6000 0 0 0 0 0 0 0 0 0 0\n   7       0 loop0 10 0 999999 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n"),
            ("proc/net/dev", "Inter-| Receive | Transmit\n face |bytes packets|bytes packets\n    lo: 9999999 10 0 0 0 0 0 0 9999999 10 0 0 0 0 0 0\n  eth0: 1005000 50 0 0 0 0 0 0 3007000 70 0 0 0 0 0 0\n"),
            ("sys/devices/system/cpu/cpu0/thermal_throttle/package_throttle_total_time_ms", "110\n"),
            ("sys/class/powercap/intel-rapl:0/energy_uj", "3000000\n"),
            ("sys/class/powercap/intel-rapl:0:0/energy_uj", "1500000\n"),
            ("sys/class/powercap/intel-rapl:0:1/energy_uj", "171150\n"),
            ("sys/class/power_supply/BAT0/status", "Charging\n"),
        ];
        for (rel, text) in changes {
            put(&root, rel, text);
        }
        std::thread::sleep(Duration::from_millis(100));
        let mut second = Vec::new();
        p.sample(&mut second);
        assert_eq!(second.len(), ids.len());
        for (id, want) in [("cpu.util", 75.0), ("core.0", 100.0), ("core.1", 50.0), ("cpu.freq", 3.0), ("cpu.perf", 150.0)] {
            let got = at(&second, id).unwrap_or_else(|| panic!("{id} has a value"));
            assert!((got - want).abs() < 1e-9, "{id}: {got} != {want}");
        }
        assert_eq!(at(&second, "power.battery"), None, "not discharging");
        let rate = |id: &str| at(&second, id).unwrap_or_else(|| panic!("{id} has a value"));
        assert!(rate("mem.hard_faults") > 0.0 && rate("mem.hard_faults") <= 500.0);
        assert!(rate("mem.pressure") > 0.0 && rate("mem.pressure") <= 20.0, "20 ms of stall in at least 100 ms");
        assert!(rate("thermal.cpu.throttle") > 0.0 && rate("thermal.cpu.throttle") <= 10.0);
        let package = rate("power.package");
        assert!(package > 0.0 && package <= 20.0, "2 J in at least 100 ms: {package}");
        assert!((rate("power.cores") / package - 0.5).abs() < 0.01);
        assert!((rate("power.igpu") / package - 0.25).abs() < 0.01, "the uncore counter wrapped");
        assert!((rate("disk.write") / rate("disk.read") - 2.0).abs() < 1e-9, "sda only: not its partition, not loop0");
        assert!((rate("net.tx") / rate("net.rx") - 3.0).abs() < 1e-9, "eth0 only: not lo");
        // Two readers, each timed by its own clock reading: equal to well within a percent, not exactly.
        let want = 1_000_000.0 / (2000.0 * 512.0);
        assert!((rate("net.rx") / rate("disk.read") / want - 1.0).abs() < 0.01);

        // RAPL as Linux ships it: energy_uj readable only by root.
        // SAFETY: geteuid has no preconditions.
        if unsafe { libc::geteuid() } != 0 {
            use std::os::unix::fs::PermissionsExt;
            for d in ["intel-rapl:0", "intel-rapl:0:0", "intel-rapl:0:1"] {
                std::fs::set_permissions(sys.join("class/powercap").join(d).join("energy_uj"), std::fs::Permissions::from_mode(0o000)).unwrap();
            }
            let p = SysProvider::at(&hw, &proc_root, &sys);
            assert!(!p.metrics().iter().any(|m| m.group == "power" && m.id != "power.battery"));
            let power: Vec<_> = p.unavailable().iter().filter(|u| u.group == "power").collect();
            assert_eq!(power.iter().map(|u| u.label.as_str()).collect::<Vec<_>>(), ["CPU package power", "CPU core power", "Integrated GPU power"]);
            assert_eq!(power[0].source, show(&sys.join("class/powercap/intel-rapl:0/energy_uj")));
            assert!(power.iter().all(|u| u.reason == RAPL_ROOT_ONLY));
        }

        // No powercap at all, no battery, no sensors, no cpufreq: a virtual machine.
        for gone in ["class/powercap", "class/power_supply", "class/hwmon", "class/thermal", "devices/system/cpu/cpu0", "devices/system/cpu/cpu1"] {
            std::fs::remove_dir_all(sys.join(gone)).unwrap();
        }
        let mut p = SysProvider::at(&hw, &proc_root, &sys);
        let labels: Vec<&str> = p.unavailable().iter().map(|u| u.label.as_str()).collect();
        assert_eq!(labels, ["CPU effective frequency", "CPU base frequency", "DRAM bandwidth (live)", "CPU package power", "CPU package temperature", "CPU thermal throttling"]);
        assert_eq!(p.unavailable()[3].reason, "This processor or kernel exposes no RAPL energy counters (/sys/class/powercap).");
        let mut out = Vec::new();
        p.sample(&mut out);
        assert_eq!(out.len(), p.metrics().len());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn reads_this_machine() {
        let hw = crate::hardware::discover();
        let mut p = SysProvider::new(&hw);
        let ids: Vec<String> = p.metrics().iter().map(|m| m.id.clone()).collect();
        assert!(ids.iter().any(|i| i == "cpu.util"), "{ids:?}");
        assert_eq!(ids.iter().filter(|i| i.starts_with("core.")).count(), hw.cpu.logical_ids.len());
        let mut out = Vec::new();
        p.sample(&mut out);
        assert_eq!(out.len(), ids.len());
        std::thread::sleep(Duration::from_millis(250));
        out.clear();
        p.sample(&mut out);
        assert_eq!(out.len(), ids.len());
        let get = |id: &str| ids.iter().position(|i| i == id).and_then(|k| out[k]);
        let util = get("cpu.util").expect("cpu.util has a value after two samples");
        assert!((0.0..=100.0).contains(&util), "{util}");
        assert!(get("mem.available").expect("memory available") > 0.0);
        for (m, v) in p.metrics().iter().zip(&out) {
            eprintln!("{:<28} {:>12} {:<8} {}", m.id, v.map_or("-".into(), |v| format!("{v:.3}")), m.unit, m.source);
        }
        for u in p.unavailable() {
            eprintln!("unavailable: {} [{}]: {}", u.label, u.source, u.reason);
        }

        let mut costs = Vec::new();
        for _ in 0..20 {
            out.clear();
            let t = Instant::now();
            p.sample(&mut out);
            costs.push(t.elapsed());
            assert_eq!(out.len(), ids.len());
            std::thread::sleep(Duration::from_millis(25));
        }
        costs.sort();
        eprintln!("{} metrics, {} unavailable; 20 samples: median {:?}, max {:?}", ids.len(), p.unavailable().len(), costs[10], costs[19]);
    }
}
