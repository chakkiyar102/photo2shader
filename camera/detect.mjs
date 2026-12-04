#!/usr/bin/env node
// Stage 1, automatic: detect straight lines in a photo and label them x / y / z.
//
//   node camera/detect.mjs photo.jpg [--out annotations.json] [--max-width 1280]
//
// Writes a draft annotations.json (see docs/CAMERA.md) holding lines only;
// `node camera/cli.mjs annotations.json` then solves the camera. Without --out
// the JSON goes to stdout. The photo is decoded in headless Chromium, shrunk to
// at most --max-width px, and segments are scaled back to natural pixels.
import { readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch, loadPhoto } from '../scorer/render.mjs';
import { detectSegments, labelSegments } from './lines.mjs';
import { readExif } from './exif.mjs';
import { focalFrom35mm } from './solve.mjs';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

// Shared by the CLI and gui/server.mjs. opts: { maxWidth = 1280, browser }.
// Returns the draft annotations { image, lines, auto }.
export async function detectFile(path, { maxWidth = 1280, browser: shared } = {}) {
  const mime = MIME[extname(path).toLowerCase()];
  if (!mime) throw new Error(`${path}: expected a .png, .jpg or .webp photo`);
  const photo = readFileSync(path);
  const browser = shared ?? (await launch());
  try {
    const page = await browser.newPage();
    try {
      let img = await loadPhoto(page, photo, mime, maxWidth);
      if (img.natural[0] < maxWidth) img = await loadPhoto(page, photo, mime); // never upscale
      const [nw, nh] = img.natural, k = nw / img.w;
      // EXIF focal is a prior for frames whose focal orthogonality can't fix (one-point views).
      const f35 = mime === 'image/jpeg' ? readExif(photo).focal35mm : undefined;
      const labelled = labelSegments(detectSegments(img), [img.w, img.h], f35 ? { focalPrior: focalFrom35mm(f35, [img.w, img.h]) } : {});
      const r = (v, max) => +Math.min(max, Math.max(0, v * k)).toFixed(2);
      const lines = {};
      let segments = 0;
      for (const a of 'xyz') {
        lines[a] = labelled.lines[a].map(([u1, v1, u2, v2]) => [r(u1, nw), r(v1, nh), r(u2, nw), r(v2, nh)]);
        segments += lines[a].length;
      }
      return { image: [nw, nh], lines, auto: { segments, dropped: labelled.dropped, maxWidth } };
    } finally { await page.close().catch(() => {}); }
  } finally {
    if (!shared) await browser.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const USAGE = 'usage: node camera/detect.mjs photo.jpg [--out annotations.json] [--max-width 1280]';
  const args = process.argv.slice(2);
  let out, maxWidth = 1280;
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') out = args[++i];
    else if (args[i] === '--max-width') maxWidth = Number(args[++i]);
    else if (args[i].startsWith('-')) { console.error(`unknown option ${args[i]}\n${USAGE}`); process.exit(2); }
    else pos.push(args[i]);
  }
  if (pos.length !== 1 || !out && args.includes('--out') || !(maxWidth >= 16)) { console.error(USAGE); process.exit(2); }
  let code = 0;
  try {
    const json = JSON.stringify(await detectFile(pos[0], { maxWidth })) + '\n';
    if (out) writeFileSync(out, json); else process.stdout.write(json);
  } catch (e) {
    console.error(`error: ${e.code === 'ENOENT' ? `cannot read ${pos[0]}: ENOENT` : e.message}`);
    code = e.message.includes('expected a') ? 2 : 1;
  }
  process.exit(code);
}
