#!/usr/bin/env node
// Pipeline GUI: photo in, step-in viewer and score out (stage 1 + 5 + 6).
//
//   node gui/server.mjs [--port 8813] [--host 127.0.0.1]
//
// Plain node:http, no framework. Runs live in out/gui/<id>/. Reach it from
// other devices with `tailscale serve` (see README); it binds localhost by default.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, createReadStream } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch } from '../scorer/render.mjs';
import { scoreFiles } from '../scorer/score.mjs';
import { detectFile } from '../camera/detect.mjs';
import { readExif, imageSize } from '../camera/exif.mjs';
import { solve, roomForma, SolveError } from '../camera/solve.mjs';
import { compile, FormaError } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';
import { emitHtml } from '../translator/html.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNS = join(ROOT, 'out/gui');
const MAX_UPLOAD = 25 * 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.glsl': 'text/plain; charset=utf-8', '.forma': 'text/plain; charset=utf-8' };
const RUN_FILES = /^(photo\.(jpg|png)|draft\.json|annotations\.json|camera\.json|result\.json|room\.forma|room\.glsl|viewer\.html|compare\.png)$/;
const GUI_FILES = new Set(['index.html', 'app.js', 'style.css']);

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

let browserP;
const getBrowser = () => (browserP ??= launch());
// One request at a time: the shared Chromium and the CPU-bound solve are not worth parallelising.
let tail = Promise.resolve();
const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };

// Over-limit bodies are drained (not stored) so the 413 reaches the client.
const readBody = (req, limit) => new Promise((resolve, reject) => {
  const chunks = [];
  let n = 0;
  req.on('data', (c) => { n += c.length; if (n <= limit) chunks.push(c); });
  req.on('end', () => (n > limit ? reject(new HttpError(413, `upload too large (${limit >> 20} MB max)`)) : resolve(Buffer.concat(chunks))));
  req.on('error', reject);
});

const runDir = (id) => {
  if (!/^[0-9a-f]{16,}$/.test(id) || !existsSync(join(RUNS, id))) throw new HttpError(404, 'unknown run');
  return join(RUNS, id);
};
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const photoOf = (dir) => ['photo.jpg', 'photo.png'].map((f) => join(dir, f)).find(existsSync);

function runState(id) {
  const dir = runDir(id);
  if (!existsSync(join(dir, 'draft.json'))) throw new HttpError(404, 'unknown run');
  const draft = readJson(join(dir, 'draft.json'));
  const counts = Object.fromEntries(['x', 'y', 'z'].map((a) => [a, draft.lines[a].length]));
  const state = { id, image: `/runs/${id}/${photoOf(dir).split('/').pop()}`, draft: `/runs/${id}/draft.json`, counts, focal35mm: readJson(join(dir, 'meta.json')).focal35mm ?? null };
  if (existsSync(join(dir, 'annotations.json'))) state.annotations = `/runs/${id}/annotations.json`;
  if (existsSync(join(dir, 'result.json'))) state.result = readJson(join(dir, 'result.json'));
  return state;
}

async function createRun(req) {
  const buf = await readBody(req, MAX_UPLOAD);
  const sz = imageSize(buf);
  if (!sz) throw new HttpError(400, 'not a JPEG or PNG image');
  const id = randomBytes(8).toString('hex');
  const dir = join(RUNS, id);
  mkdirSync(dir, { recursive: true });
  try {
    const file = join(dir, sz.mime === 'image/png' ? 'photo.png' : 'photo.jpg');
    writeFileSync(file, buf);
    const exif = sz.mime === 'image/jpeg' ? readExif(buf) : {};
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ focal35mm: exif.focal35mm ?? null }));
    const draft = await serial(async () => detectFile(file, { browser: await getBrowser() }));
    writeFileSync(join(dir, 'draft.json'), JSON.stringify(draft));
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw new HttpError(400, `cannot process image: ${e.message}`);
  }
  return runState(id);
}

async function solveRun(id, req) {
  const dir = runDir(id);
  let spec;
  try { spec = JSON.parse((await readBody(req, 5 << 20)).toString('utf8')); } catch (e) { throw e instanceof HttpError ? e : new HttpError(400, 'body is not valid JSON'); }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new HttpError(400, 'body must be a JSON object');
  const focal35mm = readJson(join(dir, 'meta.json')).focal35mm;
  if (focal35mm && !spec.focal35mm) spec.focal35mm = focal35mm;
  let r;
  try { r = solve(spec); } catch (e) { throw e instanceof SolveError ? new HttpError(422, e.message) : e; }
  for (const f of ['room.forma', 'room.glsl', 'viewer.html', 'compare.png', 'result.json']) rmSync(join(dir, f), { force: true });
  writeFileSync(join(dir, 'annotations.json'), JSON.stringify(spec));
  const { ro, ta, up, fovY } = r.camera;
  const camera = { ro, ta, up, fovY, hour: spec.hour ?? 10 };
  writeFileSync(join(dir, 'camera.json'), JSON.stringify(camera) + '\n');
  const out = { camera: r.camera, focalSource: r.focalSource, scaleSource: r.scaleSource, residualPx: r.residualPx, room: !!r.room, score: null };
  if (r.room) {
    try {
      const forma = roomForma(r.room);
      const res = emitScene(compile(forma));
      writeFileSync(join(dir, 'room.forma'), forma);
      writeFileSync(join(dir, 'room.glsl'), res.glsl + '\n');
      const photo = photoOf(dir), bytes = readFileSync(photo), sz = imageSize(bytes);
      const dataUrl = `data:${sz.mime};base64,${bytes.toString('base64')}`;
      writeFileSync(join(dir, 'viewer.html'), emitHtml(res, { title: 'room shell', camera, photo: { dataUrl, width: sz.width, height: sz.height } }));
      out.roomSize = { x: r.room.x[1] - r.room.x[0], z: r.room.z[1] - r.room.z[0], height: r.room.height ?? null };
      out.score = await serial(async () => scoreFiles(join(dir, 'room.glsl'), photo, camera, { compare: join(dir, 'compare.png'), browser: await getBrowser() }));
    } catch (e) { throw e instanceof FormaError ? new HttpError(422, e.message) : e; }
  }
  writeFileSync(join(dir, 'result.json'), JSON.stringify(out));
  return out;
}

function sendFile(res, file) {
  if (!existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, 'not found');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(file).pipe(res);
}

async function route(req, res) {
  const raw = req.url.split('?')[0];
  let path;
  try { path = decodeURIComponent(raw); } catch { throw new HttpError(404, 'not found'); }
  if (raw.includes('..') || path.includes('..') || path.includes('\0') || path.includes('\\')) throw new HttpError(404, 'not found');
  const json = (obj) => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  let m;
  if (req.method === 'POST' && path === '/api/runs') return json(await createRun(req));
  if (req.method === 'POST' && (m = path.match(/^\/api\/runs\/([^/]+)\/solve$/))) return json(await solveRun(m[1], req));
  if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
  if ((m = path.match(/^\/api\/runs\/([^/]+)$/))) return json(runState(m[1]));
  if ((m = path.match(/^\/runs\/([^/]+)\/([^/]+)$/))) {
    const dir = runDir(m[1]);
    if (!RUN_FILES.test(m[2])) throw new HttpError(404, 'not found');
    return sendFile(res, join(dir, m[2]));
  }
  if (path === '/annotate.html') return sendFile(res, join(ROOT, 'camera/annotate.html'));
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (GUI_FILES.has(name)) return sendFile(res, join(ROOT, 'gui', name));
  throw new HttpError(404, 'not found');
}

export function createGui() {
  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: status === 500 ? 'internal error' : e.message }));
    });
  });
  server.closeBrowser = async () => { const p = browserP; browserP = null; if (p) await (await p).close().catch(() => {}); };
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  let port = 8813, host = '127.0.0.1';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') port = Number(args[++i]);
    else if (args[i] === '--host') host = args[++i];
    else { console.error('usage: node gui/server.mjs [--port 8813] [--host 127.0.0.1]'); process.exit(2); }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error('error: bad --port'); process.exit(2); }
  mkdirSync(RUNS, { recursive: true });
  const server = createGui();
  server.listen(port, host, () => console.log(`photo2shader GUI on http://${host}:${server.address().port}`));
  const stop = async () => { server.close(); await server.closeBrowser(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
