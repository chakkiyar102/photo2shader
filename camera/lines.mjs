// Line segment detection, in the spirit of LSD (von Gioi et al.) but
// simplified: smooth, take the gradient, grow regions of pixels whose
// level-line angle agrees, and fit a segment to each long, thin region.
// Pure JS over an RGBA image; no dependencies.
//
// detectSegments(img, opts) -> [[u1, v1, u2, v2], ...] in the image's pixel
// coordinates (origin top-left, a pixel spans [i, i+1]).

const DEG = Math.PI / 180;

// Grayscale, box-downsampled so the long side is at most maxSide.
function gray({ w, h, data }, maxSide) {
  const k = Math.max(1, Math.ceil(Math.max(w, h) / maxSide));
  const W = Math.floor(w / k), H = Math.floor(h / k);
  const g = new Float32Array(W * H);
  for (let y = 0; y < H * k; y++) {
    for (let x = 0; x < W * k; x++) {
      const i = (y * w + x) * 4;
      g[Math.floor(y / k) * W + Math.floor(x / k)] += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
  }
  for (let i = 0; i < g.length; i++) g[i] /= k * k;
  return { g, W, H, k };
}

// Separable [1 2 1]/4 blur, twice (about sigma 1).
function blur(g, W, H) {
  const t = new Float32Array(W * H);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const l = g[y * W + Math.max(0, x - 1)], r = g[y * W + Math.min(W - 1, x + 1)];
      t[y * W + x] = (l + 2 * g[y * W + x] + r) / 4;
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const u = t[Math.max(0, y - 1) * W + x], d = t[Math.min(H - 1, y + 1) * W + x];
      g[y * W + x] = (u + 2 * t[y * W + x] + d) / 4;
    }
  }
}

export function detectSegments(img, {
  maxSide = 1024,       // working resolution
  angleTol = 22.5,      // degrees: region growing tolerance (LSD's tau)
  minMag = 5,           // gradient magnitude floor (0-255 scale, Sobel / 8)
  minLength = 0.03,     // fraction of the working image diagonal
  minDensity = 0.6,     // region pixels / (length * width)
} = {}) {
  const { g, W, H, k } = gray(img, maxSide);
  blur(g, W, H);

  // Gradient: magnitude and level-line angle (perpendicular to the gradient).
  const mag = new Float32Array(W * H), ang = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const p = y * W + x;
      const gx = (g[p - W + 1] + 2 * g[p + 1] + g[p + W + 1] - g[p - W - 1] - 2 * g[p - 1] - g[p + W - 1]) / 8;
      const gy = (g[p + W - 1] + 2 * g[p + W] + g[p + W + 1] - g[p - W - 1] - 2 * g[p - W] - g[p - W + 1]) / 8;
      mag[p] = Math.hypot(gx, gy);
      ang[p] = Math.atan2(gx, -gy);
    }
  }

  // Seeds in order of decreasing magnitude (bucket sort, as LSD does).
  const NB = 1024;
  let maxM = 0;
  for (let p = 0; p < W * H; p++) if (mag[p] > maxM) maxM = mag[p];
  const buckets = Array.from({ length: NB }, () => []);
  for (let p = 0; p < W * H; p++) if (mag[p] > minMag) buckets[Math.min(NB - 1, Math.floor((mag[p] / maxM) * NB))].push(p);

  const used = new Uint8Array(W * H);
  const tol = angleTol * DEG;
  const diff = (a, b) => { let d = Math.abs(a - b) % (2 * Math.PI); return d > Math.PI ? 2 * Math.PI - d : d; };
  const minLen = minLength * Math.hypot(W, H);
  const segs = [];
  const region = [];

  // Grow a region from seed with angular tolerance t; marks pixels used.
  function grow(seed, t) {
    region.length = 0;
    region.push(seed); used[seed] = 1;
    let sx = Math.cos(ang[seed]), sy = Math.sin(ang[seed]), ra = ang[seed];
    for (let i = 0; i < region.length; i++) {
      const p = region[i], px = p % W, py = (p - px) / W;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = px + dx, y = py + dy;
        if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
        const q = y * W + x;
        if (used[q] || mag[q] <= minMag || diff(ang[q], ra) > t) continue;
        used[q] = 1; region.push(q);
        sx += Math.cos(ang[q]); sy += Math.sin(ang[q]); ra = Math.atan2(sy, sx);
      }
    }
    return ra;
  }

  // Fit a segment to the current region; null when it isn't long and thin.
  function fit(ra, t) {
    if (region.length < 8) return null;
    let sw = 0, cx = 0, cy = 0;
    for (const p of region) { const w = mag[p]; sw += w; cx += w * (p % W); cy += w * Math.floor(p / W); }
    cx /= sw; cy /= sw;
    let xx = 0, yy = 0, xy = 0;
    for (const p of region) {
      const w = mag[p], dx = (p % W) - cx, dy = Math.floor(p / W) - cy;
      xx += w * dx * dx; yy += w * dy * dy; xy += w * dx * dy;
    }
    const th = 0.5 * Math.atan2(2 * xy, xx - yy);
    const ux = Math.cos(th), uy = Math.sin(th);
    // The axis must run along the level line, not across it.
    if (Math.abs(ux * Math.sin(ra) - uy * Math.cos(ra)) > Math.sin(t)) return { bad: true };
    let lo = Infinity, hi = -Infinity, wlo = Infinity, whi = -Infinity;
    for (const p of region) {
      const dx = (p % W) - cx, dy = Math.floor(p / W) - cy;
      const tt = dx * ux + dy * uy, n = -dx * uy + dy * ux;
      if (tt < lo) lo = tt; if (tt > hi) hi = tt; if (n < wlo) wlo = n; if (n > whi) whi = n;
    }
    const len = hi - lo, width = Math.max(1, whi - wlo + 1);
    if (len < minLen) return null;
    if (region.length / (len * width) < minDensity) return { bad: true };
    const P = (v) => [(cx + v * ux + 0.5) * k, (cy + v * uy + 0.5) * k]; // back to input pixels
    return { seg: [...P(lo), ...P(hi)].map((v) => +v.toFixed(2)) };
  }

  for (let b = NB - 1; b >= 0; b--) {
    for (const seed of buckets[b]) {
      if (used[seed]) continue;
      // LSD-style refinement: a region that grew around a corner into a
      // neighbouring edge is too wide; release it and regrow with a tighter
      // tolerance, up to twice.
      let t = tol, res = fit(grow(seed, t), t);
      for (let tries = 0; res?.bad && tries < 2; tries++) {
        for (const p of region) used[p] = 0;
        t /= 2;
        res = fit(grow(seed, t), t);
      }
      if (res?.seg) segs.push(res.seg);
    }
  }
  return segs;
}
