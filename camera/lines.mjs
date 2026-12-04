// Automatic line detection and axis labelling for stage 1 (pure JS, no deps).
//
//   detectSegments(img, opts)  RGBA {w,h,data} -> [[u1,v1,u2,v2], ...] in pixels
//   labelSegments(segs, [w,h]) -> { lines: {x,y,z}, dropped }
//
// Segments: blur + Sobel, then LSD-style region growing on gradient angle,
// PCA line fit per region, merge of collinear pieces. Labelling: seeded RANSAC
// vanishing points under a Manhattan-room assumption. See docs/CAMERA.md.

const DEG = Math.PI / 180;

// ------------------------------------------------------------- segments

export function detectSegments(img, opts = {}) {
  const { w, h, data } = img;
  const diag = Math.hypot(w, h);
  const minLen = opts.minLen ?? 0.025 * diag;
  const angTol = (opts.angTol ?? 22.5) * DEG;
  const maxAspect = opts.maxAspect ?? 0.15; // minor/major spread of a thin line

  // Grayscale, then a binomial blur: one pass for a clean image, more as the
  // measured pixel noise grows (noise estimate: MAD of the residual from a pass).
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  const at = (a, x, y) => a[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  const blur = (src) => {
    const t = new Float32Array(w * h), o = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) t[y * w + x] = (at(src, x - 1, y) + 2 * src[y * w + x] + at(src, x + 1, y)) / 4;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = (at(t, x, y - 1) + 2 * t[y * w + x] + at(t, x, y + 1)) / 4;
    return o;
  };
  let b = blur(g);
  const res = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) res[i] = Math.abs(g[i] - b[i]);
  const noise = (1.4826 * [...res.filter((_, i) => i % 7 === 0)].sort((p, q) => p - q)[(w * h / 14) | 0]) / 0.7;
  const passes = opts.blur ?? (noise < 1.5 ? 1 : noise < 4 ? 3 : 8);
  for (let k = 1; k < passes; k++) b = blur(b);

  // Sobel, scaled to grey levels per pixel.
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h), mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const a = b[i - w - 1], bb = b[i - w], c = b[i - w + 1], d = b[i - 1], f = b[i + 1], gg = b[i + w - 1], hh = b[i + w], k = b[i + w + 1];
    gx[i] = (c + 2 * f + k - a - 2 * d - gg) / 8;
    gy[i] = (gg + 2 * hh + k - a - 2 * bb - c) / 8;
    mag[i] = Math.hypot(gx[i], gy[i]);
  }
  // Threshold: a floor, or a multiple of the median magnitude (texture, noise).
  const hist = new Uint32Array(256);
  for (let i = 0; i < w * h; i++) hist[Math.min(255, mag[i] | 0)]++;
  let cum = 0, med = 0;
  while (med < 255 && cum + hist[med] < (w * h) / 2) cum += hist[med++];
  const thr = opts.threshold ?? Math.max(2.5, 4 * med);

  // Seeds in order of decreasing gradient (bucket sort).
  const buckets = Array.from({ length: 64 }, () => []);
  for (let i = 0; i < w * h; i++) if (mag[i] > thr) buckets[Math.min(63, (mag[i] / 2) | 0)].push(i);
  const used = new Uint8Array(w * h);
  const phi = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) phi[i] = Math.atan2(gy[i], gx[i]);
  const angDiff = (a, c) => { let d = Math.abs(a - c) % (2 * Math.PI); return d > Math.PI ? 2 * Math.PI - d : d; };

  const segs = [];
  for (let bi = 63; bi >= 0; bi--) for (const seed of buckets[bi]) {
    if (used[seed]) continue;
    // Grow a region; a region that is not straight is retried with half the
    // angle tolerance (as LSD does) so a corner doesn't fuse two edges.
    let fit = null, pix;
    for (let tol = angTol, tries = 0; tries < 4 && !fit; tol /= 2, tries++) {
      pix = [seed];
      used[seed] = 1;
      let sc = Math.cos(phi[seed]), ss = Math.sin(phi[seed]);
      for (let q = 0; q < pix.length; q++) {
        const i = pix[q], x = i % w, y = (i / w) | 0;
        const ref = Math.atan2(ss, sc);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 1 || ny < 1 || nx >= w - 1 || ny >= h - 1) continue;
          const j = ny * w + nx;
          if (used[j] || mag[j] <= thr || angDiff(phi[j], ref) > tol) continue;
          used[j] = 1; pix.push(j); sc += Math.cos(phi[j]); ss += Math.sin(phi[j]);
        }
      }
      if (pix.length < minLen * 0.7) break;
      fit = fitLine(pix, mag, w, maxAspect);
      // Free the pixels for a retry; after the last try they stay used so no later seed regrows them.
      if (!fit && tries < 3) for (let q = 1; q < pix.length; q++) used[pix[q]] = 0;
    }
    if (!fit) continue;
    const { mx, my, ux, uy } = fit;
    let t0 = Infinity, t1 = -Infinity;
    for (const i of pix) { const t = ((i % w) - mx) * ux + (((i / w) | 0) - my) * uy; if (t < t0) t0 = t; if (t > t1) t1 = t; }
    t0 -= 0.5; t1 += 0.5;
    if (t1 - t0 < minLen) continue;
    // +0.5: pixel centres to continuous image coordinates.
    segs.push([mx + 0.5 + ux * t0, my + 0.5 + uy * t0, mx + 0.5 + ux * t1, my + 0.5 + uy * t1]);
  }
  return mergeSegments(segs, { diag, ...opts });
}

// Gradient-weighted PCA line fit; null unless the region is a thin straight line.
function fitLine(pix, mag, w, maxAspect) {
  let W = 0, mx = 0, my = 0;
  for (const i of pix) { W += mag[i]; mx += mag[i] * (i % w); my += mag[i] * ((i / w) | 0); }
  mx /= W; my /= W;
  let sxx = 0, sxy = 0, syy = 0;
  for (const i of pix) { const dx = (i % w) - mx, dy = ((i / w) | 0) - my; sxx += mag[i] * dx * dx; sxy += mag[i] * dx * dy; syy += mag[i] * dy * dy; }
  sxx /= W; sxy /= W; syy /= W;
  const tr = sxx + syy, det = Math.sqrt(Math.max(0, ((sxx - syy) / 2) ** 2 + sxy * sxy));
  const l1 = tr / 2 + det, l2 = Math.max(0, tr / 2 - det);
  if (Math.sqrt(l2 / l1) > maxAspect || Math.sqrt(l2) > 1.5) return null;
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { mx, my, ux: Math.cos(th), uy: Math.sin(th) };
}

const segLen = (s) => Math.hypot(s[2] - s[0], s[3] - s[1]);

// Merge nearly collinear segments that overlap or nearly touch.
export function mergeSegments(segs, { diag = 1000, mergeAngle = 4, mergeDist = 2.5, mergeGap = 0.04 } = {}) {
  let list = segs.map((s) => s.slice());
  for (let changed = true; changed;) {
    changed = false;
    list.sort((a, b) => segLen(b) - segLen(a));
    outer: for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const m = tryMerge(list[i], list[j], mergeAngle * DEG, mergeDist, mergeGap * diag);
      if (m) { list[i] = m; list.splice(j, 1); changed = true; break outer; }
    }
  }
  return list;
}

function tryMerge(a, b, angTol, distTol, gapTol) {
  const la = segLen(a), lb = segLen(b);
  const ax = (a[2] - a[0]) / la, ay = (a[3] - a[1]) / la;
  const bx = (b[2] - b[0]) / lb, by = (b[3] - b[1]) / lb;
  if (Math.abs(ax * by - ay * bx) > Math.sin(angTol) || ax * bx + ay * by === 0) return null;
  // Direction of the pair: length weighted, sign aligned.
  const s = ax * bx + ay * by < 0 ? -1 : 1;
  let dx = la * ax + s * lb * bx, dy = la * ay + s * lb * by;
  const dn = Math.hypot(dx, dy); dx /= dn; dy /= dn;
  const cx = (la * (a[0] + a[2]) / 2 + lb * (b[0] + b[2]) / 2) / (la + lb);
  const cy = (la * (a[1] + a[3]) / 2 + lb * (b[1] + b[3]) / 2) / (la + lb);
  const pts = [[a[0], a[1]], [a[2], a[3]], [b[0], b[1]], [b[2], b[3]]];
  for (const [x, y] of pts) if (Math.abs(-(x - cx) * dy + (y - cy) * dx) > distTol) return null;
  const t = pts.map(([x, y]) => (x - cx) * dx + (y - cy) * dy);
  const ta = [t[0], t[1]].sort((p, q) => p - q), tb = [t[2], t[3]].sort((p, q) => p - q);
  if (Math.max(ta[0], tb[0]) - Math.min(ta[1], tb[1]) > gapTol) return null; // gap along the line
  const t0 = Math.min(ta[0], tb[0]), t1 = Math.max(ta[1], tb[1]);
  return [cx + dx * t0, cy + dy * t0, cx + dx * t1, cy + dy * t1];
}

// ------------------------------------------------------------- labelling

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// Seeded RNG so results are reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// Labels segments x / y (vertical) / z by vanishing point.
export function labelSegments(segs, [w, h], opts = {}) {
  const tol = (opts.tolDeg ?? 2) * DEG, vertWin = (opts.vertDeg ?? 20) * DEG;
  const iters = opts.iters ?? 600;
  const lines = { x: [], y: [], z: [] };
  const rand = rng(opts.seed ?? 12345);
  // Work in half-height units about the image centre, like the solver.
  const S = segs.map((s) => {
    const p = [(s[0] - w / 2) / (h / 2), (s[1] - h / 2) / (h / 2)], q = [(s[2] - w / 2) / (h / 2), (s[3] - h / 2) / (h / 2)];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const d = [(q[0] - p[0]) / len, (q[1] - p[1]) / len];
    return { s, len, d, mid: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], l: cross([...p, 1], [...q, 1]), vert: Math.abs(d[0]) < Math.sin(vertWin) };
  }).filter((e) => e.len > 0);
  if (S.length < 2) return { lines, dropped: segs.length };

  // Angle between a segment and the direction from its midpoint to the VP.
  const sinErr = (e, v) => {
    const dx = v[0] - v[2] * e.mid[0], dy = v[1] - v[2] * e.mid[1], n = Math.hypot(dx, dy);
    return n < 1e-12 ? 0 : Math.abs(e.d[0] * dy - e.d[1] * dx) / n;
  };
  const sTol = Math.sin(tol);
  const norm3 = (v) => { const n = Math.hypot(...v); return n < 1e-12 ? null : v.map((x) => x / n); };
  const score = (v, pool) => { let t = 0; for (const e of pool) if (sinErr(e, v) < sTol) t += e.len; return t; };
  // Best VPs from random pairs of the pool, with near-duplicates removed.
  const hypotheses = (pool, keep) => {
    const out = [];
    if (pool.length < 2) return out;
    const all = pool.length * (pool.length - 1) / 2 <= iters;
    const tryPair = (a, b) => {
      const v = norm3(cross(a.l, b.l));
      if (v) out.push({ v, sc: score(v, pool) });
    };
    if (all) for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) tryPair(pool[i], pool[j]);
    else for (let k = 0; k < iters; k++) { const i = (rand() * pool.length) | 0, j = (rand() * pool.length) | 0; if (i !== j) tryPair(pool[i], pool[j]); }
    out.sort((a, b) => b.sc - a.sc);
    const dir = (v) => norm3([v[0], v[1], 1.9 * v[2]]); // default focal ~55 deg fovY
    const kept = [];
    for (const c of out) {
      if (kept.length >= keep) break;
      const d = dir(c.v);
      if (d && !kept.some((k) => Math.abs(d[0] * k.d[0] + d[1] * k.d[1] + d[2] * k.d[2]) > Math.cos(4 * DEG))) kept.push({ ...c, d });
    }
    // Extras by marginal score: each is scored on the pool segments the picks
    // before it do not explain. Without them the scatter of VPs along one dominant
    // cluster (the across-frame lines of a one-point view) fills all slots and a
    // weaker second cluster (the depth lines) never gets a candidate.
    const hit = (c) => pool.map((e) => sinErr(e, c.v) < sTol);
    const covered = new Uint8Array(pool.length);
    for (const k of kept) hit(k).forEach((h, i) => { if (h) covered[i] = 1; });
    const hits = out.map(hit);
    for (let n = 0; n < keep; n++) {
      let bi = -1, bm = 0;
      hits.forEach((hs, i) => {
        let m = 0;
        for (let k = 0; k < pool.length; k++) if (hs[k] && !covered[k]) m += pool[k].len;
        if (m > bm) { bm = m; bi = i; }
      });
      if (bi < 0) break;
      hits[bi].forEach((h, k) => { if (h) covered[k] = 1; });
      kept.push({ ...out[bi], d: dir(out[bi].v) });
    }
    return kept;
  };

  // cos of the angle between two VPs' 3D directions at focal F.
  const cosAt = (u, v, F) => {
    const a = [u[0], u[1], F * u[2]], b = [v[0], v[1], F * v[2]];
    return (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b));
  };
  // F^2 = -(v1.v2) for two finite VPs; null when not computable. A VP beyond
  // the 'far' threshold (20 image heights) gives no focal estimate: its
  // orthogonality to the other VP is then a direction test (cosAt).
  const isFar = (v) => Math.abs(v[2]) < 1e-9 || Math.hypot(v[0], v[1]) / Math.abs(v[2]) > 20;
  const f2 = (u, v) => {
    const c = u[2] * v[2];
    if (isFar(u) || isFar(v)) return null;
    return -(u[0] * v[0] + u[1] * v[1]) / c;
  };
  // A group of VPs is compatible when one focal makes them mutually orthogonal.
  const compatible = (vps) => {
    const ests = [];
    for (let i = 0; i < vps.length; i++) for (let j = i + 1; j < vps.length; j++) { const e = f2(vps[i], vps[j]); if (e !== null) ests.push(e); }
    const okEsts = ests.filter((e) => e > 0.25 && e < 25).sort((a, b) => a - b); // fovY ~ 23..127 deg
    if (ests.length && !okEsts.length) return false;
    const F = okEsts.length ? Math.sqrt(okEsts[okEsts.length >> 1]) : 1.9;
    for (let i = 0; i < vps.length; i++) for (let j = i + 1; j < vps.length; j++) if (Math.abs(cosAt(vps[i], vps[j], F)) > 0.15) return false;
    return true;
  };

  // The 3D direction of a VP at focal F, and the VP of the direction orthogonal to two others.
  const orthoVp = (u, v) => {
    const F2 = f2(u, v), F = F2 > 0.25 && F2 < 25 ? Math.sqrt(F2) : 1.9;
    const d = cross([u[0], u[1], F * u[2]], [v[0], v[1], F * v[2]]);
    return norm3([d[0], d[1], d[2] / F]);
  };
  const total = (vps) => { let t = 0; for (const e of S) if (vps.some((v) => sinErr(e, v) < sTol)) t += e.len; return t; };

  let best = { total: -1, vps: [] };
  const vertPool = S.filter((e) => e.vert);
  const vys = hypotheses(vertPool, 1);
  if (vys.length && vys[0].sc > 0) {
    const vy = vys[0].v;
    const hs = hypotheses(S.filter((e) => sinErr(e, vy) >= sTol), 8);
    best = { total: total([vy]), vps: [vy] };
    const cands = hs.filter((h) => compatible([vy, h.v]));
    for (const c of cands) { const t = total([vy, c.v]); if (t > best.total) best = { total: t, vps: [vy, c.v] }; }
    for (let i = 0; i < cands.length; i++) for (let j = i + 1; j < cands.length; j++) {
      if (!compatible([vy, cands[i].v, cands[j].v])) continue;
      const t = total([vy, cands[i].v, cands[j].v]);
      if (t > best.total) best = { total: t, vps: [vy, cands[i].v, cands[j].v] };
    }
  } else {
    // Fewer than two verticals (one visible corner): the vertical VP is the one
    // orthogonal to the best pair of horizontal VPs.
    const hs = hypotheses(S.filter((e) => !e.vert), 8);
    for (let i = 0; i < hs.length; i++) for (let j = i + 1; j < hs.length; j++) {
      if (!compatible([hs[i].v, hs[j].v])) continue;
      const vy = orthoVp(hs[i].v, hs[j].v);
      if (!vy || !compatible([vy, hs[i].v, hs[j].v])) continue;
      const t = total([vy, hs[i].v, hs[j].v]);
      if (t > best.total) best = { total: t, vps: [vy, hs[i].v, hs[j].v] };
    }
  }
  if (!best.vps.length) return { lines, dropped: segs.length };
  const vy = best.vps[0];

  // Name the horizontals. A VP is near infinity beyond 20 image heights.
  const hv = best.vps.slice(1);
  const pos = (v) => (Math.abs(v[2]) > 1e-9 ? [v[0] / v[2], v[1] / v[2]] : null);
  const far = isFar;
  let names = hv.length === 1 && far(hv[0]) ? ['x'] : ['z', 'x']; // one far horizontal VP: across-frame lines
  if (hv.length === 2) {
    const [a, b] = hv;
    if (!far(a) && !far(b)) names = pos(a)[0] > pos(b)[0] ? ['x', 'z'] : ['z', 'x'];
    else names = far(a) && !far(b) ? ['x', 'z'] : ['z', 'x'];
  }
  const groups = [vy, ...hv], axes = ['y', ...names.slice(0, hv.length)];
  let dropped = segs.length - S.length;
  for (const e of S) {
    let bi = -1, be = sTol;
    groups.forEach((v, i) => { const er = sinErr(e, v); if (er < be) { be = er; bi = i; } });
    if (bi < 0) dropped++; else lines[axes[bi]].push(e.s);
  }
  return { lines, dropped };
}
