// Image metrics for comparing a shader render with a photo. Pure JS over
// RGBA8 buffers (top-down rows), so they run and test without a browser.
//
// Everything here is cheap on purpose: per-channel absolute error, box
// downsampling, a Sobel edge map, and per-material region statistics.
// Weights for the combined loss live in LOSS_WEIGHTS below.

export const LOSS_WEIGHTS = { mae8: 1.0, edge: 0.5 };

// Image: { w, h, data: Uint8Array|Uint8ClampedArray (RGBA) }

export function mae({ w, h, data: a }, { data: b }, mask) {
  let s = 0, n = 0;
  for (let i = 0, p = 0; p < w * h; p++, i += 4) {
    if (mask && !mask[p]) continue;
    s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    n += 3;
  }
  return n ? s / n : 0;
}

// Box-filter downsample by an integer factor (partial edge blocks dropped).
export function downsample({ w, h, data }, k) {
  const W = Math.floor(w / k), H = Math.floor(h / k);
  const out = new Float32Array(W * H * 4);
  for (let y = 0; y < H * k; y++) {
    for (let x = 0; x < W * k; x++) {
      const i = (y * w + x) * 4, o = (Math.floor(y / k) * W + Math.floor(x / k)) * 4;
      out[o] += data[i]; out[o + 1] += data[i + 1]; out[o + 2] += data[i + 2];
    }
  }
  for (let i = 0; i < out.length; i++) out[i] /= k * k;
  return { w: W, h: H, data: out };
}

// Mean absolute error per block on a cols x rows grid.
export function errorGrid(a, b, cols = 8) {
  const rows = Math.max(1, Math.round((cols * a.h) / a.w));
  const sum = new Float64Array(cols * rows), cnt = new Float64Array(cols * rows);
  for (let y = 0; y < a.h; y++) {
    const r = Math.min(rows - 1, Math.floor((y * rows) / a.h));
    for (let x = 0; x < a.w; x++) {
      const c = Math.min(cols - 1, Math.floor((x * cols) / a.w));
      const i = (y * a.w + x) * 4;
      sum[r * cols + c] += Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);
      cnt[r * cols + c] += 3;
    }
  }
  return { cols, rows, mae: Array.from(sum, (s, i) => +(s / cnt[i]).toFixed(2)) };
}

function luminance({ w, h, data }) {
  const L = new Float32Array(w * h);
  for (let p = 0, i = 0; p < w * h; p++, i += 4) L[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  return L;
}

// Sobel edge map, thresholded at the image's own 90th percentile of gradient
// magnitude (with a floor so a flat image has no edges). The adaptive
// threshold makes edge alignment mostly independent of exposure.
export function edges(img, { pct = 0.9, floor = 24 } = {}) {
  const { w, h } = img;
  const L = luminance(img);
  const mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      const gx = L[p - w + 1] + 2 * L[p + 1] + L[p + w + 1] - L[p - w - 1] - 2 * L[p - 1] - L[p + w - 1];
      const gy = L[p + w - 1] + 2 * L[p + w] + L[p + w + 1] - L[p - w - 1] - 2 * L[p - w] - L[p - w + 1];
      mag[p] = Math.hypot(gx, gy);
    }
  }
  const sorted = Float32Array.from(mag).sort();
  const t = Math.max(floor, sorted[Math.floor(pct * (sorted.length - 1))]);
  const e = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) e[p] = mag[p] > t ? 1 : 0;
  return e;
}

// Square dilation by radius r (separable max filter).
function dilate(e, w, h, r) {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let d = -r; d <= r && !v; d++) { const xx = x + d; if (xx >= 0 && xx < w) v = e[y * w + xx]; }
    tmp[y * w + x] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let d = -r; d <= r && !v; d++) { const yy = y + d; if (yy >= 0 && yy < h) v = tmp[yy * w + x]; }
    out[y * w + x] = v;
  }
  return out;
}

// Edge alignment as an F1 score: how many photo edges have a render edge
// within r px (recall), and how many render edges have a photo edge within
// r px (precision).
export function edgeF1(render, photo, r = 2) {
  const { w, h } = render;
  const er = edges(render), ep = edges(photo);
  const dr = dilate(er, w, h, r), dp = dilate(ep, w, h, r);
  let nr = 0, np = 0, hitR = 0, hitP = 0;
  for (let p = 0; p < w * h; p++) {
    if (er[p]) { nr++; if (dp[p]) hitR++; }
    if (ep[p]) { np++; if (dr[p]) hitP++; }
  }
  if (!nr && !np) return { f1: 1, precision: 1, recall: 1 };
  const precision = nr ? hitR / nr : 0, recall = np ? hitP / np : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { f1, precision, recall };
}

// Per-material statistics over the id map (id 0 = nothing hit). For each
// region: pixel share, mean photo and render colour (sRGB 0-255), MAE, and
// the per-channel gain photo/render in scene radiance. That gain is what
// stage 4 needs: multiply the material's albedo by it to match the photo.
// Radiance is recovered by inverting the renderer's display transform (see
// toRadiance); pixels clipped at white in either image are left out of it.
export function regions(render, photo, ids, names = {}, minShare = 0.002) {
  const { w, h } = render;
  const acc = new Map();
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    const id = ids[p];
    let a = acc.get(id);
    if (!a) acc.set(id, (a = { n: 0, r: [0, 0, 0], p: [0, 0, 0], rl: [0, 0, 0], pl: [0, 0, 0], err: 0 }));
    a.n++;
    for (let c = 0; c < 3; c++) {
      const rv = render.data[i + c], pv = photo.data[i + c];
      a.r[c] += rv; a.p[c] += pv;
      if (rv < 254 && pv < 254) { a.rl[c] += RADIANCE[rv]; a.pl[c] += RADIANCE[pv]; }
      a.err += Math.abs(rv - pv);
    }
  }
  const out = [];
  for (const [id, a] of [...acc].sort((x, y) => x[0] - y[0])) {
    const share = a.n / (w * h);
    if (share < minShare) continue;
    out.push({
      id,
      name: id === 0 ? '(background)' : names[id] ?? `mat${id}`,
      share: +share.toFixed(4),
      photo: a.p.map((x) => Math.round(x / a.n)),
      render: a.r.map((x) => Math.round(x / a.n)),
      mae: +(a.err / (3 * a.n)).toFixed(2),
      gain: a.pl.map((x, c) => +(a.rl[c] > 0 ? x / a.rl[c] : 0).toFixed(3)),
    });
  }
  return out;
}

// Inverse of the preview/scorer display transform in translator/html.mjs:
// v = pow(aces(e*x), 1/2.2), aces(z) = z(2.51z+.03)/(z(2.43z+.59)+.14).
// ACES inverts in closed form (one positive root of a quadratic). The
// exposure e cancels in gain ratios, so it is left at 1 here.
export function toRadiance(v) {
  const y = Math.pow(v / 255, 2.2);
  if (y <= 0) return 0;
  const a = 2.43 * y - 2.51, b = 0.59 * y - 0.03, c = 0.14 * y;
  return (-b - Math.sqrt(b * b - 4 * a * c)) / (2 * a);
}
const RADIANCE = Float64Array.from({ length: 256 }, (_, v) => toRadiance(v));

// All metrics plus one combined loss (lower is better) for optimisers.
export function score(render, photo, ids, names) {
  const mFull = mae(render, photo);
  const m8 = mae(downsample(render, 8), downsample(photo, 8));
  const e = edgeF1(render, photo);
  const loss = LOSS_WEIGHTS.mae8 * (m8 / 255) + LOSS_WEIGHTS.edge * (1 - e.f1);
  return {
    loss: +loss.toFixed(4),
    mae: +mFull.toFixed(2),
    mae8: +m8.toFixed(2),
    edge: { f1: +e.f1.toFixed(3), precision: +e.precision.toFixed(3), recall: +e.recall.toFixed(3) },
    grid: errorGrid(render, photo),
    regions: ids ? regions(render, photo, ids, names) : undefined,
  };
}

// Absolute-error heatmap (black = match, yellow-white = large error).
export function heatmap(a, b, scale = 2) {
  const out = new Uint8ClampedArray(a.w * a.h * 4);
  for (let i = 0; i < out.length; i += 4) {
    const d = scale * (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2])) / 3;
    out[i] = Math.min(255, d * 2); out[i + 1] = Math.min(255, d); out[i + 2] = Math.min(255, Math.max(0, d - 200)); out[i + 3] = 255;
  }
  return { w: a.w, h: a.h, data: out };
}
