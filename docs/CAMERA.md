# Camera and room box (stage 1)

`camera/` recovers the camera, and optionally the room box, from one photo using straight lines. It uses closed-form geometry plus a small 4-parameter refinement, with no learned models.

```
node camera/detect.mjs photo.jpg --out annotations.json   # draft lines, no hand annotation
open camera/annotate.html            # load the photo, draw lines, press s to save annotations.json
node camera/cli.mjs annotations.json --photo photo.jpg --camera camera.json --forma room.forma
node scorer/cli.mjs scene.glsl photo.jpg camera.json --compare cmp.png
```

To look around the result from this camera, pass `camera.json` (and the photo) to the translator: see "Step-in viewer" in `TRANSLATOR.md`.

**Reviewing a draft:** in `annotate.html` use "Load annotations" to open a draft `annotations.json` over the photo (a warning shows if its image size differs from the photo). Press `d` and click a line to delete it, or `1`/`2`/`3` and click a line to relabel it x/y/z; `u` undoes. On a phone use the on-screen toolbar buttons (one per mode, plus Undo, Save, zoom +/− and Pan to scroll instead of draw). Extra top-level keys such as `auto` are kept when you save with `s`.

## Input: `annotations.json`

All values are in the photo's pixels, with the origin at the top left.

| Key | Meaning |
|---|---|
| `image` | `[width, height]` |
| `lines.x`, `lines.y`, `lines.z` | segments `[u1,v1,u2,v2]` along each room axis. `y` is vertical; `x` and `z` are the two horizontal wall directions. At least two axes, with at least two segments each. Long lines (wall–floor, wall–ceiling, room corners, window frames) constrain the solve far better than short furniture edges. |
| `scale.vertical` | `{foot, top, length}`: a vertical of known height standing on the floor (a door is 2.1 m; floor to ceiling also works). Or use `scale.cameraHeight` in metres. If neither is given, it defaults to 1.4 m. |
| `origin` | `{pixel, world:[x,z]}`: a floor point with known world position. By default the floor point below the camera is the origin. |
| `floorCorners` | pixels where walls meet the floor. These give the room box. |
| `ceiling` | `{below, pixel}`: a floor pixel and the ceiling point directly above it. This gives the room height. |
| `focal35mm`, `focal` | override focal length. `--photo` reads the 35 mm-equivalent focal length from the photo's EXIF data. |

## Method

1. **Vanishing points:** one per axis. It is the least-squares point closest to all of that axis's lines, weighted by segment length.
2. **Focal length:** from each pair of finite, orthogonal vanishing points, `F² = −(v₁·v₂)`, with the principal point at the image centre.
   - Fallback if no pair is usable (a one-point-perspective shot, where only the depth lines converge): EXIF 35 mm focal length.
   - Last resort: a 26 mm phone lens.
3. **Rotation:** from the three axis directions, made orthonormal. Roll is kept: the shader takes it through `uUp`.
4. **Refinement:** Nelder–Mead over rotation, plus focal when it came from vanishing points. It minimises every segment's endpoint distance to its predicted line.
   - Why: the closed form handles each vanishing point separately, so one far, noisy vanishing point (usually the vertical) skews it.
   - Effect: this moved the furniture-only test from 3.3° of focal error to about 1.5°.
5. **Scale:** from the known vertical, or the camera height.
   - Floor points come from intersecting pixel rays with the floor plane `y = 0`.
   - Heights come from a least-squares meeting of the top pixel's ray with a vertical line raised from the foot.
6. **Room box:** floor corners bound the visible walls. Walls the photo can't show (behind the camera) are pushed out to contain the camera, and `room.observed` says which sides were actually seen. `--forma` writes the shell as Forma-Pipe, which passes `forma eval --strict` and translates to GLSL.

The output uses world axes = room axes, Y-up metres: the shader's space. Line directions have no sign, so the solution is defined only up to a 180° turn about the vertical. The solver picks the one where the camera looks toward +z. Automatic labelling (`detect.mjs`) can also name x and z the other way round, which is a 90° turn about the vertical; one photo cannot tell the two apart.

`residualPx` is the RMS distance of segment endpoints from their predicted lines. Above about 1–2 px, it usually means a line has the wrong axis label or a lens is distorting the image.

## Checked by `npm test`

Edges of known boxes are projected through a known camera, with 0.5–1 px noise:
- **Room with walls:** fovY within 0.5°, view direction and up within 0.3°, a 5° roll recovered within 0.2°.
- **Furniture edges only:** within 2°. That's the noise limit for short edges: the solution's residual is at or below the true camera's.
- **One-point perspective:** the EXIF fallback is used and the rotation is still right.
- **Scale and position:** a floor-to-ceiling corner plus an origin anchor place the camera within 5 cm.
- **Room box:** walls within 3 cm and height within 3 cm. Its Forma shell passes `--strict`.
- **End to end:** the solved camera re-renders the block-out with scorer loss < 0.005 and edge F1 > 0.97, against a reference rendered from the true camera.
- **Annotate page:** a smoke test checks it records dragged lines in photo pixels.

## Detecting lines automatically

```
node camera/detect.mjs photo.jpg [--out annotations.json] [--max-width 1280]
node camera/cli.mjs annotations.json
```

`detect.mjs` writes a draft `annotations.json` holding lines only: `image`, `lines.x|y|z`, and an `auto` object (`segments` kept, `dropped` unlabelled, `maxWidth`). Without `--out` it prints the JSON. The solve then uses its 1.4 m camera-height default; add scale, origin and floor corners by hand if you need metres or a room box. The photo is decoded in headless Chromium and shrunk to at most `--max-width` px; segments are scaled back to the photo's natural pixels. The maths is plain JS on RGBA pixels: `camera/lines.mjs` (`detectSegments`) and `camera/manhattan.mjs` (`labelSegments`, re-exported from `lines.mjs`).

In a straight-on (one-point) photo, `detect.mjs` names across-frame horizontals `x`, depth lines (floor-wall edges, converging trusses) `z`, verticals `y`. Only the depth VP is finite, so the focal comes from EXIF or the 26 mm fallback (pass `focal35mm`); the depth VP still fixes yaw and pitch.

Method:
1. **Segments:** grayscale, binomial blur (more passes when measured pixel noise is high), Sobel gradient. Pixels above a threshold are grown into regions by gradient angle (22.5° tolerance, halved and retried when a region isn't straight, as in LSD). Each region is fitted by PCA and kept only if it is a thin straight line at least 2.5% of the image diagonal long. Nearly collinear, overlapping or nearly touching pieces are merged.
2. **Labelling** (`camera/manhattan.mjs`) assumes a Manhattan room and searches whole frames of three orthogonal directions with seeded RANSAC.
   - Each try takes one vanishing point from two segments (sampled by length) and a second from two more that don't point at the first.
   - Focal length comes from their orthogonality (`F² = −(v₁·v₂)`, principal point at the centre); when that is undefined, as in one-point views, it uses EXIF or a 26 mm prior.
   - The third direction is the cross product of the first two. The frame whose three vanishing points explain the most segment length wins. A segment counts when it points at a VP within 1.5° (more for short segments); segments that fit none are dropped.
   - No direction has to look vertical in the image, so strongly rolled photos work. Random clutter can't pull the vertical VP off, because each frame must be orthogonal as a whole: with 40 random segments added, ≥ 30 are dropped and the solve stays within 1.5°.
3. **Names:** `y` is the direction most vertical in the camera frame, `z` the horizontal one most aligned with the view (depth), and `x` the other. x and z can still come out swapped relative to the room you had in mind; that only turns the solved room 90° about the vertical.

Review the draft in `annotate.html` before trusting it: reflections, tiles and cluttered textures add false lines, and lens distortion bends lines near the borders.

## Not yet

- Lens distortion. Wide phone lenses bend straight lines near the image edges, so annotate lines away from the borders.
