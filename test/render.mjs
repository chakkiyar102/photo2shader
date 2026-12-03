// Translate a Forma script and render its preview page headlessly from a few
// views, for eyeballing against Forma's own render.
//
//   node test/render.mjs [scene.forma] [--part NAME]
//
// Writes <scene>.glsl, <scene>.html and <scene>.<view>.png next to the input.
import { readFileSync, writeFileSync } from 'node:fs';
import { compile } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';
import { emitHtml } from '../translator/html.mjs';
import { launch, screenshot } from './browser.mjs';

const args = process.argv.slice(2);
const pi = args.indexOf('--part');
const part = pi >= 0 ? args.splice(pi, 2)[1] : undefined;
const input = args[0] ?? 'experiments/forma/room-blockout.forma';
const stem = input.replace(/\.forma$/, '');

const res = emitScene(compile(readFileSync(input, 'utf8')), { part });
writeFileSync(`${stem}.glsl`, res.glsl + '\n');
writeFileSync(`${stem}.html`, emitHtml(res, { title: `${stem.split('/').pop()} · ${res.part}` }));

const browser = await launch();
try {
  for (const view of ['iso', 'top', 'front']) {
    const out = `${stem}.${view}.png`;
    await screenshot(browser, `${stem}.html`, out, `?view=${view}&hour=10`);
    console.log(out);
  }
} finally {
  await browser.close();
}
