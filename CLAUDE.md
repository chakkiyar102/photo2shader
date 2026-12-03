# Notes for Claude Code

Read `docs/PLAN.md` first: it has the pipeline design and the current milestone.

## Context

- The owner is Abhiram. He's building a modern tropical home in Kununangalam, Calicut, and its rooms are the eventual real-world test subjects.
- `reference/house-v1.html` is hand-written, not pipeline output. Treat it as the target style and code structure: one fragment shader with `map()` returning (distance, material id), sphere tracing, soft shadows, a leaf-shadow cookie, an analytic backdrop for rays that leave through openings, ACES tone mapping, and uniforms for time of day, finishes, rain and the lamp.
- shridharathi's gist (https://gist.github.com/shridharathi/2b7d035f0c1a571496a0fbee896f3a7d) is the inspiration. Don't copy its code; no licence is stated.

## Tools

- Forma: `npx -y forma-3d@0.4.2 eval --strict --out x.glb --render x.png script.forma`, or the MCP server `npx -y -p forma-3d@0.4.2 forma-3d-mcp`. Run `forma spec` for the language reference. It uses Z-up metres. Always use strict mode. The version is pinned to 0.4.2: 0.4.3 broke the uruli contract test, so upgrade deliberately and re-run `npm test`.
- Poly Haven API: `https://api.polyhaven.com/assets` (`?t=hdris|textures|models`). Everything there is CC0.

## Conventions

- Shader space is Y-up, metres; the room floor is at y=0.
- Keep the generated shaders WebGL1 / GLSL ES 1.00 compatible so they run on phones.
- Verify shaders by rendering headlessly (Playwright + Chromium with SwiftShader) and looking at the screenshot.
