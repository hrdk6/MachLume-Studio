"""
The modelling kit behind the intro film: meshes built directly from numpy arrays, with clean bevels
and sharp edges where a machined part has them, plus instancing and the materials. Nothing here
knows about laptops; hardware.py assembles the parts.
"""
import math
import os

import bpy
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get("INTRO_WORK") or os.path.join(os.environ.get("TEMP", "."), "machlume-intro")
TEX = os.path.join(WORK, "tex")


# ---------- collections and objects ----------


def collection(name, parent=None, hide=False):
    coll = bpy.data.collections.get(name)
    if coll is None:
        coll = bpy.data.collections.new(name)
    host = parent or bpy.context.scene.collection
    if coll.name not in host.children:
        host.children.link(coll)
    if hide:
        coll.hide_render = True
        coll.hide_viewport = True
    return coll


def clear_collection(name):
    coll = bpy.data.collections.get(name)
    if coll is None:
        return
    for child in list(coll.children):
        clear_collection(child.name)
    for obj in list(coll.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    bpy.data.collections.remove(coll)


# ---------- outlines ----------


def rrect(w, d, r, seg=6):
    """A rounded rectangle, counter-clockwise, centred on the origin."""
    r = max(min(r, min(w, d) / 2 - 1e-5), 1e-4)
    out = []
    for cx, cy, a0 in ((w / 2 - r, d / 2 - r, 0.0), (-w / 2 + r, d / 2 - r, math.pi / 2), (-w / 2 + r, -d / 2 + r, math.pi), (w / 2 - r, -d / 2 + r, 1.5 * math.pi)):
        for i in range(seg + 1):
            a = a0 + i / seg * math.pi / 2
            out.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return np.array(out)


def rrect_ring(w, d, r, seg=6):
    return lambda o: rrect(w - 2 * o, d - 2 * o, r - o, seg)


def circle(radius, n=48):
    a = np.linspace(0, 2 * math.pi, n, endpoint=False)
    return np.stack((np.cos(a) * radius, np.sin(a) * radius), 1)


def circle_ring(radius, n=48):
    return lambda o: circle(radius - o, n)


def poly_ring(points):
    """A closed polygon with mitred insets, for outlines that are not rounded rectangles."""
    p = np.asarray(points, dtype=float)
    # Counter-clockwise, so the inward normal is on the left of each edge.
    area = 0.5 * np.sum(p[:, 0] * np.roll(p[:, 1], -1) - np.roll(p[:, 0], -1) * p[:, 1])
    if area < 0:
        p = p[::-1]
    prev = np.roll(p, 1, 0)
    nxt = np.roll(p, -1, 0)
    e0 = p - prev
    e1 = nxt - p
    e0 /= np.linalg.norm(e0, axis=1, keepdims=True)
    e1 /= np.linalg.norm(e1, axis=1, keepdims=True)
    n0 = np.stack((-e0[:, 1], e0[:, 0]), 1)
    n1 = np.stack((-e1[:, 1], e1[:, 0]), 1)
    bis = n0 + n1
    bis /= np.maximum(np.linalg.norm(bis, axis=1, keepdims=True), 1e-9)
    mitre = 1 / np.maximum(np.sum(bis * n0, axis=1, keepdims=True), 0.2)
    return lambda o: p + bis * mitre * o


def fillet_poly(points, r, seg=4):
    """Rounds every corner of a polygon by radius r."""
    p = np.asarray(points, dtype=float)
    n = len(p)
    out = []
    for i in range(n):
        a, b, c = p[i - 1], p[i], p[(i + 1) % n]
        u = a - b
        v = c - b
        lu, lv = np.linalg.norm(u), np.linalg.norm(v)
        u /= lu
        v /= lv
        ang = math.acos(float(np.clip(np.dot(u, v), -1, 1)))
        t = min(r / max(math.tan(ang / 2), 1e-4), lu * 0.45, lv * 0.45)
        p0, p1 = b + u * t, b + v * t
        for k in range(seg + 1):
            s = k / seg
            out.append((1 - s) ** 2 * p0 + 2 * (1 - s) * s * b + s * s * p1)
    return np.array(out)


# ---------- the mesh accumulator ----------


class Geo:
    """Collects vertices, faces and sharp rings; one Geo becomes one mesh."""

    def __init__(self):
        self.verts = []
        self.faces = []
        self.fmat = []
        self.uvs = []
        self.sharp = []
        self.count = 0

    def add(self, verts, faces, mat=0, uv=None, rings=()):
        verts = np.asarray(verts, dtype=float)
        base = self.count
        self.verts.append(verts)
        self.uvs.append(np.zeros((len(verts), 2)) if uv is None else np.asarray(uv, dtype=float))
        for i, f in enumerate(faces):
            self.faces.append([int(k) + base for k in f])
            self.fmat.append(mat[i] if isinstance(mat, (list, tuple, np.ndarray)) else mat)
        for ring in rings:
            ring = np.asarray(ring) + base
            self.sharp.append(np.stack((ring, np.roll(ring, -1)), 1))
        self.count += len(verts)
        return base

    def prism(self, ring, z0, z1, bevel=0.0, seg=2, at=(0, 0, 0), rz=0.0, mat=0, cap_mat=None, uv_box=None, flip_uv=False, bottom=True):
        """
        An extrusion of ring(0) from z0 to z1 with its rim filleted. ring(o) must return the same
        number of points for every inset o. uv_box=(w, d) maps the top cap to the unit square.
        """
        stops = []
        if bevel > 0:
            for i in range(seg + 1):
                a = i / seg * math.pi / 2
                stops.append((bevel * (1 - math.sin(a)), z0 + bevel * (1 - math.cos(a))))
            for i in range(seg + 1):
                a = i / seg * math.pi / 2
                stops.append((bevel * (1 - math.cos(a)), z1 - bevel * (1 - math.sin(a))))
        else:
            stops = [(0.0, z0), (0.0, z1)]
        outline = [ring(o) for o, _ in stops]
        m = len(outline[0])
        verts = np.zeros((len(stops) * m, 3))
        for k, ((_, z), o) in enumerate(zip(stops, outline)):
            verts[k * m : (k + 1) * m, 0:2] = o
            verts[k * m : (k + 1) * m, 2] = z
        c, s = math.cos(rz), math.sin(rz)
        x = verts[:, 0] * c - verts[:, 1] * s
        y = verts[:, 0] * s + verts[:, 1] * c
        uv = None
        if uv_box:
            uv = np.stack((verts[:, 0] / uv_box[0] + 0.5, verts[:, 1] / uv_box[1] + 0.5), 1)
            if flip_uv:
                uv = 1 - uv
        verts[:, 0] = x + at[0]
        verts[:, 1] = y + at[1]
        verts[:, 2] += at[2]
        faces = []
        mats = []
        for k in range(len(stops) - 1):
            for i in range(m):
                j = (i + 1) % m
                faces.append((k * m + i, k * m + j, (k + 1) * m + j, (k + 1) * m + i))
                mats.append(mat)
        top = len(stops) - 1
        faces.append(tuple(top * m + i for i in range(m)))
        mats.append(mat if cap_mat is None else cap_mat)
        if bottom:
            faces.append(tuple(i for i in range(m - 1, -1, -1)))
            mats.append(mat)
        self.add(verts, faces, mat=mats, uv=uv, rings=(np.arange(m), top * m + np.arange(m)))

    def box(self, w, d, z0, z1, r=0.002, bevel=0.0, seg=2, at=(0, 0, 0), rz=0.0, mat=0, corner=3, **kw):
        self.prism(rrect_ring(w, d, r, corner), z0, z1, bevel, seg, at, rz, mat, **kw)

    def cyl(self, radius, z0, z1, bevel=0.0, seg=2, at=(0, 0, 0), mat=0, n=32, **kw):
        self.prism(circle_ring(radius, n), z0, z1, bevel, seg, at, 0.0, mat, **kw)

    def strip(self, ring, stops, at=(0, 0, 0), mat=0):
        """Rings at (inset, z) stops, joined in order: walls, lips and frames."""
        outline = [ring(o) for o, _ in stops]
        m = len(outline[0])
        verts = np.zeros((len(stops) * m, 3))
        for k, ((_, z), o) in enumerate(zip(stops, outline)):
            verts[k * m : (k + 1) * m, 0:2] = o
            verts[k * m : (k + 1) * m, 2] = z
        verts += np.asarray(at, dtype=float)
        faces = []
        for k in range(len(stops) - 1):
            for i in range(m):
                j = (i + 1) % m
                faces.append((k * m + i, k * m + j, (k + 1) * m + j, (k + 1) * m + i))
        self.add(verts, faces, mat=mat)

    def annulus(self, outer, inner, z, at=(0, 0, 0), mat=0):
        """A flat plate between two outlines of the same length, facing up."""
        m = len(outer)
        verts = np.zeros((2 * m, 3))
        verts[:m, 0:2] = outer
        verts[m:, 0:2] = inner
        verts[:, 2] = z
        verts += np.asarray(at, dtype=float)
        faces = [(i, (i + 1) % m, m + (i + 1) % m, m + i) for i in range(m)]
        self.add(verts, faces, mat=mat, rings=(np.arange(m), m + np.arange(m)))

    def sweep(self, path, section, mat=0, up=(0, 0, 1), closed_ends=True, uv_repeat=None):
        """
        A section (Nx2, in the plane of the path's side and up vectors) swept along a path (Mx3).
        section may be a function of the path parameter 0..1, for crimped ends and tapers.
        uv_repeat gives the units of length one texture repeat covers along the path.
        """
        path = np.asarray(path, dtype=float)
        m = len(path)
        t = np.gradient(path, axis=0)
        t /= np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-9)
        up = np.asarray(up, dtype=float)
        side = np.cross(t, up)
        bad = np.linalg.norm(side, axis=1) < 1e-6
        side[bad] = (1, 0, 0)
        side /= np.linalg.norm(side, axis=1, keepdims=True)
        vert = np.cross(side, t)
        first = section(0.0) if callable(section) else section
        n = len(first)
        verts = np.zeros((m * n, 3))
        for k in range(m):
            sec = section(k / (m - 1)) if callable(section) else section
            verts[k * n : (k + 1) * n] = path[k] + side[k] * sec[:, 0:1] + vert[k] * sec[:, 1:2]
        faces = []
        for k in range(m - 1):
            for i in range(n):
                j = (i + 1) % n
                faces.append((k * n + i, k * n + j, (k + 1) * n + j, (k + 1) * n + i))
        rings = []
        if closed_ends:
            faces.append(tuple(range(n - 1, -1, -1)))
            faces.append(tuple((m - 1) * n + i for i in range(n)))
            rings = (np.arange(n), (m - 1) * n + np.arange(n))
        uv = None
        if uv_repeat:
            arc = np.concatenate(([0.0], np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1))))
            across = (first[:, 0] - first[:, 0].min()) / max(np.ptp(first[:, 0]), 1e-9)
            uv = np.zeros((m * n, 2))
            uv[:, 0] = np.repeat(arc / uv_repeat, n)
            uv[:, 1] = np.tile(across, m)
        self.add(verts, faces, mat=mat, rings=rings, uv=uv)

    def write(self, name, coll, mats, origin=None):
        if not self.verts:
            return None
        verts = np.concatenate(self.verts)
        if origin is not None:
            verts = verts - np.asarray(origin, dtype=float)
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(verts.tolist(), [], self.faces)
        mesh.update()
        for m in mats:
            mesh.materials.append(m)
        nf = len(mesh.polygons)
        mesh.polygons.foreach_set("material_index", self.fmat)
        mesh.polygons.foreach_set("use_smooth", [True] * nf)
        uvs = np.concatenate(self.uvs)
        if np.any(uvs):
            layer = mesh.uv_layers.new(name="UVMap")
            idx = np.zeros(len(mesh.loops), dtype=np.int32)
            mesh.loops.foreach_get("vertex_index", idx)
            layer.uv.foreach_set("vector", uvs[idx].ravel().tolist())
        # Sharp where the angle says so, and on every cap rim.
        mesh.set_sharp_from_angle(angle=math.radians(38))
        if self.sharp:
            keys = np.concatenate(self.sharp)
            n = len(verts)
            want = np.minimum(keys[:, 0], keys[:, 1]).astype(np.int64) * n + np.maximum(keys[:, 0], keys[:, 1])
            ev = np.zeros(len(mesh.edges) * 2, dtype=np.int32)
            mesh.edges.foreach_get("vertices", ev)
            ev = ev.reshape(-1, 2).astype(np.int64)
            have = np.minimum(ev[:, 0], ev[:, 1]) * n + np.maximum(ev[:, 0], ev[:, 1])
            mark = np.isin(have, want)
            attr = mesh.attributes.get("sharp_edge") or mesh.attributes.new("sharp_edge", "BOOLEAN", "EDGE")
            cur = np.zeros(len(mesh.edges), dtype=bool)
            attr.data.foreach_get("value", cur)
            attr.data.foreach_set("value", cur | mark)
        mesh.update()
        obj = bpy.data.objects.new(name, mesh)
        if origin is not None:
            obj.location = origin
        coll.objects.link(obj)
        return obj


# ---------- instancing ----------


def _instancer(part):
    """One small tree per part, with the part set on its own node."""
    name = "ml_instance_" + part.name
    tree = bpy.data.node_groups.get(name)
    if tree:
        return tree
    tree = bpy.data.node_groups.new(name, "GeometryNodeTree")
    tree.is_modifier = True
    tree.interface.new_socket("Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
    tree.interface.new_socket("Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    n = tree.nodes
    inp = n.new("NodeGroupInput")
    outp = n.new("NodeGroupOutput")
    pts = n.new("GeometryNodeMeshToPoints")
    info = n.new("GeometryNodeObjectInfo")
    info.transform_space = "ORIGINAL"
    info.inputs["Object"].default_value = part
    info.inputs["As Instance"].default_value = True
    inst = n.new("GeometryNodeInstanceOnPoints")
    rot = n.new("GeometryNodeInputNamedAttribute")
    rot.data_type = "FLOAT_VECTOR"
    rot.inputs["Name"].default_value = "rot"
    sca = n.new("GeometryNodeInputNamedAttribute")
    sca.data_type = "FLOAT_VECTOR"
    sca.inputs["Name"].default_value = "sca"
    l = tree.links
    l.new(inp.outputs[0], pts.inputs["Mesh"])
    l.new(pts.outputs["Points"], inst.inputs["Points"])
    l.new(info.outputs["Geometry"], inst.inputs["Instance"])
    l.new(rot.outputs["Attribute"], inst.inputs["Rotation"])
    l.new(sca.outputs["Attribute"], inst.inputs["Scale"])
    l.new(inst.outputs["Instances"], outp.inputs[0])
    return tree


def scatter(name, part, points, coll, rot=None, sca=None):
    """Instances `part` at each point (Nx3). rot is Nx3 Euler, sca Nx3; both optional."""
    points = np.asarray(points, dtype=float)
    n = len(points)
    mesh = bpy.data.meshes.new(name)
    mesh.vertices.add(n)
    mesh.vertices.foreach_set("co", points.ravel())
    rot = np.zeros((n, 3)) if rot is None else np.asarray(rot, dtype=float)
    sca = np.ones((n, 3)) if sca is None else np.asarray(sca, dtype=float)
    a = mesh.attributes.new("rot", "FLOAT_VECTOR", "POINT")
    a.data.foreach_set("vector", rot.ravel())
    b = mesh.attributes.new("sca", "FLOAT_VECTOR", "POINT")
    b.data.foreach_set("vector", sca.ravel())
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    coll.objects.link(obj)
    mod = obj.modifiers.new("instances", "NODES")
    mod.node_group = _instancer(part)
    return obj


# ---------- materials ----------


def _bsdf(mat):
    return next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")


def material(name, base=(0.5, 0.5, 0.5), metallic=0.0, rough=0.4, **extra):
    """A Principled material. extra maps socket names (spaces as underscores) to values."""
    mat = bpy.data.materials.get(name)
    if mat is not None:
        return mat
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    b = _bsdf(mat)
    b.inputs["Base Color"].default_value = (*base, 1)
    b.inputs["Metallic"].default_value = metallic
    b.inputs["Roughness"].default_value = rough
    for k, v in extra.items():
        b.inputs[k.replace("_", " ")].default_value = v
    return mat


def image(name, colorspace="sRGB"):
    path = os.path.join(TEX, name + ".png")
    img = bpy.data.images.get(name + ".png") or bpy.data.images.load(path, check_existing=True)
    img.colorspace_settings.name = colorspace
    return img


def _tex_coord(tree, kind="Object", scale=(1, 1, 1), loc=(0, 0, 0)):
    coord = tree.nodes.new("ShaderNodeTexCoord")
    mp = tree.nodes.new("ShaderNodeMapping")
    mp.inputs["Scale"].default_value = scale
    mp.inputs["Location"].default_value = loc
    tree.links.new(coord.outputs[kind], mp.inputs["Vector"])
    return mp.outputs["Vector"]


def scuffed(mat, rough_lo, rough_hi, scale=60.0, bump=0.012, stretch=(1, 1, 1), detail=7.0):
    """Breaks a perfect surface up: roughness drifts with a noise, with a whisper of bump."""
    tree = mat.node_tree
    b = _bsdf(mat)
    coord = _tex_coord(tree, "Object", scale=stretch)
    noise = tree.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = scale
    noise.inputs["Detail"].default_value = detail
    noise.inputs["Roughness"].default_value = 0.62
    tree.links.new(coord, noise.inputs["Vector"])
    ramp = tree.nodes.new("ShaderNodeMapRange")
    ramp.inputs["From Min"].default_value = 0.34
    ramp.inputs["From Max"].default_value = 0.66
    ramp.inputs["To Min"].default_value = rough_lo
    ramp.inputs["To Max"].default_value = rough_hi
    tree.links.new(noise.outputs[0], ramp.inputs["Value"])
    tree.links.new(ramp.outputs[0], b.inputs["Roughness"])
    if bump > 0:
        bp = tree.nodes.new("ShaderNodeBump")
        bp.inputs["Strength"].default_value = 1.0
        bp.inputs["Distance"].default_value = bump
        tree.links.new(noise.outputs[0], bp.inputs["Height"])
        tree.links.new(bp.outputs[0], b.inputs["Normal"])
    return mat


def labelled(name, tex, rough=0.42, metallic=0.0, coat=0.0):
    """A material painted by one of the label sheets, through the part's UVs."""
    mat = bpy.data.materials.get(name)
    if mat is not None:
        return mat
    mat = material(name, rough=rough, metallic=metallic, Coat_Weight=coat)
    tree = mat.node_tree
    t = tree.nodes.new("ShaderNodeTexImage")
    t.image = image(tex)
    t.interpolation = "Smart"
    uv = tree.nodes.new("ShaderNodeUVMap")
    uv.uv_map = "UVMap"
    tree.links.new(uv.outputs[0], t.inputs["Vector"])
    tree.links.new(t.outputs["Color"], _bsdf(mat).inputs["Base Color"])
    return mat


def pcb_material(board):
    """The mainboard: three painted sheets mapped straight down onto the board's plan."""
    name = "pcb"
    mat = bpy.data.materials.get(name)
    if mat is not None:
        return mat
    mat = material(name, Coat_Weight=0.3, Coat_Roughness=0.2)
    tree = mat.node_tree
    b = _bsdf(mat)
    w = board["x1"] - board["x0"]
    d = board["y1"] - board["y0"]
    uv = _tex_coord(tree, "Object", scale=(1 / w, 1 / d, 1), loc=(-board["x0"] / w, -board["y0"] / d, 0))

    def sheet(file, cs):
        t = tree.nodes.new("ShaderNodeTexImage")
        t.image = image(file, cs)
        t.interpolation = "Smart"
        t.extension = "EXTEND"
        tree.links.new(uv, t.inputs["Vector"])
        return t

    col = sheet("pcb_albedo", "sRGB")
    rm = sheet("pcb_rough", "Non-Color")
    hg = sheet("pcb_height", "Non-Color")
    tree.links.new(col.outputs["Color"], b.inputs["Base Color"])
    sep = tree.nodes.new("ShaderNodeSeparateColor")
    tree.links.new(rm.outputs["Color"], sep.inputs[0])
    tree.links.new(sep.outputs[0], b.inputs["Roughness"])
    tree.links.new(sep.outputs[1], b.inputs["Metallic"])
    bp = tree.nodes.new("ShaderNodeBump")
    bp.inputs["Strength"].default_value = 1.0
    bp.inputs["Distance"].default_value = 0.0016
    tree.links.new(hg.outputs["Color"], bp.inputs["Height"])
    tree.links.new(bp.outputs[0], b.inputs["Normal"])
    return mat
