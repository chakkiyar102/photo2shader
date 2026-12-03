#!/usr/bin/env node
// Forma-Pipe -> GLSL translator.
//
//   node translator/cli.mjs scene.forma [--part NAME] [--glsl out.glsl] [--html out.html] [--bbox]
//
// With no --glsl/--html it writes <scene>.glsl and <scene>.html next to the input.
// --part picks a named part instead of the exported one (the last assignment).
// --bbox prints each named part's bounds in Forma space as JSON and exits.

import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { compile, bbox, FormaError } from './forma.mjs';
import { emitScene } from './glsl.mjs';
import { emitHtml } from './html.mjs';

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error('usage: node translator/cli.mjs scene.forma [--part NAME] [--glsl out.glsl] [--html out.html] [--bbox]');
  process.exit(2);
}

const args = process.argv.slice(2);
const opts = {};
let input;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--bbox') opts.bbox = true;
  else if (a === '--part' || a === '--glsl' || a === '--html') {
    if (i + 1 >= args.length) usage(`${a} needs a value`);
    opts[a.slice(2)] = args[++i];
  } else if (a.startsWith('-')) usage(`unknown option ${a}`);
  else if (input) usage('only one input file');
  else input = a;
}
if (!input) usage();

try {
  const scene = compile(readFileSync(input, 'utf8'));
  if (opts.bbox) {
    const out = {};
    for (const [name, v] of scene.parts) if (v && typeof v.k === 'string') out[name] = bbox(v);
    console.log(JSON.stringify({ exported: scene.exported, parts: out }, null, 2));
    process.exit(0);
  }
  const res = emitScene(scene, { part: opts.part });
  const stem = input.replace(/\.forma$/, '');
  const glslPath = opts.glsl ?? (opts.html ? null : `${stem}.glsl`);
  const htmlPath = opts.html ?? (opts.glsl ? null : `${stem}.html`);
  if (glslPath) writeFileSync(glslPath, res.glsl + '\n');
  if (htmlPath) writeFileSync(htmlPath, emitHtml(res, { title: `${basename(stem)} · ${res.part}` }));
  console.log(`part '${res.part}': ${res.materials.length} material(s) -> ${[glslPath, htmlPath].filter(Boolean).join(', ')}`);
} catch (e) {
  if (e instanceof FormaError) { console.error(`${input}: ${e.message}`); process.exit(1); }
  throw e;
}
