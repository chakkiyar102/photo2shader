# Pipeline plan

Goal: one interior photo in, one self-contained fragment shader out, matching the photo from its original camera. It should also stay plausible when re-lit, re-finished or viewed from nearby angles.

## Stages

```
photo ──▶ 1. camera + room box ──▶ 2. objects ──▶ 3. scene script (Forma-Pipe)
                                                        │
                    6. score vs photo ◀── 5. GLSL ◀── 4. light + materials
```

1. **Camera and room shell.** Estimate the focal length, camera pose and vanishing lines, then the floor, wall and ceiling planes, including a sloped ceiling. The output is a metric room box plus the camera.
2. **Objects.** Detect furniture and fixtures and fit each one as a few primitives (boxes, cylinders, spheres, cones, tori), with positions and sizes in metres. Claude with vision can propose these, and a numeric fit refines them.
3. **Scene script.** Write the layout as Forma-Pipe. Forma's `--strict` eval rejects non-manifold geometry and reports the bounding box and size of every part, and `forma render` gives a 4-view preview for sanity checks. Keep the script as the source of truth, not the mesh.
4. **Light and materials.** Fit the sun direction and colour, the ambient and sky terms, and per-material albedo, roughness and procedural pattern parameters (laterite blocks, terrazzo chips, tile courses and so on). Leaf-shadow "cookies" and the backdrop through windows are separate fitted layers. This is where most of the reference shader's realism comes from.
5. **Translate to GLSL.** Map Forma primitives to SDFs (box→sdBox, cyl→sdCylinder, and so on), `add`→min, `cut`→max(a,−b) and `intersect`→max. Forma is Z-up and the shader is Y-up, so swap axes here. Forma ships a GBNF grammar (`forma spec --gbnf`), which can drive a parser. Emit the code in the structure used by `reference/house-v1.html`: map(), materials, lighting, then the garden/backdrop.
6. **Score.** Render the shader from the solved camera and compare it with the photo using perceptual loss, edge alignment and a per-region colour error. Iterate on stages 2–4.

## Evaluation set (Poly Haven)

Poly Haven (api.polyhaven.com, all assets CC0) has HDRIs, PBR textures and furniture models. Use them to build synthetic rooms with known camera, geometry, lighting and materials, render them, and run the pipeline on the renders. That gives ground truth for every stage:
- the camera pose error
- per-object position and size error
- the sun direction error, with each HDRI's time-of-day and weather labels as a cross-check
- the error in each material parameter

From a partial scan of the catalogue: there are few or no Kerala-specific materials (laterite, Mangalore tile, red oxide, rattan) and no tropical HDRIs, so real photos are needed for those.

## Decisions so far

- **Lightweight first.** No ML models, no GPU, no Python. The whole toolchain is Node + Playwright (headless Chromium on SwiftShader) + Forma via npx. Each stage starts with closed-form geometry or a small parameter search. A learned model gets added only if a measured failure on the evaluation set shows the simple method can't work. Per stage:
  1. Camera: Manhattan-world vanishing points from line segments (or 2–3 user clicks per direction). Focal length is closed form from two orthogonal VPs, `f = sqrt(-(v1-c)·(v2-c))`. Metric scale comes from one known length: ceiling height, a door (2.1 m) or the camera height.
  2. Objects: Claude vision proposes primitives, then a numeric refine aligns their projected edges with the photo's edge map. No segmentation model.
  4. Light and materials: per-material albedo is the region's median photo colour divided by the rendered shading. The sun direction comes from one shadow edge. Pattern parameters are a grid search over a few values.
  6. Score: computed in the same headless WebGL page. It is per-channel mean absolute error at full resolution and 8× downsampled, an error grid per block, and Sobel edge alignment. No LPIPS, no torch.

- **Output format:** pure GLSL with no textures, in the spirit of the original. Poly Haven assets are for fitting and evaluation only, never loaded by the final shader.
- **Forma's role:** the scene format and validator only. It does not do reconstruction or rendering of the final output.
- **Licensing:** Forma is GPL-3.0. Call it as a separate process (CLI or MCP) rather than linking it into anything you might distribute.

## Open areas and nature

Plants, trees, sky, water and birds are not fitted as primitives. They are procedural shader layers, and their parameters are fitted to the photo: foliage colour and density, tree height and spacing, sky colour, sun direction, bird count. Stage 6 drives that by comparing colour and texture region by region, not edge alignment. `reference/house-v1.html` already does a small version of this: the leaf-shadow cookie and the garden backdrop.

Stage 1 still needs built structure. Under the no-ML rule there is no depth estimation or segmentation, so a photo of pure nature has almost no straight lines to solve the camera from. The scope, in order:
1. **Interiors with the garden visible through openings.** The room fixes the camera. The garden is a fitted procedural backdrop, done as part of stage 4.
2. **Verandas, courtyards and sit-outs.** Pillars, roof lines and floors fix the camera. The plants and trees around them are procedural layers placed on the ground plane.
3. **Pure landscape.** The camera comes from the horizon, the ground plane and EXIF. Everything else is procedural, so the result is a believable scene in the photo's style, not a faithful copy of the photo.

## Open questions

- Stage 1 and stage 4 approaches are settled for now by "Lightweight first" above. Revisit them only on measured failures.
- What to do with the view through windows: a 2D backdrop (as in the reference), or fitted splats (as in the original gist)?
- First real test photo: a room in the Kununangalam house once it's finished.

## Milestones

1. **Done: stage 5 alone.** A Forma-Pipe → GLSL translator (`translator/`) turns `experiments/forma/room-blockout.forma` into `room-blockout.glsl` and a preview page that renders the same block-out. The stage 3 → 5 contract and its tests are in `docs/TRANSLATOR.md`.
2. **Done: stage 6 scorer** (`scorer/`, `docs/SCORER.md`). It gives a loss for optimisers, MAE at full size and 8× down, edge F1, an error grid, and a per-material albedo gain. It is checked on synthetic references.
3. **Done: stage 1 camera solve** (`camera/`, `docs/CAMERA.md`). Vanishing points with a joint refinement, EXIF fallback, metric scale, room box, Forma room shell, and an annotation page. Checked on synthetic projections and end to end through the scorer.
4. **Done: automatic line detection for stage 1** (`camera/detect.mjs`, `camera/lines.mjs`; see `docs/CAMERA.md`).
5. **Next:** `rot` and position lists in the translator, plus walls, openings and a sloped ceiling.
