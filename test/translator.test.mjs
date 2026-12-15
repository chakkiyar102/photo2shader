// Tests for the Forma-Pipe -> GLSL translator.
//
//   npm test            unit tests + contract tests against Forma + GPU probe
//
// The contract tests run the real Forma CLI (npx forma-3d@0.4.2) on each script and
// check the translator against it in two ways:
//   1. bounds: every named part's bounding box matches Forma's report;
//   2. surface: the generated GLSL map() is ~0 at every vertex of Forma's mesh,
//      positive just outside each face and negative just inside it.
// The probe runs the GLSL in headless Chromium (SwiftShader).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, bbox, FormaError } from '../translator/forma.mjs';
import { emitScene } from '../translator/glsl.mjs';
import { readGlb, probePoints } from './glb.mjs';
import { launch, evalMap } from './browser.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BLOCKOUT = readFileSync(join(ROOT, 'experiments/forma/room-blockout.forma'), 'utf8');
const TMP = mkdtempSync(join(tmpdir(), 'p2s-test-'));

// Scripts checked against Forma. Each entry: [label, source]. The last
// assignment is what Forma exports to the GLB.
const CASES = [
  ['blockout: room (exported)', BLOCKOUT],
  ['blockout: uruli', `${BLOCKOUT}\n__probe = uruli\n`],
  ['cyl / cone / torus', [
    'a = cyl(0.3, 0.8, at=(1, 2, 0), z0=0)',
    'b = cyl(0.2, 1.2, axis=x, at=(0, -1, 0.5))',
    'c = cyl(0.15, 0.6, axis=y, at=(-1, 0, 0.3))',
    'k = cone(0.4, 0.1, 0.7, at=(-2, 1, 0), z0=0)',
    't = torus(0.5, 0.1, at=(2, -2, 0.1))',
    's = a | add(b) | add(c) | add(k) | add(t)',
  ].join('\n')],
  ['cut / intersect / add at= / move', [
    'blk = box(1, 1, 1, z0=0) | cut(cyl(0.3, 2), at=(0, 0, 0.5)) | intersect(sphere(0.75) | move(0, 0, 0.5))',
    'two = blk | add(box(0.4, 0.4, 0.4), at=(1.2, 0, 0.2)) | move(0.5, 0.5, 0)',
  ].join('\n')],
  ['functional form + math', 'p = add(box(1, 2*0.5, sqrt(0.25)), sphere(pi/10), at=(0.6, 0, 0))'],
];

function formaEval(src, name) {
  const script = join(TMP, `${name}.forma`);
  const glb = join(TMP, `${name}.glb`);
  writeFileSync(script, src);
  const out = execFileSync('npx', ['-y', 'forma-3d@0.4.2', 'eval', '--strict', '--out', glb, script], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parts = {};
  for (const m of out.matchAll(/^- (\w+): .*?WT=(\w+).*?bbox=\[([^\]]+)\]\.\.\[([^\]]+)\]/gm)) {
    parts[m[1]] = { wt: m[2], min: m[3].split(',').map(Number), max: m[4].split(',').map(Number) };
  }
  return { parts, glb };
}

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

// ------------------------------------------------------------------ unit

test('blockout: exports the last assignment and leaves uruli out', () => {
  const s = compile(BLOCKOUT);
  assert.equal(s.exported, 'room');
  assert.deepEqual([...s.parts.keys()], ['floor', 'sofa', 'table', 'uruli', 'room']);
  const { glsl, materials } = emitScene(s);
  assert.deepEqual(materials.map((m) => m.name), ['floor', 'sofa', 'table']);
  assert.match(glsl, /sdBoxCh\(p-vec3\(2\.35,0\.2,1\.0\),vec3\(0\.5,0\.2,1\.2\),0\.03\)/, 'sofa: chamfered, Forma y=-1 -> shader z=+1');
  assert.doesNotMatch(glsl.split('vec2 map')[1], /length\(p-/, 'uruli sphere must not be in room');
});

test('box: at= is the centre, z0= overrides the bottom', () => {
  const b = bbox(compile('b = box(1, 2, 3, at=(5, 6, 7), z0=1)').parts.get('b'));
  assert.deepEqual(b, { min: [4.5, 5, 1], max: [5.5, 7, 4] });
});

test('axis swap keeps handedness: Forma +y goes into the screen (-z)', () => {
  const { glsl } = emitScene(compile('b = sphere(1, at=(1, 2, 3))'));
  assert.match(glsl, /length\(p-vec3\(1\.0,3\.0,-2\.0\)\)-1\.0/);
});

test('mat() names a material slot and sets its colour', () => {
  const s = compile('a = box(1,1,1) | mat("teak", color=(0.3, 0.2, 0.1), roughness=0.4)\nb = a | add(sphere(0.5))');
  const { materials, glsl } = emitScene(s);
  assert.deepEqual(materials.map((m) => [m.name, m.id]), [['teak', 1], ['b', 2]]);
  assert.deepEqual(materials[0].color, [0.3, 0.2, 0.1]);
  assert.match(glsl, /if\(id<1\.5\)return 0\.4;/);
});

test('multi-line pipes and comments parse', () => {
  const s = compile('# header\nr = box(1,1,1)   # trailing\n  | move(1, 0, 0)\n  | add(sphere(0.2))\n');
  assert.deepEqual(bbox(s.parts.get('r')), { min: [-0.2, -0.5, -0.5], max: [1.5, 0.5, 0.5] });
});

test('unsupported constructs fail loudly with a line number', () => {
  const cases = [
    ['a = box(1,1,1)\nb = a | rot(0, 0, 45)', /line 2: rot\(\) is valid Forma but not supported/],
    ['a = box(1,1,1) | bevel(all, 0.1)', /bevel\(all\) is not supported/],
    ['a = box(1,1,1, at=[(0,0,0),(1,0,0)])', /lists of positions/],
    ['a = revolve([(0,0),(1,1)])', /revolve\(\) is valid Forma/],
    ['a = box(1,1,1) | add(box(1,1,1)) | bevel(vertical, 0.1)', /only supported on a bare box/],
    ['a = 3', /defines no solid/],
    ['a = box(1,1,1) $', /unexpected character/],
    ['a = frob(1)', /unknown function frob/],
  ];
  for (const [src, re] of cases) {
    assert.throws(() => emitScene(compile(src)), (e) => e instanceof FormaError && re.test(e.message), src);
  }
});

// ------------------------------------------------------- contract vs Forma

for (const [label, src] of CASES) {
  test(`contract: ${label}`, async () => {
    const name = label.replace(/\W+/g, '_');
    const forma = formaEval(src, name);
    const scene = compile(src);

    // 1. Bounds of every named part agree with Forma's report.
    for (const [part, ref] of Object.entries(forma.parts)) {
      assert.equal(ref.wt, 'ok', `${part}: Forma says not watertight`);
      const mine = bbox(scene.parts.get(part));
      for (const k of ['min', 'max']) {
        mine[k].forEach((x, i) => assert.ok(Math.abs(x - ref[k][i]) <= 0.006,
          `${part}.${k}[${i}]: translator ${x.toFixed(3)} vs Forma ${ref[k][i]}`));
      }
    }

    // 2. The GLSL map() agrees with Forma's mesh of the exported part.
    const { glsl } = emitScene(scene);
    // Forma tessellates curves (sphere, cyl, torus), so near seams between a
    // curved and a flat part the mesh is a few mm off the exact surface. Every
    // point must be within TOL of what it should be; on top of that, 99% must
    // be strictly on the right side. A wrong-side cut or a misplaced part
    // shows up as errors of ~OFF or more.
    // Scenes made only of boxes have no tessellation error, so they get a much
    // tighter tolerance.
    const curved = (function any(n) { return n.c ? n.k !== 'box' : any(n.a) || any(n.b); })(scene.parts.get(scene.exported));
    const OFF = 0.02, TOL = curved ? 0.006 : 0.0005;
    const pts = probePoints(readGlb(forma.glb), OFF);
    const res = await evalMap(browser, glsl, pts.map((x) => x.p));
    const bad = [];
    let strict = 0, signed = 0;
    pts.forEach((pt, i) => {
      const { d, id } = res[i];
      let ok;
      if (pt.kind === 'surface') ok = Math.abs(d) < TOL;
      else {
        signed++;
        const s = pt.kind === 'outside' ? d : -d;
        if (s > Math.min(0.002, TOL)) strict++;
        ok = s > -TOL && Math.abs(d) < OFF + TOL;
      }
      if (!ok || id < 1) bad.push(`${pt.kind} (${pt.p.map((x) => x.toFixed(3))}) d=${d.toFixed(4)} id=${id}`);
    });
    assert.equal(bad.length, 0, `${bad.length}/${pts.length} probe points disagree:\n  ${bad.slice(0, 12).join('\n  ')}`);
    assert.ok(strict / signed >= 0.99, `only ${strict}/${signed} offset points strictly on the right side`);
  });
}

test('materials named laterite* / terrazzo* get procedural patterns; others stay flat', () => {
  const { glsl } = emitScene(compile('a = box(1,1,1) | mat("laterite_wall", color=(0.5,0.2,0.1))\nb = box(1,1,1, at=(2,0,0)) | mat("terrazzo", color=(0.5,0.5,0.5))\nc = box(1,1,1, at=(4,0,0)) | mat("plaster", color=(0.8,0.8,0.8))\nd = a | add(b) | add(c)'));
  assert.match(glsl, /vec3 matAlbedo\(float id,vec3 p\)/);
  assert.match(glsl, /return patLaterite\(p,vec3\(0\.5,0\.2,0\.1\)\);/);
  assert.match(glsl, /return patTerrazzo\(p,/);
  assert.match(glsl, /return vec3\(0\.8,0\.8,0\.8\);/);
});
