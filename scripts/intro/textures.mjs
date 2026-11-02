/**
 * Paints the laptop's printed surfaces in a Chromium canvas: the mainboard's solder mask, copper,
 * vias and silkscreen, the flex cables, and every label, sticker and chip marking. Nothing here is
 * a real maker's mark; the parts carry fictional MachLume part numbers. Runs from a fixed seed, so
 * two runs give the same board.
 *
 *   node scripts/intro/textures.mjs <output dir>
 */
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2];
if (!out) throw new Error("usage: node scripts/intro/textures.mjs <output dir>");
mkdirSync(out, { recursive: true });

const layout = JSON.parse(readFileSync(new URL("./layout.json", import.meta.url), "utf8"));
const font = readFileSync(new URL("../../public/fonts/archivo-var.woff2", import.meta.url)).toString("base64");

/** Runs in the page: one function per sheet, each returning { name: dataURL }. */
const painter = /* js */ `
const layout = __LAYOUT__;

function rng(seed) {
  let h = seed | 0;
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sheet(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return { c, g: c.getContext("2d") };
}

const FONT = '"Archivo", sans-serif';
const MONO = 'ui-monospace, "Cascadia Mono", Consolas, monospace';

/** The board: returns albedo, roughness/metal and height sheets at about 2440 pixels a unit. */
function paintBoard() {
  const b = layout.board;
  const S = 8192 / (b.x1 - b.x0);
  const W = 8192;
  const H = Math.round((b.y1 - b.y0) * S);
  const X = (x) => (x - b.x0) * S;
  const Y = (y) => (b.y1 - y) * S;
  const R = rng(20261102);
  const pick = (a) => a[Math.floor(R() * a.length)];

  const albedo = sheet(W, H);
  const rough = sheet(W, H);
  const height = sheet(W, H);
  const layers = [albedo.g, rough.g, height.g];
  // Colours per layer: albedo, roughness (red) with metal (green), height.
  const INK = {
    mask: ["#04302f", "#3a0000", "#404040"],
    copper: ["#0b5450", "#3a0000", "#7a7a7a"],
    pour: ["#074240", "#3a0000", "#606060"],
    pad: ["#c8a24a", "#34ff00", "#a0a0a0"],
    tin: ["#c9ccd0", "#3cff00", "#a0a0a0"],
    silk: ["#d9ded8", "#900000", "#b8b8b8"],
    drill: ["#050606", "#7a0000", "#000000"],
    dark: ["#031c1c", "#3a0000", "#3a3a3a"],
  };
  const ink = (name, fn) => {
    layers.forEach((g, i) => {
      g.fillStyle = INK[name][i];
      g.strokeStyle = INK[name][i];
      fn(g, i);
    });
  };
  ink("mask", (g) => g.fillRect(0, 0, W, H));

  // Keep-outs: where parts sit, so the routing reads around them.
  const rects = [];
  const keep = (x, y, w, d, m = 0.012) => rects.push([x - w / 2 - m, y - d / 2 - m, x + w / 2 + m, y + d / 2 + m]);
  for (const c of layout.chips) keep(c.x, c.y, c.w, c.d);
  for (const c of layout.chokes) keep(c.x, c.y, 0.09, 0.09);
  for (const r of layout.ram) keep(r.x, r.y, r.w, r.d);
  for (const s of layout.ssd) keep(s.x, s.y, s.w, s.d);
  keep(layout.wifi.x, layout.wifi.y, layout.wifi.w, layout.wifi.d);
  const blocked = (x, y) => rects.some((r) => x > r[0] && x < r[2] && y > r[1] && y < r[3]);
  const onBoard = (x, y) => {
    const m = 0.012;
    if (x < b.x0 + m || x > b.x1 - m || y < b.y0 + m || y > b.y1 - m) return false;
    if (y > 0.335 - m && Math.abs(x) > 0.74 - m) return false;
    return true;
  };

  // Copper pours under the power stages: hatched planes in the mask.
  ink("pour", (g) => {
    const pours = [
      [-0.72, 0.9, 0.46, 0.26],
      [-0.72, 0.56, 0.12, 0.4],
      [0.58, 0.34, 0.14, 0.26],
      [-1.66, 0.08, 0.5, 0.09],
      [1.1, 0.08, 0.5, 0.05],
      [-0.72, 0.08, 1.44, 0.03],
    ];
    for (const [x, y, w, d] of pours) g.fillRect(X(x), Y(y + d), w * S, d * S);
  });
  ink("mask", (g) => {
    g.lineWidth = 3;
    g.beginPath();
    for (let x = -1.7; x < 1.7; x += 0.018) {
      g.moveTo(X(x), Y(1.2));
      g.lineTo(X(x + 1.2), Y(0));
    }
    g.globalAlpha = 0.45;
    g.stroke();
    g.globalAlpha = 1;
  });

  /** One routed trace through way-points, in scene units. */
  const trace = (pts, width, kind = "copper") =>
    ink(kind, (g) => {
      g.lineWidth = width;
      g.lineJoin = "round";
      g.lineCap = "round";
      g.beginPath();
      pts.forEach(([x, y], i) => (i ? g.lineTo(X(x), Y(y)) : g.moveTo(X(x), Y(y))));
      g.stroke();
    });

  /** A serpentine stretch from a to b, as a length-matched memory line would have. */
  const meander = (a, b2, amp, pitch) => {
    const dx = b2[0] - a[0];
    const dy = b2[1] - a[1];
    const L = Math.hypot(dx, dy);
    const ux = dx / L;
    const uy = dy / L;
    const pts = [a];
    const n = Math.floor(L / pitch);
    for (let i = 0; i < n; i++) {
      const s = (i + 0.5) * pitch;
      const side = i % 2 ? 1 : -1;
      pts.push([a[0] + ux * (s - pitch * 0.25) - uy * amp * side, a[1] + uy * (s - pitch * 0.25) + ux * amp * side]);
      pts.push([a[0] + ux * (s + pitch * 0.25) - uy * amp * side, a[1] + uy * (s + pitch * 0.25) + ux * amp * side]);
    }
    pts.push(b2);
    return pts;
  };

  /**
   * A bus of parallel traces from one edge to another: straight, a 45 degree jog, straight.
   * pitch is in scene units, along the bus's cross direction.
   */
  const bus = (ax, ay, bx, by, n, pitch, width, opts = {}) => {
    const horizontalFirst = opts.horizontalFirst ?? Math.abs(bx - ax) > Math.abs(by - ay);
    for (let i = 0; i < n; i++) {
      const o = (i - (n - 1) / 2) * pitch;
      const a = horizontalFirst ? [ax, ay + o] : [ax + o, ay];
      const e = horizontalFirst ? [bx, by + o] : [bx + o, by];
      const dx = e[0] - a[0];
      const dy = e[1] - a[1];
      const j = Math.min(Math.abs(dx), Math.abs(dy));
      const pts = [a];
      if (horizontalFirst) {
        const run = (Math.abs(dx) - j) * (opts.split ?? 0.5);
        const m1 = [a[0] + Math.sign(dx) * (run + i * pitch * Math.sign(dy) * 0.5), a[1]];
        pts.push(m1, [m1[0] + Math.sign(dx) * j, m1[1] + Math.sign(dy) * j]);
      } else {
        const run = (Math.abs(dy) - j) * (opts.split ?? 0.5);
        const m1 = [a[0], a[1] + Math.sign(dy) * (run + i * pitch * Math.sign(dx) * 0.5)];
        pts.push(m1, [m1[0] + Math.sign(dx) * j, m1[1] + Math.sign(dy) * j]);
      }
      pts.push(e);
      if (opts.meander && i % 3 !== 1) {
        const mid = Math.floor(pts.length / 2);
        const p = pts[mid - 1];
        const q = pts[mid];
        trace([...pts.slice(0, mid - 1), ...meander(p, q, opts.meander, opts.meander * 1.4), ...pts.slice(mid + 1)], width);
      } else trace(pts, width);
    }
  };

  // The signal highways: memory, PCIe, display, USB. Pitches near the real thing at this scale.
  bus(-0.5, 0.56, -0.5, 0.35, 16, 0.011, 4);
  bus(-0.2, 0.56, 0.2, 0.34, 18, 0.0095, 3.4, { meander: 0.009 });
  bus(0.34, 0.54, 0.52, 0.35, 14, 0.0095, 3.4, { meander: 0.008 });
  bus(-0.1, 0.72, 0.1, 0.72, 22, 0.0085, 3, { horizontalFirst: true });
  bus(-0.74, 0.26, -1.6, 0.26, 10, 0.012, 4, { horizontalFirst: true });
  bus(-0.72, 0.1, -1.56, 0.1, 8, 0.012, 3.4, { horizontalFirst: true });
  bus(0.72, 0.28, 0.9, 0.28, 6, 0.012, 4, { horizontalFirst: true });
  bus(0.72, 0.1, 1.2, 0.09, 10, 0.009, 3, { horizontalFirst: true });
  bus(1.1, 0.31, 1.56, 0.31, 7, 0.0085, 3, { horizontalFirst: true });
  bus(-0.72, 0.985, -0.56, 0.86, 7, 0.012, 4);
  bus(0.18, 0.54, 0.18, 0.63, 10, 0.0095, 3.2);
  bus(0.5, 0.97, 0.5, 1.02, 12, 0.0095, 3.2);

  // Short local routing and stitching vias across the open board.
  const vias = [];
  for (let i = 0; i < 26000; i++) {
    const x = b.x0 + R() * (b.x1 - b.x0);
    const y = b.y0 + R() * (b.y1 - b.y0);
    if (!onBoard(x, y) || blocked(x, y)) continue;
    const g = 0.012;
    const px = Math.round(x / g) * g;
    const py = Math.round(y / g) * g;
    const steps = 1 + Math.floor(R() * 4);
    const pts = [[px, py]];
    let dir = Math.floor(R() * 4) * 2;
    for (let s = 0; s < steps; s++) {
      const L = g * (1 + Math.floor(R() * 7));
      const a = (dir * Math.PI) / 4;
      const [lx, ly] = pts[pts.length - 1];
      const nx = lx + Math.cos(a) * L;
      const ny = ly + Math.sin(a) * L;
      if (!onBoard(nx, ny) || blocked(nx, ny)) break;
      pts.push([nx, ny]);
      dir += R() < 0.5 ? 1 : -1;
    }
    if (pts.length > 1 && i % 3 !== 0) trace(pts, R() < 0.2 ? 6 : 3);
    if (R() < 0.55) vias.push(pts[pts.length - 1]);
    if (R() < 0.25) vias.push(pts[0]);
  }
  // A stitching fence along the board's edge.
  for (let x = b.x0 + 0.03; x < b.x1 - 0.02; x += 0.026) {
    vias.push([x, b.y0 + 0.018]);
    if (Math.abs(x) < 0.72) vias.push([x, b.y1 - 0.018]);
    else vias.push([x, 0.317]);
  }
  for (let y = 0.34; y < b.y1 - 0.02; y += 0.026) {
    vias.push([-0.722, y]);
    vias.push([0.722, y]);
  }
  ink("pad", (g) => {
    g.beginPath();
    for (const [x, y] of vias) {
      g.moveTo(X(x) + 5, Y(y));
      g.arc(X(x), Y(y), 5, 0, 7);
    }
    g.fill();
  });
  ink("drill", (g) => {
    g.beginPath();
    for (const [x, y] of vias) {
      g.moveTo(X(x) + 2.2, Y(y));
      g.arc(X(x), Y(y), 2.2, 0, 7);
    }
    g.fill();
  });

  // Footprints: pad rings and courtyards under everything that is placed.
  const courtyard = (x, y, w, d) =>
    ink("silk", (g) => {
      g.lineWidth = 3;
      const c = 0.012;
      const m = 0.009;
      const l = X(x - w / 2 - m);
      const r = X(x + w / 2 + m);
      const t = Y(y + d / 2 + m);
      const u = Y(y - d / 2 - m);
      const k = c * S;
      g.beginPath();
      for (const [cx, cy, sx, sy] of [[l, t, 1, 1], [r, t, -1, 1], [l, u, 1, -1], [r, u, -1, -1]]) {
        g.moveTo(cx + sx * k, cy);
        g.lineTo(cx, cy);
        g.lineTo(cx, cy + sy * k);
      }
      g.stroke();
    });
  const dark = (x, y, w, d) => ink("dark", (g) => g.fillRect(X(x - w / 2), Y(y + d / 2), w * S, d * S));
  for (const c of layout.chips) {
    dark(c.x, c.y, c.w + 0.016, c.d + 0.016);
    courtyard(c.x, c.y, c.w, c.d);
    // The pin-one dot.
    ink("silk", (g) => {
      g.beginPath();
      g.arc(X(c.x - c.w / 2 - 0.016), Y(c.y + c.d / 2 + 0.016), 5, 0, 7);
      g.fill();
    });
  }
  for (const c of layout.chokes) dark(c.x, c.y, 0.09, 0.09);
  for (const s of [...layout.ssd, layout.wifi]) {
    ink("pad", (g) => g.fillRect(X(s.x - s.w / 2) - 6, Y(s.y + s.d * 0.42), 12, s.d * 0.84 * S));
    courtyard(s.x, s.y, s.w, s.d);
  }

  // Ground pads for the screws and test points, the board's bright freckles.
  const pads = [
    [-1.62, 0.3], [-0.7, 1.12], [0.7, 1.12], [1.62, 0.3], [-0.7, 0.36], [0.7, 0.31], [0, 0.075], [-1.62, 0.09], [1.62, 0.09], [-0.06, 0.66], [0.04, 0.84],
  ];
  ink("tin", (g) => {
    g.beginPath();
    for (const [x, y] of pads) {
      g.moveTo(X(x) + 40, Y(y));
      g.arc(X(x), Y(y), 40, 0, 7);
    }
    g.fill();
  });
  ink("pad", (g) => {
    g.beginPath();
    for (let i = 0; i < 700; i++) {
      const x = b.x0 + R() * (b.x1 - b.x0);
      const y = b.y0 + R() * (b.y1 - b.y0);
      if (!onBoard(x, y) || blocked(x, y)) continue;
      g.moveTo(X(x) + 11, Y(y));
      g.arc(X(x), Y(y), 11, 0, 7);
    }
    g.fill();
  });

  // Silkscreen: designators, the board's title block, and a little of the method it is named for.
  ink("silk", (g) => {
    g.textBaseline = "middle";
    const prefixes = ["C", "C", "C", "R", "R", "L", "Q", "D", "TP", "U", "J", "FB"];
    for (let i = 0; i < 2400; i++) {
      const x = b.x0 + R() * (b.x1 - b.x0);
      const y = b.y0 + R() * (b.y1 - b.y0);
      if (!onBoard(x, y) || blocked(x, y)) continue;
      g.save();
      g.translate(X(x), Y(y));
      if (R() < 0.25) g.rotate(-Math.PI / 2);
      g.font = "600 20px " + FONT;
      g.fillText(pick(prefixes) + (1 + Math.floor(R() * 980)), 0, 0);
      g.restore();
    }
    g.textAlign = "left";
    const title = (text, x, y, size, weight = 700, ang = 0) => {
      g.save();
      g.translate(X(x), Y(y));
      g.rotate(ang);
      g.font = weight + " " + size + "px " + FONT;
      g.fillText(text, 0, 0);
      g.restore();
    };
    title("MACHLUME STUDIO", -0.7, 0.325, 58, 800);
    title("ROOFLINE MAINBOARD REV 1.0", -0.7, 0.306, 26, 600);
    title("MEASURE  PREDICT  VERIFY", 0.1, 0.325, 26, 600);
    title("ML-2026-11  LEAD FREE  94V-0", 0.1, 0.306, 22, 500);
    title("J_RAM0", -0.71, 0.05 + 0.03, 24, 700);
    title("J_RAM1", 0.03, 0.05 + 0.03, 24, 700);
    title("M.2 NVME 2280", -1.6, 0.325, 26, 700);
    title("M.2 WLAN", 0.84, 0.325, 26, 700);
    title("M.2 NVME 2242", 1.2, 0.325, 26, 700);
  });

  // Finest layer: a soft mottling in the mask so the gloss is never perfectly even.
  const mottle = rough.g;
  mottle.globalAlpha = 0.06;
  for (let i = 0; i < 1600; i++) {
    mottle.fillStyle = R() < 0.5 ? "#000000" : "#6a0000";
    mottle.beginPath();
    mottle.arc(R() * W, R() * H, 30 + R() * 220, 0, 7);
    mottle.fill();
  }
  mottle.globalAlpha = 1;

  return { pcb_albedo: albedo.c, pcb_rough: rough.c, pcb_height: height.c };
}

/** A flat, wide flex cable: amber polyimide with copper lines. */
function paintFlex() {
  const { c, g } = sheet(1024, 256);
  g.fillStyle = "#d67a12";
  g.fillRect(0, 0, 1024, 256);
  g.strokeStyle = "#f2b45a";
  g.lineWidth = 5;
  for (let y = 12; y < 256; y += 13) {
    g.beginPath();
    g.moveTo(0, y);
    g.lineTo(1024, y);
    g.stroke();
  }
  return { flex: c };
}

/** Chip markings and labels, on dark or pale stock. One canvas each, so each can be sized to its part. */
function paintLabels() {
  const R = rng(77);
  const code = (n) => Array.from({ length: n }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789"[Math.floor(R() * 34)]).join("");

  const chip = (name, lines, opts = {}) => {
    const w = opts.w ?? 1024;
    const h = opts.h ?? 1024;
    const { c, g } = sheet(w, h);
    g.fillStyle = opts.bg ?? "#0e0f10";
    g.fillRect(0, 0, w, h);
    // Laser marking reads as a slightly paler, matte grey.
    g.fillStyle = opts.ink ?? "#8d9094";
    g.textBaseline = "alphabetic";
    let y = opts.top ?? h * 0.3;
    for (const [text, size, weight] of lines) {
      g.font = (weight ?? 700) + " " + size + "px " + FONT;
      g.fillText(text, w * 0.09, y);
      y += size * 1.34;
    }
    g.beginPath();
    g.arc(w * 0.1, h * 0.88, Math.min(w, h) * 0.035, 0, 7);
    g.fill();
    return { name, c };
  };

  /** A little square code, the kind every part carries. Purely decorative noise. */
  const matrix = (g, x, y, s, n = 18) => {
    const q = s / n;
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) {
        const edge = i === 0 || j === n - 1;
        if (edge || R() < 0.48) g.fillRect(x + i * q, y + j * q, q + 0.5, q + 0.5);
      }
  };

  const labels = [
    chip("chip_cpu", [["ML-1", 200, 800], ["ROOFLINE", 96, 700], [code(10), 60, 500], ["TOKYO  2026", 54, 500]]),
    chip("chip_gpu", [["ML-G4", 190, 800], ["RIDGE 24GB", 92, 700], [code(10), 60, 500]]),
    chip("chip_pch", [["ML-P1", 170, 800], [code(9), 70, 600], ["P/N 02-1187", 60, 500]]),
    chip("chip_vram", [["ML DDR7", 96, 800], [code(8), 56, 500], ["18Gbps", 56, 500]], { w: 1024, h: 750, top: 280 }),
    chip("chip_ec", [["EC-9", 170, 800], [code(6), 96, 500]]),
    chip("chip_usb", [["ML-U8", 170, 800], [code(6), 96, 500]]),
    chip("chip_qfn", [["7421", 200, 800], [code(5), 110, 500]]),
    chip("chip_nand", [["ML NAND", 96, 800], ["2TB TLC", 72, 600], [code(8), 56, 500]], { w: 1024, h: 750, top: 280 }),
    chip("chip_ctrl", [["ML-S2", 170, 800], ["NVME 5.0", 84, 600], [code(6), 60, 500]]),
  ];

  // The memory module's sticker.
  {
    const { c, g } = sheet(1400, 600);
    g.fillStyle = "#101214";
    g.fillRect(0, 0, 1400, 600);
    g.fillStyle = "#ffb04a";
    g.fillRect(0, 0, 20, 600);
    g.fillStyle = "#f2f2f2";
    g.font = "800 112px " + FONT;
    g.fillText("MachLume", 70, 150);
    g.font = "700 62px " + FONT;
    g.fillStyle = "#b9bdc2";
    g.fillText("DDR5  SO-DIMM  32 GB", 70, 250);
    g.font = "500 42px " + FONT;
    g.fillText("6400 MT/s  CL32  1.1 V", 70, 320);
    g.fillText("S/N " + code(14), 70, 380);
    g.fillText("Made for measuring", 70, 520);
    g.fillStyle = "#f2f2f2";
    g.fillRect(1020, 110, 300, 300);
    g.fillStyle = "#101214";
    matrix(g, 1040, 130, 260, 22);
    labels.push({ name: "label_ram", c });
  }

  // The SSD's sticker, gold on black.
  {
    const { c, g } = sheet(1600, 440);
    g.fillStyle = "#0b0c0d";
    g.fillRect(0, 0, 1600, 440);
    g.strokeStyle = "#caa24c";
    g.lineWidth = 5;
    g.strokeRect(28, 28, 1544, 384);
    g.fillStyle = "#e7c67d";
    g.font = "800 92px " + FONT;
    g.fillText("LUME NVMe", 70, 150);
    g.font = "600 46px " + FONT;
    g.fillText("PCIe 5.0 x4   2 TB", 70, 226);
    g.font = "500 34px " + FONT;
    g.fillStyle = "#9e8a5b";
    g.fillText("P/N ML-SSD-2T0  S/N " + code(12), 70, 300);
    g.fillText("Do not remove this label", 70, 352);
    g.fillStyle = "#e7c67d";
    matrix(g, 1270, 90, 250, 20);
    labels.push({ name: "label_ssd", c });
  }

  // The Wi-Fi card's shield.
  {
    const { c, g } = sheet(900, 660);
    g.fillStyle = "#c9ccd0";
    g.fillRect(0, 0, 900, 660);
    g.fillStyle = "#1a1b1d";
    g.font = "800 92px " + FONT;
    g.fillText("LUME WLAN", 60, 150);
    g.font = "500 42px " + FONT;
    g.fillText("Wi-Fi 7  +  BT 6.0", 60, 230);
    g.fillText("MAC " + code(12), 60, 300);
    matrix(g, 60, 350, 220, 18);
    g.fillRect(340, 370, 8, 180);
    g.fillRect(360, 370, 3, 180);
    labels.push({ name: "label_wifi", c });
  }

  // Battery wraps: printed foil, with a rating block. One per cell letter.
  for (const L of ["A", "B", "C", "D", "E"]) {
    const { c, g } = sheet(1800, 1320);
    g.fillStyle = "#000000";
    g.fillRect(0, 0, 1800, 1320);
    g.fillStyle = "#ffffff";
    g.font = "800 110px " + FONT;
    g.fillText("LI-ION POLYMER CELL " + L, 110, 220);
    g.font = "600 56px " + FONT;
    g.fillText("11.55 V   8100 mAh   93.5 Wh", 110, 320);
    g.font = "500 40px " + FONT;
    ["ML-BAT-2026 / CELL " + L, "Do not pierce, crush, or expose to fire.", "Do not short the terminals. Keep away from water.", "Not for use outside this machine."].forEach((t, i) => g.fillText(t, 110, 430 + i * 62));
    matrix(g, 1360, 960, 300, 26);
    g.lineWidth = 8;
    g.strokeStyle = "#ffffff";
    g.strokeRect(110, 780, 620, 200);
    g.font = "800 72px " + FONT;
    g.fillText("MACHLUME", 150, 905);
    labels.push({ name: "label_battery_" + L, c });
  }

  // A hub sticker for each fan, and the fan frame's rating print.
  {
    const { c, g } = sheet(1024, 1024);
    g.fillStyle = "#0b0b0c";
    g.fillRect(0, 0, 1024, 1024);
    g.fillStyle = "#ffb04a";
    g.beginPath();
    g.arc(512, 512, 500, 0, 7);
    g.lineWidth = 16;
    g.strokeStyle = "#ffb04a";
    g.stroke();
    g.fillStyle = "#f2f2f2";
    g.textAlign = "center";
    g.font = "800 150px " + FONT;
    g.fillText("LUME", 512, 500);
    g.font = "600 66px " + FONT;
    g.fillText("12 V  0.5 A", 512, 610);
    g.font = "500 50px " + FONT;
    g.fillText("61 BLADE", 512, 690);
    labels.push({ name: "label_fan", c });
  }

  // Warning sticker and tamper seal, for corners of the frame.
  {
    const { c, g } = sheet(640, 300);
    g.fillStyle = "#f4f1e8";
    g.fillRect(0, 0, 640, 300);
    g.fillStyle = "#111";
    g.font = "800 58px " + FONT;
    g.fillText("WARNING", 34, 80);
    g.font = "500 30px " + FONT;
    g.fillText("Only service with the battery", 34, 134);
    g.fillText("disconnected. Hot surface", 34, 172);
    g.fillText("when the fans are running.", 34, 210);
    matrix(g, 480, 170, 110, 14);
    labels.push({ name: "label_warn", c });
  }

  return Object.fromEntries(labels.map((l) => [l.name, l.c]));
}

window.paintAll = async () => {
  await document.fonts.load('800 100px "Archivo"');
  await document.fonts.ready;
  return Object.keys({ ...paintFlex(), ...paintBoard(), ...paintLabels() });
};
window.sheets = {};
window.paintSheet = async (group) => {
  await document.fonts.load('800 100px "Archivo"');
  await document.fonts.ready;
  const made = group === "board" ? paintBoard() : group === "flex" ? paintFlex() : paintLabels();
  window.sheets = made;
  return Object.keys(made);
};
window.readSheet = async (name) => {
  const blob = await new Promise((ok) => window.sheets[name].toBlob(ok, "image/png"));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return btoa(s);
};
`.replace("__LAYOUT__", JSON.stringify(layout));

const browser = await chromium.launch();
const tab = await browser.newPage();
tab.on("pageerror", (e) => console.error("page error:", e.message));
await tab.setContent(`<!doctype html><html><head><style>@font-face { font-family: "Archivo"; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 100 900; font-stretch: 62% 125%; }</style></head><body></body></html>`);
await tab.addScriptTag({ content: painter });

for (const group of ["flex", "labels", "board"]) {
  const names = await tab.evaluate((g) => window.paintSheet(g), group);
  for (const name of names) {
    const b64 = await tab.evaluate((n) => window.readSheet(n), name);
    const path = join(out, `${name}.png`);
    writeFileSync(path, Buffer.from(b64, "base64"));
    console.log(path);
  }
}
await browser.close();
