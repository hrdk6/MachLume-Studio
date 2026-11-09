/**
 * One live telemetry stream for the whole desktop UI: the catalogue, a rolling window of samples and
 * a hook that re-renders on each new sample. Started on first use and kept for the app's lifetime.
 */
import { useEffect, useState } from "preact/hooks";
import { native, type Catalog, type HardwareInfo, type Sample } from "./native";

/** Ten minutes at the default 500 ms interval. */
const WINDOW = 1200;

interface Store {
  hardware: HardwareInfo | null;
  catalog: Catalog | null;
  samples: Sample[];
  error: string | null;
  /** Wall-clock time of the last sample, to detect a stalled collector. */
  lastWall: number;
}

const store: Store = { hardware: null, catalog: null, samples: [], error: null, lastWall: 0 };
const listeners = new Set<() => void>();
let started: Promise<void> | null = null;
let pending = false;

function notify() {
  // Coalesce to one render per frame even if samples arrive faster.
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    for (const l of listeners) l();
  });
}

export function startTelemetry(): Promise<void> {
  if (!started)
    started = (async () => {
      try {
        const [hw, catalog, history] = await Promise.all([native.hardwareInfo(), native.telemetryCatalog(), native.telemetryHistory(600)]);
        store.hardware = hw;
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
        store.error = String((e as Error)?.message ?? e);
        // Not kept: the next screen that needs telemetry tries again.
        started = null;
      }
      notify();
    })();
  return started;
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
