// Tests for the stage 6 scorer. Synthetic references are rendered from the
// translated block-out with a known camera, so the right answer is known.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mae, downsample, edgeF1, score, errorGrid } from '../scorer/metrics.mjs';
import { encodePng } from '../scorer/png.mjs';
import { launch, renderScene } from '../scorer/render.mjs';
import { scoreFiles, materialNames } from '../scorer/score.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const GLSL_PATH = join(ROOT, 'experiments/forma/room-blockout.glsl');
const GLSL = readFileSync(GLSL_PATH, 'utf8');
const TMP = mkdtempSync(join(tmpdir(), 'p2s-score-'));
const CAM = { ro: [-2.5, 1.6, -3.5], ta: [1.2, 0.3, 0.8], fovY: 55, hour: 10 };

// ------------------------------------------------------------- unit: metrics

function rectImage(w, h, x0, y0, rw, rh) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = x >= x0 && x < x0 + rw && y >= y0 && y < y0 + rh ? 220 : 30;
    data.set([v, v, v, 255], (y * w + x) * 4);
  }
  return { w, h, data };
}

test('identical images score zero loss and perfect edges', () => {
  const a = rectImage(64, 48, 10, 10, 20, 15);
  const s = score(a, a);
  assert.equal(s.loss, 0);
  assert.equal(s.mae, 0);
  assert.equal(s.edge.f1, 1);
});

test('edge F1 tolerates a 2 px shift and drops for a 6 px shift', () => {
  const a = rectImage(80, 60, 20, 20, 30, 20);
  assert.equal(edgeF1(a, rectImage(80, 60, 22, 20, 30, 20)).f1, 1);
  assert.ok(edgeF1(a, rectImage(80, 60, 26, 20, 30, 20)).f1 < 0.7);
});

test('mae, downsample and error grid agree on a known difference', () => {
  const a = rectImage(64, 64, 0, 0, 32, 64); // left half bright
  const b = rectImage(64, 64, 0, 0, 0, 0);   // all dark
  assert.equal(mae(a, b), 95); // half the pixels differ by 190
  assert.equal(mae(downsample(a, 8), downsample(b, 8)), 95);
  const g = errorGrid(a, b, 4);
  assert.deepEqual(g.mae, [190, 190, 0, 0, 190, 190, 0, 0, 190, 190, 0, 0, 190, 190, 0, 0]);
});

test('material names come from the translator header', () => {
  assert.deepEqual(materialNames(GLSL), { 1: 'floor', 2: 'sofa', 3: 'table' });
});

// ------------------------------------------------ integration: synthetic refs

let browser, refPath;
before(async () => {
  browser = await launch();
  const page = await browser.newPage();
  const { image } = await renderScene(page, GLSL, CAM, 512, 384);
  await page.close();
  refPath = join(TMP, 'ref.png');
  writeFileSync(refPath, encodePng(image));
});
after(async () => { await browser?.close(); });

const run = (cam, glslPath = GLSL_PATH) => scoreFiles(glslPath, refPath, cam, { browser });

test('same scene and camera scores near zero', async () => {
  const r = await run(CAM);
  assert.ok(r.loss < 0.001, `loss ${r.loss}`);
  assert.equal(r.edge.f1, 1);
  assert.deepEqual(r.regions.map((x) => x.name), ['(background)', 'floor', 'sofa', 'table']);
});

test('loss rises steadily as the camera moves away from the true pose', async () => {
  const losses = [];
  for (const dx of [0, 0.1, 0.2, 0.4, 0.8]) losses.push((await run({ ...CAM, ro: [CAM.ro[0] + dx, ...CAM.ro.slice(1)] })).loss);
  for (let i = 1; i < losses.length; i++) assert.ok(losses[i] > losses[i - 1], `losses not increasing: ${losses}`);
});

test('loss is lowest at the true field of view', async () => {
  const at = async (fovY) => (await run({ ...CAM, fovY })).loss;
  const best = await at(55);
  for (const f of [45, 50, 60, 65]) assert.ok((await at(f)) > best, `fov ${f} not worse than 55`);
});

test('a wrong albedo shows up in its own region only, with the right gain', async () => {
  // Candidate has the sofa twice as bright as the reference.
  const brighter = GLSL.replace('if(id<2.5)return vec3(0.62,0.3,0.16);', 'if(id<2.5)return vec3(1.24,0.6,0.32);');
  assert.notEqual(brighter, GLSL);
  const p = join(TMP, 'bright-sofa.glsl');
  writeFileSync(p, brighter);
  const r = await run(CAM, p);
  const by = Object.fromEntries(r.regions.map((x) => [x.name, x]));
  // Gain is measured in radiance (display transform inverted), so it is the
  // albedo correction: the reference sofa is half as bright.
  for (const g of by.sofa.gain) assert.ok(Math.abs(g - 0.5) < 0.03, `sofa gain ${by.sofa.gain}`);
  for (const name of ['floor', 'table']) {
    for (const g of by[name].gain) assert.ok(Math.abs(g - 1) < 0.05, `${name} gain ${by[name].gain}`);
  }
  assert.ok(by.sofa.mae > 5 * Math.max(by.floor.mae, by.table.mae), 'sofa error should dominate');
});

test('light: no light block renders exactly as before; a fitted sun and patterns change it', async () => {
  const { compile } = await import('../translator/forma.mjs');
  const { emitScene } = await import('../translator/glsl.mjs');
  const page = await browser.newPage();
  try {
    const a = (await renderScene(page, GLSL, CAM, 128, 96)).image;
    const b = (await renderScene(page, GLSL, { ...CAM, light: {} }, 128, 96)).image;
    assert.equal(mae(a, b), 0);
    const c = (await renderScene(page, GLSL, { ...CAM, light: { sun: [0.3, 0.5, -0.8], sunI: 2, bounce: 0.3, exposure: 0.9, garden: 1 } }, 128, 96)).image;
    assert.ok(mae(a, c) > 5, `fitted light changed the image by only ${mae(a, c)}`);
    // New-style GLSL (matAlbedo(id,p)) with a pattern compiles and renders.
    const src = readFileSync(join(ROOT, 'experiments/forma/room-blockout.forma'), 'utf8').replace('floor = box(8, 10.5, 0.1, z0=-0.1)', 'floor = box(8, 10.5, 0.1, z0=-0.1) | mat("terrazzo", color=(0.5,0.5,0.5))');
    const d = (await renderScene(page, emitScene(compile(src)).glsl, CAM, 128, 96)).image;
    assert.ok(mae(a, d) > 0.5, 'terrazzo floor should differ from the flat one');
  } finally { await page.close(); }
});
