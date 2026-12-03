# Scorer (stage 6)

`scorer/` renders a scene fragment from a camera and measures it against a photo. Everything runs in Node plus headless Chromium on SwiftShader. There's no ML model, no GPU and no Python.

```
node scorer/cli.mjs scene.glsl photo.jpg camera.json --compare cmp.png
```

`camera.json` is in shader space (Y-up, metres): `{"ro":[x,y,z], "ta":[x,y,z], "fovY":55, "hour":10}`. The photo is resized to `--width` (default 512). The render is made at the same size with the same shading code as the preview page (`fragmentSource` in `translator/html.mjs`).

## Output

| Field | What it is |
|---|---|
| `loss` | `1.0 * mae8/255 + 0.5 * (1 - edge.f1)`. Lower is better. This is what optimisers minimise. The weights are `LOSS_WEIGHTS` in `scorer/metrics.mjs`. |
| `mae` | mean absolute error per channel, sRGB 0–255, at full size |
| `mae8` | the same after an 8× box downsample, so it ignores fine texture that can never line up |
| `edge` | Sobel edges, each image thresholded at its own 90th percentile, matched within 2 px. Gives precision, recall and F1. Mostly independent of exposure, so it tracks geometry and camera. |
| `grid` | MAE per block on an 8-column grid, to show where the error is |
| `regions` | per material id (from an id render pass): pixel share, mean photo and render colour, MAE, and `gain` |

`gain` is photo ÷ render per channel in scene radiance. The scorer gets radiance by inverting the renderer's display transform, gamma then ACES, which inverts in closed form. Pixels clipped to white are skipped. When the lighting is right, `gain` is the albedo correction: multiply that material's albedo by it. In the tests, a sofa rendered twice too bright measures 0.495–0.501, and every other region measures 1.000.

`--compare` writes photo | render | error heatmap side by side.

## Checked by `npm test`

The tests use synthetic references rendered from the block-out with a known camera:
- the same camera scores loss < 0.001 and edge F1 = 1
- loss rises steadily as the camera moves 0, 0.1, 0.2, 0.4 and 0.8 m
- loss is lowest at the true field of view against 45°, 50°, 60° and 65°
- a wrong albedo shows up in its own region only, with gain 0.5 ± 0.03
