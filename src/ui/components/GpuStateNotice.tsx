import type { Capabilities } from "../../bench/capabilities";
import { noWebGpuReason, useOs } from "../../desktop/platform";
import { Notice } from "./bits";

/** Explains a missing WebGPU in plain terms and points to what still works. */
export function GpuStateNotice(props: { caps: Capabilities }) {
  const os = useOs();
  const { gpu, env } = props.caps;
  if (gpu.kind === "ok") {
    if (env.isFallbackAdapter)
      return (
        <Notice kind="warn" title="Software GPU adapter">
          <p class="small">
            {os === "windows" ? "Windows" : "The system"} returned a fallback (CPU-emulated) adapter. Measurements will work but describe the emulator, not
            your GPU. Treat them as not representative.
          </p>
        </Notice>
      );
    return null;
  }
  return (
    <Notice kind="info" title={gpu.kind === "unsupported" ? "No WebGPU here: using the CPU instead" : "No GPU adapter: using the CPU instead"}>
      <p class="small">
        Every step still works. The app measures this device's CPU with WebAssembly, predicts with those ceilings and verifies with llama.cpp
        running on the CPU.
      </p>
      <p class="small muted">{(gpu.kind === "unsupported" && noWebGpuReason(os)) || gpu.reason}</p>
    </Notice>
  );
}
