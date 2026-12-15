// Render the images for the write-up of this experiment.
//   node experiments/living-room/blog-images.mjs <out-dir>
// Needs fit.mjs and light.mjs to have run. Writes JPEGs into out-dir.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, renderScene } from '../../scorer/render.mjs';
import { compile } from '../../translator/forma.mjs';
import { emitScene } from '../../translator/glsl.mjs';
import { emitHtml } from '../../translator/html.mjs';
import { roomForma } from '../../camera/solve.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
const OUT = process.argv[2];
mkdirSync(OUT, { recursive: true });
const rd = (f) => readFileSync(join(DIR, f), 'utf8');
const cam = JSON.parse(rd('camera.json')), camLit = JSON.parse(rd('camera-lit.json'));
const draft = JSON.parse(readFileSync(join(DIR, 'draft.json'), 'utf8'));
const outline = JSON.parse(rd('outline.json'));
const photoB64 = 'data:image/png;base64,' + readFileSync(join(DIR, 'photo.png')).toString('base64');
const W = 1536, H = 1024;

const shellGlsl = emitScene(compile(rd('room.forma'))).glsl;
const furnSrc = rd('scene.forma');
const furnGlsl = emitScene(compile(furnSrc), { part: 'scene' }).glsl;
const litGlsl = rd('scene-lit.glsl');

const b = await launch();
const page = await b.newPage({ viewport: { width: W, height: H } });
const toUrl = (img) => {
  // RGBA -> PNG data URL via an offscreen canvas in the page.
  return page.evaluate(({ w, h, d }) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d'); const id = x.createImageData(w, h);
    const bin = atob(d); for (let i = 0; i < bin.length; i++) id.data[i] = bin.charCodeAt(i);
    x.putImageData(id, 0, 0); return c.toDataURL('image/png');
  }, { w: img.w, h: img.h, d: Buffer.from(img.data).toString('base64') });
};
async function render(glsl, camera, w = W, h = H) { return toUrl((await renderScene(page, glsl, camera, w, h)).image); }

// Compose: a row of images (data URLs) with small labels, saved as JPEG.
async function shoot(name, html, w, h) {
  await page.setViewportSize({ width: w, height: h });
  await page.setContent(`<body style="margin:0;background:#fff">${html}</body>`);
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  await page.screenshot({ path: join(OUT, name), type: 'jpeg', quality: 86 });
}
const label = (t) => `<div style="position:absolute;left:14px;top:12px;font:600 22px system-ui;color:#fff;background:#0009;padding:4px 10px;border-radius:6px">${t}</div>`;
const pair = async (name, a, la, c, lc) => shoot(name, `<div style="display:flex;gap:8px">
  <div style="position:relative"><img src="${a}" width="764" height="509">${label(la)}</div>
  <div style="position:relative"><img src="${c}" width="764" height="509">${label(lc)}</div></div>`, 1536, 509);

// Canvas overlay: lines or outline points drawn over the photo.
async function overlay(name, draw) {
  await page.setViewportSize({ width: W, height: H });
  await page.setContent('<body style="margin:0"><canvas id=c width=1536 height=1024></canvas>');
  await page.evaluate(async ([src, draw]) => {
    const i = new Image(); i.src = src; await i.decode();
    const x = document.getElementById('c').getContext('2d'); x.drawImage(i, 0, 0);
    const C = { x: '#ff4a3c', y: '#46dc64', z: '#4696ff' };
    if (draw.lines) { x.lineWidth = 5; for (const a of 'xyz') { x.strokeStyle = C[a]; for (const s of draw.lines[a]) { x.beginPath(); x.moveTo(s[0], s[1]); x.lineTo(s[2], s[3]); x.stroke(); } } }
    if (draw.points) { x.fillStyle = '#00e5ff'; for (const e of draw.points) for (const [u, v] of e) x.fillRect(u - 2, v - 2, 4, 4); }
  }, [photoB64, draw]);
  await page.screenshot({ path: join(OUT, name), type: 'jpeg', quality: 86 });
}

await shoot('r1-photo.jpg', `<img src="${photoB64}" width="${W}" height="${H}">`, W, H);
await overlay('r2-lines.jpg', { lines: draft.lines });
const shell = await render(shellGlsl, cam);
await pair('r3-shell.jpg', photoB64, 'photo', shell, 'empty room shell');
await overlay('r4-fit.jpg', { points: outline.fit });
const furn = await render(furnGlsl, cam);
await pair('r5-furniture.jpg', photoB64, 'photo', furn, 'furniture, default light');
const lit = await render(litGlsl, camLit);
await pair('r6-lit.jpg', photoB64, 'photo', lit, 'fitted light and finishes');
await shoot('r6b-lit-full.jpg', `<img src="${lit}" width="${W}" height="${H}">`, W, H);
// A viewpoint the photo never had: step forward and turn toward the laterite wall.
const walk = { ...camLit, ro: [-1.2, 1.3, 1.0], ta: [-5.5, 1.1, 3.2] };
await shoot('r7-walk.jpg', `<img src="${await render(litGlsl, walk)}" width="${W}" height="${H}">`, W, H);
// Same room late afternoon: drop the fitted sun so the hour drives it.
const { sun, sunI, ...rest } = camLit.light;
await shoot('r8-evening.jpg', `<img src="${await render(litGlsl, { ...camLit, hour: 17.3, light: rest })}" width="${W}" height="${H}">`, W, H);

// The walk-in viewer page itself, with its controls.
const mats = [...litGlsl.matchAll(/\/\/   (\d+) = (\S+)/g)].map((m) => ({ id: +m[1], name: m[2], color: JSON.parse(rd('light.json')).albedo[m[2]] ?? [0.6, 0.6, 0.6] }));
const html = emitHtml({ glsl: litGlsl, bounds: { min: [-7, 0, -1], max: [1, 3, 6] }, part: 'living room', materials: mats },
  { title: 'living room', camera: camLit, photo: { dataUrl: photoB64, width: W, height: H } });
writeFileSync(join(DIR, 'scene-lit.html'), html);
const v = await b.newPage({ viewport: { width: 1200, height: 800 } });
await v.goto('file://' + join(DIR, 'scene-lit.html'));
await v.waitForTimeout(10000);
await v.screenshot({ path: join(OUT, 'r9-viewer.jpg'), type: 'jpeg', quality: 86 });
await b.close();
console.log('ok');
