# The intro film

What a first-time visitor sees: a laptop's internals lying on a cream surface, shiny black liquid
coming up on every part and flowing across the hardware, then rising off its upper edge in smooth
streams with pointed heads and converging into the MachLume Studio logo on the cream above it, and
the logo staying alive under the pointer until the first click. The camera never moves. The film is
path-traced in Blender; the logo stage in the app (`src/ui/intro/`) continues it in real time from
the same surface.

Everything is generated from these scripts from fixed seeds. The `.blend`, textures and frames are
working files outside the repo; only the results in `public/intro/` are committed.

## Pipeline

`INTRO_WORK` is the working folder; every step reads and writes there. Blender 5.2 or later, with
Cycles.

| Step | Script | Makes |
| --- | --- | --- |
| Logo | `lockup.mjs` | The lockup at 8K from the app's own Archivo and `public/icons/mark.svg`, at the top of the frame |
| Printed surfaces | `textures.mjs` | Board art (routing, vias, silkscreen), labels, chip marks, in Chromium |
| Scene | `build.py` | Runs the next four steps and saves the `.blend` |
| Laptop | `hardware.py`, from `layout.json`, on `kit.py` | Every part, in the `Laptop` collection |
| Studio | `stage.py` | The cream floor, softboxes, locked camera, render settings |
| Survey | `survey.py` | Height and part maps by ray casting, so the liquid knows what it crawls over |
| Logo surface | `logofield.py` | The level field `psi`: a Poisson solve over the mask |
| Choreography | `choreo.py` | Pure numpy: sites, pools, beads, streams, outlets, timing |
| Geometry | `liquid.py` | Spheres to SDF to mesh for the bodies; a height field for the logo |
| Frames | `film.py` | Resumable frame renders, falling back to the CPU when a frame outgrows the GPU |
| Video | `encode.py` | H.264 at 1440, 1080 and 720 lines, moov first, through Blender's own FFmpeg |
| Poster | `poster.mjs` | `poster.webp`: the first frame, on screen while the film loads |
| Logo stage | `bake.py` | `plate.webp`, `still.webp`, `matcap.webp`, `field.bin` |

```bash
node scripts/intro/lockup.mjs "$INTRO_WORK/logo"
node scripts/intro/textures.mjs "$INTRO_WORK/tex"
blender -b --factory-startup -P scripts/intro/build.py -- laptop.blend
blender -b laptop.blend -P scripts/intro/film.py -- render frames 1 255 --width 2560 --height 1440 --samples 24 --device both
blender -b laptop.blend -P scripts/intro/bake.py -- public/intro --samples 256 --device both
blender -b --factory-startup -P scripts/intro/encode.py -- frames public/intro
node scripts/intro/poster.mjs frames/f0001.png public/intro/poster.webp
```

`build.py -- laptop.blend --stage` rebuilds only the studio and the logo's field in an existing file,
for lighting and framing work.

## Keeping the film and the stage in step

The stage draws the same drop as the film, `height = HEIGHT * (sqrt(2 * psi + EDGE^2) - EDGE)`, so
the logo at rest matches the last frame. If the logo, the camera or the constants change, these must
change with them, and `bake.py` must run again:

- in `src/ui/intro/stage.ts`: `FIELD`, `HEIGHT`, `EDGE`, `EYE`, `NADIR_Y`, `TOP`, `CREAM`
- in `src/ui/intro/plan.ts`: `LOGO`, `PICTURE`
- in `src/styles.css`: the cream of `.intro`
