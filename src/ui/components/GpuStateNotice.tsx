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
    <Notice kind="warn" title={gpu.kind === "unsupported" ? "WebGPU is not available in this browser" : "No GPU adapter available"}>
      <p class="small">{gpu.reason}</p>
      <p class="small">
        This is a valid result to record. {isiOS ? "On iPhone and iPad, WebGPU needs iOS 26 or newer with Safari. " : ""}
        {env.os === "Android" ? "On Android, Chrome 121+ supports WebGPU on Android 12+ with Qualcomm or ARM GPUs. " : ""}
        You can still use <a href={href("predict")}>Predict</a> and <a href={href("recommend")}>Recommend</a> with ceilings you enter by hand
        or with fleet medians from other devices.
      </p>
    </Notice>
  );
}
