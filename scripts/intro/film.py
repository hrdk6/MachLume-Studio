"""
Puts one frame of the film into the scene, and renders ranges of it from the command line:

    blender -b laptop.blend -P film.py -- render <out dir> <first> <last> [step] [--scale P] [--samples N] [--device cpu|gpu|both]

Finished frames are skipped, so a stopped render picks up where it left off. The camera, the
lights and the hardware never change; only the liquid and the fans do.
"""
import importlib
import json
import os
import sys
import time

import bpy
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit
import stage

importlib.reload(stage)
import choreo
import liquid
import logofield

importlib.reload(choreo)
importlib.reload(liquid)
importlib.reload(logofield)

SETTLE = 196
RESOLVE_END = 236
FAN_STOP = 74


class Film:
    def __init__(self):
        self.work = kit.WORK
        geom = choreo.default_geometry(stage)
        rng = np.random.default_rng(909)
        self.field = logofield.Field(self.work)
        survey = np.load(os.path.join(self.work, "survey.npz"))
        marks = self.field.uv_points(30000, rng)
        self.plan = choreo.Plan(survey, marks, geom)
        tips = np.array([s.path[-1] for s in self.plan.streams])
        uv = np.stack((tips[:, 0], tips[:, 1] - stage.FRAME_CENTRE.y), 1)
        times = np.array([s.t3 - 3 for s in self.plan.streams])
        self.field.arrival(uv, times, 3.9 * stage.UNIT, np.random.default_rng(11))
        self.spheres, self.glass = liquid.setup()

    def place(self, u, v, h):
        return np.column_stack((u, v + stage.FRAME_CENTRE.y, h))

    def frame(self, f):
        scene = bpy.context.scene
        p, r, v = self.plan.spheres(f)
        # Cycles reads velocity in units a second.
        liquid.set_spheres(self.spheres, p, r, v * stage.FPS)
        verts, faces = self.field.mesh(f, SETTLE, RESOLVE_END, self.place)
        liquid.set_mesh(self.glass, verts, faces)
        set_fans(f)
        scene.frame_set(f)
        return {"spheres": len(p), "logo_verts": len(verts)}


def set_fans(f):
    """The fans turn until the liquid reaches them and seize."""
    w = 0.34
    stop0 = FAN_STOP - 40
    if f <= stop0:
        total = w * f
    else:
        d = min(f, FAN_STOP) - stop0
        n = FAN_STOP - stop0
        total = w * stop0 + w * (d - d * d / (2 * n))
    for i, sign in enumerate((1, -1)):
        o = bpy.data.objects.get(f"fan{i}_impeller")
        if o:
            o.rotation_euler = (0, 0, sign * total + i)


def use_device(scene, device):
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = "ONEAPI" if device != "cpu" else "NONE"
    prefs.refresh_devices()
    for d in prefs.devices:
        d.use = {"cpu": d.type == "CPU", "gpu": d.type == "ONEAPI", "both": True}[device]
    scene.cycles.device = "CPU" if device == "cpu" else "GPU"


def main():
    argv = sys.argv[sys.argv.index("--") + 1 :]
    cmd = argv[0]
    if cmd != "render":
        raise SystemExit("usage: film.py -- render <out dir> <first> <last> [step] [--scale P] [--samples N] [--device cpu|gpu|both]")
    out = argv[1]
    first, last = int(argv[2]), int(argv[3])
    rest = argv[4:]
    step = 1
    if rest and not rest[0].startswith("--"):
        step = int(rest.pop(0))
    opts = dict(zip(rest[0::2], rest[1::2]))
    scene = bpy.context.scene
    r = scene.render
    r.resolution_x = int(opts.get("--width", 1920))
    r.resolution_y = int(opts.get("--height", 1080))
    r.resolution_percentage = int(opts.get("--scale", 100))
    scene.cycles.samples = int(opts.get("--samples", 24))
    scene.cycles.adaptive_threshold = float(opts.get("--threshold", 0.03))
    use_device(scene, opts.get("--device", "cpu"))
    r.use_motion_blur = opts.get("--blur", "1") == "1"
    r.motion_blur_shutter = 0.5
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGB"
    r.image_settings.color_depth = "8"
    r.dither_intensity = 1.0
    os.makedirs(out, exist_ok=True)
    film = Film()
    print("FILM_READY", len(film.plan.streams), flush=True)
    for f in range(first, last + 1, step):
        path = os.path.join(out, f"f{f:04d}.png")
        if os.path.exists(path):
            continue
        t0 = time.time()
        info = film.frame(f)
        t1 = time.time()
        r.filepath = path
        try:
            bpy.ops.render.render(write_still=True)
        except RuntimeError as err:
            # The liquid's heaviest frames can outgrow the GPU's share of memory. The processor
            # has room, so it carries on alone until this Blender exits.
            print(f"CPU_FALLBACK {f}: {err}", flush=True)
            use_device(scene, "cpu")
            bpy.ops.render.render(write_still=True)
        print(f"FRAME {f} setup {t1 - t0:.1f}s render {time.time() - t1:.1f}s {json.dumps(info)}", flush=True)
    print("FILM_DONE", flush=True)


if __name__ == "__main__":
    main()
