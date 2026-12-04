#!/usr/bin/env node
// Detect straight edges in a photo, group them by room direction and write
// annotations.json for the camera solve. Optionally solve right away.
//
//   node camera/detect.mjs photo.jpg [--out annotations.json] [--overlay lines.png] [--solve camera.json]
//
// Open the annotations in camera/annotate.html to fix labels or add scale,
// floor corners and a ceiling point, then run camera/cli.mjs on them.
import { readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { launch, loadPhoto } from '../scorer/render.mjs';
import { encodePng } from '../scorer/png.mjs';
import { detectSegments } from './lines.mjs';
import { labelSegments } from './manhattan.mjs';
import { readExif } from './exif.mjs';
import { solve, focalFrom35mm } from './solve.mjs';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const COLORS = { x: [255, 70, 60], y: [70, 220, 100], z: [70, 150, 255] };

// Draws labelled segments (3 px wide) over a copy of the image.
export function overlay(img, lines) {
  const out = new Uint8ClampedArray(img.data);
  for (const [axis, list] of Object.entries(lines)) {
    for (const [u1, v1, u2, v2] of list) {
      const n = Math.ceil(Math.hypot(u2 - u1, v2 - v1));
      for (let i = 0; i <= n; i++) {
        const u = Math.round(u1 + ((u2 - u1) * i) / n), v = Math.round(v1 + ((v2 - v1) * i) / n);
        for (let dv = -1; dv <= 1; dv++) for (let du = -1; du <= 1; du++) {
          const x = u + du, y = v + dv;
          if (x >= 0 && y >= 0 && x < img.w && y < img.h) out.set([...COLORS[axis], 255], (y * img.w + x) * 4);
        }
      }
    }
  }
  return { w: img.w, h: img.h, data: out };
}

// photo: Buffer; returns { annotations, image }.
export async function detectPhoto(photo, mime, { browser } = {}) {
  const b = browser ?? (await launch());
  try {
    const page = await b.newPage();
    const img = await loadPhoto(page, photo, mime, null);
    await page.close();
    const size = [img.w, img.h];
    const exif = mime === 'image/jpeg' ? readExif(photo) : {};
    const segs = detectSegments(img);
    const lab = labelSegments(segs, size, exif.focal35mm ? { focalPrior: focalFrom35mm(exif.focal35mm, size) } : {});
    const annotations = { image: size, lines: lab.lines };
    if (exif.focal35mm) annotations.focal35mm = exif.focal35mm;
    return { annotations, image: img, stats: { segments: segs.length, outliers: lab.outliers, inlierLength: lab.inlierLength } };
  } finally {
    if (!browser) await b.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const opts = {}, pos = [];
  for (let i = 0; i < args.length; i++) {
    if (['--out', '--overlay', '--solve'].includes(args[i])) opts[args[i].slice(2)] = args[++i];
    else if (args[i].startsWith('-')) { console.error(`unknown option ${args[i]}`); process.exit(2); }
    else pos.push(args[i]);
  }
  const mime = MIME[extname(pos[0] ?? '').toLowerCase()];
  if (pos.length !== 1 || !mime) {
    console.error('usage: node camera/detect.mjs photo.jpg [--out annotations.json] [--overlay lines.png] [--solve camera.json]');
    process.exit(2);
  }
  const { annotations, image, stats } = await detectPhoto(readFileSync(pos[0]), mime);
  const counts = Object.fromEntries(Object.entries(annotations.lines).map(([k, v]) => [k, v.length]));
  console.log(JSON.stringify({ ...stats, lines: counts }));
  writeFileSync(opts.out ?? 'annotations.json', JSON.stringify(annotations, null, 1) + '\n');
  if (opts.overlay) writeFileSync(opts.overlay, encodePng(overlay(image, annotations.lines)));
  if (opts.solve) {
    const r = solve(annotations);
    const { ro, ta, up, fovY } = r.camera;
    writeFileSync(opts.solve, JSON.stringify({ ro, ta, up, fovY, hour: 10 }) + '\n');
    console.log(JSON.stringify({ fovY: +fovY.toFixed(2), angles: r.angles, residualPx: +r.residualPx.toFixed(2), focalSource: r.focalSource, scaleSource: r.scaleSource }));
  }
}
