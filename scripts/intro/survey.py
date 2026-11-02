"""
Measures the laptop from above by ray casting, so the liquid knows the shape it is crawling over and
every part gets its share. Writes survey.npz into the work folder. Run inside Blender with the
laptop built.
"""
import os

import bpy
import numpy as np
from mathutils import Vector

import kit


def run(step=0.0065):
    scene = bpy.context.scene
    dg = bpy.context.evaluated_depsgraph_get()
    names = []
    index = {}

    def part(obj):
        name = obj.original.name if obj else ""
        if name not in index:
            index[name] = len(names)
            names.append(name)
        return index[name]

    xs = np.arange(-1.76, 1.76 + step, step)
    ys = np.arange(-1.22, 1.22 + step, step)
    h = np.zeros((len(ys), len(xs)), dtype=np.float32)
    nz = np.zeros_like(h)
    pid = np.zeros_like(h, dtype=np.int32)
    down = Vector((0, 0, -1))
    for j, y in enumerate(ys):
        for i, x in enumerate(xs):
            hit, loc, nrm, _, obj, _ = scene.ray_cast(dg, Vector((x, y, 0.7)), down, distance=2.0)
            if hit:
                h[j, i] = loc.z
                nz[j, i] = nrm.z
                pid[j, i] = part(obj)
    path = os.path.join(kit.WORK, "survey.npz")
    np.savez_compressed(path, xs=xs, ys=ys, h=h, nz=nz, pid=pid, names=np.array(names))
    return {"base": h.shape, "parts": len(names), "path": path}
