// Stage 6: score a scene fragment against a photo from a given camera.
import { readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { launch, loadPhoto, renderScene } from './render.mjs';
import { score, heatmap } from './metrics.mjs';
import { encodePng, strip } from './png.mjs';

// Material names from the "//   <id> = <name>" lines the translator writes.
export function materialNames(glsl) {
  const names = {};
  for (const m of glsl.matchAll(/^\/\/\s+(\d+) = (\S+)$/gm)) names[+m[1]] = m[2];
  return names;
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

// opts: { width=512, compare: path for a photo|render|error PNG, browser }
export async function scoreFiles(glslPath, photoPath, camera, opts = {}) {
  const glsl = readFileSync(glslPath, 'utf8');
  const mime = MIME[extname(photoPath).toLowerCase()];
  if (!mime) throw new Error(`unsupported photo type: ${photoPath}`);
  const browser = opts.browser ?? (await launch());
  try {
    const page = await browser.newPage();
    const photo = await loadPhoto(page, readFileSync(photoPath), mime, opts.width ?? 512);
    const { image, ids } = await renderScene(page, glsl, camera, photo.w, photo.h);
    await page.close();
    const result = { size: [photo.w, photo.h], ...score(image, photo, ids, materialNames(glsl)) };
    if (opts.compare) writeFileSync(opts.compare, encodePng(strip([photo, image, heatmap(image, photo)])));
    if (opts.render) writeFileSync(opts.render, encodePng(image));
    return result;
  } finally {
    if (!opts.browser) await browser.close();
  }
}
