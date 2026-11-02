"""
The liquid's choreography, as plain numpy from a fixed seed: no Blender in here, so a frame can be
worked out anywhere and the same input always gives the same film.

The liquid comes up on every part as sweat beads and pools. Each pool then lets go a stream, a body
with a head and a tail moving along one long path: it flows over the hardware, across the boards and
round the fans, and gathers with its neighbours at one of the outlets around the chassis's upper
edge. There the streams rise off the hardware, run through the air above it, glide down onto the
floor below the logo and fan out into its letters. Every stream reaches its outlet in the same stretch
of the film, so the far parts set off first and the flow builds on its way up.

Speed is set along the path: slow on the surface, quick in the air, easing onto the floor. Flow is
conserved along a stream, so its radius goes as one over the square root of the speed there, which
is what makes it read as a liquid. A stream stays round and full, and only its last stretch narrows
to a point. Everything has drained into the logo before the film ends.
"""
import math

import numpy as np

FIRST_BEAD = 24  # the first frame anything appears
VEIN = 0.03  # how thick a stream may get on the surface
TIP = 0.3  # how much of a stream, from its head, narrows to the point
TINY = 0.0024  # spheres under this are smaller than a voxel, and would fall apart into specks

# Where the streams leave the hardware, left to right around its upper edge, in plan.
OUTLETS = (
    (-1.62, 0.08),
    (-1.6, 0.6),
    (-1.38, 1.02),
    (-0.92, 1.08),
    (-0.46, 1.1),
    (0.0, 1.1),
    (0.46, 1.1),
    (0.92, 1.08),
    (1.38, 1.02),
    (1.6, 0.6),
    (1.62, 0.08),
)

TAU = 2 * math.pi


def smooth(x):
    x = np.clip(x, 0.0, 1.0)
    return x * x * (3 - 2 * x)


def smoother(x):
    x = np.clip(x, 0.0, 1.0)
    return x * x * x * (x * (6 * x - 15) + 10)


class Heights:
    """Bilinear lookup of the surveyed heights, softened so streams drape over edges instead of stepping."""

    def __init__(self, xs, ys, h, passes=2):
        self.x0, self.y0 = float(xs[0]), float(ys[0])
        self.step = float(xs[1] - xs[0])
        self.h = np.asarray(h, dtype=np.float64)
        for _ in range(passes):
            a = self.h
            self.h = (np.roll(a, 1, 0) + np.roll(a, -1, 0) + np.roll(a, 1, 1) + np.roll(a, -1, 1) + 4 * a) / 8

    def __call__(self, x, y):
        fx = np.clip((np.asarray(x, dtype=np.float64) - self.x0) / self.step, 0, self.h.shape[1] - 1.001)
        fy = np.clip((np.asarray(y, dtype=np.float64) - self.y0) / self.step, 0, self.h.shape[0] - 1.001)
        i = fx.astype(np.int32)
        j = fy.astype(np.int32)
        fx = fx - i
        fy = fy - j
        return (self.h[j, i] * (1 - fx) + self.h[j, i + 1] * fx) * (1 - fy) + (self.h[j + 1, i] * (1 - fx) + self.h[j + 1, i + 1] * fx) * fy


def flow(p, outlets, phase):
    """The direction of flow at plan positions p: to the nearest outlet, meandering until it is close."""
    d = outlets[None, :, :] - p[:, None, :]
    dist = np.linalg.norm(d, axis=2)
    near = np.argmin(dist, axis=1)
    idx = np.arange(len(p))
    to = d[idx, near]
    to /= np.maximum(np.linalg.norm(to, axis=1, keepdims=True), 1e-6)
    wig = np.stack(
        (
            np.sin(p[:, 1] * 6.7 + phase) + 0.25 * np.sin(p[:, 0] * 15.0 + p[:, 1] * 9.0 + phase * 2.1),
            np.cos(p[:, 0] * 6.1 - phase) + 0.25 * np.cos(p[:, 1] * 13.0 - p[:, 0] * 8.0 + phase * 1.3),
        ),
        1,
    )
    v = to + 0.55 * wig * np.minimum(dist[idx, near] / 0.35, 1.0)[:, None]
    return v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-6), near, dist[idx, near]


def resample(path, step):
    seg = np.linalg.norm(np.diff(path, axis=0), axis=1)
    s = np.concatenate(([0.0], np.cumsum(seg)))
    n = max(int(s[-1] / step) + 2, 3)
    t = np.linspace(0, s[-1], n)
    return np.stack([np.interp(t, s, path[:, k]) for k in range(3)], 1), float(s[-1])


def frames_for(path):
    t = np.gradient(path, axis=0)
    t /= np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-9)
    ref = np.tile(np.array([0.05, -0.08, 0.99]), (len(path), 1))
    side = np.cross(t, ref)
    side /= np.maximum(np.linalg.norm(side, axis=1, keepdims=True), 1e-9)
    up = np.cross(side, t)
    return t, side, up


class Stream:
    __slots__ = ("path", "length", "step", "k1", "k2", "arc", "v", "T", "t0", "t1", "t2", "t3", "delay", "q", "rmax", "vein", "phase", "site", "t", "side", "up", "wob")


class Plan:
    """Everything decided once, from the survey and the logo: sites, outlets, paths and timing."""

    def __init__(self, survey, logo_points, geom, seed=2611):
        rng = np.random.default_rng(seed)
        self.geom = geom
        self.cy = geom["centre_y"]
        s = survey
        names = [str(n) for n in s["names"]]
        self.height = Heights(s["xs"], s["ys"], s["h"])
        self.logo = logo_points  # Nx2 (u, v) on the floor, from the frame's centre, inside the shapes
        pid = s["pid"]
        xs, ys, h, nz = s["xs"], s["ys"], s["h"], s["nz"]
        jj, ii = np.nonzero((h > 0.02) & (nz > 0.6))
        ids = pid[jj, ii]
        # A site's chance goes by part, so a small chip is not lost to a large one.
        counts = np.bincount(ids, minlength=len(names))
        weights = np.zeros(len(names))
        for i, n in enumerate(names):
            weights[i] = 0.0 if counts[i] == 0 or n.startswith("chassis") else (10 + counts[i]) ** 0.55
        p = weights[ids] / np.maximum(counts[ids], 1)
        p = p / p.sum()
        pick = rng.choice(len(ii), size=geom["sites"], replace=False, p=p)
        self.site_xy = np.stack((xs[ii[pick]] + rng.uniform(-0.002, 0.002, len(pick)), ys[jj[pick]] + rng.uniform(-0.002, 0.002, len(pick))), 1)
        self.site_R = rng.uniform(0.028, 0.092, len(pick)) * (0.75 + 0.25 * rng.random(len(pick)))
        self.site_birth = np.zeros(len(pick))
        self.outlets = np.array(OUTLETS) + rng.uniform(-0.03, 0.03, (len(OUTLETS), 2))
        self.streams = []
        self._arcs(rng)
        self._build_streams(rng)
        self._beads(rng, s, jj, ii, p)

    # ----- planning -----

    def floor(self, uv, lift=0.0):
        """Floor points (u right, v up the frame, from its centre) to the world."""
        uv = np.asarray(uv, dtype=np.float64)
        z = np.full(uv.shape[:-1] + (1,), lift)
        return np.concatenate((uv[..., 0:1], uv[..., 1:2] + self.cy, z), -1)

    def _crawl(self, rng):
        """Every site's plan path to its outlet, walked through the flow together."""
        step = 0.012
        p = self.site_xy.copy()
        phase = rng.uniform(0, TAU, len(p))
        paths = [[q.copy()] for q in p]
        home = np.full(len(p), -1)
        for _ in range(520):
            live = home < 0
            if not live.any():
                break
            v, near, dist = flow(p[live], self.outlets, phase[live])
            p[live] += v * step
            for k, i in enumerate(np.nonzero(live)[0]):
                paths[i].append(p[i].copy())
                if dist[k] < 0.03:
                    home[i] = near[k]
        # A stream still out when the walk ends goes straight to the nearest outlet.
        for i in np.nonzero(home < 0)[0]:
            home[i] = int(np.argmin(np.linalg.norm(self.outlets - p[i], axis=1)))
            paths[i].append(self.outlets[home[i]].copy())
        return [(np.array(q), int(h)) for q, h in zip(paths, home)]

    def _arcs(self, rng):
        """One arc per outlet: the way its streams go up over the hardware, spread across the logo's width."""
        n = len(self.outlets)
        lo, hi = self.logo[:, 0].min(), self.logo[:, 0].max()
        bottom = self.logo[:, 1].min()
        self.arcs = []
        for rank, o in enumerate(self.outlets):
            u = lo + (hi - lo) * (rank + 0.5) / n + rng.uniform(-0.06, 0.06)
            land = np.array((u, bottom - rng.uniform(0.04, 0.16)))
            p0 = np.array((o[0], o[1], float(self.height(o[:1], o[1:])[0]) + 0.012))
            p3 = self.floor(land, 0.014)
            out = (p3 - p0)[:2]
            reach = float(np.linalg.norm(out))
            out /= reach
            # It stays low: the camera looks in from below the frame, so anything higher would seem to
            # overshoot the logo and fall back. It comes in heading up the frame, to glide onto the
            # floor and run on into the letters without an elbow.
            way = out + np.array((0.0, 1.0))
            way /= np.linalg.norm(way)
            p1 = p0 + np.array((*(out * reach * 0.34), 0.1 + 0.13 * reach + rng.uniform(0.0, 0.08)))
            p2 = p3 + np.array((*(-way * reach * 0.34), 0.05 + 0.05 * reach))
            ts = np.linspace(0, 1, 90)[:, None]
            arc = (1 - ts) ** 3 * p0 + 3 * (1 - ts) ** 2 * ts * p1 + 3 * (1 - ts) * ts**2 * p2 + ts**3 * p3
            seed = rng.uniform(0, TAU)
            env = np.sin(ts * math.pi) ** 1.1
            arc = arc + (0.03 + 0.05 * reach) * env * np.column_stack(
                (
                    np.sin(ts[:, 0] * 6.4 + seed) + 0.45 * np.sin(ts[:, 0] * 13.0 + seed * 1.9),
                    0.5 * np.sin(ts[:, 0] * 4.7 - seed * 0.7),
                    0.5 * np.cos(ts[:, 0] * 5.6 + seed * 1.3),
                )
            )
            t, side, up = frames_for(arc)
            self.arcs.append((arc, side, up, land, way))

    def _build_streams(self, rng):
        g = self.geom
        logo = self.logo
        for i, (plan, outlet) in enumerate(self._crawl(rng)):
            R = self.site_R[i]
            z = self.height(plan[:, 0], plan[:, 1]) + 0.004
            surface = np.column_stack((plan, z))
            arc, side, up, land, way = self.arcs[outlet]
            # A stream rides inside its arc, a little off the centre line.
            ang = rng.uniform(0, TAU)
            off = rng.uniform(0.0, 0.016)
            ts = np.linspace(0, 1, len(arc))[:, None]
            aerial = arc + (side * math.cos(ang) + up * math.sin(ang)) * off * np.sin(ts * math.pi) ** 0.5
            aerial[0] = surface[-1]
            # On the floor: a river delta, fanning out from the landing into the letters above it.
            cand = rng.integers(0, len(logo), 40)
            tgt = logo[cand[np.argmin(np.abs(logo[cand, 0] - land[0]) + rng.uniform(0, 0.55, len(cand)))]]
            bend = land + way * rng.uniform(0.1, 0.2) + rng.normal(0, 0.02, 2)
            n3 = max(int(np.linalg.norm(tgt - land) / 0.01), 8)
            ss = np.linspace(0, 1, n3)[:, None]
            run = (1 - ss) ** 2 * (land + rng.normal(0, 0.012, 2)) + 2 * (1 - ss) * ss * bend + ss**2 * tgt
            # A slow meander, so no stream runs dead straight.
            d = np.gradient(run, axis=0)
            d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-9)
            run = run + np.column_stack((-d[:, 1], d[:, 0])) * rng.uniform(-0.06, 0.06) * np.sin(ss * TAU * rng.uniform(0.6, 1.1)) * np.sin(ss * math.pi)
            gl = self.floor(run, 0.014)
            path, L = resample(np.concatenate((surface, aerial[1:], gl[1:])), 0.008)
            s = Stream()
            s.path = path
            s.length = L
            s.step = L / (len(path) - 1)
            s.k1 = float(np.sum(np.linalg.norm(np.diff(surface, axis=0), axis=1)))
            s.k2 = s.k1 + float(np.sum(np.linalg.norm(np.diff(aerial, axis=0), axis=1)))
            # Its speed all the way along, and from that when it passes each point.
            s.arc = np.linspace(0, L, len(path))
            over = rng.uniform(0.026, 0.038) * (0.85 + 0.25 * s.k1)
            air = rng.uniform(0.1, 0.15)
            ground = rng.uniform(0.05, 0.07)
            v = over + (air - over) * smooth((s.arc - s.k1 + 0.1) / 0.45) + (ground - air) * smooth((s.arc - s.k2 + 0.12) / 0.3)
            s.v = v * (0.35 + 0.65 * smooth(s.arc / 0.12)) * (1 - 0.55 * smooth((s.arc - (L - 0.16)) / 0.16))
            s.T = np.concatenate(([0.0], np.cumsum(s.step / (0.5 * (s.v[1:] + s.v[:-1])))))
            # Every stream reaches its outlet in one stretch of the film, so the far parts go first.
            to_outlet = float(np.interp(s.k1, s.arc, s.T))
            s.t0 = max(g["launch"] + rng.uniform(-24, 20) - to_outlet, FIRST_BEAD + rng.uniform(12, 26))
            s.t1 = s.t0 + to_outlet
            s.t2 = s.t0 + float(np.interp(s.k2, s.arc, s.T))
            s.t3 = s.t0 + float(s.T[-1])
            s.delay = rng.uniform(28, 42)
            s.q = rng.uniform(0.7, 1.3) * (0.6 + R / 0.05 * 0.4) * g["flow"]
            s.rmax = 0.036 + 0.18 * R
            s.vein = rng.uniform(0.016, VEIN)
            s.phase = rng.uniform(0, TAU)
            s.site = i
            s.t, s.side, s.up = frames_for(path)
            s.wob = rng.uniform(0.004, 0.009)
            self.streams.append(s)
            self.site_birth[i] = max(s.t0 - rng.uniform(16, 44), FIRST_BEAD)

    def _beads(self, rng, survey, jj, ii, p):
        """The sweat: thousands of tiny beads across every part, coming up at random."""
        g = self.geom
        n = g["beads"]
        pick = rng.choice(len(ii), size=n, replace=True, p=p)
        xs, ys = survey["xs"], survey["ys"]
        x = xs[ii[pick]] + rng.uniform(-0.003, 0.003, n)
        y = ys[jj[pick]] + rng.uniform(-0.003, 0.003, n)
        self.bead_pos = np.column_stack((x, y, self.height(x, y)))
        self.bead_r = rng.uniform(0.0048, 0.0165, n) * (0.7 + 0.8 * rng.random(n) ** 3)
        self.bead_t0 = FIRST_BEAD - 6 + rng.random(n) ** 0.9 * (g["birth_span"] + 26)
        self.bead_t1 = g["launch"] + rng.uniform(-14, 34, n)
        self.bead_phase = rng.uniform(0, TAU, n)

    # ----- one frame -----

    @staticmethod
    def _progress(s):
        """How far along its path a stream's head is, as a function of the frame."""

        def pos(tt):
            return np.interp(np.asarray(tt, dtype=float) - s.t0, s.T, s.arc)

        return pos

    def spheres(self, frame):
        """All the spheres at this frame: positions, radii and velocities in units per frame."""
        t = float(frame)
        ps, rs, vs = [], [], []
        for s in self.streams:
            if t <= s.t0:
                continue
            pos = self._progress(s)
            head = float(pos(t))
            tail = float(pos(t - s.delay))
            if tail >= s.length - 1e-3 or head <= tail + 1e-4:
                continue
            # Packed tighter towards the head, so the point is a clean taper and not a row of beads.
            n = min(int((head - tail) / 0.0034) + 2, 800)
            u = 1 - (1 - np.linspace(0, 1, n)) ** 1.6
            arc = tail + (head - tail) * u
            speed = np.interp(arc, s.arc, s.v)
            r = np.sqrt(s.q / speed)
            # Swells running along it with the flow, which is what the eye reads as flowing.
            r = r * (1 + 0.14 * np.sin(arc * 9.0 - t * 0.8 + s.phase)) * (1 + 0.05 * np.sin(arc * 37.0 + t * 0.3 + 2.0 * s.phase))
            surf0 = 1 - smooth((arc - s.k1 + 0.06) / 0.2)
            # On the hardware it starts thin and gathers as it goes.
            vein = s.vein * (0.45 + 0.55 * smooth(arc / max(s.k1, 0.2)))
            r = np.clip(r, 0.004, s.rmax * (1 - surf0) + vein * surf0)
            # A stream on the floor is thinner than it was in the air.
            r = r * (1 - 0.45 * smooth((arc - s.k2 + 0.1) / 0.3))
            # Round all along, then a long slim taper to a point at the head, which closes up as the
            # head comes home so the stream reaches its mark in full. A soft parting at the tail.
            taper = np.clip(TIP * (head - tail), 0.05, 0.6) * np.clip((s.length - head) / 0.3, 0.1, 1.0)
            d = np.minimum(1.0, (head - arc) / taper)
            r = r * d**1.25 * np.minimum(1.0, u / 0.1 + 0.1) ** 0.6
            # Close to its mark it melts into the logo.
            r = r * (1 - smooth((arc - (s.length - 0.05)) / 0.05))
            f = np.clip(arc / s.step, 0, len(s.path) - 1.001)
            i = f.astype(np.int32)
            w = (f - i)[:, None]
            p = s.path[i] * (1 - w) + s.path[i + 1] * w
            # Whip: waves running down the airborne stretch only.
            air = smooth((arc - s.k1) / 0.25) * (1 - smooth((arc - (s.k2 - 0.2)) / 0.2))
            wa = (np.sin(arc * 8.0 - t * 0.7 + s.phase) + 0.3 * np.sin(arc * 17.0 - t * 0.5 + s.phase * 1.7)) * air * s.wob * 3.2
            wb = np.cos(arc * 7.0 - t * 0.6 + s.phase * 0.7) * air * s.wob * 2.4
            surf = 1 - smooth((arc - s.k1 + 0.02) / 0.05)
            # The point curls as it goes, so it reads as a live tip and not a spike.
            wa = wa + np.sin(arc * 7.0 - t * 0.33 + s.phase * 2.3) * (1 - d) ** 2 * (1 - surf) * 0.055
            p = p + s.side[i] * wa[:, None] + s.up[i] * wb[:, None]
            # On the hardware: lifted so the stream sits on the surface instead of sinking through it.
            p[:, 2] += r * 0.3 * surf
            v = s.t[i] * speed[:, None]
            keep = r > TINY
            ps.append(p[keep])
            rs.append(r[keep])
            vs.append(v[keep])
        # Pools, swelling at each site and draining into their streams.
        P, R, V = self._pools(t)
        if len(P):
            ps.append(P)
            rs.append(R)
            vs.append(V)
        # Sweat.
        grow = smooth((t - self.bead_t0) / 16.0) * (1 - smooth((t - self.bead_t1) / 26.0))
        on = grow > 0.02
        if on.any():
            r = self.bead_r[on] * grow[on] ** 0.6 * (1 + 0.1 * np.sin(t * 0.13 + self.bead_phase[on]))
            p = self.bead_pos[on].copy()
            p[:, 2] += r * 0.28
            ps.append(p)
            rs.append(r)
            vs.append(np.zeros_like(p))
        if not ps:
            return np.zeros((0, 3)), np.zeros(0), np.zeros((0, 3))
        return np.concatenate(ps), np.concatenate(rs), np.concatenate(vs)

    def _pools(self, t):
        ps, rs, vs = [], [], []
        for s in self.streams:
            b = self.site_birth[s.site]
            if t < b:
                continue
            drained = float(smooth(self._progress(s)(t - s.delay) / 0.1))
            R = self.site_R[s.site] * float(smoother((t - b) / 32.0)) * (1 - drained) * (1 + 0.05 * math.sin(t * 0.14 + s.phase))
            if R < 0.005:
                continue
            k = 9
            rng = np.random.default_rng(s.site + 5000)
            ang = rng.uniform(0, TAU, k)
            rad = np.sqrt(rng.uniform(0, 1, k)) * 0.72
            spin = rng.uniform(-1, 1, k)
            r = R * rng.uniform(0.34, 0.6, k)
            xy = self.site_xy[s.site]
            ox = xy[0] + np.cos(ang + 0.02 * t * spin) * rad * R
            oy = xy[1] + np.sin(ang + 0.02 * t * spin) * rad * R
            p = np.column_stack((ox, oy, self.height(ox, oy) + r * 0.08))
            ps.append(p)
            rs.append(r)
            vs.append(np.zeros_like(p))
        if not ps:
            return [], [], []
        return np.concatenate(ps), np.concatenate(rs), np.concatenate(vs)


def default_geometry(stage):
    """The numbers the plan needs from the stage, as plain values."""
    return {
        "centre_y": float(stage.FRAME_CENTRE.y),
        "sites": 170,
        "beads": 2200,
        "birth_span": 70,
        "launch": 118,
        "flow": 0.00025,
    }
