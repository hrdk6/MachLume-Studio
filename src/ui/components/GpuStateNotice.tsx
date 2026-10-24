import type { Capabilities } from "../../bench/capabilities";
import { href } from "../router";
import { Notice } from "./bits";

/** Explains a missing WebGPU in plain terms and points to what still works. */
export function GpuStateNotice(props: { caps: Capabilities }) {
  const { gpu, env } = props.caps;
  if (gpu.kind === "ok") {
    if (env.isFallbackAdapter)
      return (
        <Notice kind="warn" title="Software GPU adapter">
          <p class="small">
            The browser returned a fallback (CPU-emulated) adapter. Measurements will work but describe the emulator, not your GPU. Treat them as
            not representative.
          </p>
        </Notice>
      );
    return null;
  }
  const isiOS = env.os === "iOS" || env.os === "iPadOS";
  return (
    <Notice kind="info" title={gpu.kind === "unsupported" ? "No WebGPU here: using the CPU instead" : "No GPU adapter: using the CPU instead"}>
      <p class="small">
        Every step still works. The app measures this device's CPU with WebAssembly, predicts with those ceilings and verifies with llama.cpp
        running on the CPU.
      </p>
      <p class="small muted">
        {gpu.reason} {isiOS ? "On iPhone and iPad, WebGPU needs iOS 26 or newer with Safari. " : ""}
        {env.os === "Android" ? "On Android, Chrome 121+ supports WebGPU on Android 12+ with recent Qualcomm or ARM GPUs. " : ""}
        You can also use <a href={href("fleet")}>fleet medians</a> from GPUs like yours.
      </p>
    </Notice>
  );
}
