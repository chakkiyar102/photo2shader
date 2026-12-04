// Tests for automatic line detection and Manhattan labelling (stage 1).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectSegments } from '../camera/lines.mjs';
import { labelSegments } from '../camera/manhattan.mjs';
import { solve, project } from '../camera/solve.mjs';
import { launch, renderScene } from '../scorer/render.mjs';
import { encodePng } from '../scorer/png.mjs';
import { scoreFiles } from '../scorer/score.mjs';
import { compile } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'p2s-lines-'));
const SIZE = [800, 600];
const GLSL = emitScene(compile(readFileSync(join(ROOT, 'experiments/forma/test-room.forma'), 'utf8'))).glsl;
const GENERAL = { ro: [-2.5, 1.6, -3.5], ta: [1.2, 0.9, 0.8], up: [0, 1, 0], fovY: 55, hour: 10 };
const ONEPOINT = { ro: [0.5, 1.4, -3.5], ta: [0.5, 1.4, 0], up: [0, 1, 0], fovY: 50, hour: 10 };

const sub = (a, b) => a.map((x, i) => x - b[i]);
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const angleDeg = (a, b) => (Math.acos(Math.min(1, Math.abs(dot(a, b)) / Math.hypot(...a) / Math.hypot(...b))) * 180) / Math.PI;
const viewErr = (got, want) => angleDeg(sub(got.ta, got.ro), sub(want.ta, want.ro));

// --------------------------------------------------------------- detector

test('detector finds the four edges of an anti-aliased rotated rectangle', () => {
  const W = 320, H = 240, cx = 160, cy = 120, hw = 90, hh = 50, a = (12 * Math.PI) / 180;
  const ca = Math.cos(a), sa = Math.sin(a);
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let cov = 0; // 4x4 supersampling
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
      const px = x + (i + 0.5) / 4 - cx, py = y + (j + 0.5) / 4 - cy;
      if (Math.abs(px * ca + py * sa) < hw && Math.abs(-px * sa + py * ca) < hh) cov++;
    }
    const v = 40 + (180 * cov) / 16;
    data.set([v, v, v, 255], (y * W + x) * 4);
  }
  const corners = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([u, v]) => [cx + u * ca - v * sa, cy + u * sa + v * ca]);
  const edges = corners.map((p, i) => [p, corners[(i + 1) % 4]]);
  const segs = detectSegments({ w: W, h: H, data });
  for (const [p, q] of edges) {
    const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const n = [-(q[1] - p[1]) / L, (q[0] - p[0]) / L];
    const dist = (u, v) => Math.abs((u - p[0]) * n[0] + (v - p[1]) * n[1]);
    const match = segs.find(([u1, v1, u2, v2]) => dist(u1, v1) < 1 && dist(u2, v2) < 1 && Math.hypot(u2 - u1, v2 - v1) > 0.8 * L);
    assert.ok(match, `no segment on edge ${p.map(Math.round)} -> ${q.map(Math.round)}; got ${JSON.stringify(segs)}`);
  }
});

test('flat image gives no segments', () => {
  const data = new Uint8ClampedArray(200 * 150 * 4).fill(128);
  assert.deepEqual(detectSegments({ w: 200, h: 150, data }), []);
});

// ------------------------------------------------- rendered synthetic rooms

let browser;
const renders = {};
before(async () => {
  browser = await launch();
  const page = await browser.newPage();
  for (const [name, cam] of Object.entries({ GENERAL, ONEPOINT })) {
    renders[name] = (await renderScene(page, GLSL, cam, ...SIZE)).image;
  }
  await page.close();
});
after(async () => { await browser?.close(); });

test('general view: detect, label and solve recover the camera rotation and focal', () => {
  const lab = labelSegments(detectSegments(renders.GENERAL), SIZE);
  for (const ax of ['x', 'y', 'z']) assert.ok(lab.lines[ax].length >= 2, `too few ${ax} lines: ${lab.lines[ax].length}`);
  const r = solve({ image: SIZE, lines: lab.lines });
  assert.ok(Math.abs(r.camera.fovY - GENERAL.fovY) < 1, `fovY ${r.camera.fovY}`);
  assert.ok(viewErr(r.camera, GENERAL) < 0.6, `view direction off by ${viewErr(r.camera, GENERAL)}`);
  assert.ok(Math.abs(r.angles.roll) < 0.3, `roll ${r.angles.roll}`);
  assert.ok(r.residualPx < 0.5, `residual ${r.residualPx}`);
});

test('one-point view: labels follow image directions and rotation is right with a known focal', () => {
  const focal = 1 / Math.tan((25 * Math.PI) / 180);
  const lab = labelSegments(detectSegments(renders.ONEPOINT), SIZE, { focal });
  // Level, straight-on camera: x lines run horizontally, y lines vertically.
  for (const [u1, v1, u2, v2] of lab.lines.x) assert.ok(Math.abs(v2 - v1) < 0.02 * Math.abs(u2 - u1) + 1, `x line not horizontal: ${[u1, v1, u2, v2]}`);
  for (const [u1, v1, u2, v2] of lab.lines.y) assert.ok(Math.abs(u2 - u1) < 0.02 * Math.abs(v2 - v1) + 1, `y line not vertical: ${[u1, v1, u2, v2]}`);
  const r = solve({ image: SIZE, lines: lab.lines, focal });
  assert.ok(viewErr(r.camera, ONEPOINT) < 0.3, `view direction off by ${viewErr(r.camera, ONEPOINT)}`);
});

test('random clutter segments are rejected as outliers', () => {
  const segs = detectSegments(renders.GENERAL);
  let s = 7;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const clutter = Array.from({ length: 40 }, () => {
    const u = rnd() * SIZE[0], v = rnd() * SIZE[1], a = rnd() * Math.PI, L = 30 + rnd() * 80;
    return [u, v, u + L * Math.cos(a), v + L * Math.sin(a)];
  });
  const lab = labelSegments([...segs, ...clutter], SIZE);
  assert.ok(lab.outliers >= 30, `only ${lab.outliers} outliers flagged`);
  const r = solve({ image: SIZE, lines: lab.lines });
  assert.ok(Math.abs(r.camera.fovY - GENERAL.fovY) < 1.5, `fovY ${r.camera.fovY}`);
  assert.ok(viewErr(r.camera, GENERAL) < 1, `view direction off by ${viewErr(r.camera, GENERAL)}`);
});

test('end to end: detected lines plus scale and origin re-render the photo', async () => {
  const lab = labelSegments(detectSegments(renders.GENERAL), SIZE);
  // What a person adds in annotate.html: the far wall corner (2.8 m tall) as
  // scale, and its foot as the origin.
  const foot = project(GENERAL, [4, 0, 5.25], SIZE), top = project(GENERAL, [4, 2.8, 5.25], SIZE);
  const r = solve({ image: SIZE, lines: lab.lines, scale: { vertical: { foot, top, length: 2.8 } }, origin: { pixel: foot, world: [4, 5.25] } });
  // Position error grows with distance to the anchor (about 9.5 m here):
  // allow 2% of it, which is what ~0.5 degrees of angle error amounts to.
  const err = Math.hypot(...sub(r.camera.ro, GENERAL.ro));
  const dist = Math.hypot(...sub([4, 0, 5.25], GENERAL.ro));
  assert.ok(err < 0.02 * dist, `camera position off by ${(err * 100).toFixed(1)} cm at ${dist.toFixed(1)} m`);
  const ref = join(TMP, 'general.png'), glsl = join(TMP, 'room.glsl');
  writeFileSync(ref, encodePng(renders.GENERAL));
  writeFileSync(glsl, GLSL);
  const s = await scoreFiles(glsl, ref, { ...r.camera, hour: 10 }, { browser, width: SIZE[0] });
  console.log(`# end-to-end: position error ${(err * 100).toFixed(1)} cm, loss ${s.loss}, edge f1 ${s.edge.f1}`);
  assert.ok(s.loss < 0.03, `loss ${s.loss}`);
});

test('detect CLI writes annotations the solver accepts', () => {
  const png = join(TMP, 'cli.png'), ann = join(TMP, 'ann.json'), cam = join(TMP, 'cam.json');
  writeFileSync(png, encodePng(renders.ONEPOINT));
  execFileSync('node', [join(ROOT, 'camera/detect.mjs'), png, '--out', ann, '--overlay', join(TMP, 'ov.png'), '--solve', cam], { stdio: 'pipe' });
  const a = JSON.parse(readFileSync(ann, 'utf8'));
  assert.deepEqual(a.image, SIZE);
  assert.ok(a.lines.x.length && a.lines.y.length && a.lines.z.length);
  assert.ok(JSON.parse(readFileSync(cam, 'utf8')).fovY > 0);
});
