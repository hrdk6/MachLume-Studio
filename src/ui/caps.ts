import { useEffect, useState } from "preact/hooks";
import { detectCapabilities, type Capabilities } from "../bench/capabilities";

let caps: Capabilities | null = null;
let pending: Promise<Capabilities> | null = null;
const listeners = new Set<() => void>();

/** Detect once per page load; every screen reads the same result. */
export function ensureCaps(): Promise<Capabilities> {
  if (caps) return Promise.resolve(caps);
  if (!pending) {
    pending = detectCapabilities().then((c) => {
      caps = c;
      for (const l of listeners) l();
      return c;
    });
  }
  return pending;
}

export function useCaps(): Capabilities | null {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    void ensureCaps();
    return () => {
      listeners.delete(l);
    };
  }, []);
  return caps;
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    addEventListener("online", on);
    addEventListener("offline", off);
    return () => {
      removeEventListener("online", on);
      removeEventListener("offline", off);
    };
  }, []);
  return online;
}
