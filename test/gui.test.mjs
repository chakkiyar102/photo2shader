// Tests for the pipeline GUI (gui/server.mjs): API, safety, and the page end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGui } from '../gui/server.mjs';
import { project } from '../camera/solve.mjs';
import { launch, renderScene } from '../scorer/render.mjs';
import { encodePng } from '../scorer/png.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CAM = { ro: [-2.5, 1.6, -3.5], ta: [1.2, 0.3, 0.8], up: [0, 1, 0], fovY: 55 };
const SIZE = [960, 720];
const slow = { timeout: 240000 };
const IKEA = join(ROOT, 'test/fixtures/ikea-one-point.jpg');

let server, base, browser, png;
before(async () => {
  server = createGui();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launch();
  const page = await browser.newPage();
  // The bare shell has only one detectable vertical edge from this view; the furniture block-out (same room) has more.
  const { image } = await renderScene(page, readFileSync(join(ROOT, 'experiments/forma/room-blockout.glsl'), 'utf8'), { ...CAM, hour: 10 }, ...SIZE);
  await page.close();
  png = Buffer.from(encodePng(image));
}, { timeout: 120000 });
after(async () => {
  await browser?.close();
  await server.closeBrowser();
  server.close();
});

const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', body, headers });
// Floor points on the far walls that fall inside the photo (the camera sees only one true corner).
const corners = () => [[4, 5.25], [4, 0], [0, 5.25]]
  .map(([x, z]) => project(CAM, [x, 0, z], SIZE))
  .filter(([u, v]) => u > 0 && u < SIZE[0] && v > 0 && v < SIZE[1]);
const withRoom = (draft) => ({ ...draft, floorCorners: corners(), scale: { cameraHeight: 1.6 } });
// fetch() normalises ".."; http.request with an explicit path does not.
const rawStatus = (path) => new Promise((res, rej) => request(base, { path }, (r) => { r.resume(); res(r.statusCode); }).on('error', rej).end());

test('API: synthetic photo runs detect, solve, room, score', slow, async () => {
  const r = await post('/api/runs', png);
  assert.equal(r.status, 200);
  const run = await r.json();
  assert.ok(run.counts.y >= 2, JSON.stringify(run.counts));
  const draft = await (await fetch(base + run.draft)).json();
  assert.ok(corners().length >= 2);
  const s = await post(`/api/runs/${run.id}/solve`, JSON.stringify(withRoom(draft)));
  assert.equal(s.status, 200);
  const out = await s.json();
  assert.equal(out.room, true);
  assert.ok(Math.abs(out.camera.fovY - 55) < 1.5, `fovY ${out.camera.fovY}`);
  assert.equal(typeof out.score.loss, 'number');
  for (const f of ['photo.png', 'draft.json', 'annotations.json', 'camera.json', 'room.forma', 'room.glsl', 'viewer.html', 'compare.png']) {
    assert.ok(existsSync(join(ROOT, 'out/gui', run.id, f)), f);
  }
  const again = await (await fetch(`${base}/api/runs/${run.id}`)).json();
  assert.equal(again.result.camera.fovY, out.camera.fovY);
  const second = await (await post('/api/runs', png)).json();
  assert.notEqual(second.id, run.id);
});

test('API: real photo without floor corners solves the camera only', slow, async () => {
  const r = await post('/api/runs', readFileSync(IKEA));
  assert.equal(r.status, 200);
  const run = await r.json();
  const draft = await (await fetch(base + run.draft)).json();
  const s = await post(`/api/runs/${run.id}/solve`, JSON.stringify(draft));
  assert.equal(s.status, 200);
  const out = await s.json();
  assert.equal(out.room, false);
  assert.equal(typeof out.camera.fovY, 'number');
});

test('API: EXIF focal reaches solve', slow, async () => {
  // A minimal APP1/Exif (FocalLengthIn35mmFilm = 26) inserted right after SOI of a real JPEG.
  const tiff = Buffer.alloc(44);
  tiff.write('II', 0, 'latin1'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8); tiff.writeUInt16LE(0x8769, 10); tiff.writeUInt16LE(4, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt32LE(26, 18);
  tiff.writeUInt16LE(1, 26); tiff.writeUInt16LE(0xa405, 28); tiff.writeUInt16LE(3, 30); tiff.writeUInt32LE(1, 32); tiff.writeUInt16LE(26, 36);
  const app1 = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const hdr = Buffer.from([0xff, 0xe1, 0, 0]);
  hdr.writeUInt16BE(app1.length + 2, 2);
  const src = readFileSync(IKEA);
  const run = await (await post('/api/runs', Buffer.concat([src.subarray(0, 2), hdr, app1, src.subarray(2)]))).json();
  assert.equal(run.focal35mm, 26);
  const draft = await (await fetch(base + run.draft)).json();
  const out = await (await post(`/api/runs/${run.id}/solve`, JSON.stringify(draft))).json();
  assert.match(out.focalSource, /EXIF/);
});

test('safety: size, type, paths, malformed solve', slow, async () => {
  const alive = async () => assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await post('/api/runs', Buffer.alloc(26 * 1024 * 1024))).status, 413); await alive();
  assert.equal((await post('/api/runs', 'hello', { 'content-type': 'image/jpeg' })).status, 400); await alive();
  for (const p of ['/api/runs/../../package.json', '/runs/deadbeef/photo.png', '/..%2Fpackage.json', '/gui/server.mjs']) {
    assert.equal(await rawStatus(p), 404, p); await alive();
  }
  const run = await (await post('/api/runs', png)).json();
  const bad = await post(`/api/runs/${run.id}/solve`, '{"image":[10,10],"lines":{}}');
  assert.equal(bad.status, 422);
  assert.match((await bad.json()).error, /axes/); await alive();
});

test('page: upload, fix lines, solve, step-in viewer, reload, phone width', slow, async () => {
  const page = await browser.newPage();
  try {
    await page.goto(base + '/');
    await page.setInputFiles('#file', { name: 'room.png', mimeType: 'image/png', buffer: png });
    await page.waitForFunction(() => {
      const s = document.getElementById('annot').contentWindow.__spec?.();
      return s?.image && s.lines.y.length >= 2;
    }, null, { timeout: 120000 });
    const run = await (await fetch(`${base}/api/runs/${new URL(page.url()).searchParams.get('run')}`)).json();
    const draft = await (await fetch(base + run.draft)).json();
    const annot = page.frame({ url: /annotate\.html/ });
    assert.deepEqual(await annot.evaluate(() => window.__spec().lines), draft.lines);
    await annot.evaluate((s) => window.__loadSpec(s), withRoom(draft));
    await page.click('#solve');
    await page.waitForFunction(() => document.getElementById('compare').naturalWidth > 0, null, { timeout: 180000 });
    const fovText = await page.textContent('#fov');
    assert.ok(Math.abs(parseFloat(fovText) - 55) < 1.5, fovText);
    await page.waitForFunction(() => document.getElementById('viewer').contentWindow.__frame > 0, null, { timeout: 180000 });
    assert.equal(await page.frame({ url: /viewer\.html/ }).evaluate(() => window.__glError), undefined);

    await page.reload();
    await page.waitForFunction(() => document.getElementById('fov')?.textContent, null, { timeout: 60000 });
    assert.equal(await page.textContent('#fov'), fovText);
  } finally { await page.close(); }

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const p = await ctx.newPage();
    await p.goto(base + '/');
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth) <= 390);
    assert.ok(await p.locator('#file').isVisible());
  } finally { await ctx.close(); }
});

test('page: no floor corners shows the message, not the viewer', slow, async () => {
  const page = await browser.newPage();
  try {
    await page.goto(base + '/');
    await page.setInputFiles('#file', { name: 'a.jpg', mimeType: 'image/jpeg', buffer: readFileSync(IKEA) });
    await page.waitForFunction(() => document.getElementById('annot').contentWindow.__spec?.()?.image, null, { timeout: 120000 });
    await page.click('#solve');
    await page.waitForSelector('#needfloor:not([hidden])', { timeout: 180000 });
    assert.equal(await page.locator('#room').isVisible(), false);
  } finally { await page.close(); }
});
