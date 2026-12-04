// Tests for the step-in viewer (translator/html.mjs with camera/photo).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, renderScene, loadPhoto } from '../scorer/render.mjs';
import { encodePng } from '../scorer/png.mjs';
import { compile } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'p2s-view-'));
const SCENE = join(ROOT, 'experiments/forma/room-blockout.forma');
const CAM = { ro: [-2.5, 1.6, -3.5], ta: [1.2, 0.3, 0.8], up: [0, 1, 0], fovY: 55, hour: 10 };
const FOCAL = 1 / Math.tan((27.5 * Math.PI) / 180);
const cli = (...a) => spawnSync('node', [join(ROOT, 'translator/cli.mjs'), SCENE, ...a], { encoding: 'utf8' });
const near = (a, b, tol = 1e-6) => a.every((x, i) => Math.abs(x - b[i]) <= tol);
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const mae = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / (a.length / 4 * 3); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fovOf = (c) => (2 * Math.atan(1 / c.focal) * 180) / Math.PI;

let browser, utility, html, render, photoPng;

before(async () => {
  browser = await launch();
  utility = await browser.newPage();
  const res = emitScene(compile(readFileSync(SCENE, 'utf8')));
  render = (await renderScene(utility, res.glsl, CAM, 640, 480)).image;
  photoPng = join(TMP, 'photo.png');
  writeFileSync(photoPng, encodePng(render));
  writeFileSync(join(TMP, 'cam.json'), JSON.stringify(CAM));
  html = join(TMP, 'out.html');
  const r = cli('--html', html, '--camera', join(TMP, 'cam.json'), '--photo', photoPng);
  assert.equal(r.status, 0, r.stderr);
});
after(() => browser?.close());

async function open(viewport = { width: 640, height: 480 }, file = html) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(file).href);
  await page.waitForFunction(() => window.__glError || window.__frame > 0, null, { timeout: 60000 });
  assert.equal(await page.evaluate(() => window.__glError), undefined);
  // Hide the controls so canvas screenshots show only the render.
  await page.evaluate(() => document.querySelectorAll('#ui,.pad').forEach((e) => { e.style.visibility = 'hidden'; }));
  return page;
}
// Decoded RGBA of the canvas element's screenshot.
async function shot(page) {
  return (await loadPhoto(utility, await page.locator('#cv').screenshot(), 'image/png')).data;
}
const cam = (page) => page.evaluate(() => window.__cam);

test('cli: one self-contained file with the photo as a data URL', () => {
  const s = readFileSync(html, 'utf8');
  assert.equal((s.match(/src="http|src="\.|href="\.|src="\//g) || []).length, 0);
  assert.match(s, /src="data:image\/png;base64,/);
});

test('cli: --photo without --camera is a usage error', () => {
  const r = cli('--html', join(TMP, 'x.html'), '--photo', photoPng);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});

test('cli: bad photo exits 1 and writes nothing', () => {
  writeFileSync(join(TMP, 'bad.png'), 'not an image');
  const out = join(TMP, 'bad.html');
  const r = cli('--html', out, '--camera', join(TMP, 'cam.json'), '--photo', join(TMP, 'bad.png'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a PNG or JPEG/);
  assert.equal(existsSync(out), false);
  assert.equal(cli('--html', out, '--camera', join(TMP, 'cam.json'), '--photo', join(TMP, 'missing.png')).status, 1);
  assert.equal(existsSync(out), false);
});

test('opens at the solved camera and matches the scorer render', async () => {
  const page = await open();
  const c = await cam(page);
  assert.ok(near(c.ro, CAM.ro) && near(c.ta, CAM.ta) && near(c.up, CAM.up));
  assert.ok(Math.abs(c.focal - FOCAL) < 1e-6);
  const err = mae(await shot(page), render.data);
  assert.ok(err < 3, `mae ${err}`);
  await page.close();
});

test('missing hour and up get defaults', async () => {
  writeFileSync(join(TMP, 'c2.json'), JSON.stringify({ ro: CAM.ro, ta: CAM.ta, fovY: 55 }));
  const f = join(TMP, 'd.html');
  assert.equal(cli('--html', f, '--camera', join(TMP, 'c2.json')).status, 0);
  const page = await open(undefined, f);
  assert.deepEqual((await cam(page)).up, [0, 1, 0]);
  assert.ok(mae(await shot(page), render.data) < 3);
  await page.close();
});

test('keys move on the horizontal plane within the leash; drag turns; R resets', async () => {
  const page = await open();
  await page.keyboard.down('w'); await sleep(500); await page.keyboard.up('w');
  let c = await cam(page);
  const d = c.ro.map((x, i) => x - CAM.ro[i]);
  const f = [CAM.ta[0] - CAM.ro[0], 0, CAM.ta[2] - CAM.ro[2]];
  assert.ok(dot(d, f) / Math.hypot(...f) > 0.2, `moved ${dot(d, f) / Math.hypot(...f)}`);
  assert.ok(Math.abs(c.ro[1] - CAM.ro[1]) < 1e-6);
  await page.keyboard.down('w'); await sleep(4000); await page.keyboard.up('w');
  c = await cam(page);
  assert.ok(Math.hypot(...c.ro.map((x, i) => x - CAM.ro[i])) <= 1.5 + 1e-6);

  await page.keyboard.press('r');
  const yaw = (c) => Math.atan2(c.ta[0] - c.ro[0], c.ta[2] - c.ro[2]);
  const y0 = yaw(await cam(page));
  await page.mouse.move(300, 240); await page.mouse.down(); await page.mouse.move(400, 240, { steps: 5 }); await page.mouse.up();
  c = await cam(page);
  assert.ok(Math.abs(yaw(c) - y0) > 0.1);
  assert.ok(near(c.ro, CAM.ro));
  await page.keyboard.press('r');
  c = await cam(page);
  assert.ok(near(c.ro, CAM.ro) && near(c.ta, CAM.ta) && near(c.up, CAM.up) && Math.abs(c.focal - FOCAL) < 1e-6);
  await page.close();
});

test('wheel changes focal, clamped to fovY 20..100', async () => {
  const page = await open();
  await page.mouse.move(320, 240);
  await page.mouse.wheel(0, -200);
  assert.ok((await cam(page)).focal > FOCAL);
  for (let i = 0; i < 40; i++) await page.mouse.wheel(0, -400);
  let fov = fovOf(await cam(page));
  assert.ok(fov >= 20 - 1e-6 && fov < 20.5, `fov ${fov}`);
  for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 400);
  fov = fovOf(await cam(page));
  assert.ok(fov <= 100 + 1e-6 && fov > 99.5, `fov ${fov}`);
  await page.close();
});

test('photo slider overlays the photo; canvas is letterboxed to its aspect', async () => {
  const page = await open();
  const setPhoto = (v) => page.evaluate((v) => { const s = document.getElementById('photo'); s.value = v; s.dispatchEvent(new Event('input')); }, v);
  await setPhoto(1);
  const photo = (await loadPhoto(utility, readFileSync(photoPng), 'image/png')).data;
  assert.ok(mae(await shot(page), photo) < 3);
  await setPhoto(0);
  assert.ok(mae(await shot(page), render.data) < 3);
  await page.keyboard.press('p');
  assert.equal(await page.evaluate(() => document.getElementById('ph').style.opacity), '0.5');
  await page.keyboard.press('p');
  assert.equal(await page.evaluate(() => +document.getElementById('ph').style.opacity), 0);
  await page.close();

  const wide = await open({ width: 900, height: 480 });
  const b = await wide.locator('#cv').boundingBox();
  assert.ok(Math.abs(b.width / b.height - 4 / 3) < 0.01, `${b.width}x${b.height}`);
  assert.ok(b.x > 100);
  await wide.close();
});

test('touch: buttons are big enough and hold-to-move works on a phone', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e));
  await page.goto(pathToFileURL(html).href);
  await page.waitForFunction(() => window.__glError || window.__frame > 0, null, { timeout: 60000 });
  assert.equal(await page.evaluate(() => window.__glError), undefined);
  const btns = await page.locator('.pad button').all();
  assert.equal(btns.length, 6);
  for (const b of btns) {
    assert.ok(await b.isVisible());
    const bb = await b.boundingBox();
    assert.ok(bb.width >= 40 && bb.height >= 40);
  }
  const bb = await page.locator('.pad button[data-m=f]').boundingBox();
  const pt = [{ x: bb.x + bb.width / 2, y: bb.y + bb.height / 2 }];
  const cdp = await ctx.newCDPSession(page);
  const from = (await cam(page)).ro;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt });
  await sleep(700);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const to = (await cam(page)).ro;
  assert.ok((to[0] - from[0]) * (CAM.ta[0] - CAM.ro[0]) + (to[2] - from[2]) * (CAM.ta[2] - CAM.ro[2]) > 0.1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('without a camera the page is the orbit preview', async () => {
  const f = join(TMP, 'orbit.html');
  assert.equal(cli('--html', f).status, 0);
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  await page.goto(pathToFileURL(f).href + '?view=top');
  await page.waitForFunction(() => window.__glError || window.__frame > 0, null, { timeout: 60000 });
  assert.equal(await page.evaluate(() => window.__glError), undefined);
  assert.equal(await page.evaluate(() => window.__cam), undefined);
  await page.close();
});
