/** Fired on window when a newer version of the app has taken over (the app shows a reload bar). */
export const UPDATE_EVENT = "roofline:update-ready";

const RELOAD_KEY = "machlume-studio:reloaded-for-update";

/**
 * After a deploy, the lazily loaded chunks of the old version (Verify's engines, for example) no
 * longer exist on the server. Vite reports that as "vite:preloadError"; reloading once picks up the
 * new version. A second failure in the same tab is shown as a normal error instead of looping.
 */
export function recoverFromStaleChunks(): void {
  addEventListener("vite:preloadError", (ev) => {
    try {
      if (sessionStorage.getItem(RELOAD_KEY)) return;
      sessionStorage.setItem(RELOAD_KEY, "1");
    } catch {
      return;
    }
    ev.preventDefault();
    location.reload();
  });
  // A load that survives for a while has recovered: allow one automatic reload again later.
  setTimeout(() => {
    try {
      sessionStorage.removeItem(RELOAD_KEY);
    } catch {
      // storage blocked: nothing to clear
    }
  }, 15_000);
}

/**
 * The service worker activates new versions immediately (skipWaiting + clients.claim), so an open
 * page keeps running old code until it reloads. Offer the reload when that happens, and look for a
 * new version whenever the tab comes back to the front (phones keep tabs open for days).
 */
export function watchForUpdates(reg: ServiceWorkerRegistration): void {
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) dispatchEvent(new Event(UPDATE_EVENT));
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void reg.update().catch(() => {});
  });
}
