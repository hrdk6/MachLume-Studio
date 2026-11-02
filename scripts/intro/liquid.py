"""
How the liquid becomes geometry, in two domains:

- Off the floor it is a cloud of spheres (position, radius, velocity) melted into one surface by a
  signed distance grid, so beads, veins and tentacles merge the way a viscous liquid does.
- As the logo on the floor it is a height field, computed per frame at far finer resolution than any
  voxel grid could reach, because the logo's reflections show every flaw in a surface.

Both share one material: properly black, and glossy. In a bright room it must not reflect much, or
it greys; the strip lights are bright enough to draw their highlights on it anyway.
"""
import bpy
import numpy as np

import kit
from kit import _bsdf, collection

VOXEL = 0.0026


def venom_material():
    name = "venom"
    mat = bpy.data.materials.get(name)
    if mat is not None:
        return mat
    mat = kit.material(
        name,
        (0.0011, 0.0011, 0.0011),
        0.0,
        0.06,
        IOR=1.45,
        Specular_IOR_Level=0.42,
    )
    tree = mat.node_tree
    b = _bsdf(mat)
    # A faint, slow drift in the gloss, so the surface never looks like glass on chrome.
    coord = tree.nodes.new("ShaderNodeTexCoord")
    n = tree.nodes.new("ShaderNodeTexNoise")
    n.inputs["Scale"].default_value = 8.0
    n.inputs["Detail"].default_value = 2.0
    tree.links.new(coord.outputs["Object"], n.inputs["Vector"])
    r = tree.nodes.new("ShaderNodeMapRange")
    r.inputs["To Min"].default_value = 0.045
    r.inputs["To Max"].default_value = 0.085
    tree.links.new(n.outputs[0], r.inputs["Value"])
    tree.links.new(r.outputs[0], b.inputs["Roughness"])
    return mat


def _sphere_tree():
    name = "ml_venom_melt"
    tree = bpy.data.node_groups.get(name)
    if tree:
        bpy.data.node_groups.remove(tree)
    tree = bpy.data.node_groups.new(name, "GeometryNodeTree")
    tree.is_modifier = True
    tree.interface.new_socket("Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
    tree.interface.new_socket("Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    n = tree.nodes
    l = tree.links
    inp = n.new("NodeGroupInput")
    outp = n.new("NodeGroupOutput")
    radius = n.new("GeometryNodeInputNamedAttribute")
    radius.data_type = "FLOAT"
    radius.inputs["Name"].default_value = "r"
    pts = n.new("GeometryNodeMeshToPoints")
    l.new(inp.outputs[0], pts.inputs["Mesh"])
    sdf = n.new("GeometryNodePointsToSDFGrid")
    sdf.name = "sdf"
    sdf.inputs["Voxel Size"].default_value = VOXEL
    l.new(pts.outputs["Points"], sdf.inputs["Points"])
    l.new(radius.outputs["Attribute"], sdf.inputs["Radius"])
    # Surface tension: the spheres' creases fill and small pits close.
    smooth = n.new("GeometryNodeSDFGridMean")
    smooth.name = "smooth"
    smooth.inputs["Width"].default_value = 2
    smooth.inputs["Iterations"].default_value = 2
    l.new(sdf.outputs[0], smooth.inputs["Grid"])
    mesher = n.new("GeometryNodeGridToMesh")
    mesher.inputs["Threshold"].default_value = 0.0
    mesher.inputs["Adaptivity"].default_value = 0.0
    l.new(smooth.outputs[0], mesher.inputs["Grid"])
    # Each vertex takes the motion of the nearest sphere, for motion blur on a surface whose
    # topology changes every frame.
    near = n.new("GeometryNodeSampleNearest")
    near.domain = "POINT"
    l.new(inp.outputs[0], near.inputs["Geometry"])
    vel_in = n.new("GeometryNodeInputNamedAttribute")
    vel_in.data_type = "FLOAT_VECTOR"
    vel_in.inputs["Name"].default_value = "v"
    sample = n.new("GeometryNodeSampleIndex")
    sample.data_type = "FLOAT_VECTOR"
    sample.domain = "POINT"
    l.new(inp.outputs[0], sample.inputs["Geometry"])
    l.new(vel_in.outputs["Attribute"], sample.inputs["Value"])
    l.new(near.outputs["Index"], sample.inputs["Index"])
    store = n.new("GeometryNodeStoreNamedAttribute")
    store.data_type = "FLOAT_VECTOR"
    store.domain = "POINT"
    store.inputs["Name"].default_value = "velocity"
    l.new(mesher.outputs["Mesh"], store.inputs["Geometry"])
    l.new(sample.outputs["Value"], store.inputs["Value"])
    shade = n.new("GeometryNodeSetShadeSmooth")
    l.new(store.outputs["Geometry"], shade.inputs["Mesh"])
    mat = n.new("GeometryNodeSetMaterial")
    mat.inputs["Material"].default_value = venom_material()
    l.new(shade.outputs["Mesh"], mat.inputs["Geometry"])
    l.new(mat.outputs["Geometry"], outp.inputs[0])
    return tree


def setup():
    coll = collection("Liquid")
    obj = bpy.data.objects.get("venom_spheres")
    if obj is None:
        mesh = bpy.data.meshes.new("venom_spheres")
        obj = bpy.data.objects.new("venom_spheres", mesh)
        coll.objects.link(obj)
    obj.modifiers.clear()
    mod = obj.modifiers.new("melt", "NODES")
    mod.node_group = _sphere_tree()
    obj.data.materials.clear()
    obj.data.materials.append(venom_material())
    glass = bpy.data.objects.get("venom_glass")
    if glass is None:
        mesh = bpy.data.meshes.new("venom_glass")
        glass = bpy.data.objects.new("venom_glass", mesh)
        coll.objects.link(glass)
    glass.data.materials.clear()
    glass.data.materials.append(venom_material())
    return obj, glass


def set_spheres(obj, pos, radius, vel):
    """Replaces the sphere cloud. pos and vel are Nx3 (world units; vel per second), radius N."""
    old = obj.data
    mesh = bpy.data.meshes.new("venom_spheres")
    n = len(pos)
    if n == 0:
        # An empty grid has nothing to melt; a single tiny sphere out of sight keeps the tree valid.
        pos = np.array([[0.0, 0.0, -5.0]])
        radius = np.array([0.01])
        vel = np.zeros((1, 3))
        n = 1
    mesh.vertices.add(n)
    mesh.vertices.foreach_set("co", np.asarray(pos, dtype=np.float32).ravel())
    a = mesh.attributes.new("r", "FLOAT", "POINT")
    a.data.foreach_set("value", np.asarray(radius, dtype=np.float32))
    b = mesh.attributes.new("v", "FLOAT_VECTOR", "POINT")
    b.data.foreach_set("vector", np.asarray(vel, dtype=np.float32).ravel())
    mesh.materials.append(venom_material())
    mesh.update()
    obj.data = mesh
    bpy.data.meshes.remove(old)


def set_mesh(obj, verts, faces, vel=None):
    """Replaces a mesh of liquid. verts is Nx3 in world units, faces Mx3 or Mx4, vel per second."""
    old = obj.data
    mesh = bpy.data.meshes.new(obj.name)
    if len(verts):
        faces = np.asarray(faces, dtype=np.int32)
        k = faces.shape[1]
        nf = len(faces)
        mesh.vertices.add(len(verts))
        mesh.loops.add(nf * k)
        mesh.polygons.add(nf)
        mesh.vertices.foreach_set("co", np.asarray(verts, dtype=np.float32).ravel())
        mesh.polygons.foreach_set("loop_start", np.arange(0, nf * k, k, dtype=np.int32))
        mesh.loops.foreach_set("vertex_index", faces.ravel())
        mesh.update(calc_edges=True)
        mesh.polygons.foreach_set("use_smooth", np.ones(nf, dtype=bool))
        if vel is not None:
            v = mesh.attributes.new("velocity", "FLOAT_VECTOR", "POINT")
            v.data.foreach_set("vector", np.asarray(vel, dtype=np.float32).ravel())
        mesh.update()
    mesh.materials.append(venom_material())
    obj.data = mesh
    bpy.data.meshes.remove(old)
