import { useEffect, useState } from "preact/hooks";
import type { DeviceProfile } from "../bench/types";
import type { ThreadSweep } from "../desktop/models";
import type { NpuBenchOutput } from "../desktop/native";
import type { VerifiedRun } from "../engine/types";

/**
 * All user data lives in this browser (localStorage). Nothing leaves the device unless the
 * user explicitly submits to the fleet. Schema is versioned so old data can be dropped safely.
 */
export interface Settings {
  theme: "system" | "light" | "dark";
  /** User-entered RAM budget in GB (used by Predict and Recommend). */
  ramGB: number | null;
  benchReps: number;
  benchBudgetS: number;
  /** Desktop app: the activity particles beside live readings (command palette). */
  particles: boolean;
}

export interface Submission {
  id: string;
  deleteToken: string;
  createdAt: string;
  kind: "measure" | "measure+verify";
}

export interface AppState {
  v: 1;
  profiles: DeviceProfile[];
  activeProfileId: string | null;
  runs: VerifiedRun[];
  settings: Settings;
  submissions: Submission[];
  /** Set while a Verify run is in progress; if present on load, the tab was probably killed. */
  inFlightRun: { modelId: string; quant: string; startedAt: string } | null;
  /** Desktop app: llama.cpp's kernels measured at several thread counts (Your models). */
  threadSweep: ThreadSweep | null;
  /** Desktop app: the latest NPU benchmark (Hardware). */
  npuBench: NpuBenchOutput | null;
}

const KEY = "machlume-studio:v1";
// Saved under this key before the rename to MachLume Studio; read once so existing profiles and runs carry over.
const LEGACY_KEY = "roofline-lab:v1";

export const defaultSettings: Settings = { theme: "system", ramGB: null, benchReps: 7, benchBudgetS: 45, particles: true };

function initial(): AppState {
  return { v: 1, profiles: [], activeProfileId: null, runs: [], settings: defaultSettings, submissions: [], inFlightRun: null, threadSweep: null, npuBench: null };
}

function load(): AppState {
  try {
    const raw = localStorage.getItem(KEY) ?? localStorage.getItem(LEGACY_KEY);
    if (!raw) return initial();
    const parsed = JSON.parse(raw) as AppState;
    if (parsed.v !== 1) return initial();
    return { ...initial(), ...parsed, settings: { ...defaultSettings, ...parsed.settings } };
  } catch {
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
