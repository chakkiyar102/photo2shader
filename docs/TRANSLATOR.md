# Forma-Pipe → GLSL translator (stage 5)

`translator/` turns a Forma-Pipe scene script into a GLSL ES 1.00 scene fragment, plus a standalone preview page. This file is the contract between stage 3 (scene script) and stage 5 (GLSL).

```
npm install                      # Playwright, for tests and renders only
npm run translate -- scene.forma # writes scene.glsl + scene.html
npm run render -- scene.forma    # same, plus scene.{iso,top,front}.png (headless)
npm test                         # unit + contract tests (needs network the first time, for npx forma-3d)
```

## What goes in

A Forma-Pipe script. Forma itself stays the validator: run `forma eval --strict` on the script first. The translator reimplements the subset below and rejects everything else with the line number and the construct's name, never by skipping it.

| Forma | Translated as | Notes |
|---|---|---|
| `box(sx,sy,sz)` | `sdBox` | sizes are full extents, centred |
| `sphere(r)` | `length(p-c)-r` | |
| `cyl(r,h, axis=x\|y\|z)` | `sdCyl` | treated as a true cylinder; `segs<16` (prisms) rejected |
| `cone(r0,r1,h)` | `sdCone` (capped) | r0 at the bottom, centred |
| `torus(R,r)` | `sdTorus` | axis z |
| `at=(x,y,z)` | translation | sets the centre. Position lists `at=[...]` are rejected |
| `z0=Z` | translation in z | sets the bottom and overrides `at`'s z, as Forma does |
| `add` / `cut` / `intersect` | `opU` / `opS` / `opI` | pipe and functional forms, `at=` on add/cut |
| `move(x,y,z)` | translation | baked into primitive centres |
| `bevel(vertical, w)` | `sdBoxCh` | bare boxes only, segs=1: a 45° chamfer with leg `w`, which matches Forma's volume |
| `mat(name, color=, roughness=)`, `color(r,g,b)` | material slot | |
| numbers, `+ - * /`, `sqrt sin cos pi` | evaluated at translate time | |

Not yet: `rot`, `scale`, `mirror`, `array`, `radial`, `shell`, `revolve`, `loft`, `extrude2d`, `tube`, `arc_tube`, `pipe`, `thread`, `subsurf`, the other `bevel` edge sets, `align`/`on`, and position lists. Rotation is the next one worth adding.

## What comes out

**Which part.** The last assignment, as Forma exports it (`--part NAME` picks another). In `room-blockout.forma` that's `room`. `uruli` is defined but never added to it, so it isn't in the shader, just as it isn't in Forma's render.

**Axes.** Forma is Z-up. The shader is Y-up. A Forma point `(x, y, z)` becomes shader `(x, z, −y)`. That's a proper rotation, so handedness is kept, and it is also the glTF convention, so Forma's GLB lines up with the shader with no further change.

**Materials.** Every primitive belongs to the statement that first built it. In `room = floor | add(sofa) | add(table)`, both of the table's boxes are `table`. `mat("name")` renames the slot. Ids count from 1 in order of first appearance in the exported tree. The `.glsl` header lists them, so stage 4 can key off names.

**The `.glsl` fragment** has no uniforms and no textures. It defines:

```glsl
vec2  map(vec3 p);         // (signed distance in metres, material id)
vec3  matAlbedo(float id); // linear albedo
float matRough(float id);
// plus the helpers sdBox, sdBoxCh, sdCyl, sdCone, sdTorus, opU, opS, opI
```

`opS` keeps the material of the solid being cut. Distances are exact for primitives and unions, and a bound (still sign-correct) for cuts, intersections and chamfers. That's fine for sphere tracing.

**The `.html` preview** wraps the fragment in the reference's render loop: sphere tracing, soft shadows, AO, an analytic sky for missed rays, ACES, and an `?hour=` sun. It takes `?view=iso|top|front|side`, `yaw`, `pitch` and `dist`.

## How it's checked

`npm test` runs the real Forma CLI on each test script and checks the translator against it:

1. **Bounds.** Every named part's bounding box matches Forma's report within 6 mm.
2. **Surface.** The generated GLSL is run on the GPU (headless Chromium on SwiftShader) at every vertex of Forma's mesh, where `|d|` must be ≈0. It is also run at each face centroid pushed ±2 cm along the face normal, where the sign must match a ray-parity inside/outside test against Forma's own watertight mesh. The tolerance is 0.5 mm for box-only scenes and 6 mm when there are curves, because Forma tessellates them.

As a sanity check, deliberately breaking the axis swap fails 4 of the 5 contract cases, and a 2 mm error in the chamfer fails the block-out case.

## Step-in viewer

Give the translator the solved camera and, optionally, the photo, and the preview page opens at the photo's viewpoint instead of orbiting the scene:

```
node translator/cli.mjs scene.forma --html out.html --camera camera.json --photo photo.jpg
```

`camera.json` is what `camera/cli.mjs --camera` writes (`ro`, `ta`, `up`, `fovY`, `hour`; `up` defaults to `[0,1,0]`, `hour` to 10). `--photo` (PNG or JPEG, embedded as a data URL so the page stays one file) needs `--camera`; an unreadable or non-image photo exits 1 and writes nothing.

- **Look:** drag (mouse or one finger) turns the view about the camera; pitch is limited to ±85°, roll stays as solved.
- **Move:** `W A S D` / arrows walk, `Q`/`E` (or `PageDown`/`PageUp`) go down/up, at 0.8 m/s; on-screen buttons do the same on a phone. The camera stays within 1.5 m of the solved position, and the offset is shown.
- **Lens:** wheel or two-finger pinch zooms, fovY 20°..100°; the page shows fovY and the 35 mm-equivalent focal length.
- **Reset:** `R` or the Reset button returns to the exact solved camera.
- **Photo:** the canvas is letterboxed to the photo's aspect so render and photo line up pixel for pixel. The Photo slider fades the photo over the render; `P` toggles 0 / 0.5.

The limits are the constants `LEASH`, `SPEED`, `FOV_MIN`, `FOV_MAX` at the top of the page script. `window.__cam` holds `{ro, ta, up, focal}` for headless tests. Without `--camera` the page is the orbit preview as before.
