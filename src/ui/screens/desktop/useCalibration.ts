import { useEffect, useMemo, useState } from "preact/hooks";
import { profileCpuEngine, type DeviceProfile } from "../../../bench/types";
import { calibrate, type OllamaCalibration, type SavedSession } from "../../../desktop/calibration";
import { isDesktop, native, type ModelFacts, type ProfileResult } from "../../../desktop/native";

/** Saved sessions never change once written, so each is loaded from disk once. */
const cache = new Map<string, SavedSession>();
let version = 0;
const listeners = new Set<() => void>();

/** Call after saving or deleting a session so calibrations refit. */
export function sessionsChanged(): void {
  version++;
  for (const l of listeners) l();
}

export async function loadSavedSessions(): Promise<SavedSession[]> {
  const metas = await native.sessionsList();
  const ids = new Set(metas.map((m) => m.id));
  for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
  await Promise.all(
    metas
      .filter((m) => !cache.has(m.id))
      .map(async (m) => {
        const s = await native.sessionLoad<{ label?: string; result: ProfileResult; facts?: ModelFacts | null; prompt?: SavedSession["prompt"] }>(m.id);
        cache.set(m.id, { id: m.id, label: s.label ?? m.label, createdMs: m.createdMs, result: s.result, facts: s.facts ?? null, prompt: s.prompt });
      }),
  );
  return metas.map((m) => cache.get(m.id)).filter((s): s is SavedSession => Boolean(s));
}

/** The newest natively measured CPU profile: the ceilings Ollama's llama.cpp runs under. */
export function nativeProfileOf(profiles: DeviceProfile[]): DeviceProfile | undefined {
  return profiles.filter((p) => profileCpuEngine(p) === "native" && p.source === "measured").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/** Every saved session (newest first), reloaded when sessions are saved or deleted; null while loading. */
export function useSavedSessions(): SavedSession[] | null {
  const [sessions, setSessions] = useState<SavedSession[] | null>(null);
  const [v, setV] = useState(version);
  useEffect(() => {
    const l = () => setV(version);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  useEffect(() => {
    if (!isDesktop()) return;
    void loadSavedSessions()
      .then(setSessions)
      .catch(() => setSessions([]));
  }, [v]);
  return sessions;
}

/** Calibration of the native profile against every saved Ollama session, refitted when sessions change. */
export function useOllamaCalibration(profile: DeviceProfile | undefined): OllamaCalibration | null {
  const sessions = useSavedSessions();
  return useMemo(() => (profile && sessions ? calibrate(sessions, profile) : null), [profile?.id, sessions]);
}
