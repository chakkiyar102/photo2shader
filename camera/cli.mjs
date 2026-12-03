#!/usr/bin/env node
// Stage 1: solve the camera (and room box) from labelled line segments.
//
//   node camera/cli.mjs annotations.json [--photo photo.jpg] [--camera out.json] [--forma out.forma]
//
// annotations.json comes from camera/annotate.html (or by hand; see
// docs/CAMERA.md). --photo reads the EXIF 35 mm focal length as a fallback
// for one-point-perspective shots. --camera writes the scorer's camera.json;
// --forma writes the room shell as Forma-Pipe.
import { readFileSync, writeFileSync } from 'node:fs';
import { solve, roomForma, SolveError } from './solve.mjs';
import { readExif } from './exif.mjs';

const args = process.argv.slice(2);
const opts = {};
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (['--photo', '--camera', '--forma'].includes(args[i])) opts[args[i].slice(2)] = args[++i];
  else if (args[i].startsWith('-')) { console.error(`unknown option ${args[i]}`); process.exit(2); }
  else pos.push(args[i]);
}
if (pos.length !== 1) {
  console.error('usage: node camera/cli.mjs annotations.json [--photo photo.jpg] [--camera out.json] [--forma out.forma]');
  process.exit(2);
}

const spec = JSON.parse(readFileSync(pos[0], 'utf8'));
if (opts.photo && !spec.focal35mm) {
  const exif = readExif(readFileSync(opts.photo));
  if (exif.focal35mm) spec.focal35mm = exif.focal35mm;
  if (exif.orientation && exif.orientation !== 1) {
    console.error(`warning: EXIF orientation ${exif.orientation}; annotate the photo as displayed and check width/height`);
  }
}
try {
  const r = solve(spec);
  console.log(JSON.stringify(r, (k, v) => (typeof v === 'number' ? +v.toFixed(4) : v), 2));
  if (opts.camera) {
    const { ro, ta, up, fovY } = r.camera;
    writeFileSync(opts.camera, JSON.stringify({ ro, ta, up, fovY, hour: spec.hour ?? 10 }, (k, v) => (typeof v === 'number' ? +v.toFixed(5) : v)) + '\n');
  }
  if (opts.forma) {
    if (!r.room) throw new SolveError('--forma needs floorCorners in the annotations');
    writeFileSync(opts.forma, roomForma(r.room));
  }
} catch (e) {
  if (e instanceof SolveError) { console.error(`error: ${e.message}`); process.exit(1); }
  throw e;
}
