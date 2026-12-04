# Camera and room box (stage 1)

`camera/` recovers the camera, and optionally the room box, from one photo using straight lines. It uses closed-form geometry plus a small 4-parameter refinement, with no learned models.

```
node camera/detect.mjs photo.jpg --out annotations.json --overlay lines.png   # automatic lines, labelled x/y/z
open camera/annotate.html            # optional: load photo + annotations, fix labels (shift-click), add scale/floor corners, press s
node camera/cli.mjs annotations.json --photo photo.jpg --camera camera.json --forma room.forma
node scorer/cli.mjs scene.glsl photo.jpg camera.json --compare cmp.png
```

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

The output uses world axes = room axes, Y-up metres: the shader's space. Line directions have no sign, so the solution is defined only up to a 180° turn about the vertical. The solver picks the one where the camera looks toward +z.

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

## Automatic lines (`camera/detect.mjs`)

1. **Segments** (`camera/lines.mjs`, in the style of LSD, pure JS). The photo is converted to grey and capped at 1024 px on its long side, then blurred slightly.
   - Gradient comes from a Sobel filter. Starting from the strongest pixels, regions grow over neighbours whose edge direction agrees within 22.5°.
   - Each region gets a principal-axis line fit, and is kept only if it's long (≥ 3% of the image diagonal) and dense enough to be thin.
   - A region that grew around a corner into a neighbouring edge is released and regrown with half the tolerance (LSD's refinement). Without this, strong wall edges were lost.
2. **Labelling** (`camera/manhattan.mjs`) is a random-sampling search (RANSAC) over sets of three perpendicular room directions.
   - Each try takes one vanishing point from 2 segments and a second from 2 more. Focal length comes from their orthogonality, or from an EXIF or 26 mm prior when orthogonality can't settle it.
   - The third, orthogonal direction completes the set. The set explaining the most segment length wins.
   - Labels: y = the most vertical direction, z = the horizontal one most aligned with the view (depth), x = the other. Segments that fit no direction are dropped as outliers.
3. `solve()` then refines as usual. Lines alone give rotation and focal length. Position still needs a scale and an origin, the same as with annotated lines.

Checked by `npm test` (`test/lines.test.mjs`):
- **Anti-aliased rotated rectangle:** all 4 edges found within 1 px.
- **Rendered test room (`experiments/forma/test-room.forma`), general view:** fovY within 1°, view direction within 0.6°, roll within 0.3°. Measured: 0.5°, 0.38° and 0.09°.
- **One-point view:** x lines horizontal and y lines vertical. Rotation within 0.3° when focal length is known.
- **40 random clutter segments added:** at least 30 flagged as outliers, and the solve stays within 1.5° and 1°.
- **End to end, with a scale and origin added:** the camera lands within 2% of the anchor distance (13 cm at 9.5 m). The re-render scores loss 0.020 and edge F1 0.96.

## Not yet

- Refining the camera against the scorer. A small search over pose and focal length that minimises the stage 6 loss, starting from the line solution, should close the remaining ~0.5°.
- Lens distortion. Wide phone lenses bend straight lines near the image edges, so annotate lines away from the borders.
