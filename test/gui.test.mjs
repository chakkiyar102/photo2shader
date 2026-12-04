// Tests for the pipeline GUI (gui/server.mjs): API, safety, and the page end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGui } from '../gui/server.mjs';
import { project, roomForma, solve } from '../camera/solve.mjs';
import { launch, renderScene } from '../scorer/render.mjs';
import { encodePng } from '../scorer/png.mjs';
import { compile } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CAM = { ro: [-1, 1.6, -4], ta: [1, 1.2, 5.25], up: [0, 1, 0], fovY: 55 };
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
  const glsl = emitScene(compile(roomForma({ x: [-4, 4], z: [-5.25, 5.25], height: 2.8 }))).glsl;
  const { image } = await renderScene(page, glsl, { ...CAM, hour: 10 }, ...SIZE);
  await page.close();
  png = Buffer.from(encodePng(image));
}, { timeout: 120000 });
after(async () => {
  await browser?.close();
  await server.closeBrowser();
  server.close();
});

const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', body, headers });
// The two back floor corners are the only room corners inside the frame.
const corners = () => [[-4, 5.25], [4, 5.25]].map(([x, z]) => project(CAM, [x, 0, z], SIZE));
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
  assert.match(out.scaleSource, /1\.6 m/);
  // Geometry: the solved back corners are 8 m apart and the camera 9.25 m from their line (the solve may turn the room).
  const sol = solve(JSON.parse(readFileSync(join(ROOT, 'out/gui', run.id, 'annotations.json'), 'utf8')));
  const [a, b] = sol.room.floorPoints, [cx, , cz] = sol.camera.ro;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const dist = Math.abs((b[0] - a[0]) * (a[1] - cz) - (a[0] - cx) * (b[1] - a[1])) / len;
  assert.ok(Math.abs(len - 8) < 0.15, `corner span ${len}`);
  assert.ok(Math.abs(dist - 9.25) < 0.3, `camera distance ${dist}`);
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
    assert.match(await page.textContent('#scale'), /1\.6 m/);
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

test('page: annotate toolbar works by touch inside the step-2 iframe', slow, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const page = await ctx.newPage();
    await page.goto(base + '/');
    await page.setInputFiles('#file', { name: 'room.png', mimeType: 'image/png', buffer: png });
    await page.waitForFunction(() => document.getElementById('annot').contentWindow.__spec?.()?.image, null, { timeout: 120000 });
    const annot = page.frame({ url: /annotate\.html/ });
    await annot.getByRole('button', { name: 'floor corner', exact: true }).tap();
    await annot.locator('#cv').scrollIntoViewIfNeeded();
    const box = await annot.locator('#cv').boundingBox();
    await page.touchscreen.tap(box.x + 60, box.y + 60);
    await page.touchscreen.tap(box.x + 120, box.y + 90);
    assert.equal(await annot.evaluate(() => window.__spec().floorCorners.length), 2);
  } finally { await ctx.close(); }
});
