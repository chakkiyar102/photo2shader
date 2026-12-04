// Stage 1: camera and room box from one photo, in closed form.
//
// Manhattan-world assumption: most straight edges in a room run along three
// orthogonal directions. The input lists line segments labelled by the world
// axis they run along (x, y = vertical, z). From them:
//   1. a vanishing point per axis (least squares over the segments);
//   2. the focal length from two orthogonal vanishing points,
//      F^2 = -(v1 . v2) in coordinates centred on the principal point;
//   3. the rotation, from the three axis directions;
//   4. metric scale from the camera height or one vertical of known length;
//   5. optionally the room box from floor corners and a ceiling point.
//
// Conventions match the shader (translator/html.mjs): world Y-up metres;
// pixel (u, v) has its origin top-left with v down; camera coordinates are
// X right, Y up, Z forward; focal F is in units of half the image height
// (the shader's uFocal, 1/tan(fovY/2)). The principal point is the image
// centre.

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a, s) => a.map((x) => x * s);
const add = (a, b) => a.map((x, i) => x + b[i]);
const sub = (a, b) => a.map((x, i) => x - b[i]);
const norm = (a) => Math.hypot(...a);
const unit = (a) => scale(a, 1 / norm(a));
const deg = (r) => (r * 180) / Math.PI;

export class SolveError extends Error {}

// Pixel -> normalised image coords (centred, y up, half-height = 1).
const toN = ([u, v], [w, h]) => [(u - w / 2) / (h / 2), (h / 2 - v) / (h / 2)];

// Smallest-eigenvalue eigenvector of a symmetric 3x3 matrix (Jacobi).
function smallestEigvec(A) {
  const a = A.map((r) => r.slice());
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0;
    for (let p = 0; p < 2; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] ** 2;
    if (off < 1e-30) break;
    for (let p = 0; p < 2; p++) {
      for (let q = p + 1; q < 3; q++) {
        if (Math.abs(a[p][q]) < 1e-300) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 3; k++) {
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < 3; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < 3; k++) {
          const vkp = V[k][p], vkq = V[k][q];
          V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  let m = 0;
  for (let i = 1; i < 3; i++) if (a[i][i] < a[m][m]) m = i;
  return [V[0][m], V[1][m], V[2][m]];
}

// Vanishing point (homogeneous, normalised coords) of a group of segments.
// Each segment's line is normalised so l.p is a distance, and weighted by its
// length. Returns { vp, rms } where rms is the RMS distance (in half-heights)
// from the VP's lines to the segment endpoints.
export function vanishingPoint(segs, size) {
  if (segs.length < 2) throw new SolveError('need at least two segments per direction');
  const lines = segs.map(([u1, v1, u2, v2]) => {
    const p = [...toN([u1, v1], size), 1], q = [...toN([u2, v2], size), 1];
    const l = cross(p, q);
    const n = Math.hypot(l[0], l[1]);
    return { l: scale(l, 1 / n), w: n, p, q };
  });
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const { l, w } of lines) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] += w * l[i] * l[j];
  const vp = unit(smallestEigvec(M));
  // Residual: distance from each endpoint to the line through the VP and the
  // segment's midpoint.
  let e = 0, n = 0;
  for (const { p, q } of lines) {
    const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, 1];
    const l = cross(mid, vp);
    const ln = Math.hypot(l[0], l[1]);
    if (ln < 1e-12) continue;
    e += (dot(l, p) / ln) ** 2 + (dot(l, q) / ln) ** 2; n += 2;
  }
  return { vp, rms: Math.sqrt(e / Math.max(1, n)) };
}

// A VP is "finite" when it lies within a few image heights of the centre;
// farther out its position (and any focal estimate from it) is unreliable.
const finite = (vp, limit = 20) => Math.abs(vp[2]) > 1e-9 && Math.hypot(vp[0], vp[1]) / Math.abs(vp[2]) < limit;
const inhom = (vp) => [vp[0] / vp[2], vp[1] / vp[2]];

// Focal length (half-height units) from 35 mm-equivalent focal length:
// the 35 mm equivalent refers to the frame diagonal (43.27 mm).
export function focalFrom35mm(f35, [w, h]) {
  const tanHalfDiag = 43.27 / 2 / f35;
  const tanHalfY = (tanHalfDiag * h) / Math.hypot(w, h);
  return 1 / tanHalfY;
}

// Rodrigues rotation of v by rotation vector w.
function rotate(v, w) {
  const t = norm(w);
  if (t < 1e-15) return v;
  const k = scale(w, 1 / t), c = Math.cos(t), sn = Math.sin(t);
  return add(add(scale(v, c), scale(cross(k, v), sn)), scale(k, dot(k, v) * (1 - c)));
}

// Sum of squared distances (half-height units) from segment endpoints to the
// line through the segment's midpoint and its axis's vanishing point, for
// world axes d (in camera coords) and focal F.
function lineCost(segsN, d, F) {
  let e = 0;
  for (const { axis, p, q } of segsN) {
    const a = d[axis];
    const vp = [a[0], a[1], a[2] / F];
    const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, 1];
    const l = cross(mid, vp);
    const ln = Math.hypot(l[0], l[1]);
    if (ln < 1e-12) continue;
    e += (dot(l, p) / ln) ** 2 + (dot(l, q) / ln) ** 2;
  }
  return e;
}

// Nelder-Mead minimiser (small, derivative-free).
function nelderMead(f, x0, step, iters = 600) {
  const n = x0.length;
  let pts = [x0, ...x0.map((_, i) => x0.map((x, j) => (i === j ? x + step[i] : x)))].map((x) => ({ x, v: f(x) }));
  for (let it = 0; it < iters; it++) {
    pts.sort((a, b) => a.v - b.v);
    if (Math.abs(pts[n].v - pts[0].v) <= 1e-14 * (Math.abs(pts[0].v) + 1e-20)) break;
    const c = pts.slice(0, n).reduce((acc, p) => acc.map((x, i) => x + p.x[i] / n), new Array(n).fill(0));
    const at = (t) => { const x = c.map((ci, i) => ci + t * (pts[n].x[i] - ci)); return { x, v: f(x) }; };
    const r = at(-1);
    if (r.v < pts[0].v) { const e = at(-2); pts[n] = e.v < r.v ? e : r; }
    else if (r.v < pts[n - 1].v) pts[n] = r;
    else {
      const k = at(r.v < pts[n].v ? -0.5 : 0.5);
      if (k.v < Math.min(r.v, pts[n].v)) pts[n] = k;
      else pts = pts.map((p, i) => (i === 0 ? p : { x: p.x.map((x, j) => pts[0].x[j] + 0.5 * (x - pts[0].x[j])), v: 0 })).map((p, i) => (i === 0 ? p : { x: p.x, v: f(p.x) }));
    }
  }
  pts.sort((a, b) => a.v - b.v);
  return pts[0];
}

// Main entry. spec: see docs/CAMERA.md.
export function solve(spec) {
  const size = spec.image;
  if (!Array.isArray(size) || size.length !== 2) throw new SolveError('image: [width, height] is required');
  const axes = ['x', 'y', 'z'].filter((a) => (spec.lines?.[a]?.length ?? 0) >= 2);
  if (axes.length < 2) throw new SolveError('need segments for at least two axes (x, y, z), two or more each');
  const vps = Object.fromEntries(axes.map((a) => [a, vanishingPoint(spec.lines[a], size)]));

  // --- focal length
  const est = [];
  for (let i = 0; i < axes.length; i++) {
    for (let j = i + 1; j < axes.length; j++) {
      const A = vps[axes[i]].vp, B = vps[axes[j]].vp;
      if (!finite(A) || !finite(B)) continue;
      const f2 = -dot([...inhom(A), 0], [...inhom(B), 0]);
      if (f2 > 0) est.push({ pair: axes[i] + axes[j], F: Math.sqrt(f2) });
    }
  }
  let F, focalSource;
  if (spec.focal) { F = spec.focal; focalSource = 'given'; }
  else if (est.length) { F = est.reduce((s, e) => s + e.F, 0) / est.length; focalSource = `vanishing points (${est.map((e) => e.pair).join(', ')})`; }
  else if (spec.focal35mm) { F = focalFrom35mm(spec.focal35mm, size); focalSource = `EXIF ${spec.focal35mm} mm (35 mm equiv.)`; }
  else { F = focalFrom35mm(26, size); focalSource = 'default 26 mm phone lens (no usable vanishing-point pair or EXIF)'; }

  // --- rotation: world axes in camera coordinates
  const dir = (a) => { const v = vps[a].vp; return unit([v[0], v[1], v[2] * F]); };
  let dx = axes.includes('x') ? dir('x') : null;
  let dy = axes.includes('y') ? dir('y') : null;
  let dz = axes.includes('z') ? dir('z') : null;
  // World axes in a right-handed world, seen from a left-handed camera frame
  // (X right, Y up, Z forward): dz = -(dx x dy), dx = -(dy x dz), dy = -(dz x dx).
  if (!dy) dy = scale(cross(dz, dx), -1);
  if (dy[1] < 0) dy = scale(dy, -1); // up is up in the image
  const orth = (v, ref) => unit(sub(v, scale(ref, dot(v, ref))));
  if (dx) dx = orth(dx, dy);
  if (dz) dz = orth(dz, dy);
  if (dx && dz) {
    // Make dz agree in sign with what dx implies, then average the two
    // estimates of dx so both horizontal VPs count.
    const dzFromX = scale(cross(dx, dy), -1);
    if (dot(dz, dzFromX) < 0) dz = scale(dz, -1);
    const dxFromZ = scale(cross(dy, dz), -1);
    dx = unit(add(dx, dxFromZ));
  } else if (!dx) {
    dx = scale(cross(dy, dz), -1);
  }
  dz = scale(cross(dx, dy), -1);
  // Line directions have no sign, so the solution is defined up to a 180-degree
  // turn about the vertical. Choose the one where the camera looks toward +z.
  if (dz[2] < 0) { dx = scale(dx, -1); dz = scale(dz, -1); }

  // --- joint refinement. The closed form treats each vanishing point on its
  // own, so a far, poorly constrained one (often the vertical) skews the
  // result. Refine rotation (and focal, when vanishing points determine it)
  // by minimising every segment's endpoint distance to its predicted line,
  // with orthogonality built in.
  const segsN = axes.flatMap((a) => spec.lines[a].map(([u1, v1, u2, v2]) => ({ axis: a, p: [...toN([u1, v1], size), 1], q: [...toN([u2, v2], size), 1] })));
  const fitF = focalSource.startsWith('vanishing');
  const base = { x: dx, y: dy, z: dz };
  const at = (x) => {
    const w = x.slice(0, 3);
    return { d: { x: rotate(base.x, w), y: rotate(base.y, w), z: rotate(base.z, w) }, F: fitF ? F * Math.exp(x[3]) : F };
  };
  const cost0 = lineCost(segsN, base, F);
  const best = nelderMead((x) => { const r = at(x); return lineCost(segsN, r.d, r.F); }, fitF ? [0, 0, 0, 0] : [0, 0, 0], fitF ? [0.01, 0.01, 0.01, 0.02] : [0.01, 0.01, 0.01]);
  if (best.v < cost0) { const r = at(best.x); dx = r.d.x; dy = r.d.y; dz = r.d.z; F = r.F; }
  const rmsPx = Math.sqrt(Math.min(best.v, cost0) / (2 * segsN.length)) * size[1] / 2;

  // Camera basis in world coordinates (columns of the matrix with rows dx, dy, dz).
  const right = [dx[0], dy[0], dz[0]], up = [dx[1], dy[1], dz[1]], fw = [dx[2], dy[2], dz[2]];

  // World ray through a pixel.
  const ray = (px) => { const [X, Y] = toN(px, size); return add(add(scale(right, X), scale(up, Y)), scale(fw, F)); };
  // Floor point under a pixel, for a camera at height h above the floor at C.
  const floorHit = (px, C) => {
    const w = ray(px);
    if (w[1] >= -1e-9) throw new SolveError(`pixel ${px} is not below the horizon, so it can't be on the floor`);
    return add(C, scale(w, -C[1] / w[1]));
  };
  // Height of the point seen at `top`, directly above the floor point seen at `foot`.
  const heightAbove = (foot, top, C) => {
    const P = floorHit(foot, C), r = ray(top);
    // Solve C + t r = P + L up_world (least squares in t, L).
    const Y = [0, 1, 0], d = sub(P, C);
    const a11 = dot(r, r), a12 = -dot(r, Y), a22 = dot(Y, Y);
    const b1 = dot(r, d), b2 = -dot(Y, d);
    const det = a11 * a22 - a12 * a12;
    return (a11 * b2 - a12 * b1) / det;
  };

  // --- scale
  let h, scaleSource;
  const sc = spec.scale ?? {};
  if (sc.vertical) {
    const L1 = heightAbove(sc.vertical.foot, sc.vertical.top, [0, 1, 0]);
    if (!(L1 > 0)) throw new SolveError('scale.vertical: top must be above foot');
    h = sc.vertical.length / L1;
    scaleSource = `vertical of ${sc.vertical.length} m`;
  } else if (sc.cameraHeight) {
    h = sc.cameraHeight; scaleSource = `given camera height ${h} m`;
  } else {
    h = 1.4; scaleSource = 'default camera height 1.4 m (no scale given)';
  }
  let C = [0, h, 0];

  // --- origin: a floor pixel with known world (x, z)
  if (spec.origin) {
    const P = floorHit(spec.origin.pixel, C);
    C = add(C, [spec.origin.world[0] - P[0], 0, spec.origin.world[1] - P[2]]);
  }

  // --- room box
  let room;
  if (spec.floorCorners?.length >= 2) {
    const pts = spec.floorCorners.map((px) => floorHit(px, C));
    // Corners bound the walls the photo shows. Walls it can't show (behind
    // the camera) are only known to be behind it: extend the box to contain
    // the camera with a margin, and say which sides were observed.
    const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[2]), m = 0.3;
    const x = [Math.min(...xs), Math.max(...xs)], z = [Math.min(...zs), Math.max(...zs)];
    const observed = { xMin: true, xMax: true, zMin: true, zMax: true };
    if (C[0] - m < x[0]) { x[0] = C[0] - m; observed.xMin = false; }
    if (C[0] + m > x[1]) { x[1] = C[0] + m; observed.xMax = false; }
    if (C[2] - m < z[0]) { z[0] = C[2] - m; observed.zMin = false; }
    if (C[2] + m > z[1]) { z[1] = C[2] + m; observed.zMax = false; }
    room = { x, z, observed, floorPoints: pts.map((p) => [p[0], p[2]]) };
    if (spec.ceiling) room.height = heightAbove(spec.ceiling.below, spec.ceiling.pixel, C);
  }

  const fovY = 2 * deg(Math.atan(1 / F));
  return {
    camera: { ro: C, ta: add(C, fw), up, fovY, focal: F },
    focalSource, scaleSource,
    focalEstimates: est,
    residualPx: rmsPx,
    angles: {
      pitch: deg(Math.asin(fw[1])),
      roll: deg(Math.atan2(-right[1], up[1])),
      yaw: deg(Math.atan2(fw[0], fw[2])),
    },
    vanishingPoints: Object.fromEntries(axes.map((a) => [a, {
      pixel: finite(vps[a].vp, 1e6) ? (([x, y]) => [x * size[1] / 2 + size[0] / 2, size[1] / 2 - y * size[1] / 2])(inhom(vps[a].vp)) : null,
      residualPx: vps[a].rms * size[1] / 2,
    }])),
    room,
  };
}

// World point -> pixel for a camera { ro, ta, up?, focal | fovY } (shader conventions).
export function project(camera, P, [w, h]) {
  const F = camera.focal ?? 1 / Math.tan((camera.fovY * Math.PI) / 360);
  const fw = unit(sub(camera.ta, camera.ro));
  const right = unit(cross(fw, camera.up ?? [0, 1, 0]));
  const up = cross(right, fw);
  const rel = sub(P, camera.ro);
  const X = dot(rel, right), Y = dot(rel, up), Z = dot(rel, fw);
  return [w / 2 + ((h / 2) * F * X) / Z, h / 2 - ((h / 2) * F * Y) / Z];
}

// Forma-Pipe for the solved room shell (Forma is Z-up: shader (x,y,z) -> Forma (x,-z,y)).
export function roomForma(room, wall = 0.15) {
  const f = (x) => +x.toFixed(3);
  const W = room.x[1] - room.x[0], D = room.z[1] - room.z[0], H = room.height ?? 3;
  const cx = (room.x[0] + room.x[1]) / 2, cy = -(room.z[0] + room.z[1]) / 2;
  return [
    `# Room shell solved from one photo (stage 1). Interior ${f(W)} x ${f(D)} x ${f(H)} m.`,
    `floor = box(${f(W + 2 * wall)}, ${f(D + 2 * wall)}, 0.1, at=(${f(cx)}, ${f(cy)}, 0), z0=-0.1)`,
    `shell = box(${f(W + 2 * wall)}, ${f(D + 2 * wall)}, ${f(H + wall)}, at=(${f(cx)}, ${f(cy)}, 0), z0=0)`,
    `  | cut(box(${f(W)}, ${f(D)}, ${f(H)}, at=(${f(cx)}, ${f(cy)}, 0), z0=0))`,
    `room = floor | add(shell)`,
    '',
  ].join('\n');
}
