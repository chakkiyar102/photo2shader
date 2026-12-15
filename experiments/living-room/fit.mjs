// Stage 2 experiment: fit furniture as boxes to the photo's edges from a few
// hand-read keypoints, then write the whole room as Forma (walls, window, finishes).
//
//   node experiments/living-room/fit.mjs
//
// Reads photo.png, camera.json, room.forma, keypoints.json next to this file.
// Writes scene.forma, fit.json and outline.json (projected box outlines) there.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, loadPhoto } from '../../scorer/render.mjs';
import { edges } from '../../scorer/metrics.mjs';
import { project } from '../../camera/solve.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
const cam = JSON.parse(readFileSync(join(DIR, 'camera.json'), 'utf8'));
const roomForma = readFileSync(join(DIR, 'room.forma'), 'utf8');
const KP = JSON.parse(readFileSync(join(DIR, 'keypoints.json'), 'utf8'));
const b = await launch();
const page = await b.newPage();
const img = await loadPhoto(page, readFileSync(join(DIR, 'photo.png')), 'image/png', null);
await b.close();
const W = img.w, H = img.h, SIZE = [W, H];
// Interior box of the solved room shell: size, then centre (Forma x, y).
const inner = roomForma.match(/cut\(box\(([-\d.]+), ([-\d.]+), ([-\d.]+), at=\(([-\d.]+), ([-\d.]+)/).slice(1).map(Number);
const wallZ = -inner[4] + inner[1] / 2; // window wall plane, shader z

// Photo edge map and its distance transform (two-pass 3-4 chamfer, /3 = px).
const E = edges(img, { pct: 0.9 });
const dt = new Float32Array(W * H);
for (let i = 0; i < W * H; i++) dt[i] = E[i] ? 0 : 1e9;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = y * W + x; let v = dt[i];
  if (x > 0) v = Math.min(v, dt[i - 1] + 3);
  if (y > 0) { v = Math.min(v, dt[i - W] + 3); if (x > 0) v = Math.min(v, dt[i - W - 1] + 4); if (x < W - 1) v = Math.min(v, dt[i - W + 1] + 4); }
  dt[i] = v;
}
for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
  const i = y * W + x; let v = dt[i];
  if (x < W - 1) v = Math.min(v, dt[i + 1] + 3);
  if (y < H - 1) { v = Math.min(v, dt[i + W] + 3); if (x < W - 1) v = Math.min(v, dt[i + W + 1] + 4); if (x > 0) v = Math.min(v, dt[i + W - 1] + 4); }
  dt[i] = v;
}
for (let i = 0; i < W * H; i++) dt[i] /= 3;

// Camera basis; pixel -> point on a plane.
const sub = (a, c) => a.map((v, i) => v - c[i]), dot = (a, c) => a[0] * c[0] + a[1] * c[1] + a[2] * c[2];
const cross = (a, c) => [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
const unit = (a) => { const n = Math.hypot(...a); return a.map((v) => v / n); };
const F = 1 / Math.tan((cam.fovY * Math.PI) / 360);
const fw = unit(sub(cam.ta, cam.ro)), right = unit(cross(fw, cam.up)), up = cross(right, fw);
function onPlane([u, v], axis, val) {
  const X = (u - W / 2) / (H / 2) / F, Yc = (H / 2 - v) / (H / 2) / F;
  const d = [0, 1, 2].map((i) => fw[i] + X * right[i] + Yc * up[i]);
  const t = (val - cam.ro[axis]) / d[axis];
  return cam.ro.map((o, i) => o + t * d[i]);
}
const onFloor = (px) => onPlane(px, 1, 0);
// Height of the point above floor point P that projects to image row v.
function heightAt(P, v) {
  let lo = 0, hi = 5;
  for (let k = 0; k < 50; k++) { const m = (lo + hi) / 2; if (project(cam, [P[0], m, P[2]], SIZE)[1] > v) lo = m; else hi = m; }
  return (lo + hi) / 2;
}

// Boxes are [x0,x1,y0,y1,z0,z1]; visible edges = edges of faces turned to the camera.
const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
const FACES = [[[0, 2, 4, 6], [-1, 0, 0]], [[1, 3, 5, 7], [1, 0, 0]], [[0, 1, 4, 5], [0, -1, 0]], [[2, 3, 6, 7], [0, 1, 0]], [[0, 1, 2, 3], [0, 0, -1]], [[4, 5, 6, 7], [0, 0, 1]]];
function boxSamples([x0, x1, y0, y1, z0, z1], step = 6) {
  const P = [];
  for (let k = 0; k < 8; k++) P.push([k & 1 ? x1 : x0, k & 2 ? y1 : y0, k & 4 ? z1 : z0]);
  const vis = FACES.filter(([idx, n]) => dot(n, sub(cam.ro, P[idx[0]])) > 0).map(([idx]) => new Set(idx));
  const pts = [];
  for (const [a, c] of EDGES) {
    if (!vis.some((f) => f.has(a) && f.has(c))) continue;
    const pa = project(cam, P[a], SIZE), pb = project(cam, P[c], SIZE);
    const n = Math.max(2, Math.ceil(Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) / step));
    for (let i = 0; i <= n; i++) pts.push([pa[0] + ((pb[0] - pa[0]) * i) / n, pa[1] + ((pb[1] - pa[1]) * i) / n]);
  }
  return pts;
}
const T = 20; // px: distances beyond this count as a miss
function chamfer(boxes) {
  let s = 0, n = 0;
  for (const bx of boxes) for (const [u, v] of boxSamples(bx)) {
    const x = Math.round(u), y = Math.round(v);
    const d = x < 0 || y < 0 || x >= W || y >= H ? T : Math.min(T, dt[y * W + x]);
    s += (d * d) / (T * T); n++;
  }
  return n ? s / n : 1;
}
const anchorCost = (anchors, p) => anchors.reduce((s, [fn, px]) => {
  const q = project(cam, fn(p), SIZE);
  return s + Math.min(1, ((q[0] - px[0]) ** 2 + (q[1] - px[1]) ** 2) / (T * T));
}, 0) / Math.max(1, anchors.length);

// Objects. The sofa's back faces +z (the window wall).
const table = ([x0, x1, z0, z1, h]) => {
  const t = 0.045, l = 0.07, i = 0.03;
  const legs = [[x0 + i, z0 + i], [x1 - i - l, z0 + i], [x0 + i, z1 - i - l], [x1 - i - l, z1 - i - l]];
  return [[x0, x1, h - t, h, z0, z1], ...legs.map(([lx, lz]) => [lx, lx + l, 0, h - t, lz, lz + l])];
};
const sofa = ([x0, x1, z0, z1, armH, seatH, backH]) => {
  const a = 0.09;
  return [[x0, x0 + a, 0, armH, z0, z1], [x1 - a, x1, 0, armH, z0, z1],
    [x0 + a, x1 - a, 0.18, seatH, z0, z1 - 0.16], [x0 + a, x1 - a, 0.18, backH, z1 - 0.16, z1]];
};

function nelderMead(f, x0, scale, iters = 600) {
  const n = x0.length;
  let S = [x0, ...x0.map((_, i) => x0.map((v, j) => (i === j ? v + scale[j] : v)))].map((x) => ({ x, f: f(x) }));
  for (let it = 0; it < iters; it++) {
    S.sort((a, c) => a.f - c.f);
    const c = x0.map((_, j) => S.slice(0, n).reduce((s, p) => s + p.x[j], 0) / n);
    const pt = (t) => c.map((v, j) => v + t * (S[n].x[j] - v));
    const r = pt(-1), fr = f(r);
    if (fr < S[0].f) { const e = pt(-2), fe = f(e); S[n] = fe < fr ? { x: e, f: fe } : { x: r, f: fr }; }
    else if (fr < S[n - 1].f) S[n] = { x: r, f: fr };
    else {
      const k = pt(0.5), fk = f(k);
      if (fk < S[n].f) S[n] = { x: k, f: fk };
      else S = S.map((p, i) => { if (!i) return p; const x = p.x.map((v, j) => S[0].x[j] + 0.5 * (v - S[0].x[j])); return { x, f: f(x) }; });
    }
  }
  S.sort((a, c) => a.f - c.f);
  return S[0];
}

const report = {};
const fit = (name, make, p0, anchors) => {
  const cost = (p) => chamfer(make(p)) + 0.5 * anchorCost(anchors, p);
  const before = cost(p0);
  const r = nelderMead(cost, p0, p0.map(() => 0.08));
  report[name] = { before: +before.toFixed(3), after: +r.f.toFixed(3), init: p0.map((v) => +v.toFixed(3)), fit: r.x.map((v) => +v.toFixed(3)) };
  return r.x;
};

// Table: start from the floor box of its feet; anchor each leg to its foot pixel.
const tf = KP.table.feet.map(onFloor);
const t0 = [Math.min(...tf.map((p) => p[0])), Math.max(...tf.map((p) => p[0])), Math.min(...tf.map((p) => p[2])), Math.max(...tf.map((p) => p[2])), heightAt(tf[0], KP.table.topRow)];
const tA = KP.table.anchors.map(([c, px]) => [(p) => { const i = 0.065; return [c[0] ? p[1] - i : p[0] + i, 0, c[1] ? p[3] - i : p[2] + i]; }, px]);
const tp = fit('table', table, t0, tA);

// Sofa: start from its visible front-left foot and right-arm foot; back capped at the wall.
const z1 = wallZ - 0.04;
const FL = onFloor(KP.sofa.feet[0]);
const sofaP = ([x0, x1, z0, armH, backH, zb]) => [x0, x1, z0, Math.min(z1, zb), armH, (0.42 * armH) / 0.62, backH];
const sA = KP.sofa.anchors.map(([c, px]) => [(p) => [c[0] ? p[1] - 0.045 : p[0] + 0.045, 0, c[1] ? Math.min(z1, p[5]) - 0.05 : p[2] + 0.05], px]);
const s0 = [onFloor(KP.sofa.feet[2])[0], FL[0] + 0.045, FL[2] - 0.05, heightAt(FL, KP.sofa.armRow), heightAt([FL[0], 0, z1], KP.sofa.backRow), z1];
const sp = sofaP(fit('sofa', (p) => sofa(sofaP(p)), s0, sA));

// Lamp straight from keypoints.
const lb = onFloor(KP.lamp.base), lh = heightAt(lb, KP.lamp.top), lsb = heightAt(lb, KP.lamp.shadeBottom);
const lr = Math.hypot(...sub(onFloor([KP.lamp.shadeRight, KP.lamp.base[1]]), lb)) || 0.2;
report.lamp = { base: lb.map((v) => +v.toFixed(3)), height: +lh.toFixed(3), shadeR: +lr.toFixed(3) };

// ---------------------------------------------------------------- Forma
// Forma is Z-up: shader (x,y,z) -> Forma (x,-z,y).
const f3 = (v) => +v.toFixed(3);
const fbox = ([x0, x1, y0, y1, z0, z1]) => `box(${f3(x1 - x0)}, ${f3(z1 - z0)}, ${f3(y1 - y0)}, at=(${f3((x0 + x1) / 2)}, ${f3(-(z0 + z1) / 2)}, 0), z0=${f3(y0)})`;
const union = (name, boxes, mat) => `${name} = ${fbox(boxes[0])}${boxes.slice(1).map((bx) => `\n  | add(${fbox(bx)})`).join('')}\n  | ${mat}`;
const [RW, RD, RH, rcx, rcy] = inner;
const X0 = rcx - RW / 2, X1 = rcx + RW / 2, Z0 = -rcy - RD / 2, Z1 = -rcy + RD / 2, th = 0.15;

// Window: two corner pixels on the window wall, frame, mullions and bars.
const wTL = onPlane(KP.window.topLeft, 2, Z1), wBR = onPlane(KP.window.bottomRight, 2, Z1);
const wx0 = Math.min(wTL[0], wBR[0]), wx1 = Math.max(wTL[0], wBR[0]), wy0 = wBR[1], wy1 = wTL[1];
const fr = 0.07, midV = (KP.window.topLeft[1] + KP.window.bottomRight[1]) / 2;
const mull = KP.window.mullions.map((u) => onPlane([u, midV], 2, Z1)[0]);
const frame = [
  [wx0, wx1, wy0, wy0 + fr, Z1 - 0.06, Z1 + 0.04], [wx0, wx1, wy1 - fr, wy1, Z1 - 0.06, Z1 + 0.04],
  [wx0, wx0 + fr, wy0, wy1, Z1 - 0.06, Z1 + 0.04], [wx1 - fr, wx1, wy0, wy1, Z1 - 0.06, Z1 + 0.04],
  ...mull.map((x) => [x - 0.03, x + 0.03, wy0, wy1, Z1 - 0.06, Z1 + 0.04]),
];
const bars = [];
for (let i = 1; i <= KP.window.bars; i++) {
  const y = wy0 + fr + ((wy1 - wy0 - 2 * fr) * i) / (KP.window.bars + 1);
  bars.push(`cyl(0.008, ${f3(wx1 - wx0 - 2 * fr)}, axis="x", at=(${f3((wx0 + wx1) / 2)}, ${f3(-(Z1 - 0.01))}, ${f3(y)}))`);
}
const sofaB = sofa(sp), at = `at=(${f3(lb[0])}, ${f3(-lb[2])}, 0)`;
const lines = [
  '# Living room fitted from one photo: room shell (stage 1), furniture (stage 2), finishes for stage 4.',
  '# Generated by experiments/living-room/fit.mjs. Forma is Z-up metres.',
  `floor = ${fbox([X0 - th, X1 + th, -0.1, 0, Z0 - th, Z1 + th])} | mat("terrazzo", color=(0.55, 0.55, 0.53), roughness=0.35)`,
  `ceiling = ${fbox([X0 - th, X1 + th, RH, RH + th, Z0 - th, Z1 + th])} | mat("ceiling", color=(0.85, 0.84, 0.82), roughness=0.9)`,
  `laterite = ${fbox([X0 - th, X0, 0, RH, Z0 - th, Z1 + th])} | mat("laterite", color=(0.55, 0.22, 0.11), roughness=0.95)`,
  `plaster = ${fbox([X0, X1 + th, 0, RH, Z1, Z1 + th])}\n  | add(${fbox([X1, X1 + th, 0, RH, Z0 - th, Z1])})\n  | add(${fbox([X0, X1, 0, RH, Z0 - th, Z0])})\n  | cut(${fbox([wx0, wx1, wy0, wy1, Z1 - 0.1, Z1 + th + 0.1])})\n  | mat("plaster", color=(0.8, 0.77, 0.72), roughness=0.9)`,
  union('frame', frame, 'mat("frame", color=(0.4, 0.18, 0.07), roughness=0.5)'),
  `bars = ${bars[0]}${bars.slice(1).map((s) => `\n  | add(${s})`).join('')} | mat("steel", color=(0.5, 0.5, 0.5), roughness=0.3)`,
  union('table', table(tp), 'mat("teak", color=(0.42, 0.2, 0.08), roughness=0.4)'),
  union('sofa_frame', sofaB.slice(0, 2), 'mat("teak")'),
  union('cushions', sofaB.slice(2), 'mat("cushion", color=(0.85, 0.8, 0.7), roughness=0.9)'),
  `lamp = cyl(0.14, 0.03, ${at}, z0=0) | add(cyl(0.012, ${f3(lsb)}, ${at}, z0=0)) | add(cyl(${f3(lr)}, ${f3(lh - lsb)}, ${at}, z0=${f3(lsb)})) | mat("brass", color=(0.75, 0.55, 0.2), roughness=0.3)`,
  'furniture = table | add(sofa_frame) | add(cushions) | add(lamp)',
  'scene = floor | add(ceiling) | add(laterite) | add(plaster) | add(frame) | add(bars) | add(furniture)',
  '',
];
report.window = { x: [f3(wx0), f3(wx1)], y: [f3(wy0), f3(wy1)], wallZ: f3(Z1) };
report.sizes = {
  table: { length: f3(tp[1] - tp[0]), depth: f3(tp[3] - tp[2]), height: f3(tp[4]) },
  sofa: { length: f3(sp[1] - sp[0]), depth: f3(sp[3] - sp[2]), arm: f3(sp[4]), back: f3(sp[6]) },
};
writeFileSync(join(DIR, 'scene.forma'), lines.join('\n'));
writeFileSync(join(DIR, 'fit.json'), JSON.stringify(report, null, 1) + '\n');
writeFileSync(join(DIR, 'outline.json'), JSON.stringify({ init: [...table(t0), ...sofa(s0.slice(0, 3).concat([z1, s0[3], 0.42, s0[4]]))].map((bx) => boxSamples(bx, 3)), fit: [...table(tp), ...sofaB].map((bx) => boxSamples(bx, 3)) }));
console.log(JSON.stringify({ table: report.table, sofa: report.sofa, sizes: report.sizes }));
