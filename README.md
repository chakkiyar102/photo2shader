# photo2shader

Turn a single photo of a room into a self-contained GLSL shader. The shader has no textures, just geometry, light and materials written as code, and you can re-light it, re-finish it and fly a camera through it.

Inspired by shridharathi's Shadertoy room, "a sunlit tropical-modernist room, recreated from one photograph". That gist ships the finished shader but not the scripts that fitted it to the photo. This repo is an attempt to build that missing pipeline.

## What's here

| Path | What it is |
|---|---|
| `reference/house-v1.html` | A hand-written WebGL page: a Kerala-style living room (clay-tile roof, laterite wall, courtyard) with a time-of-day slider, monsoon mode and switchable finishes. It sets the visual bar and is the target format for the pipeline's output. |
| `experiments/forma/` | A first test of [Forma](https://github.com/wrong-nebula/forma) as the intermediate scene format, with the translated `.glsl`, preview `.html` and renders. |
| `translator/` | Stage 5: the Forma-Pipe → GLSL translator. See `docs/TRANSLATOR.md`. |
| `camera/` | Stage 1: camera and room box from one photo (vanishing points). See `docs/CAMERA.md`. |
| `scorer/` | Stage 6: scores a shader render against a photo. See `docs/SCORER.md`. |
| `test/` | Contract tests against the Forma CLI, a headless GPU probe of the generated `map()`, and a render script. |
| `docs/PLAN.md` | Pipeline design, stages, evaluation plan and open questions. |
| `CLAUDE.md` | Working notes for Claude Code sessions in this repo. |

## Run the reference

Open `reference/house-v1.html` in a browser. It needs WebGL and loads nothing except a Google Font.

## GUI

One browser page that runs the whole current pipeline on a photo: upload, auto-detected lines (fix them, add floor corners), solve camera and room shell, then the step-in viewer and the score against the photo. Only the room shell is built so far (objects and materials/light are not).

```
npm run gui              # photo2shader GUI on http://127.0.0.1:8813
npm run gui -- --port 9000
```

It binds to `127.0.0.1` by default. To open it from a phone or another computer, publish it on your tailnet instead of binding a public address:

```
tailscale serve --bg 8813
```

Runs are kept in `out/gui/<id>/` (photo, draft, annotations, camera, room, viewer, compare image); `/?run=<id>` reopens one.
