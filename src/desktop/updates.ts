/**
 * New versions of MachLume Studio, announced by a latest.json on GitHub Releases (docs/DECISIONS.md,
 * "Updates from GitHub Releases"; DESKTOP_ARCHITECTURE.md §6).
 *
 * - The app asks for latest.json when the user presses Check for updates on the About screen and, while
 *   the daily check is on (the default), at most once a day: a few seconds after start-up, and again
 *   when a day has passed with the app still open.
 * - A check is one HTTPS request from the updater plugin (Rust) to the address in tauri.conf.json. It
 *   carries nothing about the PC or the user.
 * - Nothing is downloaded until the user asks. The plugin then downloads the installer and runs it
 *   only if its signature matches the public key built into the app and names the announced version.
 * - What installing means depends on how this copy was installed (Tauri's bundle type, `installWay`):
 *   - Windows (NSIS or MSI): the app closes as the installer starts, and the installer opens the new version.
 *   - AppImage: the plugin replaces the AppImage file in place; the running app is still the old version
 *     until it restarts, which the user starts with a button (the restart_app command).
 *   - .deb or .rpm package: the system's package manager owns the files, and installing needs root, which
 *     the app never asks for. The app shows the new version, its release page and the command to install
 *     it, and downloads nothing.
 *   - A development build (no bundle type): checking works; installing is not offered.
 */
import { useEffect, useState } from "preact/hooks";
import type { Update } from "@tauri-apps/plugin-updater";
import { getState, setState } from "../state/store";
import { isDesktop, native } from "./native";

export const DAY_MS = 86_400_000;
/** The first daily check waits this long after start-up, so it never competes with start-up itself. */
export const FIRST_CHECK_DELAY_MS = 5_000;
/** How often an open app asks itself whether a day has passed since the last check. This sends nothing. */
const TICK_MS = 3_600_000;
/** A check or a download that hears nothing for this long fails instead of hanging. */
const TIMEOUT_MS = 30_000;

/** How this copy of the app was installed: Tauri's bundle type, or null in a development build. */
export type BundleType = "nsis" | "msi" | "deb" | "rpm" | "appimage" | "app";

/**
 * What the app does with a new version, by how it was installed:
 * - "installer": download, check the signature and run the installer, which closes the app (Windows);
 * - "in-place": download, check the signature and replace the AppImage, then restart (Linux AppImage);
 * - "package": show the release page and the command that installs the .deb or .rpm (needs root, so the user runs it);
 * - "none": a development build, or a bundle with no release (macOS): checking only.
 */
export type InstallWay = "installer" | "in-place" | "package" | "none";

export function installWay(bundle: BundleType | string | null | undefined): InstallWay {
  switch (bundle) {
    case "nsis":
    case "msi":
      return "installer";
    case "appimage":
      return "in-place";
    case "deb":
    case "rpm":
      return "package";
    default:
      return "none";
  }
}

/** The public repository the installers and the update feed are published in (src-tauri/tauri.conf.json). */
export const RELEASES_URL = "https://github.com/hrdk6/MachLume-Studio-releases/releases";

/** A version as releases are tagged ("0.5.0", "1.2.3-beta.1"); anything else is not put into a link or a command. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** A release's page on GitHub ("…/releases/tag/desktop-v0.5.0"); the list of releases for a version that is not one. */
export function releasePage(version: string): string {
  return VERSION.test(version) ? `${RELEASES_URL}/tag/desktop-v${version}` : RELEASES_URL;
}

/**
 * The package file a release publishes for this kind of installation, and the one line that installs it
 * from the folder it was downloaded to. Null for other bundle types, or a version that is not one.
 */
export function packageInstall(bundle: BundleType | string | null | undefined, version: string): { file: string; command: string } | null {
  if (!VERSION.test(version)) return null;
  if (bundle === "deb") {
    const file = `machlume-studio_${version}_amd64.deb`;
    return { file, command: `sudo apt install ./${file}` };
  }
  if (bundle === "rpm") {
    const file = `machlume-studio-${version}-1.x86_64.rpm`;
    return { file, command: `sudo dnf install ./${file}` };
  }
  return null;
}

export type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking"; daily: boolean }
  /** No version newer than the running one (__APP_VERSION__). */
  | { kind: "current"; daily: boolean }
  /** `way` says what installing it means here (`installWay`); `bundle` is how this copy was installed. */
  | { kind: "available"; version: string; current: string; date: string | null; notes: string; way: InstallWay; bundle: BundleType | null }
  | { kind: "downloading"; version: string; got: number; total: number | null }
  /** Downloaded: the signature is being checked and the installer started (Windows) or the AppImage replaced. */
  | { kind: "installing"; version: string; way: "installer" | "in-place" }
  /** The AppImage was replaced: the running app is the old version until it restarts. `error`: a restart that failed. */
  | { kind: "restart"; version: string; error: string | null }
  | { kind: "failed"; during: "check" | "install"; daily: boolean; message: string };

/**
 * Whether the daily check should ask now: it is on, and the last check was a day or more ago, never
 * happened, or lies in the future (the clock was set back).
 */
export function dailyCheckDue(nowMs: number, lastMs: number | null, enabled: boolean): boolean {
  if (!enabled) return false;
  if (lastMs === null) return true;
  return nowMs - lastMs >= DAY_MS || nowMs < lastMs;
}

/**
 * Release notes as plain text. They are Markdown on GitHub; the app shows them as text, never as HTML,
 * so headings, emphasis, code and links are reduced to their words, and list items get a bullet.
 */
export function plainNotes(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** "12.3 of 37.2 MB", or "12.3 MB" when the server sent no length. */
export function progressText(got: number, total: number | null): string {
  const mb = (b: number) => (b / 1e6).toFixed(1);
  return total ? `${mb(got)} of ${mb(total)} MB` : `${mb(got)} MB`;
}

/** What went wrong, in plain words. The updater's own message is shown beside it. */
export function updateErrorText(raw: string, during: "check" | "install"): string {
  if (/valid release JSON/i.test(raw)) return "GitHub Releases has no update information for MachLume Studio.";
  if (/signed for version|does not specify the version it was signed for/i.test(raw))
    return "The download was signed for another version than the one announced, so it was not installed.";
  if (/signature|minisign|different key/i.test(raw)) return "The download could not be verified against this app's key, so it was not installed.";
  // The feed lists no file for this OS or this kind of installation (the plugin's TargetNotFound and TargetsNotFound).
  if (/in the response .?platforms.? object/i.test(raw)) return "This release has no update for this kind of installation; download it from the release page.";
  if (/error sending request|timed out|dns|connect/i.test(raw)) return during === "check" ? "GitHub could not be reached." : "The download stopped.";
  return during === "check" ? "The check did not finish." : "The update was not installed.";
}

/**
 * One short sentence for screen readers about what a check found. The daily check speaks only when it
 * finds a new version; a check the user asked for also says when there is none, or that it failed.
 */
export function updateAnnouncement(u: UpdateStatus, running: string): string {
  switch (u.kind) {
    case "idle":
      return "";
    case "checking":
      return u.daily ? "" : "Checking for updates.";
    case "current":
      return u.daily ? "" : `${running} is the newest version.`;
    case "available":
      return `MachLume Studio ${u.version} is out.`;
    case "downloading":
      return `Downloading ${u.version}.`;
    case "installing":
      return u.way === "in-place" ? "Checking the signature and replacing this AppImage." : "Starting the installer. MachLume Studio closes now.";
    case "restart":
      return u.error ? "MachLume Studio could not restart itself." : `MachLume Studio ${u.version} is installed. Restart it to finish.`;
    case "failed":
      return u.daily ? "" : u.during === "install" ? "The update was not installed." : "Could not check for updates.";
  }
}

let status: UpdateStatus = { kind: "idle" };
/** The update the last check found; it holds a resource on the Rust side until closed. */
let found: Update | null = null;
/** The version an AppImage was replaced with; until the app restarts, a check would offer it again. */
let installed: string | null = null;
const listeners = new Set<() => void>();

let bundle: Promise<BundleType | null> | null = null;

/** How this copy of the app was installed, asked once (getBundleType); null in a development build or when the app cannot say. */
export function bundleType(): Promise<BundleType | null> {
  bundle ??= (async () => {
    if (!isDesktop()) return null;
    try {
      const { getBundleType } = await import("@tauri-apps/api/app");
      const b = (await getBundleType()) as string | null | undefined;
      return b === "nsis" || b === "msi" || b === "deb" || b === "rpm" || b === "appimage" || b === "app" ? b : null;
    } catch {
      return null;
    }
  })();
  return bundle;
}

function set(next: UpdateStatus): void {
  status = next;
  for (const l of listeners) l();
}

export function getUpdateStatus(): UpdateStatus {
  return status;
}

export function useUpdateStatus(): UpdateStatus {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return status;
}

/** A check, a download or an install is under way, or an installed AppImage waits for its restart. */
const busy = () => status.kind === "checking" || status.kind === "downloading" || status.kind === "installing" || status.kind === "restart";

const errorText = (e: unknown): string => (typeof e === "string" ? e : e instanceof Error ? e.message : (JSON.stringify(e) ?? String(e)));

/**
 * Asks the feed once. `daily` marks the background check: what it finds shows in the top bar and on
 * the About screen, and only the About screen says when it failed.
 */
export async function checkForUpdate(daily = false): Promise<void> {
  if (!isDesktop() || busy()) return;
  if (installed) return set({ kind: "restart", version: installed, error: null });
  const before = status;
  set({ kind: "checking", daily });
  // A check counts against the day whether or not it succeeds, so a feed that fails is asked once a
  // day, not every hour.
  setState((s) => ({ ...s, updateCheckedMs: Date.now() }));
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const [update, kind] = await Promise.all([check({ timeout: TIMEOUT_MS }), bundleType()]);
    const previous = found;
    found = update;
    void previous?.close().catch(() => {});
    if (update)
      set({ kind: "available", version: update.version, current: update.currentVersion, date: update.date ?? null, notes: plainNotes(update.body ?? ""), way: installWay(kind), bundle: kind });
    else set({ kind: "current", daily });
  } catch (e) {
    // A daily check that fails (offline, say) keeps the version an earlier check found on offer.
    set(daily && before.kind === "available" ? before : { kind: "failed", during: "check", daily, message: errorText(e) });
  }
}

/**
 * Downloads the update the last check found and runs its installer (Windows) or replaces the AppImage
 * (Linux). The plugin refuses a download whose signature does not match the app's public key or names
 * another version. Does nothing for a .deb or .rpm package or a development build (`installWay`).
 */
export async function installUpdate(): Promise<void> {
  const update = found;
  if (!update || busy() || status.kind !== "available") return;
  const way = status.way;
  if (way !== "installer" && way !== "in-place") return;
  const { version: next } = update;
  let got = 0;
  let total: number | null = null;
  let shownAt = 0;
  set({ kind: "downloading", version: next, got, total });
  try {
    await update.downloadAndInstall((e) => {
      if (e.event === "Started") total = e.data.contentLength ?? null;
      else if (e.event === "Progress") got += e.data.chunkLength;
      if (e.event === "Finished") set({ kind: "installing", version: next, way });
      // A download arrives in thousands of chunks: the panel follows at most ten times a second.
      else if (performance.now() - shownAt > 100) {
        shownAt = performance.now();
        set({ kind: "downloading", version: next, got, total });
      }
    });
    if (way === "in-place") {
      // The AppImage on disk is the new version; this process is still the old one.
      installed = next;
      found = null;
      void update.close().catch(() => {});
      set({ kind: "restart", version: next, error: null });
    }
    // On Windows the app closes as the installer starts, so this is reached only if it did not.
    else set({ kind: "installing", version: next, way });
  } catch (e) {
    found = null;
    void update.close().catch(() => {});
    set({ kind: "failed", during: "install", daily: false, message: errorText(e) });
  }
}

/** Restarts the app after the AppImage was replaced, so the new version runs. A failure is kept on the restart state. */
export async function restartToFinish(): Promise<void> {
  if (status.kind !== "restart") return;
  const { version } = status;
  set({ kind: "restart", version, error: null });
  try {
    await native.restartApp();
  } catch (e) {
    set({ kind: "restart", version, error: errorText(e) });
  }
}

/** Starts the daily check in the desktop app, and returns what stops it. */
export function startDailyCheck(): () => void {
  if (!isDesktop()) return () => {};
  const tick = () => {
    const s = getState();
    if (dailyCheckDue(Date.now(), s.updateCheckedMs, s.settings.updateCheck)) void checkForUpdate(true);
  };
  const first = setTimeout(tick, FIRST_CHECK_DELAY_MS);
  const every = setInterval(tick, TICK_MS);
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
