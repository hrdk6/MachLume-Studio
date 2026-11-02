"""
The logo as a liquid surface. The 8K mask is softened the way surface tension would soften it, then
inflated: solving Poisson's equation over the shape gives a field psi whose square root is the
height of a drop with that outline, a true semicircle across a stroke and a little fuller where
strokes meet. Above zero is liquid, below zero is glass, so moving the level moves the shoreline.

The web stage uses this same psi, so the logo at rest matches the last frame of the film.
Plain numpy: nothing here needs Blender except reading the PNG, done once by prepare().
"""
import json
import os

import numpy as np

SCALE = 3  # grid cells per pixel of the 1920 by 1080 frame
SIGMA = 2.6  # how far surface tension rounds the type, in frame pixels
HEIGHT = 0.78  # the drop's height against a half-round
EDGE_PX = 1.7  # softens the contact line, in frame pixels


def box_blur(a, r, axis):
    if r < 1:
        return a
    c = np.cumsum(a, axis=axis, dtype=np.float64)
    n = a.shape[axis]
    pad = np.take(c, [0], axis=axis) * 0
    c = np.concatenate((pad, c), axis=axis)
    hi = np.clip(np.arange(n) + r + 1, 0, n)
    lo = np.clip(np.arange(n) - r, 0, n)
    out = np.take(c, hi, axis=axis) - np.take(c, lo, axis=axis)
    shape = [1, 1]
    shape[axis] = n
    return (out / (hi - lo).reshape(shape)).astype(np.float32)


def blur(a, sigma):
    """A close approximation of a Gaussian: three box passes each way."""
    if sigma <= 0:
        return a
    r = max(int(round(((sigma * sigma * 12 / 3 + 1) ** 0.5 - 1) / 2)), 1)
    out = a
    for _ in range(3):
        out = box_blur(box_blur(out, r, 0), r, 1)
    return out


def relax(u, inside, h, sweeps):
    for _ in range(sweeps):
        n = np.zeros_like(u)
        n[1:, :] += u[:-1, :]
        n[:-1, :] += u[1:, :]
        n[:, 1:] += u[:, :-1]
        n[:, :-1] += u[:, 1:]
        u = np.where(inside, (n + h * h) * 0.25, 0.0)
    return u


def poisson(inside, cell):
    """Solves del^2 u = -1 inside the shape, u = 0 at its edge, coarse to fine."""
    levels = [(inside, cell)]
    while min(levels[-1][0].shape) > 120 and len(levels) < 6:
        m, c = levels[-1]
        h, w = (m.shape[0] // 2) * 2, (m.shape[1] // 2) * 2
        m = m[:h, :w]
        coarse = (m[0::2, 0::2].astype(np.float32) + m[1::2, 0::2] + m[0::2, 1::2] + m[1::2, 1::2]) >= 2
        levels.append((coarse, c * 2))
    u = None
    sweeps = [28, 40, 70, 140, 300, 900]
    for depth, (m, c) in reversed(list(enumerate(levels))):
        if u is None:
            u = np.zeros(m.shape, dtype=np.float32)
        else:
            f = np.repeat(np.repeat(u, 2, 0), 2, 1)
            pad = np.zeros(m.shape, dtype=np.float32)
            pad[: f.shape[0], : f.shape[1]] = f[: m.shape[0], : m.shape[1]]
            # A smoothing pass hides the blocks of the upsample.
            u = pad
        u = relax(u, m, c, sweeps[min(depth, len(sweeps) - 1)])
    return u


def prepare(work, read_png, unit):
    """
    Turns the 8K mask into the logo's fields and saves them. read_png(path) returns the image's red
    channel as a float array, top row first. unit is scene units per frame pixel.
    """
    meta = json.load(open(os.path.join(work, "logo", "lockup.json"), encoding="utf8"))
    src = read_png(os.path.join(work, "logo", "lockup-all.png"))
    k = meta["scale"]
    ys, xs = np.nonzero(src > 0.5)
    pad = 48  # frame pixels of glass around the logo, for the shoreline to move in
    x0 = int(xs.min() / k) - pad
    x1 = int(xs.max() / k) + pad
    y0 = max(int(ys.min() / k) - pad, 0)
    y1 = min(int(ys.max() / k) + pad, 1080)
    crop = src[y0 * k : y1 * k, x0 * k : x1 * k]
    # Down to the working grid, then soften.
    a = crop
    if k != SCALE:
        h = crop.shape[0] * SCALE // k
        w = crop.shape[1] * SCALE // k
        yi = np.minimum((np.arange(h) + 0.5) * k / SCALE, crop.shape[0] - 1).astype(np.int32)
        xi = np.minimum((np.arange(w) + 0.5) * k / SCALE, crop.shape[1] - 1).astype(np.int32)
        a = crop[yi][:, xi]
    a = a.astype(np.float32)
    phi = blur(a, SIGMA * SCALE)
    inside = phi > 0.5
    cell = unit / SCALE
    u = poisson(inside, cell)
    u = blur(u, 1.0) * inside  # irons out the last of the grid
    # Below the shoreline, psi keeps falling, gently and then faster, so a raised level walks outwards.
    wide = blur(a, 11.0 * SCALE)
    mean_half = 10.0 * unit
    near = mean_half * SIGMA * unit * 2.5066 * (0.5 - phi)
    far = 0.8 * mean_half * 11.0 * unit * 2.5066 * (0.5 - wide)
    psi = np.where(inside, u, -near - np.maximum(far, 0.0))
    out = os.path.join(work, "logo", "field.npz")
    np.savez_compressed(out, psi=psi.astype(np.float32), box=np.array((x0, y0, x1, y1)), cell=cell, unit=unit)
    return {"shape": psi.shape, "box": (x0, y0, x1, y1), "peak_px": float(psi.max() / unit**2), "low_px": float(psi.min() / unit**2), "inside": float(inside.mean())}


class Field:
    """The prepared logo, and the arithmetic for one frame's liquid on the glass."""

    def __init__(self, work):
        f = np.load(os.path.join(work, "logo", "field.npz"))
        self.psi = f["psi"]
        self.box = [int(v) for v in f["box"]]
        self.cell = float(f["cell"])
        self.unit = float(f["unit"])
        self.edge = EDGE_PX * self.unit
        h, w = self.psi.shape
        x0, y0, x1, y1 = self.box
        # Grid nodes in frame pixels.
        self.px = x0 + (np.arange(w) + 0.5) / SCALE
        self.py = y0 + (np.arange(h) + 0.5) / SCALE

    def uv_points(self, n, rng):
        """n random spots inside the logo, as (u, v) on the glass from the frame's centre."""
        ys, xs = np.nonzero(self.psi > 18.0 * self.unit**2)
        i = rng.integers(0, len(xs), n)
        return np.stack(((self.px[xs[i]] - 960.0) * self.unit, (540.0 - self.py[ys[i]]) * self.unit), 1)

    def arrival(self, marks, times, speed, rng):
        """
        When the liquid reaches each cell: each mark (u, v) floods outward from its own arrival time
        at `speed` units a frame. Worked out on a coarse grid and enlarged, with a lumpy front.
        """
        h, w = self.psi.shape
        step = 12
        gy = (self.py[step // 2 :: step] * -1 + 540.0) * self.unit
        gx = (self.px[step // 2 :: step] - 960.0) * self.unit
        U, V = np.meshgrid(gx, gy)
        T = np.full(U.shape, 1e9, dtype=np.float64)
        for (mu, mv), t in zip(marks, times):
            d = np.hypot(U - mu, V - mv)
            T = np.minimum(T, t + d / speed)
        # Lumps, so the front never reads as circles.
        lumps = blur(rng.standard_normal(T.shape).astype(np.float32), 3.0)
        lumps = lumps / max(float(lumps.std()), 1e-6)
        T = T + 3.5 * lumps
        yi = (np.arange(h) / step).clip(0, T.shape[0] - 1.001)
        xi = (np.arange(w) / step).clip(0, T.shape[1] - 1.001)
        j = yi.astype(np.int32)
        i = xi.astype(np.int32)
        fy = (yi - j)[:, None].astype(np.float32)
        fx = (xi - i)[None, :].astype(np.float32)
        T = T.astype(np.float32)
        top = T[j][:, i] * (1 - fx) + T[j][:, i + 1] * fx
        bot = T[j + 1][:, i] * (1 - fx) + T[j + 1][:, i + 1] * fx
        self.T = top * (1 - fy) + bot * fy
        self.lump_seed = rng.integers(0, 1 << 30)

    def noise(self, frame):
        """Slow lumps across the logo: two sheets of noise that drift and trade places."""
        h, w = self.psi.shape
        out = np.zeros((h, w), dtype=np.float32)
        y = (np.arange(h) / h * 6.0).astype(np.float32)[:, None]
        x = (np.arange(w) / h * 6.0).astype(np.float32)[None, :]
        t = frame * 0.035
        for kx, ky, ph in ((3.1, 2.3, 0.3), (5.3, 4.1, 1.7), (9.1, 7.3, 2.9), (13.7, 9.1, 4.1)):
            out += (np.sin(x * kx + t * ph + ph) * np.sin(y * ky - t * (ph + 0.7) + 2 * ph)).astype(np.float32) * (2.6 / kx)
        return out / 1.6

    def level(self, frame, settle, resolve_end):
        """
        psi for this frame: flooded to where the liquid has reached, lumpy and swollen until it
        settles. `settle` is the frame the surface starts to calm, resolve_end when it is perfectly still.
        """
        t = float(frame)
        calm = np.clip((t - settle) / (resolve_end - settle), 0.0, 1.0)
        calm = calm * calm * (3 - 2 * calm)
        u2 = self.unit**2
        swell = (1 - calm) * 36.0 * u2
        wob = (1 - calm) ** 1.5 * 24.0 * u2
        ring = 12.0 * u2 * np.exp(-max(t - settle, 0) / 12.0) * np.cos((t - settle) * 0.42) * (1 - calm)
        value = self.psi + swell + ring + wob * self.noise(frame)
        reach = (t - self.T) * 36.0 * u2
        # A smooth minimum of the two, so the flood's front is round.
        k = 30.0 * u2
        h = np.clip(0.5 + 0.5 * (reach - value) / k, 0.0, 1.0)
        return reach * (1 - h) + value * h - k * h * (1 - h)

    def height(self, level):
        pos = np.maximum(level, 0.0)
        return HEIGHT * (np.sqrt(2.0 * pos + self.edge * self.edge) - self.edge)

    def mesh(self, frame, settle, resolve_end, place):
        """
        This frame's surface: triangles only where there is liquid, with the shoreline's vertices
        walked onto the exact contour. place(u, v, height) maps to the world.
        """
        lv = self.level(frame, settle, resolve_end)
        wet = lv > 0
        if not wet.any():
            return np.zeros((0, 3)), np.zeros((0, 4), dtype=np.int32)
        # A cell is live if any corner is wet.
        cell_live = wet[:-1, :-1] | wet[1:, :-1] | wet[:-1, 1:] | wet[1:, 1:]
        used = np.zeros_like(wet)
        used[:-1, :-1] |= cell_live
        used[1:, :-1] |= cell_live
        used[:-1, 1:] |= cell_live
        used[1:, 1:] |= cell_live
        jj, ii = np.nonzero(used)
        index = np.full(wet.shape, -1, dtype=np.int32)
        index[jj, ii] = np.arange(len(jj))
        h = self.height(lv)
        c = 1.0 / SCALE
        x = self.px[ii].astype(np.float64)
        y = self.py[jj].astype(np.float64)
        # Dry vertices step along the gradient to the shoreline, and tuck just under the glass.
        dry = ~wet[jj, ii]
        if dry.any():
            jd, id_ = jj[dry], ii[dry]
            gx = (lv[jd, np.minimum(id_ + 1, lv.shape[1] - 1)] - lv[jd, np.maximum(id_ - 1, 0)]) / (2 * c)
            gy = (lv[np.minimum(jd + 1, lv.shape[0] - 1), id_] - lv[np.maximum(jd - 1, 0), id_]) / (2 * c)
            g2 = np.maximum(gx * gx + gy * gy, 1e-16)
            step = np.clip(-lv[jd, id_] / g2, 0, 1e9)
            mx = np.clip(gx * step, -c, c)
            my = np.clip(gy * step, -c, c)
            x[dry] += mx
            y[dry] += my
        z = h[jj, ii].astype(np.float64)
        z[dry] = -0.0006
        verts = place((x - 960.0) * self.unit, (540.0 - y) * self.unit, z)
        cj, ci = np.nonzero(cell_live)
        faces = np.stack((index[cj + 1, ci], index[cj + 1, ci + 1], index[cj, ci + 1], index[cj, ci]), 1)
        return verts, faces
