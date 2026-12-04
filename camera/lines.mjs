// Automatic line detection and axis labelling for stage 1 (pure JS, no deps).
//
//   detectSegments(img, opts)  RGBA {w,h,data} -> [[u1,v1,u2,v2], ...] in pixels
//   labelSegments(segs, [w,h]) -> { lines: {x,y,z}, dropped }
//
// Segments: blur + Sobel, then LSD-style region growing on gradient angle,
// PCA line fit per region, merge of collinear pieces. Labelling: see
// manhattan.mjs (orthogonal vanishing-point triples). See docs/CAMERA.md.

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

// Labelling lives in manhattan.mjs: RANSAC over orthogonal vanishing-point
// triples (focal from orthogonality), which needs no "near-vertical in the
// image" assumption and so also handles strongly rolled photos.
export { labelSegments } from './manhattan.mjs';
