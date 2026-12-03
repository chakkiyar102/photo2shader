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

- **Output format:** pure GLSL with no textures, in the spirit of the original. Poly Haven assets are for fitting and evaluation only, never loaded by the final shader.
- **Forma's role:** the scene format and validator only. It does not do reconstruction or rendering of the final output.
- **Licensing:** Forma is GPL-3.0. Call it as a separate process (CLI or MCP) rather than linking it into anything you might distribute.

## Open questions

- Which camera and room-layout estimator to use for stage 1 (a learned layout model, or classic vanishing-point solving)?
- How to fit procedural material patterns: a differentiable SDF renderer, or a search over a small parameter set?
- What to do with the view through windows: a 2D backdrop (as in the reference), or fitted splats (as in the original gist)?
- First real test photo: a room in the Kununangalam house once it's finished.

## Suggested first milestone

Stage 5 alone: a Forma-Pipe → GLSL translator that turns `experiments/forma/room-blockout.forma` into a shader that renders the same block-out. It's small and testable, and it fixes the contract between stages 3 and 5.
