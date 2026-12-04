// Tests for stage 1 automatic line detection and axis labelling.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectSegments, labelSegments } from '../camera/lines.mjs';
import { solve, project, roomForma } from '../camera/solve.mjs';
import { launch, renderScene } from '../scorer/render.mjs';
import { encodePng } from '../scorer/png.mjs';
import { compile } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';

const DEG = Math.PI / 180;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CAM = { ro: [-2.5, 1.6, -3.5], ta: [1.2, 0.3, 0.8], up: [0, 1, 0], fovY: 55 };
const SIZE = [960, 720];
const ROOM = { x: [-4, 4], z: [-5.25, 5.25], height: 2.8 };

let browser, shell;
before(async () => {
  browser = await launch();
  shell = await render(shellGlsl());
}, { timeout: 120000 });
after(async () => { await browser?.close(); });

const shellGlsl = () => emitScene(compile(roomForma(ROOM))).glsl;
async function render(glsl, cam = CAM, [w, h] = SIZE) {
  const page = await browser.newPage();
  try { return (await renderScene(page, glsl, { ...cam, hour: 10 }, w, h)).image; } finally { await page.close(); }
}
const fovErr = (r) => Math.abs(r.camera.fovY - CAM.fovY);
const unit = (a) => { const n = Math.hypot(...a); return a.map((x) => x / n); };
// Labels only fix the room axes up to a turn of 90 degrees about the vertical
// (x and z can come out swapped), so compare the view direction modulo that.
const viewOff = (c, ref = CAM) => {
  const d = unit(c.ta.map((x, i) => x - c.ro[i])), t = unit(ref.ta.map((x, i) => x - ref.ro[i]));
  return Math.min(...[0, 1, 2, 3].map((k) => {
    let [x, y, z] = t;
    for (let i = 0; i < k; i++) [x, z] = [-z, x];
    return Math.acos(Math.min(1, x * d[0] + y * d[1] + z * d[2])) * 180 / Math.PI;
  }));
};
const detect = (img) => labelSegments(detectSegments(img), [img.w, img.h]);

test('synthetic room: detected lines solve the camera with no annotation', () => {
  const r = solve({ image: SIZE, lines: detect(shell).lines });
  assert.ok(fovErr(r) < 1.5, `fovY ${r.camera.fovY}`);
  const a = viewOff(r.camera);
  assert.ok(a < 1, `view direction off by ${a}`);
});

test('furniture block-out: solve succeeds within 3 degrees', async () => {
  const img = await render(readFileSync(join(ROOT, 'experiments/forma/room-blockout.glsl'), 'utf8'));
  const r = solve({ image: SIZE, lines: detect(img).lines });
  assert.ok(fovErr(r) < 3, `fovY ${r.camera.fovY}`);
});

test('labelling agrees with the true axes (up to the x/z naming swap)', () => {
  const { lines } = detect(shell);
  // The true VP of a world axis is the pixel of a point very far along it.
  const vps = [0, 1, 2].map((ax) => project(CAM, [0, 1, 2].map((i) => (i === ax ? 1e6 : CAM.ro[i])), SIZE));
  const trueAxis = (s) => {
    const mid = [(s[0] + s[2]) / 2, (s[1] + s[3]) / 2], d = unit([s[2] - s[0], s[3] - s[1]]);
    const errs = vps.map((v) => { const to = unit([v[0] - mid[0], v[1] - mid[1]]); return Math.abs(d[0] * to[1] - d[1] * to[0]); });
    return 'xyz'[errs.indexOf(Math.min(...errs))];
  };
  const L = (s) => Math.hypot(s[2] - s[0], s[3] - s[1]);
  const tally = {};
  let all = 0;
  for (const g of 'xyz') for (const s of lines[g]) {
    const t = trueAxis(s);
    tally[g] ??= {}; tally[g][t] = (tally[g][t] ?? 0) + L(s); all += L(s);
  }
  const agree = (perm) => 'xyz'.split('').reduce((t, g) => t + (tally[g]?.[perm[g]] ?? 0), 0) / all;
  const best = Math.max(agree({ x: 'x', y: 'y', z: 'z' }), agree({ x: 'z', y: 'y', z: 'x' }));
  assert.ok(best >= 0.9, `only ${(best * 100).toFixed(0)}% of labelled length agrees: ${JSON.stringify(tally)}`);
});

test('blank image: no segments, empty labelling', () => {
  const data = new Uint8ClampedArray(320 * 240 * 4).fill(128);
  assert.equal(detectSegments({ w: 320, h: 240, data }).length, 0);
  assert.deepEqual(labelSegments([], [320, 240]).lines, { x: [], y: [], z: [] });
});

test('single rectangle: one segment per edge within 1.5 px', () => {
  const w = 200, h = 150, data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 40; y < 110; y++) for (let x = 50; x < 150; x++) data.fill(30, (y * w + x) * 4, (y * w + x) * 4 + 3);
  const segs = detectSegments({ w, h, data });
  assert.equal(segs.length, 4, JSON.stringify(segs));
  const found = new Set();
  for (const [x1, y1, x2, y2] of segs) {
    const vertical = Math.abs(x1 - x2) < 1.5;
    const pos = vertical ? (x1 + x2) / 2 : (y1 + y2) / 2;
    const want = vertical ? [50, 150] : [40, 110];
    const hit = want.find((v) => Math.abs(pos - v) < 1.5);
    assert.ok(hit !== undefined, `edge at ${pos}: ${JSON.stringify(segs)}`);
    found.add(`${vertical}${hit}`);
  }
  assert.equal(found.size, 4);
});

test('noisy render still solves within 3 degrees', () => {
  let s = 7;
  const r = () => { s = (s * 1664525 + 1013904223) % 4294967296; return (s / 4294967296) * 2 - 1; };
  const data = new Uint8ClampedArray(shell.data);
  for (let i = 0; i < data.length; i += 4) { const n = r() * 20; data[i] += n; data[i + 1] += n; data[i + 2] += n; }
  const sol = solve({ image: SIZE, lines: detect({ ...shell, data }).lines });
  assert.ok(fovErr(sol) < 3, `fovY ${sol.camera.fovY}`);
});

test('one-point perspective labels without throwing', async () => {
  const cam = { ro: [0, 1.4, -4], ta: [0, 1.4, 0], up: [0, 1, 0], fovY: 55 };
  const { lines } = detect(await render(shellGlsl(), cam));
  assert.ok(lines.y.length > 0 && lines.x.length + lines.z.length > 0);
});

test('straight-on room: depth lines found, view direction within 0.5 degrees given the focal', async () => {
  const cam = { ro: [0, 1.4, -4.5], ta: [0, 1.25, 5.25], up: [0, 1, 0], fovY: 55 };
  const { lines } = detect(await render(shellGlsl(), cam));
  assert.ok(lines.z.length >= 4, `z has ${lines.z.length} segments`);
  const r = solve({ image: SIZE, lines, focal: 1 / Math.tan(cam.fovY / 2 * DEG) });
  const a = viewOff(r.camera, cam);
  assert.ok(a < 0.5, `view direction off by ${a}`);
});

test('detect CLI: a 1920x1440 photo with --max-width 960 solves from natural-pixel lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p2s-lines-'));
  const png = join(dir, 'room.png'), json = join(dir, 'a.json');
  writeFileSync(png, encodePng(await render(shellGlsl(), CAM, [1920, 1440])));
  execFileSync('node', [join(ROOT, 'camera/detect.mjs'), png, '--out', json, '--max-width', '960']);
  const spec = JSON.parse(readFileSync(json, 'utf8'));
  assert.deepEqual(spec.image, [1920, 1440]);
  assert.equal(spec.auto.maxWidth, 960);
  for (const s of Object.values(spec.lines).flat()) assert.ok(s.every((v, i) => v >= 0 && v <= (i % 2 ? 1440 : 1920)));
  const out = JSON.parse(execFileSync('node', [join(ROOT, 'camera/cli.mjs'), json]).toString());
  assert.ok(Math.abs(out.camera.fovY - CAM.fovY) < 1.5, `fovY ${out.camera.fovY}`);
});

test('detect CLI: usage exits 2, a missing file exits 1', () => {
  assert.equal(spawnSync('node', [join(ROOT, 'camera/detect.mjs')]).status, 2);
  const r = spawnSync('node', [join(ROOT, 'camera/detect.mjs'), '/nonexistent/x.png']);
  assert.equal(r.status, 1);
  assert.match(r.stderr.toString(), /cannot read/);
});

// Rotates the camera's up vector by deg about its view direction.
function rolled(cam, deg) {
  const f = unit(cam.ta.map((x, i) => x - cam.ro[i]));
  const r = unit([f[1] * 0 - f[2] * 1, f[2] * 0 - f[0] * 0, f[0] * 1 - f[1] * 0]); // f x worldUp
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]]; // r x f
  const a = deg * DEG;
  return { ...cam, up: u.map((x, i) => Math.cos(a) * x + Math.sin(a) * r[i]) };
}

test('strongly rolled photo (30 degrees): labelling needs no near-vertical assumption', async () => {
  const cam = rolled(CAM, 30);
  const r = solve({ image: SIZE, lines: detect(await render(shellGlsl(), cam)).lines });
  assert.ok(Math.abs(r.camera.fovY - cam.fovY) < 1.5, `fovY ${r.camera.fovY}`);
  assert.ok(Math.abs(Math.abs(r.angles.roll) - 30) < 1, `roll ${r.angles.roll}`);
});

test('random clutter segments are dropped and the solve holds', () => {
  let s = 7;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const clutter = Array.from({ length: 40 }, () => {
    const u = rnd() * SIZE[0], v = rnd() * SIZE[1], a = rnd() * Math.PI, L = 30 + rnd() * 80;
    return [u, v, u + L * Math.cos(a), v + L * Math.sin(a)];
  });
  const lab = labelSegments([...detectSegments(shell), ...clutter], SIZE);
  assert.ok(lab.dropped >= 30, `only ${lab.dropped} dropped`);
  const r = solve({ image: SIZE, lines: lab.lines });
  assert.ok(fovErr(r) < 1.5, `fovY ${r.camera.fovY}`);
  assert.ok(viewOff(r.camera) < 1, `view direction off by ${viewOff(r.camera)}`);
});
