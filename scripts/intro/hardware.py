"""
The laptop's internals: the base with its deck off, modelled part by part from layout.json. Heights
run a little taller than life so the relief catches light. One unit is 10 cm.

Run it inside Blender (import hardware; hardware.build()). Everything lands in the "Laptop" collection.
"""
import importlib
import json
import math
import os

import bpy
import numpy as np
from mathutils import Matrix, Vector

import kit

importlib.reload(kit)
from kit import Geo, _bsdf, circle, circle_ring, clear_collection, collection, fillet_poly, image, labelled, material, pcb_material, poly_ring, rrect, rrect_ring, scatter, scuffed

L = json.load(open(os.path.join(kit.HERE, "layout.json"), encoding="utf8"))

FLOOR = 0.016
B0 = 0.062  # the board's underside
B1 = 0.077  # the board's top
WALL = 0.235
PIPE_Z = 0.172
HINGE = (0.0, 1.235, 0.215)


def spline(points, n=64):
    """A Catmull-Rom curve through the points, evenly resampled."""
    p = np.asarray(points, dtype=float)
    q = np.concatenate(([2 * p[0] - p[1]], p, [2 * p[-1] - p[-2]]))
    out = []
    for i in range(1, len(q) - 2):
        p0, p1, p2, p3 = q[i - 1], q[i], q[i + 1], q[i + 2]
        for k in range(24):
            t = k / 24
            out.append(0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t))
    out.append(q[-2])
    out = np.array(out)
    seg = np.linalg.norm(np.diff(out, axis=0), axis=1)
    s = np.concatenate(([0], np.cumsum(seg)))
    t = np.linspace(0, s[-1], n)
    return np.stack([np.interp(t, s, out[:, k]) for k in range(out.shape[1])], 1)


def stadium(w, h, n=8):
    """A flattened pipe's section: a stadium, counter-clockwise."""
    r = h / 2
    pts = []
    for i in range(n + 1):
        a = -math.pi / 2 + i / n * math.pi
        pts.append(((w / 2 - r) + r * math.cos(a), r * math.sin(a)))
    for i in range(n + 1):
        a = math.pi / 2 + i / n * math.pi
        pts.append((-(w / 2 - r) + r * math.cos(a), r * math.sin(a)))
    return np.array(pts)


def disc_section(r, n=12):
    return circle(r, n)


# ---------- materials ----------


def make_materials():
    M = {}
    M["copper"] = scuffed(material("copper", (0.93, 0.43, 0.2), 1.0, 0.2), 0.12, 0.24, scale=320, bump=0.0006)
    M["pipe"] = scuffed(material("pipe", (0.93, 0.4, 0.17), 1.0, 0.18, Anisotropic=0.35), 0.1, 0.2, scale=240, bump=0.0005, stretch=(1, 30, 1))
    M["gold"] = material("gold", (1.0, 0.74, 0.34), 1.0, 0.2)
    M["tin"] = scuffed(material("tin", (0.84, 0.85, 0.87), 1.0, 0.3), 0.24, 0.36, scale=46, bump=0.00022, detail=3.0)
    M["steel"] = scuffed(material("steel", (0.46, 0.47, 0.49), 1.0, 0.26), 0.2, 0.34, scale=120, bump=0.0006, stretch=(1, 16, 1))
    M["alu"] = scuffed(material("alu", (0.83, 0.84, 0.86), 1.0, 0.33, Anisotropic=0.6), 0.26, 0.4, scale=200, bump=0.0005, stretch=(1, 70, 1))
    M["satin"] = material("satin", (0.72, 0.73, 0.75), 1.0, 0.36)
    M["mag"] = scuffed(material("mag", (0.1, 0.105, 0.114), 0.9, 0.45), 0.36, 0.56, scale=480, bump=0.0012)
    M["shell"] = scuffed(material("shell", (0.055, 0.058, 0.064), 1.0, 0.38), 0.3, 0.46, scale=520, bump=0.0008)
    M["plastic"] = scuffed(material("plastic", (0.017, 0.017, 0.018), 0.0, 0.42), 0.32, 0.52, scale=280, bump=0.0009)
    M["ferrite"] = scuffed(material("ferrite", (0.034, 0.034, 0.036), 0.0, 0.5), 0.4, 0.62, scale=340, bump=0.0012)
    M["ceramic"] = material("ceramic", (0.6, 0.42, 0.24), 0.0, 0.42)
    M["resistor"] = material("resistor", (0.014, 0.014, 0.015), 0.0, 0.3)
    M["amber"] = material("amber", (0.86, 0.44, 0.06), 0.0, 0.3, Coat_Weight=0.6)
    M["substrate"] = material("substrate", (0.05, 0.1, 0.075), 0.0, 0.34, Coat_Weight=0.4)
    M["minipcb"] = scuffed(material("minipcb", (0.012, 0.1, 0.098), 0.0, 0.3, Coat_Weight=0.3), 0.24, 0.38, scale=90, bump=0.0006)
    M["foam"] = scuffed(material("foam", (0.012, 0.012, 0.013), 0.0, 0.85), 0.8, 0.95, scale=900, bump=0.003)
    M["kapton"] = material("kapton", (1.0, 0.56, 0.1), 0.0, 0.2, Transmission_Weight=0.72, IOR=1.5)
    M["rubber"] = material("rubber", (0.02, 0.02, 0.021), 0.0, 0.62)
    M["wire_red"] = material("wire_red", (0.62, 0.03, 0.02), 0.0, 0.34)
    M["wire_blk"] = material("wire_blk", (0.012, 0.012, 0.012), 0.0, 0.34)
    M["wire_gry"] = material("wire_gry", (0.18, 0.18, 0.19), 0.0, 0.36)
    M["wire_yel"] = material("wire_yel", (0.76, 0.56, 0.05), 0.0, 0.34)
    M["connector"] = material("connector", (0.82, 0.8, 0.74), 0.0, 0.38)
    M["lens"] = material("lens", (0.01, 0.012, 0.02), 0.2, 0.04, Coat_Weight=1.0, Thin_Film_Thickness=420.0, Thin_Film_IOR=1.45)
    for name, col, strength in (("led_amber", (1.0, 0.55, 0.12), 26.0), ("led_green", (0.2, 1.0, 0.45), 22.0), ("led_white", (0.86, 0.92, 1.0), 16.0)):
        M[name] = material(name, (0.05, 0.05, 0.05), 0.0, 0.3, Emission_Color=(*col, 1), Emission_Strength=strength)
    M["flex"] = labelled("flex", "flex", rough=0.3, coat=0.6)
    M["pcb"] = pcb_material(L["board"])
    return M


def foil_material(letter):
    """A cell's silver wrap, softly wrinkled, with its rating printed on it."""
    name = "foil_" + letter
    mat = bpy.data.materials.get(name)
    if mat is not None:
        return mat
    mat = material(name, (0.86, 0.87, 0.89), 1.0, 0.28)
    tree = mat.node_tree
    b = _bsdf(mat)
    uv = tree.nodes.new("ShaderNodeUVMap")
    uv.uv_map = "UVMap"
    t = tree.nodes.new("ShaderNodeTexImage")
    t.image = image("label_battery_" + letter, "Non-Color")
    t.interpolation = "Smart"
    tree.links.new(uv.outputs[0], t.inputs["Vector"])
    # Printed ink darkens the foil and dulls it.
    mix = tree.nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    mix.inputs["A"].default_value = (0.86, 0.87, 0.89, 1)
    mix.inputs["B"].default_value = (0.05, 0.05, 0.055, 1)
    tree.links.new(t.outputs["Color"], mix.inputs["Factor"])
    tree.links.new(mix.outputs["Result"], b.inputs["Base Color"])
    rmix = tree.nodes.new("ShaderNodeMapRange")
    rmix.inputs["To Min"].default_value = 0.34
    rmix.inputs["To Max"].default_value = 0.5
    tree.links.new(t.outputs["Color"], rmix.inputs["Value"])
    tree.links.new(rmix.outputs[0], b.inputs["Roughness"])
    # Wrinkles at two sizes.
    coord = tree.nodes.new("ShaderNodeTexCoord")
    big = tree.nodes.new("ShaderNodeTexNoise")
    big.inputs["Scale"].default_value = 2.1
    big.inputs["Detail"].default_value = 4.0
    big.inputs["Roughness"].default_value = 0.55
    tree.links.new(coord.outputs["Object"], big.inputs["Vector"])
    fine = tree.nodes.new("ShaderNodeTexNoise")
    fine.inputs["Scale"].default_value = 26.0
    fine.inputs["Detail"].default_value = 6.0
    fine.inputs["Roughness"].default_value = 0.6
    tree.links.new(coord.outputs["Object"], fine.inputs["Vector"])
    add = tree.nodes.new("ShaderNodeMath")
    add.operation = "MULTIPLY_ADD"
    add.inputs[1].default_value = 0.05
    tree.links.new(fine.outputs[0], add.inputs[0])
    tree.links.new(big.outputs[0], add.inputs[2])
    bp = tree.nodes.new("ShaderNodeBump")
    bp.inputs["Strength"].default_value = 1.0
    bp.inputs["Distance"].default_value = 0.0011
    tree.links.new(add.outputs[0], bp.inputs["Height"])
    tree.links.new(bp.outputs[0], b.inputs["Normal"])
    return mat


# ---------- small parts, shared by instancing ----------


def bake_modifiers(obj):
    """Replaces an object's mesh with its evaluated result."""
    dg = bpy.context.evaluated_depsgraph_get()
    mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(dg))
    old = obj.data
    obj.modifiers.clear()
    obj.data = mesh
    bpy.data.meshes.remove(old)


def library(M, lib):
    P = {}

    def part(name, mats, fn):
        g = Geo()
        fn(g)
        P[name] = g.write("part_" + name, lib, mats)

    # Chip capacitors and resistors, a touch over size: they are the board's grain.
    def cap(g, w=0.016, d=0.0085, h=0.0075):
        g.box(w * 0.76, d, 0, h, r=0.0006, bevel=0.0006, seg=1, mat=0)
        for s in (-1, 1):
            g.box(w * 0.2, d * 1.03, 0, h * 1.03, r=0.0006, bevel=0.0006, seg=1, at=(s * w * 0.42, 0, 0), mat=1)

    part("cap", [M["ceramic"], M["tin"]], cap)
    part("res", [M["resistor"], M["tin"]], cap)
    part("cap_big", [M["ceramic"], M["tin"]], lambda g: cap(g, 0.03, 0.017, 0.0135))
    part("res_big", [M["resistor"], M["tin"]], lambda g: cap(g, 0.03, 0.017, 0.009))

    def tant(g):
        g.box(0.046, 0.03, 0, 0.02, r=0.002, bevel=0.0018, seg=2, mat=0)
        g.box(0.008, 0.0304, 0, 0.0205, r=0.0008, at=(-0.016, 0, 0), mat=1)
        for s in (-1, 1):
            g.box(0.008, 0.02, 0, 0.0035, r=0.0006, at=(s * 0.024, 0, 0), mat=2)

    part("tant", [M["resistor"], M["amber"], M["tin"]], tant)

    def sot(g):
        g.box(0.03, 0.017, 0.0016, 0.0105, r=0.001, bevel=0.0009, seg=1, mat=0)
        for x, y in ((-0.0095, -0.012), (0.0095, -0.012), (0, 0.012)):
            g.box(0.0052, 0.012, 0, 0.002, r=0.0005, at=(x, y, 0), mat=1)

    part("sot", [M["resistor"], M["tin"]], sot)

    def dfn(g):
        g.box(0.034, 0.034, 0, 0.0085, r=0.001, bevel=0.0008, seg=1, mat=0)
        for i in range(4):
            for s in (-1, 1):
                g.box(0.0036, 0.0044, 0, 0.0014, r=0.0004, at=(-0.0105 + i * 0.007, s * 0.0185, 0), mat=1)

    part("dfn", [M["ferrite"], M["tin"]], dfn)

    def chok(g):
        g.box(0.08, 0.08, 0.002, 0.076, r=0.008, bevel=0.0045, seg=3, mat=0, uv_box=(0.08, 0.08))
        for s in (-1, 1):
            g.box(0.05, 0.016, 0, 0.0055, r=0.001, at=(0, s * 0.036, 0), mat=1)

    part("choke", [labelled("choke_top", "chip_qfn", rough=0.5), M["tin"]], chok)

    def small_choke(g):
        g.box(0.042, 0.042, 0, 0.03, r=0.005, bevel=0.0028, seg=2, mat=0)

    part("choke_s", [M["ferrite"]], small_choke)

    def led(g):
        g.box(0.016, 0.0085, 0, 0.005, r=0.0006, mat=1)
        g.box(0.0095, 0.006, 0.005, 0.0064, r=0.0006, mat=0)

    part("led_amber", [M["led_amber"], M["tin"]], led)
    part("led_green", [M["led_green"], M["tin"]], led)

    # A pan-head screw with a real cross in it.
    def screw(g):
        g.cyl(0.021, 0, 0.012, bevel=0.0042, seg=3, mat=0, n=28)

    part("screw", [M["steel"]], screw)
    head = P["screw"]
    cutters = []
    for ang in (0.0, math.pi / 2):
        g = Geo()
        g.prism(poly_ring([(-0.0135, -0.0021), (0.0135, -0.0021), (0.0135, 0.0021), (-0.0135, 0.0021)]), 0.0065, 0.02, rz=ang)
        cutters.append(g.write("cut", lib, [M["steel"]]))
    for i, c in enumerate(cutters):
        b = head.modifiers.new(f"cross{i}", "BOOLEAN")
        b.operation = "DIFFERENCE"
        b.solver = "EXACT"
        b.object = c
    bake_modifiers(head)
    for c in cutters:
        bpy.data.meshes.remove(c.data)

    def washer(g):
        g.prism(lambda o: circle(0.03 - o, 28), 0, 0.0035, 0.001, 1, mat=0)

    part("washer", [M["tin"]], washer)

    # One aluminium fin of a stack: a thin plate with folded feet.
    def fin(g):
        g.box(0.0018, 0.105, 0.03, 0.205, r=0.0004, mat=0)
        for z in (0.03, 0.2035):
            g.box(0.0088, 0.105, z, z + 0.0015, r=0.0004, at=(0.0035, 0, 0), mat=0)

    part("fin", [M["alu"]], fin)
    return P


class Board:
    """Where things have been put on the board, so the small parts can fill around them."""

    def __init__(self, cell=0.003):
        self.cell = cell
        self.x0 = -1.7
        self.y0 = 0.04
        self.g = np.zeros((int(1.16 / cell), int(3.4 / cell)), dtype=bool)

    def _slice(self, x, y, w, d, m):
        c = self.cell
        i0 = int((x - w / 2 - m - self.x0) / c)
        i1 = int(math.ceil((x + w / 2 + m - self.x0) / c))
        j0 = int((y - d / 2 - m - self.y0) / c)
        j1 = int(math.ceil((y + d / 2 + m - self.y0) / c))
        return max(j0, 0), j1, max(i0, 0), i1

    def mark(self, x, y, w, d, m=0.004):
        j0, j1, i0, i1 = self._slice(x, y, w, d, m)
        self.g[j0:j1, i0:i1] = True

    def free(self, x, y, w, d, m=0.0025):
        if x - w / 2 < -1.665 or x + w / 2 > 1.665 or y - d / 2 < 0.075 or y + d / 2 > 1.145:
            return False
        if y + d / 2 > 0.322 and abs(x) + w / 2 > 0.725:
            return False
        j0, j1, i0, i1 = self._slice(x, y, w, d, m)
        return not self.g[j0:j1, i0:i1].any()


# ---------- the base ----------


def build_chassis(M, coll, P):
    w, d = L["base"]["w"], L["base"]["d"]
    ring = rrect_ring(w, d, 0.2, 12)
    g = Geo()
    g.prism(ring, 0, FLOOR, 0.014, 3, mat=0, bottom=True)
    t = 0.026
    b = 0.009
    # The wall: outside up, over a rounded lip, down the inside.
    stops = [(0.0, 0.012)]
    for i in range(4):
        a = i / 3 * math.pi / 2
        stops.append((b * (1 - math.cos(a)), WALL - b * (1 - math.sin(a))))
    for i in range(4):
        a = i / 3 * math.pi / 2
        stops.append((t - b + b * math.sin(a), WALL - b * (1 - math.cos(a))))
    stops.append((t, FLOOR))
    g.strip(ring, stops, mat=0)
    # Ribs across the floor: thin, tall enough to catch light between the parts.
    for x in np.arange(-1.62, 1.63, 0.36):
        g.box(0.012, 2.3, FLOOR, 0.05, r=0.003, bevel=0.003, seg=1, at=(x, 0, 0), mat=0)
    for y in np.arange(-1.06, 1.1, 0.27):
        g.box(3.3, 0.012, FLOOR, 0.05, r=0.003, bevel=0.003, seg=1, at=(0, y, 0), mat=0)
    # Bosses for the deck's screws, tied into the wall.
    posts = []
    hw, hd = w / 2 - 0.06, d / 2 - 0.06
    for x in np.linspace(-hw + 0.2, hw - 0.2, 6):
        posts += [(x, -hd), (x, hd)]
    for y in np.linspace(-hd + 0.3, hd - 0.3, 4):
        posts += [(-hw, y), (hw, y)]
    for x, y in posts:
        g.cyl(0.034, FLOOR, WALL - 0.024, bevel=0.006, seg=2, at=(x, y, 0), mat=0, n=24)
    # Standoffs under the board.
    for x, y in ((-1.62, 0.3), (-0.7, 1.12), (0.7, 1.12), (1.62, 0.3), (-0.7, 0.36), (0.7, 0.31), (0, 0.075), (-1.62, 0.09), (1.62, 0.09), (-0.06, 0.66), (0.04, 0.84)):
        g.cyl(0.03, FLOOR, B0, at=(x, y, 0), mat=0, n=20)
    g.write("chassis", coll, [M["mag"]])

    # Ports read from outside: a dark slot with a bright shell around it.
    g = Geo()
    for p in L["ports"]:
        side = -w / 2 if p["dir"] < 0 else w / 2
        zc = 0.13
        pw = {"usbc": 0.085, "hdmi": 0.14}[p["kind"]]
        ph = {"usbc": 0.032, "hdmi": 0.05}[p["kind"]]
        section = stadium(pw, ph, 6)
        g.sweep(np.array([(side - p["dir"] * 0.012, p["y"], zc), (side + p["dir"] * 0.0015, p["y"], zc)]) if False else np.array([(side + p["dir"] * 0.0016, p["y"], zc), (side - p["dir"] * 0.03, p["y"], zc)]), section, mat=1, up=(0, 0, 1))
        inner = stadium(pw * 0.8, ph * 0.72, 6)
        g.sweep(np.array([(side + p["dir"] * 0.0022, p["y"], zc), (side - p["dir"] * 0.012, p["y"], zc)]), inner, mat=0, up=(0, 0, 1))
    g.write("ports", coll, [M["plastic"], M["tin"]])
    pts = np.array([(x, y, B1 + 0.0) for x, y in ((-1.62, 0.3), (-0.7, 1.12), (0.7, 1.12), (1.62, 0.3), (-0.7, 0.36), (0.7, 0.31), (0, 0.075), (-1.62, 0.09), (1.62, 0.09), (-0.06, 0.66), (0.04, 0.84))])
    scatter("board_screws", P["screw"], pts, coll, sca=np.full((len(pts), 3), 1.0))


def build_board(M, coll, P, occ):
    b = L["board"]
    g = Geo()
    g.prism(poly_ring(fillet_poly(b["outline"], 0.016, 4)), B0, B1, 0.0014, 1, mat=0)
    g.write("mainboard", coll, [M["pcb"]])

    # Chips, grouped by what they are printed with.
    groups = {}

    def chip(label):
        return groups.setdefault(label, Geo())

    for c in L["chips"]:
        x, y, w, d = c["x"], c["y"], c["w"], c["d"]
        occ.mark(x, y, w, d, 0.008)
        k = c["kind"]
        if k == "package":
            # Organic substrate; the thermal module sits on the die above it.
            g2 = chip("substrate")
            g2.box(w, d, B1, B1 + 0.012, r=0.003, bevel=0.0012, seg=1, at=(x, y, 0))
        elif k in ("bga", "vram"):
            g2 = chip(c["label"])
            g2.box(w, d, B1 + 0.0035, B1 + (0.021 if k == "bga" else 0.017), r=0.0035, bevel=0.0018, seg=2, at=(x, y, 0), uv_box=(w, d))
            g3 = chip("underfill")
            g3.box(w * 0.97, d * 0.97, B1, B1 + 0.0036, r=0.003, at=(x, y, 0))
        elif k == "qfn":
            g2 = chip(c["label"])
            g2.box(w, d, B1 + 0.0012, B1 + 0.0125, r=0.002, bevel=0.001, seg=1, at=(x, y, 0), uv_box=(w, d))
            pins = chip("pins")
            n = int(w / 0.0095)
            for i in range(n):
                o = (i - (n - 1) / 2) * 0.0095
                for s in (-1, 1):
                    pins.box(0.0052, 0.008, B1, B1 + 0.0016, r=0.0006, at=(x + o, y + s * (d / 2 + 0.002), 0))
                    pins.box(0.008, 0.0052, B1, B1 + 0.0016, r=0.0006, at=(x + s * (w / 2 + 0.002), y + o, 0))
        elif k == "soic":
            g2 = chip(c["label"])
            g2.box(w, d, B1 + 0.0035, B1 + 0.0175, r=0.002, bevel=0.0012, seg=2, at=(x, y, 0), uv_box=(w, d))
            pins = chip("pins")
            for i in range(4):
                o = (i - 1.5) * 0.0165
                for s in (-1, 1):
                    pins.box(0.0078, 0.016, B1, B1 + 0.0026, r=0.0007, at=(x + o, y + s * (d / 2 + 0.0055), 0))
                    pins.box(0.0078, 0.008, B1 + 0.0026, B1 + 0.0115, r=0.0007, at=(x + o, y + s * (d / 2 + 0.0015), 0))
    mats = {
        "substrate": M["substrate"],
        "underfill": M["resistor"],
        "pins": M["tin"],
        "cpu": labelled("chip_cpu", "chip_cpu"),
        "gpu": labelled("chip_gpu", "chip_gpu"),
        "pch": labelled("chip_pch", "chip_pch"),
        "vram": labelled("chip_vram", "chip_vram"),
        "ec": labelled("chip_ec", "chip_ec"),
        "usb": labelled("chip_usb", "chip_usb"),
        "aud": labelled("chip_qfn", "chip_qfn"),
        "pmic": labelled("chip_qfn", "chip_qfn"),
        "tb": labelled("chip_usb", "chip_usb"),
        "hdmi": labelled("chip_ec", "chip_ec"),
        "bios": labelled("chip_qfn", "chip_qfn"),
    }
    for label, geo in groups.items():
        geo.write("chips_" + label, coll, [mats[label]])

    # Power stages: chokes in a row, with their MOSFETs beside them.
    chokes = np.array([(c["x"], c["y"], B1) for c in L["chokes"]])
    scatter("chokes", P["choke"], chokes, coll)
    for c in L["chokes"]:
        occ.mark(c["x"], c["y"], 0.09, 0.09, 0.004)


def ring_of_parts(occ, rng, out):
    """Decoupling around every chip: tidy rows, as a layout tool would place them."""
    for c in L["chips"]:
        x, y, w, d = c["x"], c["y"], c["w"], c["d"]
        for side in range(4):
            horizontal = side < 2
            s = -1 if side % 2 == 0 else 1
            span = w if horizontal else d
            rows = 2 if c["kind"] in ("package", "bga") else 1
            pitch = 0.0185
            for row in range(rows):
                dist = 0.024 + row * 0.0205
                for t in np.arange(-span / 2 - 0.01, span / 2 + 0.011, pitch):
                    if rng.random() < 0.14:
                        continue
                    px = x + t if horizontal else x + s * (w / 2 + dist)
                    py = y + s * (d / 2 + dist) if horizontal else y + t
                    kind = "cap" if rng.random() < 0.72 else "res"
                    rot = math.pi / 2 if horizontal else 0.0
                    w2, d2 = (0.0095, 0.017) if horizontal else (0.017, 0.0095)
                    if occ.free(px, py, w2, d2, 0.0008):
                        occ.mark(px, py, w2, d2, 0.0008)
                        out.setdefault(kind, []).append((px, py, rot))


def fill_board(occ, rng, out):
    """Clusters of small parts in the open board, aligned to a grid."""
    sizes = {"cap": (0.017, 0.0095), "res": (0.017, 0.0095), "cap_big": (0.031, 0.018), "res_big": (0.031, 0.018), "tant": (0.05, 0.032), "sot": (0.031, 0.03), "dfn": (0.036, 0.04), "choke_s": (0.043, 0.043), "led_amber": (0.017, 0.0095), "led_green": (0.017, 0.0095)}
    table = [("cap", 0.34), ("res", 0.27), ("cap_big", 0.12), ("res_big", 0.06), ("tant", 0.05), ("sot", 0.08), ("dfn", 0.05), ("choke_s", 0.03)]
    names = [t[0] for t in table]
    weights = np.array([t[1] for t in table])
    weights /= weights.sum()
    for _ in range(4200):
        x = rng.uniform(-1.66, 1.66)
        y = rng.uniform(0.08, 1.14)
        kind = rng.choice(names, p=weights)
        w, d = sizes[kind]
        cols = rng.integers(1, 7)
        rows = rng.integers(1, 4)
        vertical = rng.random() < 0.5
        rot = math.pi / 2 if vertical else 0.0
        pw, pd = (d, w) if vertical else (w, d)
        for i in range(cols):
            for j in range(rows):
                px = round((x + i * (pw + 0.004)) / 0.0025) * 0.0025
                py = round((y + j * (pd + 0.004)) / 0.0025) * 0.0025
                if occ.free(px, py, pw, pd, 0.0012):
                    occ.mark(px, py, pw, pd, 0.0012)
                    out.setdefault(kind, []).append((px, py, rot))
    for x, y, k in ((-0.71, 0.345, "led_amber"), (-0.68, 0.345, "led_green"), (0.71, 0.345, "led_green"), (-1.58, 0.31, "led_amber"), (1.6, 0.095, "led_amber"), (0.62, 0.325, "led_green")):
        out.setdefault(k, []).append((x, y, 0.0))


def build_small_parts(M, coll, P, occ):
    rng = np.random.default_rng(1102)
    out = {}
    ring_of_parts(occ, rng, out)
    fill_board(occ, rng, out)
    total = 0
    for kind, items in out.items():
        a = np.array(items)
        pts = np.column_stack((a[:, 0], a[:, 1], np.full(len(a), B1)))
        rot = np.column_stack((np.zeros(len(a)), np.zeros(len(a)), a[:, 2]))
        scatter("smd_" + kind, P[kind], pts, coll, rot=rot)
        total += len(a)
    return total


def build_memory(M, coll, P, occ):
    sock = Geo()
    mod = Geo()
    gold = Geo()
    chips = Geo()
    label = Geo()
    steel = Geo()
    for r in L["ram"]:
        x, y, w, d = r["x"], r["y"], r["w"], r["d"]
        occ.mark(x, y, w + 0.06, d + 0.03, 0.004)
        z = B1 + 0.036
        rear = y + d / 2
        sock.box(w + 0.05, 0.05, B1, B1 + 0.058, r=0.006, bevel=0.003, seg=2, at=(x, rear - 0.004, 0))
        mod.box(w, d, z, z + 0.011, r=0.008, bevel=0.0012, seg=1, at=(x, y - 0.006, 0))
        # Gold fingers disappear into the socket.
        gold.box(w * 0.94, 0.03, z + 0.0108, z + 0.0116, r=0.0006, at=(x, rear - 0.044, 0))
        # Four chips along the front, the sticker behind them.
        for i in range(4):
            cx = x + (i - 1.5) * 0.158
            chips.box(0.128, 0.085, z + 0.011, z + 0.0225, r=0.003, bevel=0.0012, seg=2, at=(cx, y - 0.085, 0), uv_box=(0.128, 0.085))
        label.box(0.54, 0.102, z + 0.011, z + 0.0126, r=0.004, at=(x, y + 0.038, 0), uv_box=(0.54, 0.102))
        # The latches: sprung arms down each side.
        for s in (-1, 1):
            steel.box(0.016, d - 0.03, B1 + 0.005, B1 + 0.05, r=0.003, bevel=0.002, seg=2, at=(x + s * (w / 2 + 0.019), y - 0.006, 0))
            steel.box(0.04, 0.03, B1 + 0.038, B1 + 0.056, r=0.004, bevel=0.002, seg=2, at=(x + s * (w / 2 + 0.008), y - d / 2 + 0.03, 0))
    sock.write("ram_sockets", coll, [M["plastic"]])
    mod.write("ram_modules", coll, [M["minipcb"]])
    gold.write("ram_fingers", coll, [M["gold"]])
    chips.write("ram_chips", coll, [labelled("chip_vram", "chip_vram")])
    label.write("ram_labels", coll, [labelled("label_ram", "label_ram", rough=0.32, coat=0.5)])
    steel.write("ram_latches", coll, [M["steel"]])


def build_storage(M, coll, P, occ):
    pcb = Geo()
    gold = Geo()
    sock = Geo()
    labels = Geo()
    for i, s in enumerate(L["ssd"]):
        x, y, w, d = s["x"], s["y"], s["w"], s["d"]
        occ.mark(x, y, w + 0.03, d, 0.004)
        toward = 1 if x < 0 else -1  # which end meets the socket, facing the board's centre
        z = B1 + 0.024
        pcb.box(w, d, z, z + 0.011, r=0.008, bevel=0.0012, seg=1, at=(x, y, 0))
        sock.box(0.05, d + 0.03, B1, B1 + 0.047, r=0.006, bevel=0.003, seg=2, at=(x + toward * (w / 2 + 0.002), y, 0))
        gold.box(0.03, d * 0.9, z + 0.0108, z + 0.0116, r=0.0006, at=(x + toward * (w / 2 - 0.036), y, 0))
        # The sticker covers the NAND; a bump in it shows the chips underneath.
        labels.box(w - 0.095, d - 0.03, z + 0.011, z + 0.0185, r=0.006, bevel=0.0012, seg=2, at=(x - toward * 0.024, y, 0), uv_box=(w - 0.095, d - 0.03))
        scatter(f"ssd{i}_screw", P["screw"], [(x - toward * (w / 2 - 0.018), y, z + 0.011)], coll)
    w = L["wifi"]
    occ.mark(w["x"], w["y"], w["w"] + 0.03, w["d"], 0.004)
    z = B1 + 0.024
    pcb.box(w["w"], w["d"], z, z + 0.011, r=0.008, bevel=0.0012, seg=1, at=(w["x"], w["y"], 0))
    sock.box(0.05, w["d"] + 0.03, B1, B1 + 0.047, r=0.006, bevel=0.003, seg=2, at=(w["x"] - w["w"] / 2 - 0.002, w["y"], 0))
    shield = Geo()
    shield.box(w["w"] - 0.075, w["d"] - 0.03, z + 0.011, z + 0.03, r=0.006, bevel=0.0024, seg=2, at=(w["x"] + 0.018, w["y"], 0), uv_box=(w["w"] - 0.075, w["d"] - 0.03))
    shield.write("wifi_shield", coll, [labelled("label_wifi", "label_wifi", rough=0.28, metallic=1.0)])
    pcb.write("m2_boards", coll, [M["minipcb"]])
    gold.write("m2_fingers", coll, [M["gold"]])
    sock.write("m2_sockets", coll, [M["plastic"]])
    labels.write("m2_labels", coll, [labelled("label_ssd", "label_ssd", rough=0.3, coat=0.5)])

    coin = L["coin"]
    occ.mark(coin["x"], coin["y"], coin["r"] * 2 + 0.02, coin["r"] * 2 + 0.02, 0.003)
    g = Geo()
    g.cyl(coin["r"], B1 + 0.004, B1 + 0.03, bevel=0.003, seg=2, at=(coin["x"], coin["y"], 0), mat=0, n=48)
    g.box(coin["r"] * 2.5, 0.022, B1, B1 + 0.009, r=0.002, at=(coin["x"], coin["y"], 0), mat=1)
    g.write("coin_cell", coll, [M["tin"], M["steel"]])

    # Connectors along the board's edge: black ZIF bodies with brown levers.
    g = Geo()
    for z2 in L["zif"]:
        occ.mark(z2["x"], z2["y"], z2["w"] + 0.01, z2["d"] + 0.01, 0.004)
        wide = z2["w"] > z2["d"]
        g.box(z2["w"], z2["d"], B1, B1 + 0.018, r=0.002, bevel=0.001, seg=1, at=(z2["x"], z2["y"], 0), mat=0)
        if wide:
            g.box(z2["w"] * 0.96, 0.012, B1 + 0.018, B1 + 0.024, r=0.002, at=(z2["x"], z2["y"] - z2["d"] * 0.25, 0), mat=1)
        else:
            g.box(0.012, z2["d"] * 0.96, B1 + 0.018, B1 + 0.024, r=0.002, at=(z2["x"] - z2["w"] * 0.25, z2["y"], 0), mat=1)
    g.write("zif", coll, [M["plastic"], material("zif_lever", (0.1, 0.05, 0.02), 0, 0.4)])


def fan(M, coll, name, x, y, r):
    """A blower: a housing with its top plate, and an impeller on its own object so it can spin."""
    W, D = 0.86, 0.84
    outline = rrect(W, D, 0.36, 24)
    n = len(outline)
    ang = np.arctan2(outline[:, 1], outline[:, 0])
    inner = np.stack((np.cos(ang), np.sin(ang)), 1) * (r - 0.075)
    lip = np.stack((np.cos(ang), np.sin(ang)), 1) * (r - 0.067)
    g = Geo()
    g.annulus(outline, outline * 0, 0.024, at=(x, y, 0), mat=1)
    g.strip(lambda o: rrect(W - 2 * o, D - 2 * o, 0.36 - o, 24), [(0.0, 0.016), (0.0, 0.196), (0.012, 0.196), (0.012, 0.024)], at=(x, y, 0), mat=1)
    # The stamped top plate, its inlet rolled over.
    z = 0.203
    g.annulus(outline, lip, z, at=(x, y, 0), mat=0)
    v = np.zeros((3 * n, 3))
    v[:n, :2] = outline
    v[:n, 2] = z
    v[n : 2 * n, :2] = outline
    v[n : 2 * n, 2] = 0.196
    v[2 * n :, :2] = outline * 1.0
    v[2 * n :, 2] = 0.196
    v += (x, y, 0)
    faces = [(i, n + i, n + (i + 1) % n, (i + 1) % n) for i in range(n)]
    g.add(v, faces, mat=0)
    rings = []
    for k, (rad, zz) in enumerate(((r - 0.067, z), (r - 0.0715, z - 0.001), (r - 0.075, z - 0.0045), (r - 0.0755, z - 0.012))):
        rings.append(np.stack((np.cos(ang) * rad, np.sin(ang) * rad, np.full(n, zz)), 1))
    v = np.concatenate(rings) + (x, y, 0)
    faces = [(k * n + i, k * n + (i + 1) % n, (k + 1) * n + (i + 1) % n, (k + 1) * n + i) for k in range(3) for i in range(n)]
    g.add(v, faces, mat=0)
    # Three lugs and the wire exit.
    g.write(name + "_housing", coll, [M["satin"], M["plastic"]])

    # The impeller, modelled at the origin.
    im = Geo()
    z0, z1 = 0.05, 0.178
    r0, r1 = 0.118, 0.348
    blades = 61
    for i in range(blades):
        a0 = i / blades * 2 * math.pi
        s = np.linspace(0, 1, 11)
        rad = r0 + (r1 - r0) * s
        th = a0 + 0.86 * s**1.25
        path = np.stack((np.cos(th) * rad, np.sin(th) * rad, np.full(len(s), (z0 + z1) / 2)), 1)

        def sec(u, h=(z1 - z0)):
            t = 0.0052 * (1 - 0.45 * u)
            hh = h / 2 * (1 - 0.14 * u)
            return np.array([(-t / 2, -h / 2), (t / 2, -h / 2), (t / 2, -h / 2 + 2 * hh), (-t / 2, -h / 2 + 2 * hh)])

        im.sweep(path, sec, mat=0, up=(0, 0, 1))
    # Base disc, tip ring, hub, sticker.
    im.cyl(r1 + 0.004, 0.041, 0.051, bevel=0.002, seg=1, mat=0, n=96)
    g_ring = lambda o: circle(r1 + 0.004 - o, 96)
    im.strip(g_ring, [(0.0, 0.158), (0.0, 0.163), (0.02, 0.163), (0.02, 0.158), (0.0, 0.158)], mat=0)
    im.cyl(0.122, 0.041, 0.186, bevel=0.012, seg=3, mat=1, n=64)
    im.cyl(0.098, 0.186, 0.1875, mat=2, n=64, uv_box=(0.2, 0.2))
    obj = im.write(name + "_impeller", coll, [M["plastic"], M["plastic"], labelled("label_fan", "label_fan", rough=0.3, coat=0.4)])
    obj.location = (x, y, 0)
    return obj


def build_thermal(M, coll, P):
    plates = Geo()
    for c, plate in (((-0.34, 0.75), (0.52, 0.42)), ((0.34, 0.76), (0.48, 0.46))):
        plates.box(plate[0], plate[1], B1 + 0.024, 0.156, r=0.03, bevel=0.006, seg=3, at=(c[0], c[1], 0))
    plates.write("cold_plates", coll, [M["copper"]])

    # The heat pipes: flattened copper from the plates, out across the board, into the fins.
    z = PIPE_Z
    sec = stadium(0.056, 0.026, 8)

    def crimp(u):
        # The ends are pinched closed.
        k = min(1.0, min(u, 1 - u) / 0.012)
        c = sec.copy()
        c[:, 1] *= 0.2 + 0.8 * k
        return c

    routes = [
        [(-0.1, 0.84), (-0.52, 0.84), (-0.72, 0.97), (-0.84, 1.11), (-1.2, 1.112), (-1.58, 1.112)],
        [(-0.1, 0.77), (-0.56, 0.77), (-0.78, 0.97), (-0.9, 1.16), (-1.24, 1.172), (-1.58, 1.172)],
        [(-0.14, 0.7), (-0.6, 0.7), (-0.8, 0.92), (-0.86, 1.06), (-0.98, 1.138), (-1.56, 1.142)],
        [(0.1, 0.87), (0.5, 0.87), (0.7, 1.0), (0.84, 1.11), (1.2, 1.112), (1.58, 1.112)],
        [(0.1, 0.8), (0.54, 0.8), (0.76, 0.98), (0.9, 1.16), (1.24, 1.172), (1.58, 1.172)],
        [(0.12, 0.73), (0.58, 0.73), (0.78, 0.94), (0.86, 1.06), (0.98, 1.138), (1.56, 1.142)],
        # The cross-link: one long pipe that shares the load between the two fans.
        [(-0.54, 0.655), (0.0, 0.655), (0.5, 0.655), (0.68, 0.72), (0.74, 0.92), (0.82, 1.082), (1.1, 1.084), (1.54, 1.084)],
    ]
    pipes = Geo()
    for route in routes:
        path = spline([(x, y, z) for x, y in route], 140)
        pipes.sweep(path, crimp)
    pipes.write("heat_pipes", coll, [M["pipe"]])

    # Spring brackets: an X of stainless that bows up over the pipes, down to a short tower at each corner.
    brk = Geo()
    towers = Geo()
    spots = []

    def arm(u):
        return stadium(0.05 + 0.046 * math.sin(math.pi * u) ** 2, 0.0062, 3)

    for cx, cy, hw, hd in ((-0.34, 0.75, 0.34, 0.27), (0.34, 0.76, 0.31, 0.29)):
        for sx, sy in ((1, 1), (1, -1)):
            p0 = np.array((cx - sx * hw, cy - sy * hd))
            p1 = np.array((cx + sx * hw, cy + sy * hd))
            mid = (p0 + p1) / 2
            q0 = p0 + (mid - p0) * 0.34
            q1 = p1 + (mid - p1) * 0.34
            layer = 0.0 if sy > 0 else 0.0065
            brk.sweep(spline([(*p0, 0.126), (*q0, 0.146), (*mid, 0.1925 + layer), (*q1, 0.146), (*p1, 0.126)], 60), arm)
        for sx in (-1, 1):
            for sy in (-1, 1):
                x, y = cx + sx * hw, cy + sy * hd
                spots.append((x, y, 0.13))
                towers.cyl(0.02, B1, 0.122, bevel=0.002, seg=1, at=(x, y, 0), mat=0, n=20)
                # The spring: a little stack of rings around the tower.
                for k in range(3):
                    towers.prism(lambda o: circle(0.028 - o, 18), 0, 0.006, 0.0026, 2, at=(x, y, 0.1 + k * 0.0078), mat=1)
    brk.write("spring_brackets", coll, [M["steel"]])
    towers.write("spring_towers", coll, [M["gold"], M["steel"]])
    scatter("bracket_screws", P["screw"], spots, coll, sca=np.full((len(spots), 3), 1.15))

    # Thermal pad peeking out from under each plate.
    pad = Geo()
    for c, plate in (((-0.34, 0.75), (0.54, 0.44)), ((0.34, 0.76), (0.5, 0.48))):
        pad.box(plate[0], plate[1], B1 + 0.012, B1 + 0.024, r=0.02, at=(c[0], c[1], 0))
    pad.write("thermal_pads", coll, [material("thermal_pad", (0.35, 0.36, 0.38), 0, 0.62)])

    # The fin stacks.
    for side in (-1, 1):
        n = 80
        x = np.linspace(0.84, 1.6, n) * side
        pts = np.column_stack((x, np.full(n, 1.142), np.zeros(n)))
        scatter(f"fins_{'L' if side < 0 else 'R'}", P["fin"], pts, coll)
    frame = Geo()
    for side in (-1, 1):
        for xe in (0.83, 1.61):
            frame.box(0.012, 0.118, 0.022, 0.214, r=0.003, bevel=0.002, seg=1, at=(side * xe, 1.142, 0))
    frame.write("fin_frames", coll, [M["steel"]])


def build_battery(M, coll, P):
    wires = Geo()
    bars = Geo()
    for c in L["battery"]:
        x, y, w, d = c["x"], c["y"], c["w"], c["d"]
        g = Geo()
        g.prism(rrect_ring(w, d, 0.05, 10), FLOOR + 0.002, 0.156, 0.016, 3, at=(x, y, 0), uv_box=(w, d))
        g.write("cell_" + c["label"], coll, [foil_material(c["label"])])
    # Nickel straps between neighbouring cells.
    for x0, x1, y in ((-0.41, -0.37, -0.2), (-0.41, -0.37, -0.5), (0.37, 0.41, -0.2), (0.37, 0.41, -0.5)):
        bars.box(0.14, 0.05, 0.156, 0.1595, r=0.006, bevel=0.0008, seg=1, at=((x0 + x1) / 2, y, 0))
    for sx in (-1, 1):
        bars.box(0.05, 0.13, 0.156, 0.1595, r=0.006, bevel=0.0008, seg=1, at=(sx * 0.97, -0.655, 0))
    bars.write("battery_straps", coll, [M["tin"]])
    # The lead to the board: red and black into a white connector.
    conn = Geo()
    conn.box(0.1, 0.05, B1, B1 + 0.03, r=0.004, bevel=0.0018, seg=2, at=(0.56, 0.1, 0), mat=0)
    conn.write("battery_connector", coll, [M["connector"]])
    for i, mat in enumerate((0, 1, 0, 1)):
        dx = (i - 1.5) * 0.019
        wires.sweep(spline([(0.52 + dx, -0.1, 0.162), (0.52 + dx, -0.04, 0.17), (0.54 + dx, 0.02, 0.15), (0.56 + dx, 0.075, 0.105)], 40), disc_section(0.0078, 10), mat=mat)
    wires.write("battery_leads", coll, [M["wire_red"], M["wire_blk"]])
    # A strip of amber tape along the seam.
    tape = Geo()
    tape.box(1.5, 0.05, 0.1562, 0.158, r=0.002, at=(0, -0.625, 0))
    tape.box(0.05, 0.18, 0.1562, 0.158, r=0.002, at=(0.0, -0.53, 0), rz=0.0)
    tape.write("kapton_tape", coll, [M["kapton"]])


def build_trackpad(M, coll, P):
    t = L["trackpad"]
    g = Geo()
    g.box(t["w"], t["d"], FLOOR, 0.05, r=0.05, bevel=0.006, seg=2, at=(t["x"], t["y"], 0))
    g.write("trackpad_plate", coll, [M["alu"]])
    g = Geo()
    g.box(0.64, 0.24, 0.05, 0.058, r=0.01, bevel=0.0012, seg=1, at=(0, -0.9, 0))
    g.write("trackpad_board", coll, [M["minipcb"]])
    g = Geo()
    for x, y, w, d in ((-0.17, -0.9, 0.13, 0.13), (0.1, -0.87, 0.09, 0.09), (0.21, -0.94, 0.06, 0.06)):
        g.box(w, d, 0.058, 0.068, r=0.002, bevel=0.001, seg=1, at=(x, y, 0), uv_box=(w, d))
    g.write("trackpad_chips", coll, [labelled("chip_ec", "chip_ec")])
    pts = [(sx * 0.52, sy * 0.2 - 0.9, 0.05) for sx in (-1, 1) for sy in (-1, 1)] + [(0, -1.1, 0.05), (0, -0.7, 0.05)]
    scatter("trackpad_screws", P["screw"], pts, coll)
    for s in L["speakers"]:
        x, y, w, d = s["x"], s["y"], s["w"], s["d"]
        g = Geo()
        g.box(w, d, FLOOR, 0.13, r=0.06, bevel=0.012, seg=3, at=(x, y, 0), mat=0)
        g.box(w - 0.09, d - 0.2, 0.13, 0.132, r=0.03, at=(x, y, 0), mat=1)
        g.write(f"speaker_{'L' if x < 0 else 'R'}", coll, [M["plastic"], grille_material()])
        scatter(f"speaker_{'L' if x < 0 else 'R'}_screws", P["screw"], [(x, y + sy * (d / 2 - 0.05), 0.13) for sy in (-1, 1)], coll)


def grille_material():
    name = "grille"
    mat = bpy.data.materials.get(name)
    if mat is not None:
        return mat
    mat = material(name, (0.02, 0.02, 0.022), 0.6, 0.4)
    tree = mat.node_tree
    b = _bsdf(mat)
    coord = tree.nodes.new("ShaderNodeTexCoord")
    v = tree.nodes.new("ShaderNodeTexVoronoi")
    v.feature = "F1"
    v.inputs["Scale"].default_value = 230.0
    v.inputs["Randomness"].default_value = 0.0
    tree.links.new(coord.outputs["Object"], v.inputs["Vector"])
    bp = tree.nodes.new("ShaderNodeBump")
    bp.inputs["Strength"].default_value = 1.0
    bp.inputs["Distance"].default_value = 0.004
    tree.links.new(v.outputs["Distance"], bp.inputs["Height"])
    tree.links.new(bp.outputs[0], b.inputs["Normal"])
    return mat


def build_cables(M, coll):
    flex = Geo()

    def ribbon(points, w, n=90):
        path = spline(points, n)
        sec = np.array([(-w / 2, -0.0016), (w / 2, -0.0016), (w / 2, 0.0016), (-w / 2, 0.0016)])
        flex.sweep(path, sec, mat=0, uv_repeat=0.4)

    # The trackpad's and keyboard's ribbons, over the middle cell.
    ribbon([(-0.1, 0.07, B1 + 0.016), (-0.1, 0.0, 0.1), (-0.1, -0.06, 0.156), (-0.1, -0.15, 0.1625), (-0.1, -0.5, 0.1625), (-0.1, -0.61, 0.156), (-0.1, -0.68, 0.105), (-0.1, -0.74, 0.066)], 0.16)
    ribbon([(0.14, 0.07, B1 + 0.016), (0.14, 0.0, 0.1), (0.15, -0.06, 0.156), (0.18, -0.2, 0.1625), (0.22, -0.5, 0.1625), (0.22, -0.61, 0.156), (0.24, -0.68, 0.105), (0.24, -0.76, 0.066)], 0.09)
    # The display's flat cable, from the board to the hinge.
    ribbon([(-0.68, 1.09, B1 + 0.018), (-0.62, 1.17, 0.13), (-0.42, 1.2, 0.16), (-0.1, 1.205, 0.2), (0.0, 1.215, 0.235)], 0.1)
    flex.write("flex_cables", coll, [M["flex"]])

    # Antenna leads along the wall, from the Wi-Fi card up through the hinge.
    wires = Geo()
    routes = [
        [(0.92, 0.27, 0.135), (1.06, 0.33, 0.15), (1.4, 0.335, 0.16), (1.66, 0.34, 0.16), (1.695, 0.5, 0.16), (1.695, 1.1, 0.165), (1.66, 1.2, 0.19), (1.5, 1.235, 0.225)],
        [(0.96, 0.27, 0.135), (1.1, 0.316, 0.14), (1.42, 0.318, 0.15), (1.675, 0.325, 0.15), (1.712, 0.5, 0.15), (1.712, 1.1, 0.155), (1.68, 1.21, 0.18), (1.54, 1.24, 0.218)],
    ]
    for i, r in enumerate(routes):
        wires.sweep(spline(r, 120), disc_section(0.0078, 10), mat=i)
    # Fan leads.
    for sx in (-1, 1):
        for i, mat in enumerate((2, 1, 3)):
            o = (i - 1) * 0.012
            wires.sweep(spline([(sx * 0.74, 0.5 + o, 0.14), (sx * 0.7, 0.44 + o, 0.12), (sx * 0.66, 0.41 + o, 0.1), (sx * 0.62, 0.4 + o, B1 + 0.012)], 32), disc_section(0.0055, 8), mat=mat)
    wires.write("wires", coll, [M["wire_blk"], M["wire_gry"], M["wire_red"], M["wire_yel"]])
    g = Geo()
    for sx in (-1, 1):
        g.box(0.05, 0.05, B1, B1 + 0.02, r=0.004, bevel=0.0012, seg=1, at=(sx * 0.6, 0.4, 0), mat=0)
    g.write("fan_connectors", coll, [M["connector"]])
    # Black foam blocks and the U.FL caps.
    g = Geo()
    for x, y, w, d in ((-1.66, 0.6, 0.06, 0.46), (0.74, 0.08, 0.2, 0.04), (-0.76, 0.05, 0.2, 0.05)):
        g.box(w, d, FLOOR, 0.1, r=0.012, at=(x, y, 0), mat=0)
    g.write("foam", coll, [M["foam"]])
    g = Geo()
    for x in (0.92, 0.96):
        g.cyl(0.011, B1 + 0.035, B1 + 0.048, bevel=0.002, seg=1, at=(x, 0.27, 0), mat=0, n=16)
    g.write("ufl", coll, [M["gold"]])


def build_hinges(M, coll, P):
    plate = Geo()
    barrel = Geo()
    screws = []
    for sx in (-1, 1):
        x = sx * 1.34
        plate.box(0.42, 0.2, 0.17, 0.182, r=0.018, bevel=0.003, seg=2, at=(x, 1.1, 0))
        for sy in (-1, 1):
            for k in (-1, 1):
                screws.append((x + k * 0.16, 1.1 + sy * 0.065, 0.182))
        axis = (x - 0.24, 1.235, 0.215)
        path = np.array([(x - 0.24, HINGE[1], HINGE[2]), (x + 0.24, HINGE[1], HINGE[2])])
        barrel.sweep(path, circle(0.05, 32), mat=0, up=(0, 0, 1))
        for k in range(9):
            xx = x - 0.2 + k * 0.05
            barrel.sweep(np.array([(xx, HINGE[1], HINGE[2]), (xx + 0.014, HINGE[1], HINGE[2])]), circle(0.062, 32), mat=1, up=(0, 0, 1))
    plate.write("hinge_plates", coll, [M["steel"]])
    barrel.write("hinge_barrels", coll, [M["steel"], M["tin"]])
    scatter("hinge_screws", P["screw"], screws, coll)


# ---------- assembly ----------


def build():
    clear_collection("Laptop")
    clear_collection("_parts")
    M = make_materials()
    root = collection("Laptop")
    lib = collection("_parts", hide=False)
    lib.hide_render = True
    lib.hide_viewport = True
    P = library(M, lib)
    base = collection("Base", root)
    build_chassis(M, base, P)
    occ = Board()
    build_board(M, base, P, occ)
    build_memory(M, base, P, occ)
    build_storage(M, base, P, occ)
    for c in L["fans"]:
        occ.mark(c["x"], c["y"], 0.9, 0.86, 0.0)
    build_thermal(M, base, P)
    for i, c in enumerate(L["fans"]):
        fan(M, base, f"fan{i}", c["x"], c["y"], c["r"])
    build_battery(M, base, P)
    build_trackpad(M, base, P)
    build_cables(M, base)
    build_hinges(M, base, P)
    placed = build_small_parts(M, base, P, occ)
    return {"small_parts": placed, "objects": len(base.objects), "mesh_polys": sum(len(o.data.polygons) for o in base.objects if o.type == "MESH")}
