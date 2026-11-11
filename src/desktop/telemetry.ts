/**
 * One live telemetry stream for the whole desktop UI: the catalogue, a rolling window of samples and
 * a hook that re-renders on each new sample. Started on first use and kept for the app's lifetime.
 */
import { useEffect, useState } from "preact/hooks";
import { native, type Catalog, type HardwareInfo, type Sample } from "./native";
import { setPlatform } from "./platform";

/** Ten minutes at the default 500 ms interval. */
const WINDOW = 1200;

interface Store {
  hardware: HardwareInfo | null;
  catalog: Catalog | null;
  samples: Sample[];
  /** Why telemetry (the catalogue, its history or the stream) is not running. */
  error: string | null;
  /** Why hardware discovery failed. It is read on its own, so either can fail without the other. */
  hardwareError: string | null;
  /** Wall-clock time of the last sample, to detect a stalled collector. */
  lastWall: number;
}

const store: Store = { hardware: null, catalog: null, samples: [], error: null, hardwareError: null, lastWall: 0 };
const listeners = new Set<() => void>();
let started: Promise<void> | null = null;
let hardware: Promise<void> | null = null;
let pending = false;

const message = (e: unknown) => String((e as Error)?.message ?? e);

function notify() {
  // Coalesce to one render per frame even if samples arrive faster.
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    for (const l of listeners) l();
  });
}

/** Hardware discovery, once; a failed attempt is not kept, so asking again retries it. */
function loadHardware(): Promise<void> {
  if (!hardware)
    hardware = (async () => {
      try {
        const hw = await native.hardwareInfo();
        store.hardware = hw;
        store.hardwareError = null;
        // From now on the UI words things for the OS the native side reports (platform.ts).
        setPlatform(hw.platform);
      } catch (e) {
        store.hardwareError = message(e);
        hardware = null;
      }
      notify();
    })();
  return hardware;
}

export function startTelemetry(): Promise<void> {
  // What this PC is does not depend on the collector: a catalogue that fails leaves the hardware readable.
  void loadHardware();
  if (!started)
    started = (async () => {
      try {
        const [catalog, history] = await Promise.all([native.telemetryCatalog(), native.telemetryHistory(600)]);
        store.catalog = catalog;
        store.samples = history.slice(-WINDOW);
        store.lastWall = history.at(-1)?.wallMs ?? 0;
        await native.telemetrySubscribe((s) => {
          store.samples.push(s);
          if (store.samples.length > WINDOW) store.samples.splice(0, store.samples.length - WINDOW);
          store.lastWall = s.wallMs;
          notify();
        });
        store.error = null;
        watchStaleness();
      } catch (e) {
        store.error = message(e);
        // Not kept: the next screen that needs telemetry tries again.
        started = null;
      }
      notify();
    })();
  return started;
}

/** Asks again after a failure ("Try again"): the hardware, the collector, or both, whichever failed. */
export async function retryTelemetry(): Promise<void> {
  store.error = null;
  store.hardwareError = null;
  notify();
  await Promise.all([loadHardware(), startTelemetry()]);
}

let staleTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Re-renders when the readings turn stale or fresh. A collector that stops sends no samples, and
 * samples are what re-render the screens, so without this the last readings would look current.
 */
function watchStaleness(): void {
  if (staleTimer) return;
  let was = isStale(store);
  staleTimer = setInterval(() => {
    const now = isStale(store);
    if (now !== was) {
      was = now;
      notify();
    }
  }, 1000);
}

export function useTelemetry(): Store {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    void startTelemetry();
    return () => {
      listeners.delete(l);
    };
  }, []);
  return store;
}

export async function refreshCatalog(): Promise<void> {
  store.catalog = await native.telemetryCatalog();
  notify();
}

/** Index of a metric in the catalogue, or -1. */
export function metricIndex(catalog: Catalog | null, id: string): number {
  return catalog ? catalog.metrics.findIndex((m) => m.id === id) : -1;
}

/** The latest value of a metric, or null when it has none yet. */
export function latest(s: Store, id: string): number | null {
  const i = metricIndex(s.catalog, id);
  if (i < 0) return null;
  for (let k = s.samples.length - 1; k >= 0 && k >= s.samples.length - 4; k--) {
    const v = s.samples[k]!.values[i];
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

/** [t (ms on the collector clock), value] pairs of one metric. */
export function seriesOf(samples: Sample[], index: number): [number, number][] {
  const out: [number, number][] = [];
  if (index < 0) return out;
  for (const s of samples) {
    const v = s.values[index];
    if (v !== null && v !== undefined) out.push([s.tMs, v]);
  }
  return out;
}

/** Readings older than three intervals are stale: the UI says so instead of showing them as current. */
export function isStale(s: Store): boolean {
  if (!s.catalog || !s.lastWall) return true;
  return Date.now() - s.lastWall > Math.max(1500, 3 * s.catalog.intervalMs);
}
