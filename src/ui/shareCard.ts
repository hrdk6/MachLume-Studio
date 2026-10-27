import type { DeviceProfile } from "../bench/types";
import type { VerifiedRun } from "../engine/types";
import { modelById } from "../model/catalog";
import { sig } from "./format";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * A self-contained 1200x630 SVG summarizing the device roofline and the prediction error. Fixed
 * colours (it leaves the app: the black display of the app's charts), system fonts (an SVG image
 * cannot use the page's web font).
 */
export function shareCardSvg(profile: DeviceProfile, run: VerifiedRun | null): string {
  const c = profile.ceilings;
  const comp = c.gemmF16 ?? c.gemmF32;
  const bw = c.bwRead;
  const ridge = comp / bw;
  // Roofline in a 520x330 box, x: 0.1..1000 FLOP/B, y: 1..10^4 GFLOP/s (log-log).
  const X0 = 640;
  const Y0 = 150;
  const W = 500;
  const H = 330;
  const sx = (v: number) => X0 + ((Math.log10(v) + 1) / 4) * W;
  const sy = (v: number) => Y0 + H - (Math.log10(Math.max(v, 1)) / 4) * H;
  const grid = [0.1, 1, 10, 100, 1000].map((v) => `<line x1="${sx(v)}" x2="${sx(v)}" y1="${Y0}" y2="${Y0 + H}" stroke="#262626"/>`).join("") +
    [1, 10, 100, 1000, 10000].map((v) => `<line x1="${X0}" x2="${X0 + W}" y1="${sy(v)}" y2="${sy(v)}" stroke="#262626"/>`).join("");
  const slope = `<path d="M${sx(0.1)} ${sy(bw * 0.1)} L${sx(ridge)} ${sy(comp)}" stroke="#3cd6c0" stroke-width="5" fill="none" stroke-linecap="square"/>`;
  const roof = `<path d="M${sx(ridge)} ${sy(comp)} H${X0 + W}" stroke="#ffb04a" stroke-width="5" fill="none" stroke-linecap="square"/>`;
  const m = run ? modelById(run.modelId) : null;
  const err = (p: number, x: number) => `${p >= x ? "+" : ""}${(((p - x) / x) * 100).toFixed(0)}%`;
  const lines = run
    ? [
        `${esc(m?.name ?? run.modelId)}, prompt ${run.promptTokens} tokens`,
        `TTFT: predicted ${sig(run.predicted.ttftS * 1e3)} ms, measured ${sig(run.ttft.median * 1e3)} ms (${err(run.predicted.ttftS, run.ttft.median)})`,
        `Decode: predicted ${sig(run.predicted.decodeTps)} tok/s, measured ${sig(run.decodeTps.median)} tok/s (${err(run.predicted.decodeTps, run.decodeTps.median)})`,
      ]
    : ["No verified run yet"];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<rect width="1200" height="630" fill="#000000"/>
<rect x="1" y="1" width="1198" height="628" fill="none" stroke="#2e2e2e" stroke-width="2"/>
<g font-family="Segoe UI, Roboto, Helvetica, Arial, sans-serif" fill="#ededed">
<text x="60" y="90" font-size="44" font-weight="700">MachLume Studio</text>
<text x="60" y="140" font-size="26" fill="#a3a3a3">${esc(profile.label)}</text>
<text x="60" y="215" font-size="24">Matmul ${sig(comp)} GFLOP/s</text>
<text x="60" y="255" font-size="24">Memory ${sig(bw)} GB/s (GEMV ${sig(c.bwGemvF32)} GB/s)</text>
<text x="60" y="295" font-size="24">Ridge point ${sig(ridge, 2)} FLOP/byte</text>
<text x="60" y="335" font-size="24">Launch ${sig(c.dispatchUs)} µs, round trip ${sig((c.syncWorkerUs ?? c.syncUs) / 1e3)} ms</text>
${lines.map((l, i) => `<text x="60" y="${420 + i * 40}" font-size="${i === 0 ? 26 : 23}" ${i === 0 ? 'font-weight="600"' : ""}>${l}</text>`).join("\n")}
<text x="60" y="590" font-size="18" fill="#7a7a7a">Measured in the browser with WebGPU. ${profile.source === "measured" ? "" : `Ceilings: ${profile.source}.`}</text>
</g>
<g>${grid}${slope}${roof}<rect x="${sx(ridge) - 8}" y="${sy(comp) - 8}" width="16" height="16" fill="#000000" stroke="#ededed" stroke-width="3"/></g>
<text x="${X0 + W / 2}" y="${Y0 + H + 40}" font-family="sans-serif" font-size="18" text-anchor="middle" fill="#a3a3a3">FLOP / byte (log)</text>
</svg>`;
}

/** Render the SVG to a PNG blob (for sharing or download), at twice its size so it stays sharp on high-density screens. */
export async function shareCardPng(svg: string, scale = 2): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 1200 * scale;
    canvas.height = 630 * scale;
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encoding failed"))), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Share via the Web Share API when files are supported, otherwise download the PNG. */
export async function shareOrDownload(blob: Blob): Promise<"shared" | "downloaded"> {
  const file = new File([blob], "machlume-studio.png", { type: "image/png" });
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.share && nav.canShare?.({ files: [file] })) {
    await nav.share({ files: [file], title: "MachLume Studio result" });
    return "shared";
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "machlume-studio.png";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return "downloaded";
}
