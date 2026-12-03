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
import { launch, loadPhoto } from '../scorer/render.mjs';
import { detectSegments, labelSegments } from './lines.mjs';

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

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const mime = MIME[extname(pos[0]).toLowerCase()];
if (!mime) { console.error(`error: ${pos[0]}: expected a .png, .jpg or .webp photo`); process.exit(2); }
let photo;
try { photo = readFileSync(pos[0]); } catch (e) { console.error(`error: cannot read ${pos[0]}: ${e.code ?? e.message}`); process.exit(1); }

let code = 0;
const browser = await launch();
try {
  const page = await browser.newPage();
  let img = await loadPhoto(page, photo, mime, maxWidth);
  if (img.natural[0] < maxWidth) img = await loadPhoto(page, photo, mime); // never upscale
  const [nw, nh] = img.natural, k = nw / img.w;
  const labelled = labelSegments(detectSegments(img), [img.w, img.h]);
  const r = (v, max) => +Math.min(max, Math.max(0, v * k)).toFixed(2);
  const lines = {};
  let segments = 0;
  for (const a of 'xyz') {
    lines[a] = labelled.lines[a].map(([u1, v1, u2, v2]) => [r(u1, nw), r(v1, nh), r(u2, nw), r(v2, nh)]);
    segments += lines[a].length;
  }
  const json = JSON.stringify({ image: [nw, nh], lines, auto: { segments, dropped: labelled.dropped, maxWidth } }) + '\n';
  if (out) writeFileSync(out, json); else process.stdout.write(json);
} catch (e) {
  console.error(`error: ${e.message}`);
  code = 1;
} finally {
  await browser.close();
}
process.exit(code);
