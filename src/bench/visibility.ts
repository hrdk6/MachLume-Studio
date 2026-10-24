/**
 * Browsers throttle timers and workers in background tabs (and phones may suspend them), so a
 * benchmark sample taken while the tab was hidden is not a measurement of the device.
 */
export function visibilityGuard(): { wasHidden: () => boolean; dispose: () => void } {
  if (typeof document === "undefined") return { wasHidden: () => false, dispose: () => {} };
  let hidden = document.visibilityState === "hidden";
  const on = () => {
    if (document.visibilityState === "hidden") hidden = true;
  };
  document.addEventListener("visibilitychange", on);
  return { wasHidden: () => hidden, dispose: () => document.removeEventListener("visibilitychange", on) };
}

export const HIDDEN_MESSAGE = "The tab went to the background during the run, so the browser slowed it down. Keep this tab in front and run again.";
