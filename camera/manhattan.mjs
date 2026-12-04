// Group detected segments by the three orthogonal room directions and label
// them x, y (vertical) and z (depth), ready for solve().
//
// RANSAC over Manhattan frames: each hypothesis takes a vanishing point from
// two segments and a second from two more, gets the focal length from their
// orthogonality (or uses the prior when that is undefined, as in
// one-point perspective), and completes the frame with the third, orthogonal
// direction. The frame whose three vanishing points explain the most segment
// length wins. Deterministic (seeded).

import { focalFrom35mm } from './solve.mjs';

const DEG = Math.PI / 180;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const n = Math.hypot(...a); return a.map((x) => x / n); };

// opts.focal fixes the focal length (half-height units); opts.focalPrior is
// used only when a hypothesis can't determine it (e.g. EXIF).
export function labelSegments(segs, [w, h], { focal, focalPrior, iterations = 4000, seed = 1, angleTol = 1.5 } = {}) {
  const half = h / 2;
  const S = segs.map(([u1, v1, u2, v2]) => {
    const p = [(u1 - w / 2) / half, (half - v1) / half, 1], q = [(u2 - w / 2) / half, (half - v2) / half, 1];
    const l = cross(p, q), ln = Math.hypot(l[0], l[1]);
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    // Angular tolerance: at least angleTol, more for short segments (about
    // 1.5 px of endpoint error).
    const tol = Math.max(angleTol * DEG, Math.atan2((1.5 / half) * 2, len));
    return { raw: [u1, v1, u2, v2], l: l.map((x) => x / ln), mid: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], dir: [(q[0] - p[0]) / len, (q[1] - p[1]) / len], len, tol };
  });
  if (S.length < 4) return { lines: { x: [], y: [], z: [] }, outliers: S.length, dropped: S.length, focal: focal ?? null };

  // Does segment s point at homogeneous VP v?
  const agrees = (s, v) => {
    const dx = v[0] - s.mid[0] * v[2], dy = v[1] - s.mid[1] * v[2];
    const dn = Math.hypot(dx, dy);
    if (dn < 1e-12) return false;
    return Math.abs(s.dir[0] * dy - s.dir[1] * dx) / dn < Math.sin(s.tol);
  };

  // Length-weighted sampling.
  let r = seed >>> 0;
  const rand = () => { r = (Math.imul(r, 1664525) + 1013904223) >>> 0; return r / 4294967296; };
  const cum = []; let tot = 0;
  for (const s of S) { tot += s.len; cum.push(tot); }
  const pick = () => { const t = rand() * tot; let lo = 0, hi = S.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < t) lo = m + 1; else hi = m; } return lo; };

  const fin = (v) => Math.abs(v[2]) > 1e-9 && Math.hypot(v[0], v[1]) / Math.abs(v[2]) < 20;
  const F0 = focal ?? focalPrior ?? focalFrom35mm(26, [w, h]); // when orthogonality can't give F

  let best = { score: -1 };
  for (let it = 0; it < iterations; it++) {
    const a = pick(), b = pick();
    if (a === b) continue;
    const v1 = cross(S[a].l, S[b].l);
    if (Math.hypot(...v1) < 1e-12) continue;
    let c = pick(), d = pick(), tries = 0;
    while ((c === d || agrees(S[c], v1) || agrees(S[d], v1)) && tries++ < 20) { c = pick(); d = pick(); }
    if (tries > 20) continue;
    const v2 = cross(S[c].l, S[d].l);
    if (Math.hypot(...v2) < 1e-12) continue;

    let F = F0;
    if (fin(v1) && fin(v2) && focal === undefined) {
      const f2 = -((v1[0] / v1[2]) * (v2[0] / v2[2]) + (v1[1] / v1[2]) * (v2[1] / v2[2]));
      if (f2 > 0.25 && f2 < 36) F = Math.sqrt(f2);
    }
    const d1 = unit([v1[0], v1[1], v1[2] * F]);
    let d2 = unit([v2[0], v2[1], v2[2] * F]);
    d2 = unit(d2.map((x, i) => x - d1[i] * dot(d1, d2)));
    const d3 = cross(d1, d2);
    const dirs = [d1, d2, d3];
    const vps = dirs.map((dd) => [dd[0], dd[1], dd[2] / F]);

    let score = 0;
    for (const s of S) if (vps.some((v) => agrees(s, v))) score += s.len;
    if (score > best.score) best = { score, dirs, vps, F };
  }

  // Assign each segment to the VP it agrees with best (smallest angle).
  const groups = [[], [], []];
  let outliers = 0;
  for (const s of S) {
    let bi = -1, ba = Infinity;
    best.vps.forEach((v, i) => {
      const dx = v[0] - s.mid[0] * v[2], dy = v[1] - s.mid[1] * v[2];
      const dn = Math.hypot(dx, dy);
      if (dn < 1e-12) return;
      const sa = Math.abs(s.dir[0] * dy - s.dir[1] * dx) / dn;
      if (sa < Math.sin(s.tol) && sa < ba) { ba = sa; bi = i; }
    });
    if (bi < 0) outliers++; else groups[bi].push(s.raw);
  }

  // Label: y is the most vertical direction in the camera frame, z the
  // horizontal one most aligned with the view (depth), x the other.
  const idx = [0, 1, 2];
  const yi = idx.reduce((m, i) => (Math.abs(best.dirs[i][1]) > Math.abs(best.dirs[m][1]) ? i : m), 0);
  const rest = idx.filter((i) => i !== yi);
  const zi = Math.abs(best.dirs[rest[0]][2]) >= Math.abs(best.dirs[rest[1]][2]) ? rest[0] : rest[1];
  const xi = rest.find((i) => i !== zi);
  return {
    lines: { x: groups[xi], y: groups[yi], z: groups[zi] },
    outliers,
    dropped: outliers,
    focal: best.F,
    inlierLength: +(best.score / tot).toFixed(3),
  };
}
