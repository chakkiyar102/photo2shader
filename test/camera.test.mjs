// Tests for the stage 1 camera solve. Edges of known boxes are projected
// through a known camera (with pixel noise), and the solve must recover it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { solve, project, focalFrom35mm, roomForma } from '../camera/solve.mjs';
import { readExif } from '../camera/exif.mjs';
import { launch, renderScene } from '../scorer/render.mjs';
import { encodePng } from '../scorer/png.mjs';
import { scoreFiles } from '../scorer/score.mjs';
import { compile } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'p2s-cam-'));
const SIZE = [640, 480];
const CAM = { ro: [-2.5, 1.6, -3.5], ta: [1.2, 0.3, 0.8], up: [0, 1, 0], fovY: 55 };

// Block-out furniture in shader space (from experiments/forma/room-blockout.glsl).
const BOXES = [
  { c: [2.35, 0.2, 1.0], h: [0.5, 0.2, 1.2] },   // sofa
  { c: [0.7, 0.385, 1.0], h: [0.55, 0.035, 0.75] }, // table top
  { c: [0.7, 0.18, 1.0], h: [0.38, 0.18, 0.52] },  // table base
  { c: [0, -0.05, 0], h: [4, 0.05, 5.25] },        // floor slab
];
// The same furniture inside a 2.8 m room: walls give the long floor, ceiling
// and corner lines a real interior photo has.
const ROOM = [
  ...BOXES,
  { c: [4.05, 1.4, 0], h: [0.05, 1.4, 5.25] },  // right wall, inner face x = 4
  { c: [0, 1.4, 5.3], h: [4, 1.4, 0.05] },      // back wall, inner face z = 5.25
  { c: [0, 2.85, 0], h: [4, 0.05, 5.25] },      // ceiling slab, underside y = 2.8
];

// Deterministic noise in [-a, a].
function rng(seed = 1) {
  let s = seed;
  return (a) => { s = (s * 1664525 + 1013904223) % 4294967296; return (s / 4294967296 * 2 - 1) * a; };
}

const sub = (a, b) => a.map((x, i) => x - b[i]);
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const unit = (a) => { const n = Math.hypot(...a); return a.map((x) => x / n); };
const angleDeg = (a, b) => (Math.acos(Math.min(1, Math.abs(dot(unit(a), unit(b))))) * 180) / Math.PI;

// 12 edges of each box, labelled by axis; only edges fully in front of the camera.
function segments(cam, boxes, noise = 0.5, seed = 1) {
  const r = rng(seed);
  const fw = unit(sub(cam.ta, cam.ro));
  const lines = { x: [], y: [], z: [] };
  for (const { c, h } of boxes) {
    for (let ax = 0; ax < 3; ax++) {
      const o = [0, 1, 2].filter((i) => i !== ax);
      for (const s1 of [-1, 1]) for (const s2 of [-1, 1]) {
        const a = c.slice(), b = c.slice();
        a[ax] -= h[ax]; b[ax] += h[ax];
        for (const p of [a, b]) { p[o[0]] += s1 * h[o[0]]; p[o[1]] += s2 * h[o[1]]; }
        if (dot(sub(a, cam.ro), fw) < 0.3 || dot(sub(b, cam.ro), fw) < 0.3) continue;
        const pa = project(cam, a, SIZE), pb = project(cam, b, SIZE);
        if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) < 15) continue; // too short to measure
        lines['xyz'[ax]].push([pa[0] + r(noise), pa[1] + r(noise), pb[0] + r(noise), pb[1] + r(noise)]);
      }
    }
  }
  return lines;
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
// The camera's own up vector (perpendicular to the view), as the shader builds it.
const camUp = (c) => { const fw = unit(sub(c.ta, c.ro)); return cross(unit(cross(fw, c.up ?? [0, 1, 0])), fw); };

function assertCamera(got, want, { fov = 1, dirDeg = 0.5 } = {}) {
  assert.ok(Math.abs(got.fovY - want.fovY) < fov, `fovY ${got.fovY.toFixed(2)} vs ${want.fovY}`);
  const gfw = sub(got.ta, got.ro), wfw = sub(want.ta, want.ro);
  assert.ok(angleDeg(gfw, wfw) < dirDeg, `view direction off by ${angleDeg(gfw, wfw).toFixed(3)} deg`);
  const du = angleDeg(camUp(got), camUp(want));
  assert.ok(du < dirDeg, `camera up off by ${du.toFixed(3)} deg`);
}

test('general view of a room: focal and rotation from three vanishing points', () => {
  for (const seed of [1, 2, 3]) {
    const r = solve({ image: SIZE, lines: segments(CAM, ROOM, 0.5, seed) });
    assert.match(r.focalSource, /vanishing points/);
    assertCamera(r.camera, CAM, { fov: 0.5, dirDeg: 0.3 });
  }
});

test('furniture edges only: short lines constrain focal less, still within 2 degrees', () => {
  // Measured on seeds 1-5: the solution's residual is at or below the true
  // camera's, so the spread is the noise limit of short edges, not the solver.
  for (const seed of [1, 2, 3, 4, 5]) {
    const r = solve({ image: SIZE, lines: segments(CAM, BOXES, 0.5, seed) });
    assertCamera(r.camera, CAM, { fov: 2, dirDeg: 1 });
  }
});

test('5 degree roll is recovered', () => {
  const fw = unit(sub(CAM.ta, CAM.ro));
  const right0 = unit([fw[1] * 0 - fw[2] * 1, fw[2] * 0 - fw[0] * 0, fw[0] * 1 - fw[1] * 0]); // fw x (0,1,0)
  const up0 = [right0[1] * fw[2] - right0[2] * fw[1], right0[2] * fw[0] - right0[0] * fw[2], right0[0] * fw[1] - right0[1] * fw[0]];
  const a = (5 * Math.PI) / 180;
  const up = up0.map((x, i) => Math.cos(a) * x + Math.sin(a) * right0[i]);
  const cam = { ...CAM, up };
  const r = solve({ image: SIZE, lines: segments(cam, ROOM) });
  assertCamera(r.camera, cam, { fov: 0.5, dirDeg: 0.3 });
  assert.ok(Math.abs(Math.abs(r.angles.roll) - 5) < 0.2, `roll ${r.angles.roll}`);
});

test('one-point perspective falls back to the EXIF focal length', () => {
  // Level camera looking straight down +z: x and y lines are parallel in the image.
  const f35 = 26;
  const fovY = (2 * Math.atan(1 / focalFrom35mm(f35, SIZE)) * 180) / Math.PI;
  const cam = { ro: [0.5, 1.4, -4], ta: [0.5, 1.4, 0], up: [0, 1, 0], fovY };
  const r = solve({ image: SIZE, lines: segments(cam, BOXES), focal35mm: f35 });
  assert.match(r.focalSource, /EXIF/);
  assertCamera(r.camera, cam, { fov: 0.01 });
});

test('scale from a known vertical and an origin anchor place the camera in metres', () => {
  // The far room corner: floor to ceiling, 2.8 m, at (4, 0, 5.25).
  const foot = project(CAM, [4, 0, 5.25], SIZE), top = project(CAM, [4, 2.8, 5.25], SIZE);
  const r = solve({
    image: SIZE, lines: segments(CAM, ROOM),
    scale: { vertical: { foot, top, length: 2.8 } },
    origin: { pixel: foot, world: [4, 5.25] },
  });
  const err = Math.hypot(...sub(r.camera.ro, CAM.ro));
  assert.ok(err < 0.05, `camera position off by ${(err * 100).toFixed(1)} cm`);
});

test('room box from floor corners and a ceiling point', () => {
  // A 6 x 5 x 2.8 m room; the camera sees the far two corners of each wall.
  const room = { x: [-3, 3], z: [-2, 3], height: 2.8 };
  const cam = { ro: [-1.2, 1.5, -1.5], ta: [0.8, 1.1, 2], up: [0, 1, 0], fovY: 60 };
  const walls = [
    { c: [0, 1.4, 3.05], h: [3, 1.4, 0.05] },  // back wall (inner face z=3)
    { c: [3.05, 1.4, 0.5], h: [0.05, 1.4, 2.5] }, // right wall (inner face x=3)
    { c: [-3.05, 1.4, 0.5], h: [0.05, 1.4, 2.5] }, // left wall (inner face x=-3)
  ];
  const corners = [[-3, 0, 3], [3, 0, 3]].map((p) => project(cam, p, SIZE));
  const ceiling = { pixel: project(cam, [3, 2.8, 3], SIZE), below: project(cam, [3, 0, 3], SIZE) };
  const r = solve({
    image: SIZE, lines: segments(cam, walls, 0.5, 7),
    scale: { cameraHeight: 1.5 }, origin: { pixel: corners[0], world: [-3, 3] },
    floorCorners: corners, ceiling,
  });
  assert.ok(Math.abs(r.room.x[0] + 3) < 0.03 && Math.abs(r.room.x[1] - 3) < 0.03, `x ${r.room.x}`);
  assert.ok(Math.abs(r.room.z[1] - 3) < 0.03, `z ${r.room.z}`);
  assert.equal(r.room.observed.zMin, false, 'the wall behind the camera was not seen');
  assert.ok(Math.abs(r.room.height - 2.8) < 0.03, `height ${r.room.height}`);

  // The room shell passes Forma's strict check and translates to GLSL.
  const p = join(TMP, 'room.forma');
  writeFileSync(p, roomForma(r.room));
  execFileSync('npx', ['-y', 'forma-3d@0.4.2', 'eval', '--strict', '--out', join(TMP, 'room.glb'), p], { stdio: 'pipe' });
  assert.match(emitScene(compile(roomForma(r.room))).glsl, /vec2 map/);
});

test('too few lines is a clear error', () => {
  assert.throws(() => solve({ image: SIZE, lines: { x: [[0, 0, 10, 10]] } }), /at least two axes/);
});

test('EXIF 35 mm focal length is read from a JPEG header', () => {
  // Minimal JPEG: SOI, APP1 Exif with IFD0 -> ExifIFD -> FocalLengthIn35mmFilm = 26.
  const tiff = Buffer.alloc(44);
  tiff.write('II', 0, 'latin1'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8); // IFD0: one entry
  tiff.writeUInt16LE(0x8769, 10); tiff.writeUInt16LE(4, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt32LE(26, 18);
  tiff.writeUInt32LE(0, 22);
  tiff.writeUInt16LE(1, 26); // Exif IFD at 26: one entry
  tiff.writeUInt16LE(0xa405, 28); tiff.writeUInt16LE(3, 30); tiff.writeUInt32LE(1, 32); tiff.writeUInt16LE(26, 36);
  const app1 = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const len = Buffer.alloc(2); len.writeUInt16BE(app1.length + 2);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), len, app1, Buffer.from([0xff, 0xd9])]);
  assert.equal(readExif(jpg).focal35mm, 26);
  assert.deepEqual(readExif(Buffer.from([0x89, 0x50])), {});
});

// --------------------------------------------- end to end through the scorer

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

test('solved camera renders the scene the way the reference shows it', async () => {
  const glslPath = join(ROOT, 'experiments/forma/room-blockout.glsl');
  const { readFileSync } = await import('node:fs');
  const page = await browser.newPage();
  const { image } = await renderScene(page, readFileSync(glslPath, 'utf8'), { ...CAM, hour: 10 }, ...SIZE);
  await page.close();
  const ref = join(TMP, 'ref.png');
  writeFileSync(ref, encodePng(image));

  const foot = project(CAM, [1.85, 0, -0.2], SIZE), top = project(CAM, [1.85, 0.4, -0.2], SIZE);
  const anchor = project(CAM, [0.32, 0, 0.48], SIZE);
  const r = solve({
    image: SIZE, lines: segments(CAM, BOXES, 1.0, 3), // 1 px noise
    scale: { vertical: { foot, top, length: 0.4 } }, origin: { pixel: anchor, world: [0.32, 0.48] },
  });
  const s = await scoreFiles(glslPath, ref, { ...r.camera, hour: 10 }, { browser, width: SIZE[0] });
  // For scale: moving the true camera 10 cm scores about 0.003.
  assert.ok(s.loss < 0.005, `loss ${s.loss}`);
  assert.ok(s.edge.f1 > 0.97, `edge f1 ${s.edge.f1}`);
});

test('annotate page records dragged lines in photo pixels', async () => {
  const { pathToFileURL } = await import('node:url');
  const { readFileSync } = await import('node:fs');
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  try {
    await page.goto(pathToFileURL(join(ROOT, 'camera/annotate.html')).href);
    const png = readFileSync(join(ROOT, 'experiments/forma/room-blockout.iso.png')).toString('base64');
    await page.evaluate((src) => new Promise((res) => { window.__load(src); setTimeout(res, 300); }), `data:image/png;base64,${png}`);
    const box = await page.locator('#cv').boundingBox();
    for (const [key, from, to] of [['x', [100, 100], [300, 120]], ['z', [400, 200], [450, 300]]]) {
      await page.keyboard.press(key);
      await page.mouse.move(box.x + from[0], box.y + from[1]);
      await page.mouse.down();
      await page.mouse.move(box.x + to[0], box.y + to[1], { steps: 4 });
      await page.mouse.up();
    }
    const spec = await page.evaluate(() => window.__spec());
    assert.deepEqual(spec.image, [960, 600]);
    assert.equal(spec.lines.x.length, 1);
    assert.equal(spec.lines.z.length, 1);
    assert.ok(Math.abs(spec.lines.x[0][0] - 100) < 1.5 && Math.abs(spec.lines.z[0][3] - 300) < 1.5, JSON.stringify(spec.lines));
  } finally {
    await page.close();
  }
});

test('annotate page loads a draft and supports delete, relabel and size warning', async () => {
  const { pathToFileURL } = await import('node:url');
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(pathToFileURL(join(ROOT, 'camera/annotate.html')).href);
    const src = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 640; c.height = 480; return c.toDataURL('image/png'); });
    await page.evaluate((s) => new Promise((res) => { window.__load(s); setTimeout(res, 300); }), src);
    const draft = { image: [640, 480], lines: { x: [[10, 10, 200, 10]], y: [[300, 50, 300, 400]], z: [] }, auto: { segments: 2 } };
    await page.evaluate((d) => window.__loadSpec(d), draft);
    const spec = await page.evaluate(() => window.__spec());
    assert.deepEqual(spec.lines, draft.lines);
    assert.deepEqual(spec.auto, { segments: 2 });
    const box = await page.locator('#cv').boundingBox();
    const click = (x, y) => page.mouse.click(box.x + x, box.y + y);
    const lines = () => page.evaluate(() => window.__spec().lines);
    await page.keyboard.press('d');
    await click(320, 225); // far from every line
    assert.equal((await lines()).y.length, 1);
    await click(300, 225);
    assert.equal((await lines()).y.length, 0);
    await page.keyboard.press('u');
    assert.equal((await lines()).y.length, 1);
    await page.keyboard.press('3');
    await click(100, 10);
    let l = await lines();
    assert.equal(l.x.length, 0);
    assert.equal(l.z.length, 1);
    await page.keyboard.press('u');
    l = await lines();
    assert.equal(l.x.length, 1);
    assert.equal(l.z.length, 0);
    await page.keyboard.press('x');
    await page.mouse.move(box.x + 100, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + 300, box.y + 120, { steps: 4 });
    await page.mouse.up();
    assert.equal((await lines()).x.length, 2);
    await page.evaluate(() => window.__loadSpec({ image: [1000, 800], lines: { x: [[1, 1, 50, 50]] } }));
    assert.match(await page.locator('#bar').innerText(), /size/);
    assert.equal((await lines()).x.length, 1);
    await page.evaluate(() => window.__loadSpec({}));
    assert.deepEqual(await lines(), { x: [], y: [], z: [] });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('annotate page works by touch: buttons, taps, zoom, pan, delete radius', async () => {
  const { pathToFileURL } = await import('node:url');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(pathToFileURL(join(ROOT, 'camera/annotate.html')).href);
    const btn = (n) => page.getByRole('button', { name: n, exact: true });
    await btn('floor corner').tap(); // before any photo: mode changes, no error
    const src = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 1600; c.height = 1200; return c.toDataURL('image/png'); });
    await page.evaluate((s) => new Promise((res) => { window.__load(s); setTimeout(res, 300); }), src);
    // every mode + action button visible, >= 44 px, no horizontal scroll
    const names = ['x lines', 'vertical y lines', 'z lines', 'floor corner', 'known vertical', 'ceiling point', 'origin', 'delete line',
      'relabel line to x', 'relabel line to y', 'relabel line to z', 'undo', 'save annotations', 'zoom in', 'zoom out', 'pan mode'];
    for (const n of names) {
      assert.ok(await btn(n).isVisible(), n);
      const b = await btn(n).boundingBox();
      assert.ok(b.width >= 44 && b.height >= 44, `${n} ${b.width}x${b.height}`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 390);
    // aria-pressed follows taps and keys
    const pressed = () => page.evaluate(() => [...document.querySelectorAll('#tools [aria-pressed=true]')].map((b) => b.getAttribute('aria-label')));
    assert.deepEqual(await pressed(), ['floor corner']);
    await page.keyboard.press('z');
    assert.deepEqual(await pressed(), ['z lines']);
    // tap floor corners; photo coords = screen / k (k = 386/1600)
    const k = 386 / 1600;
    const spec = () => page.evaluate(() => window.__spec());
    await btn('floor corner').tap();
    let box = await page.locator('#cv').boundingBox();
    await page.touchscreen.tap(box.x + 100, box.y + 80);
    await page.touchscreen.tap(box.x + 200, box.y + 150);
    let fc = (await spec()).floorCorners;
    assert.equal(fc.length, 2);
    assert.ok(Math.abs(fc[0][0] - 100 / k) < 1 / k && Math.abs(fc[1][1] - 150 / k) < 1 / k, JSON.stringify(fc));
    await btn('undo').tap();
    assert.equal((await spec()).floorCorners.length, 1);
    // touch drag draws a line, page does not scroll
    await btn('vertical y lines').tap();
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', box.x + 50, box.y + 50);
    for (let i = 1; i <= 5; i++) await touch('touchMove', box.x + 50 + i * 20, box.y + 50 + i * 20);
    await touch('touchEnd');
    const y = (await spec()).lines.y;
    assert.equal(y.length, 1);
    assert.ok(Math.abs(y[0][0] - 50 / k) < 2 / k && Math.abs(y[0][3] - 150 / k) < 2 / k, JSON.stringify(y));
    assert.equal(await page.evaluate(() => scrollY), 0);
    // zoom: capped at 4x fit and floored at fit
    const cw = () => page.evaluate(() => document.getElementById('cv').width);
    for (let i = 0; i < 8; i++) await btn('zoom in').tap();
    assert.equal(await cw(), 1544);
    for (let i = 0; i < 10; i++) await btn('zoom out').tap();
    assert.equal(await cw(), 386);
    await btn('zoom in').tap(); await btn('zoom in').tap();
    await btn('floor corner').tap();
    box = await page.locator('#cv').boundingBox();
    const kz = (await cw()) / 1600;
    await page.touchscreen.tap(200, box.y + 60);
    fc = (await spec()).floorCorners;
    assert.equal(fc.length, 2);
    assert.ok(Math.abs(fc[1][0] - (200 - box.x) / kz) < 1 && Math.abs(fc[1][1] - 60 / kz) < 1, JSON.stringify(fc));
    // pan: scrolls #wrap, adds nothing
    await btn('pan mode').tap();
    const sl = () => page.evaluate(() => document.getElementById('wrap').scrollLeft);
    const before = await sl();
    await touch('touchStart', 300, box.y + 100);
    for (let i = 1; i <= 5; i++) await touch('touchMove', 300 - i * 30, box.y + 100);
    await touch('touchEnd');
    assert.ok(await sl() > before);
    assert.equal((await spec()).floorCorners.length, 2);
    assert.equal((await spec()).lines.y.length, 1);
    // delete: touch radius 20 px (15 px away still hits)
    await page.evaluate(() => window.__loadSpec({ image: [1600, 1200], lines: { x: [[100, 100, 500, 100]] } }));
    for (let i = 0; i < 10; i++) await btn('zoom out').tap();
    box = await page.locator('#cv').boundingBox();
    await btn('delete line').tap();
    await page.touchscreen.tap(box.x + 300 * k, box.y + 100 * k + 15);
    assert.equal((await spec()).lines.x.length, 0);
    assert.deepEqual(errors, []);
    const dl = page.waitForEvent('download');
    await btn('save annotations').tap();
    assert.equal((await dl).suggestedFilename(), 'annotations.json');
  } finally {
    await ctx.close();
  }
});

test('annotate page: mouse delete radius is 8 px', async () => {
  const { pathToFileURL } = await import('node:url');
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  try {
    await page.goto(pathToFileURL(join(ROOT, 'camera/annotate.html')).href);
    const src = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 640; c.height = 480; return c.toDataURL('image/png'); });
    await page.evaluate((s) => new Promise((res) => { window.__load(s); setTimeout(res, 300); }), src);
    await page.evaluate(() => window.__loadSpec({ image: [640, 480], lines: { x: [[100, 100, 500, 100]] } }));
    const box = await page.locator('#cv').boundingBox();
    await page.getByRole('button', { name: 'delete line', exact: true }).click();
    await page.mouse.click(box.x + 300, box.y + 115);
    assert.equal(await page.evaluate(() => window.__spec().lines.x.length), 1);
    await page.mouse.click(box.x + 300, box.y + 105);
    assert.equal(await page.evaluate(() => window.__spec().lines.x.length), 0);
  } finally {
    await page.close();
  }
});
