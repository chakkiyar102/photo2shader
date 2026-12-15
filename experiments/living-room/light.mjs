// Stage 4 experiment: fit sun, sky and bounce light, exposure and per-material
// albedo to the photo, using the stage 6 scorer as the objective.
//
//   node experiments/living-room/light.mjs
//
// Reads scene.forma (from fit.mjs), fit.json, camera.json, keypoints.json, photo.png.
// Writes light.json, camera-lit.json (camera + fitted light) and scene-lit.glsl.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, loadPhoto, renderScene } from '../../scorer/render.mjs';
import { score } from '../../scorer/metrics.mjs';
import { compile } from '../../translator/forma.mjs';
import { emitScene } from '../../translator/glsl.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
const cam = JSON.parse(readFileSync(join(DIR, 'camera.json'), 'utf8'));
const KP = JSON.parse(readFileSync(join(DIR, 'keypoints.json'), 'utf8'));
const fitted = JSON.parse(readFileSync(join(DIR, 'fit.json'), 'utf8'));
const scene = compile(readFileSync(join(DIR, 'scene.forma'), 'utf8'));
const FW = 384, FH = 256;

const browser = await launch();
const page = await browser.newPage();
const photo = await loadPhoto(page, readFileSync(join(DIR, 'photo.png')), 'image/png', FW);

const sub = (a, c) => a.map((v, i) => v - c[i]);
const cross = (a, c) => [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
const unit = (a) => { const n = Math.hypot(...a); return a.map((v) => v / n); };
const [PW, PH] = photo.natural, F = 1 / Math.tan((cam.fovY * Math.PI) / 360);
const fw = unit(sub(cam.ta, cam.ro)), right = unit(cross(fw, cam.up)), up = cross(right, fw);
const onFloor = ([u, v]) => {
  const X = (u - PW / 2) / (PH / 2) / F, Y = (PH / 2 - v) / (PH / 2) / F;
  const d = [0, 1, 2].map((i) => fw[i] + X * right[i] + Y * up[i]), t = -cam.ro[1] / d[1];
  return cam.ro.map((o, i) => o + t * d[i]);
};

// Starting sun: the floor patch is the window shifted along the sun direction,
// so the sun lies along (window centre - patch centre).
const w = fitted.window;
const sun0 = unit(sub([(w.x[0] + w.x[1]) / 2, (w.y[0] + w.y[1]) / 2, w.wallZ], onFloor(KP.sunPatch.center)));
const azEl = (d) => [Math.atan2(d[2], d[0]), Math.asin(d[1])];
const fromAzEl = (az, el) => [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
const deg = (r) => +((r * 180) / Math.PI).toFixed(1);

const names = {};
const glslFor = () => { const r = emitScene(scene, { part: 'scene' }); for (const m of r.materials) names[m.id] = m.name; return r.glsl; };
let glsl = glslFor();
// p = [sun azimuth, sun elevation, sun intensity, sky gain, bounce, exposure]
const lightOf = (p) => ({ sun: fromAzEl(p[0], p[1]), sunI: p[2], sky: p[3], bounce: p[4], exposure: p[5], garden: 1 });
const clampP = (p) => [p[0], Math.min(1.45, Math.max(0.05, p[1])), Math.max(0, p[2]), Math.max(0, p[3]), Math.max(0, p[4]), Math.max(0.05, p[5])];
let evals = 0;
async function evalLight(p) {
  evals++;
  const { image, ids } = await renderScene(page, glsl, { ...cam, light: lightOf(p) }, FW, FH);
  return score(image, photo, ids, names);
}

async function nelderMead(f, x0, scale, iters) {
  const n = x0.length;
  const S = [];
  for (const x of [x0, ...x0.map((_, i) => x0.map((v, j) => (i === j ? v + scale[j] : v)))]) S.push({ x, f: await f(x) });
  for (let it = 0; it < iters; it++) {
    S.sort((a, c) => a.f - c.f);
    const c = x0.map((_, j) => S.slice(0, n).reduce((s, p) => s + p.x[j], 0) / n);
    const pt = (t) => c.map((v, j) => v + t * (S[n].x[j] - v));
    const r = pt(-1), fr = await f(r);
    if (fr < S[0].f) { const e = pt(-2), fe = await f(e); S[n] = fe < fr ? { x: e, f: fe } : { x: r, f: fr }; }
    else if (fr < S[n - 1].f) S[n] = { x: r, f: fr };
    else {
      const k = pt(0.5), fk = await f(k);
      if (fk < S[n].f) S[n] = { x: k, f: fk };
      else for (let i = 1; i <= n; i++) { const x = S[i].x.map((v, j) => S[0].x[j] + 0.5 * (v - S[0].x[j])); S[i] = { x, f: await f(x) }; }
    }
  }
  S.sort((a, c) => a.f - c.f);
  return S[0];
}

let p = [...azEl(sun0), 1.5, 1, 0.3, 0.8];
const log = [{ step: 'start', loss: (await evalLight(p)).loss, sunDeg: azEl(sun0).map(deg) }];
for (let round = 0; round < 3; round++) {
  p = clampP((await nelderMead(async (q) => (await evalLight(clampP(q))).loss, p, [0.15, 0.1, 0.5, 0.4, 0.2, 0.2], 35)).x);
  const s = await evalLight(p);
  log.push({ step: `light ${round}`, loss: s.loss });
  // Albedo: move each material toward what its region needs (damped).
  for (const g of s.regions ?? []) {
    const m = scene.materials.get(g.name);
    if (!m || !g.gain) continue;
    m.color = (m.color ?? [0.5, 0.5, 0.5]).map((c, i) => Math.min(0.95, Math.max(0.02, c * Math.pow(g.gain[i], 0.7))));
  }
  glsl = glslFor();
  const s2 = await evalLight(p);
  log.push({ step: `albedo ${round}`, loss: s2.loss, f1: s2.edge.f1, mae8: s2.mae8 });
  console.log(JSON.stringify(log.at(-1)));
}
await browser.close();

const light = lightOf(p);
const albedo = Object.fromEntries([...scene.materials].map(([n, m]) => [n, m.color?.map((v) => +v.toFixed(3))]));
writeFileSync(join(DIR, 'light.json'), JSON.stringify({ light, albedo, log, evals, sunDeg: azEl(light.sun).map(deg) }, null, 1) + '\n');
writeFileSync(join(DIR, 'camera-lit.json'), JSON.stringify({ ...cam, light }) + '\n');
writeFileSync(join(DIR, 'scene-lit.glsl'), glsl + '\n');
console.log(JSON.stringify({ evals, sunDeg: azEl(light.sun).map(deg) }));
