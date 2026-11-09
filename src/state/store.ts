import { useEffect, useState } from "preact/hooks";
import type { DeviceProfile } from "../bench/types";
import type { ThreadSweep } from "../desktop/models";
import type { NpuBenchOutput } from "../desktop/native";
import type { VerifiedRun } from "../engine/types";

/**
 * All user data lives on this PC, in the window's local storage. Nothing leaves it. The schema is versioned
 * so old data can be dropped safely.
 */
export interface Settings {
  theme: "system" | "light" | "dark";
  /** User-entered RAM budget in GB (used by Predict and Recommend). */
  ramGB: number | null;
  benchReps: number;
  benchBudgetS: number;
  /** Desktop app: ask GitHub Releases for a newer version at most once a day (src/desktop/updates.ts). */
  updateCheck: boolean;
}

export interface AppState {
  v: 1;
  profiles: DeviceProfile[];
  activeProfileId: string | null;
  runs: VerifiedRun[];
  settings: Settings;
  /** Set while a Verify run is in progress; if present on load, the tab was probably killed. */
  inFlightRun: { modelId: string; quant: string; startedAt: string } | null;
  /** Desktop app: llama.cpp's kernels measured at several thread counts (Your models). */
  threadSweep: ThreadSweep | null;
  /** Desktop app: the latest NPU benchmark (Hardware). */
  npuBench: NpuBenchOutput | null;
  /** Desktop app: when the app last asked for a newer version, ms since 1970, whatever the answer. */
  updateCheckedMs: number | null;
}

const KEY = "machlume-studio:v1";

export const defaultSettings: Settings = { theme: "system", ramGB: null, benchReps: 7, benchBudgetS: 45, updateCheck: true };

function initial(): AppState {
  return { v: 1, profiles: [], activeProfileId: null, runs: [], settings: defaultSettings, inFlightRun: null, threadSweep: null, npuBench: null, updateCheckedMs: null };
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const inRange = (x: unknown, lo: number, hi: number): x is number => typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;

/**
 * Stored state, checked field by field. A value of the wrong type (written by another version, or
 * damaged) falls back to its default, instead of stopping the app at every start.
 */
export function sanitize(parsed: unknown): AppState {
  const base = initial();
  if (!isObject(parsed) || parsed.v !== 1) return base;
  const s = isObject(parsed.settings) ? parsed.settings : {};
  const profiles = Array.isArray(parsed.profiles) ? parsed.profiles.filter((p) => isObject(p) && typeof p.id === "string" && isObject(p.ceilings)) : [];
  return {
    v: 1,
    profiles: profiles as unknown as DeviceProfile[],
    activeProfileId: typeof parsed.activeProfileId === "string" ? parsed.activeProfileId : null,
    runs: (Array.isArray(parsed.runs) ? parsed.runs.filter(isObject) : []) as unknown as VerifiedRun[],
    settings: {
      theme: s.theme === "light" || s.theme === "dark" || s.theme === "system" ? s.theme : defaultSettings.theme,
      ramGB: inRange(s.ramGB, 0.1, 4096) ? s.ramGB : null,
      benchReps: inRange(s.benchReps, 3, 21) ? Math.round(s.benchReps) : defaultSettings.benchReps,
      benchBudgetS: inRange(s.benchBudgetS, 15, 180) ? Math.round(s.benchBudgetS) : defaultSettings.benchBudgetS,
      updateCheck: typeof s.updateCheck === "boolean" ? s.updateCheck : defaultSettings.updateCheck,
    },
    inFlightRun: isObject(parsed.inFlightRun) ? (parsed.inFlightRun as AppState["inFlightRun"]) : null,
    threadSweep: isObject(parsed.threadSweep) && Array.isArray(parsed.threadSweep.points) ? (parsed.threadSweep as unknown as ThreadSweep) : null,
    npuBench: isObject(parsed.npuBench) && Array.isArray(parsed.npuBench.results) ? (parsed.npuBench as unknown as NpuBenchOutput) : null,
    updateCheckedMs: inRange(parsed.updateCheckedMs, 0, Number.MAX_SAFE_INTEGER) ? parsed.updateCheckedMs : null,
  };
}

function load(): AppState {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
    return raw ? sanitize(JSON.parse(raw)) : initial();
  } catch {
    // Too damaged to read: keep a copy for a bug report rather than losing it, and start afresh.
    try {
      if (raw) localStorage.setItem(`${KEY}:corrupt`, raw);
    } catch {
      // Storage refuses writes: nothing more to keep.
    }
    return initial();
  }
}

let state: AppState = typeof localStorage === "undefined" ? initial() : load();
const listeners = new Set<() => void>();

export function getState(): AppState {
  return state;
}

export function setState(update: (s: AppState) => AppState): void {
  state = update(state);
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // Storage full or blocked (private mode): keep working in memory.
  }
  for (const l of listeners) l();
}

export function useAppState(): AppState {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return state;
}

export function activeProfile(s: AppState = state): DeviceProfile | null {
  return s.profiles.find((p) => p.id === s.activeProfileId) ?? s.profiles[0] ?? null;
}

export function saveProfile(p: DeviceProfile): void {
  setState((s) => ({ ...s, profiles: [p, ...s.profiles.filter((x) => x.id !== p.id)].slice(0, 12), activeProfileId: p.id }));
}

export function newId(): string {
  return crypto.randomUUID();
}

export function clearAllLocalData(): void {
  setState(() => initial());
}
