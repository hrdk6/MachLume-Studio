"""
Encodes the rendered frames with Blender's own FFmpeg, then moves the index to the front of each
file so a browser can start playing before the whole film has arrived.

    blender -b --factory-startup -P encode.py -- <frames dir> <out dir> [--sizes 1440,1080,720]
"""
import os
import struct
import sys

import bpy

FPS = 30
# H.264 quality per size: the smaller films have fewer pixels to spend bits on.
QUALITY = {1440: 15, 1080: 16, 720: 18}


def encode(frames, out, height):
    files = sorted(f for f in os.listdir(frames) if f.endswith(".png"))
    scene = bpy.data.scenes.new(f"encode{height}")
    r = scene.render
    r.fps = FPS
    # Before the strip exists: its fit to the frame is worked out from these when it is made.
    r.resolution_x = height * 16 // 9
    r.resolution_y = height
    r.resolution_percentage = 100
    seq = scene.sequence_editor_create()
    strips = seq.strips
    strip = strips.new_image("film", os.path.join(frames, files[0]), 1, 1, fit_method="FIT")
    strip.transform.filter = "BOX"
    for f in files[1:]:
        strip.elements.append(f)
    strip.frame_final_duration = len(files)
    scene.frame_start = 1
    scene.frame_end = len(files)
    r.use_sequencer = True
    r.dither_intensity = 1.0
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    r.image_settings.media_type = "VIDEO"
    r.image_settings.file_format = "FFMPEG"
    f = r.ffmpeg
    f.format = "MPEG4"
    f.codec = "H264"
    f.constant_rate_factor = "CUSTOM"
    f.ffmpeg_preset = "BEST"
    f.gopsize = 30
    f.use_max_b_frames = True
    f.max_b_frames = 3
    f.audio_codec = "NONE"
    f.custom_constant_rate_factor = QUALITY.get(height, 17)
    path = os.path.join(out, f"film-{height}.mp4")
    if os.path.exists(path):
        os.remove(path)
    r.filepath = path
    bpy.ops.render.render(animation=True, scene=scene.name)
    # Blender writes the file with the frame range in its name when the path has no digits to fill.
    if not os.path.exists(path):
        made = [n for n in os.listdir(out) if n.startswith(f"film-{height}") and n.endswith(".mp4")]
        os.replace(os.path.join(out, made[0]), path)
    return path


def faststart(path):
    """Rewrites an MP4 with moov ahead of mdat, shifting every chunk offset to match."""
    data = open(path, "rb").read()
    atoms = []
    i = 0
    while i < len(data):
        size, kind = struct.unpack(">I4s", data[i : i + 8])
        head = 8
        if size == 1:
            size = struct.unpack(">Q", data[i + 8 : i + 16])[0]
            head = 16
        elif size == 0:
            size = len(data) - i
        atoms.append((kind, i, size, head))
        i += size
    names = [a[0] for a in atoms]
    if b"moov" not in names or names.index(b"moov") < names.index(b"mdat"):
        return False
    moov = next(a for a in atoms if a[0] == b"moov")
    m = bytearray(data[moov[1] : moov[1] + moov[2]])
    shift = moov[2]

    def walk(start, end):
        p = start
        while p + 8 <= end:
            size = struct.unpack(">I", m[p : p + 4])[0]
            kind = bytes(m[p + 4 : p + 8])
            if size < 8:
                return
            if kind in (b"trak", b"mdia", b"minf", b"stbl"):
                walk(p + 8, p + size)
            elif kind == b"stco":
                n = struct.unpack(">I", m[p + 12 : p + 16])[0]
                for k in range(n):
                    q = p + 16 + k * 4
                    m[q : q + 4] = struct.pack(">I", struct.unpack(">I", m[q : q + 4])[0] + shift)
            elif kind == b"co64":
                n = struct.unpack(">I", m[p + 12 : p + 16])[0]
                for k in range(n):
                    q = p + 16 + k * 8
                    m[q : q + 8] = struct.pack(">Q", struct.unpack(">Q", m[q : q + 8])[0] + shift)
            p += size

    walk(8, len(m))
    with open(path, "wb") as fh:
        for kind, start, size, _ in atoms:
            if kind == b"mdat":
                fh.write(m)
            if kind != b"moov":
                fh.write(data[start : start + size])
    return True


def main():
    argv = sys.argv[sys.argv.index("--") + 1 :]
    frames, out = argv[0], argv[1]
    opts = dict(zip(argv[2::2], argv[3::2]))
    os.makedirs(out, exist_ok=True)
    for h in [int(v) for v in opts.get("--sizes", "1440,1080,720").split(",")]:
        path = encode(frames, out, h)
        moved = faststart(path)
        print("ENCODED", path, os.path.getsize(path), "faststart" if moved else "already fast", flush=True)


if __name__ == "__main__":
    main()
