#!/usr/bin/env node
// Score a generated scene against a photo.
//
//   node scorer/cli.mjs scene.glsl photo.png camera.json [--width 512] [--compare out.png] [--render out.png]
//
// camera.json (shader space, Y-up metres):
//   { "ro": [x,y,z], "ta": [x,y,z], "fovY": 50, "hour": 10 }
// Prints the metrics as JSON. --compare writes photo | render | error side by side.
import { readFileSync } from 'node:fs';
import { scoreFiles } from './score.mjs';

const args = process.argv.slice(2);
const opts = {};
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--width') opts.width = +args[++i];
  else if (a === '--compare' || a === '--render') opts[a.slice(2)] = args[++i];
  else if (a.startsWith('-')) { console.error(`unknown option ${a}`); process.exit(2); }
  else pos.push(a);
}
if (pos.length !== 3) {
  console.error('usage: node scorer/cli.mjs scene.glsl photo.png camera.json [--width 512] [--compare out.png] [--render out.png]');
  process.exit(2);
}
const res = await scoreFiles(pos[0], pos[1], JSON.parse(readFileSync(pos[2], 'utf8')), opts);
console.log(JSON.stringify(res, null, 2));
