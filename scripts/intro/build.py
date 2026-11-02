"""
Builds the whole scene from nothing and saves it: the laptop, the studio, the survey of the laptop's
surfaces and the logo's field. The textures and the lockup must already be in the work folder.

    INTRO_WORK=<work folder> blender -b --factory-startup -P scripts/intro/build.py -- <out.blend>

--stage rebuilds only the studio and the logo's field in an existing file, for lighting and framing.
"""
import os
import sys

import bpy
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hardware
import kit
import logofield
import stage
import survey


def read_png(path):
    """An image's red channel, top row first."""
    img = bpy.data.images.load(path, check_existing=False)
    w, h = img.size
    px = np.zeros(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    red = px[0::4].reshape(h, w)[::-1].copy()
    bpy.data.images.remove(img)
    return red


def main():
    argv = sys.argv[sys.argv.index("--") + 1 :]
    out = argv[0]
    scene = bpy.context.scene
    if "--stage" not in argv:
        print(hardware.build(), flush=True)
    stage.build(scene)
    if "--stage" not in argv:
        # The survey wants the laptop alone: the floor would answer every ray that misses it.
        floor = bpy.data.objects["floor"]
        floor.hide_viewport = True
        bpy.context.view_layer.update()
        print(survey.run(), flush=True)
        floor.hide_viewport = False
    print(logofield.prepare(kit.WORK, read_png, stage.UNIT), flush=True)
    bpy.ops.wm.save_as_mainfile(filepath=out, check_existing=False)
    print("BUILT", out, flush=True)


if __name__ == "__main__":
    main()
