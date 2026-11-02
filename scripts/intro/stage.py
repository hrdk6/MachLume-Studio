"""
The studio: a seamless cream floor under soft light, with the logo's place at the top of the frame
and the laptop's internals lying below it, smaller than the logo, under a camera that never moves.
It looks straight down through a shifted lens, so the floor stays a flat, undistorted sheet for the
logo to form on, while the hardware is seen a little from the front and keeps its depth. Strip
lights draw the highlights on the liquid.
"""
import math

import bpy
from mathutils import Vector

FPS = 30
FRAMES = 255
SENSOR = 36.0
# The floor the frame spans, and the floor point at its centre.
FRAME_W = 9.0
UNIT = FRAME_W / 1920
FRAME_CENTRE = Vector((0.0, 0.73, 0.0))
# Where the camera hangs: over a point well below the frame's centre, which is what shows the
# hardware's depth. The floor stays square to the lens either way.
NADIR_Y = -3.25
CAMERA_Z = 5.5

CREAM = (0.86, 0.785, 0.645)


def frame_to_floor(px, py):
    """A point on the 1920 by 1080 frame to the floor."""
    return Vector((FRAME_CENTRE.x + (px - 960) * UNIT, FRAME_CENTRE.y + (540 - py) * UNIT, 0.0))


def softbox(name, size, loc, aim, color, power, coll):
    """A rectangular light whose edges fall off, so its reflection on the liquid is a soft band."""
    data = bpy.data.lights.get(name) or bpy.data.lights.new(name, "AREA")
    data.shape = "RECTANGLE"
    data.size, data.size_y = size
    data.color = color
    data.energy = power
    data.spread = math.radians(160)
    data.use_nodes = True
    tree = data.node_tree
    tree.nodes.clear()
    out = tree.nodes.new("ShaderNodeOutputLight")
    em = tree.nodes.new("ShaderNodeEmission")
    tree.links.new(em.outputs[0], out.inputs["Surface"])
    geo = tree.nodes.new("ShaderNodeNewGeometry")
    sep = tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(geo.outputs["Parametric"], sep.inputs[0])

    def edge(socket):
        # 0 at the box's rim, 1 past its feather.
        sub = tree.nodes.new("ShaderNodeMath")
        sub.operation = "SUBTRACT"
        sub.inputs[1].default_value = 0.5
        tree.links.new(socket, sub.inputs[0])
        ab = tree.nodes.new("ShaderNodeMath")
        ab.operation = "ABSOLUTE"
        tree.links.new(sub.outputs[0], ab.inputs[0])
        r = tree.nodes.new("ShaderNodeMapRange")
        r.interpolation_type = "SMOOTHSTEP"
        r.inputs["From Min"].default_value = 0.5
        r.inputs["From Max"].default_value = 0.14
        tree.links.new(ab.outputs[0], r.inputs["Value"])
        return r.outputs[0]

    mul = tree.nodes.new("ShaderNodeMath")
    mul.operation = "MULTIPLY"
    tree.links.new(edge(sep.outputs[0]), mul.inputs[0])
    tree.links.new(edge(sep.outputs[1]), mul.inputs[1])
    tree.links.new(mul.outputs[0], em.inputs["Strength"])
    obj = bpy.data.objects.get(name) or bpy.data.objects.new(name, data)
    if obj.name not in coll.objects:
        coll.objects.link(obj)
    obj.location = loc
    obj.rotation_euler = (Vector(aim) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return obj


def world(scene):
    """A soft, even, warm sky: the fill in the shadows, and what the liquid sees overhead."""
    w = bpy.data.worlds.get("studio") or bpy.data.worlds.new("studio")
    w.use_nodes = True
    tree = w.node_tree
    tree.nodes.clear()
    out = tree.nodes.new("ShaderNodeOutputWorld")
    bg = tree.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (1.0, 0.95, 0.88, 1)
    bg.inputs["Strength"].default_value = 0.5
    tree.links.new(bg.outputs[0], out.inputs[0])
    scene.world = w


def floor_material():
    name = "cream"
    mat = bpy.data.materials.get(name)
    if mat is not None:
        bpy.data.materials.remove(mat)
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    tree = mat.node_tree
    b = next(n for n in tree.nodes if n.type == "BSDF_PRINCIPLED")
    b.inputs["Base Color"].default_value = (*CREAM, 1)
    b.inputs["Roughness"].default_value = 0.56
    b.inputs["Specular IOR Level"].default_value = 0.3
    # The finest paper grain, enough that the floor is a surface and not a fill colour.
    coord = tree.nodes.new("ShaderNodeTexCoord")
    n = tree.nodes.new("ShaderNodeTexNoise")
    n.inputs["Scale"].default_value = 340.0
    n.inputs["Detail"].default_value = 3.0
    tree.links.new(coord.outputs["Object"], n.inputs["Vector"])
    bp = tree.nodes.new("ShaderNodeBump")
    bp.inputs["Strength"].default_value = 0.12
    bp.inputs["Distance"].default_value = 0.002
    tree.links.new(n.outputs[0], bp.inputs["Height"])
    tree.links.new(bp.outputs[0], b.inputs["Normal"])
    return mat


def floor(coll):
    name = "floor"
    obj = bpy.data.objects.get(name)
    if obj:
        bpy.data.objects.remove(obj, do_unlink=True)
    mesh = bpy.data.meshes.get(name)
    if mesh:
        bpy.data.meshes.remove(mesh)
    mesh = bpy.data.meshes.new(name)
    s = 40.0
    mesh.from_pydata([(-s, -s, 0), (s, -s, 0), (s, s, 0), (-s, s, 0)], [], [(0, 1, 2, 3)])
    mesh.update()
    mesh.materials.append(floor_material())
    obj = bpy.data.objects.new(name, mesh)
    coll.objects.link(obj)
    return obj


LIGHTS = {
    # name: (size, position, aim, colour, power)
    # Flat metal seen from this camera mirrors a patch of ceiling over and behind the laptop (x within
    # 4, y above -0.5). Nothing bright hangs there, or the foil and plates burn out to white.
    "key": ((9.0, 7.0), (-7.0, -5.6, 6.2), (0.0, -0.4, 0.0), (1.0, 0.97, 0.92), 900),
    # The one exception, kept dim: a feathered glow that gives the foil and plates their silver.
    "ceiling": ((13.0, 11.0), (0.0, 4.0, 7.6), (0.0, 2.4, 0.0), (1.0, 0.98, 0.95), 240),
    # Long strips: the bright lines and soft bands that make the liquid read as wet.
    "crown": ((8.0, 0.5), (0.0, -2.9, 6.4), (0.0, -1.0, 0.0), (1.0, 1.0, 1.0), 110),
    "strip_l": ((0.5, 9.0), (-7.0, 0.8, 3.0), (0.0, 0.6, 0.2), (1.0, 0.98, 0.95), 240),
    "strip_r": ((0.5, 9.0), (7.0, 0.4, 3.0), (0.0, 0.6, 0.2), (1.0, 0.95, 0.88), 210),
    "front": ((9.0, 0.5), (0.0, -7.2, 2.8), (0.0, -0.6, 0.2), (1.0, 0.98, 0.95), 170),
    "back": ((10.0, 0.5), (0.0, 8.6, 2.6), (0.0, 1.0, 0.2), (1.0, 0.97, 0.92), 200),
}
OLD = ("rim", "sheen", "film", "film_aim", "Light", "Camera", "Cube")


def camera(scene, coll):
    cam = bpy.data.cameras.get("film") or bpy.data.cameras.new("film")
    cam.animation_data_clear()
    cam.sensor_fit = "HORIZONTAL"
    cam.sensor_width = SENSOR
    cam.lens = SENSOR * CAMERA_Z / FRAME_W
    cam.shift_x = 0.0
    cam.shift_y = (FRAME_CENTRE.y - NADIR_Y) / FRAME_W
    cam.clip_start = 0.1
    cam.clip_end = 100.0
    cam.dof.use_dof = False
    obj = bpy.data.objects.new("film", cam)
    coll.objects.link(obj)
    obj.location = (0.0, NADIR_Y, CAMERA_Z)
    obj.rotation_euler = (0.0, 0.0, 0.0)
    scene.camera = obj
    return obj


def render_settings(scene, device="CPU"):
    r = scene.render
    r.engine = "CYCLES"
    r.resolution_x = 1920
    r.resolution_y = 1080
    r.resolution_percentage = 100
    r.fps = FPS
    r.film_transparent = False
    r.use_persistent_data = True
    scene.frame_start = 1
    scene.frame_end = FRAMES
    c = scene.cycles
    c.device = device
    c.samples = 36
    # A fixed seed: the camera and hardware never move, so everything but the liquid stays
    # identical from frame to frame, with no flicker for the encoder to chase.
    c.use_animated_seed = False
    c.seed = 1102
    c.use_adaptive_sampling = True
    c.adaptive_threshold = 0.02
    c.use_denoising = True
    c.denoiser = "OPENIMAGEDENOISE"
    c.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    c.denoising_prefilter = "ACCURATE"
    c.max_bounces = 8
    c.diffuse_bounces = 4
    c.glossy_bounces = 6
    c.transmission_bounces = 6
    c.transparent_max_bounces = 8
    c.caustics_reflective = False
    c.caustics_refractive = False
    c.sample_clamp_indirect = 8.0
    c.blur_glossy = 0.6
    c.use_auto_tile = False
    c.texture_limit_render = "OFF"
    vs = scene.view_settings
    # Keeps the cream the cream it was chosen to be; highlights still roll off gently.
    vs.view_transform = "Khronos PBR Neutral"
    vs.look = "None"
    vs.exposure = 0.0


def build(scene=None, device="CPU"):
    from kit import collection

    scene = scene or bpy.context.scene
    for name in OLD:
        o = bpy.data.objects.get(name)
        if o:
            bpy.data.objects.remove(o, do_unlink=True)
    coll = collection("Stage")
    world(scene)
    floor(coll)
    for name, (size, loc, aim, col, power) in LIGHTS.items():
        softbox(name, size, loc, aim, col, power, coll)
    obj = camera(scene, coll)
    render_settings(scene, device)
    return obj
