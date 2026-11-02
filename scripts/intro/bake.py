"""
Bakes what the app's logo stage needs from the film's last frame, into public/intro:

- plate: the last frame with the logo taken out of sight but its shadow left on the floor, the
  background the live liquid sits on.
- still: the last frame itself, for reduced motion and for browsers without WebGL2.
- matcap: a sphere of the liquid, rendered in place on the floor under the film's own lights, so
  every normal the stage computes finds the colour Cycles gave it.
- field.bin: the logo's level field, as integers (see decodeField in src/ui/intro/plan.ts).

    blender -b laptop.blend -P bake.py -- <out dir> [--samples N] [--device cpu|gpu|both]
"""
import gzip
import os
import sys

import bpy
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import film
import kit
import logofield
import stage

CELLS_PER_PIXEL = 2  # of the frame, in the served field
LO, HI = -60.0, 290.0


def save_webp(scene, path, quality):
    r = scene.render
    r.image_settings.file_format = "WEBP"
    r.image_settings.quality = quality
    r.image_settings.color_mode = "RGB"
    r.filepath = path
    bpy.ops.render.render(write_still=True)


def bake_field(work, out):
    f = logofield.Field(work)
    # The mask's fine steps along a diagonal would show in the stage's highlights, which have no
    # samples to average them away as the film's do. Under a frame pixel's softening clears them.
    psi = logofield.blur(f.psi, 2.4) / (f.unit * f.unit)
    # Sample at the served grid's cell centres.
    h, w = psi.shape
    x0, y0, x1, y1 = f.box
    FIELD_W = (x1 - x0) * CELLS_PER_PIXEL
    FIELD_H = (y1 - y0) * CELLS_PER_PIXEL
    ys = (np.arange(FIELD_H) + 0.5) * h / FIELD_H - 0.5
    xs = (np.arange(FIELD_W) + 0.5) * w / FIELD_W - 0.5
    j = np.clip(ys.astype(np.int32), 0, h - 2)
    i = np.clip(xs.astype(np.int32), 0, w - 2)
    fy = (ys - j)[:, None]
    fx = (xs - i)[None, :]
    top = psi[j][:, i] * (1 - fx) + psi[j][:, i + 1] * fx
    bot = psi[j + 1][:, i] * (1 - fx) + psi[j + 1][:, i + 1] * fx
    grid = top * (1 - fy) + bot * fy
    q = np.round((np.clip(grid, LO, HI) - LO) / (HI - LO) * 65535).astype(np.int64)
    d = q.copy()
    d[:, 1:] = q[:, 1:] - q[:, :-1]
    raw = (d & 0xFFFF).astype("<u2").tobytes()
    path = os.path.join(out, "field.bin")
    with open(path, "wb") as fh:
        fh.write(gzip.compress(raw, 9))
    return {"bytes": os.path.getsize(path), "shape": (FIELD_W, FIELD_H), "box": f.box, "range": (float(grid.min()), float(grid.max()))}


def bake_matcap(scene, out, samples):
    """A sphere half sunk in the floor at the logo's centre, seen straight down through an orthographic lens."""
    R = 0.34
    centre = stage.frame_to_floor(960, 190)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=256, ring_count=128, radius=R, location=centre)
    ball = bpy.context.object
    ball.name = "matcap_ball"
    for p in ball.data.polygons:
        p.use_smooth = True
    ball.data.materials.append(bpy.data.materials["venom"])
    cam_data = bpy.data.cameras.new("matcap")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = 2 * R * 0.992
    cam_data.sensor_fit = "VERTICAL"
    cam = bpy.data.objects.new("matcap", cam_data)
    scene.collection.objects.link(cam)
    cam.location = (centre.x, centre.y, 3.0)
    cam.rotation_euler = (0, 0, 0)
    keep = scene.camera
    scene.camera = cam
    r = scene.render
    r.resolution_x = r.resolution_y = 1024
    r.resolution_percentage = 100
    r.use_motion_blur = False
    scene.cycles.samples = samples
    save_webp(scene, os.path.join(out, "matcap.webp"), 95)
    scene.camera = keep
    bpy.data.objects.remove(ball, do_unlink=True)
    bpy.data.objects.remove(cam, do_unlink=True)


def main():
    argv = sys.argv[sys.argv.index("--") + 1 :]
    out = argv[0]
    opts = dict(zip(argv[1::2], argv[2::2]))
    samples = int(opts.get("--samples", 256))
    os.makedirs(out, exist_ok=True)
    scene = bpy.context.scene
    film.use_device(scene, opts.get("--device", "gpu"))
    print("FIELD", bake_field(kit.WORK, out), flush=True)
    f = film.Film()
    f.frame(stage.FRAMES)
    r = scene.render
    r.resolution_x = int(opts.get("--width", 2560))
    r.resolution_y = int(opts.get("--height", 1440))
    r.resolution_percentage = 100
    r.use_motion_blur = False
    r.dither_intensity = 1.0
    scene.cycles.samples = samples
    save_webp(scene, os.path.join(out, "still.webp"), 97)
    # Out of the camera's sight, still casting its shadow on the floor.
    f.glass.visible_camera = False
    f.spheres.hide_render = True
    save_webp(scene, os.path.join(out, "plate.webp"), 97)
    # Gone altogether: the matcap's mirror must not reflect the logo it will be used to draw.
    f.glass.hide_render = True
    bake_matcap(scene, out, samples)
    print("BAKE_DONE", flush=True)


if __name__ == "__main__":
    main()
