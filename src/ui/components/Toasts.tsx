/**
 * Short confirmations of what just happened ("Session saved", "Report saved to …"), stacked in a
 * corner and gone on their own. Announced politely to screen readers.
 */
import { useEffect, useState } from "preact/hooks";

export interface ToastSpec {
  title: string;
  body?: string;
  kind?: "ok" | "warn" | "bad" | "live";
  /** How long it stays, in ms. */
  ms?: number;
}

interface Shown extends ToastSpec {
  id: number;
}

let next = 1;
let shown: Shown[] = [];
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

export function toast(t: ToastSpec): void {
  const item = { ...t, id: next++ };
  // At most three at once: the oldest goes first.
  shown = [...shown, item].slice(-3);
  emit();
  setTimeout(() => {
    shown = shown.filter((x) => x.id !== item.id);
    emit();
  }, item.ms ?? 4500);
}

export function Toasts() {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {shown.map((t) => (
        <div class="toast" key={t.id} style={{ "--toast-ms": `${t.ms ?? 4500}ms` }}>
          <span class="led" data-state={t.kind ?? "ok"} aria-hidden="true" />
          <div>
            <b>{t.title}</b>
            {t.body && <p>{t.body}</p>}
          </div>
        </div>
      ))}
    </div>
  );
}
