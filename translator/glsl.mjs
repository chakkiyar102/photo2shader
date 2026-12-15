// GLSL back end: CSG IR (Forma space) -> GLSL ES 1.00 scene fragment.
//
// Forma is Z-up, the shader is Y-up. A Forma point (x, y, z) maps to shader
// (x, z, -y): a proper rotation (det +1), so handedness is kept, Forma's +Z
// becomes up and Forma's +Y points into the screen (-Z) of the shader.
//
// The emitted fragment defines:
//   float sdBox / sdBoxCh / sdCyl / sdCone / sdTorus   SDF helpers
//   vec2  opU / opS / opI                              CSG on (dist, matId)
//   vec2  map(vec3 p)                                  (distance, material id)
//   vec3  matAlbedo(float id, vec3 p)                  base colour per material at p
//         (a material named laterite* or terrazzo* gets that procedural pattern)
//   float matRough(float id)
// and the comment header lists the material ids by part name, so later stages
// (light + materials) can key off them.

import { bbox } from './forma.mjs';

export const toShader = ([x, y, z]) => [x, z, -y];

const f = (x) => {
  if (!Number.isFinite(x)) throw new Error(`non-finite number in scene: ${x}`);
  let s = (Math.abs(x) < 5e-7 ? 0 : x).toFixed(4).replace(/0+$/, '');
  if (s.endsWith('.')) s += '0';
  if (s === '-0.0') s = '0.0';
  return s;
};
const v3 = (a) => `vec3(${a.map(f).join(',')})`;

// Default palette (linear albedo), used when the script gives no colour.
// Order follows the material id, so the block-out reads clearly.
const PALETTE = [
  [0.55, 0.52, 0.48], [0.62, 0.30, 0.16], [0.30, 0.18, 0.10], [0.70, 0.62, 0.40],
  [0.20, 0.32, 0.45], [0.45, 0.50, 0.30], [0.60, 0.20, 0.20], [0.35, 0.35, 0.38],
];

// Procedural finishes, keyed by material name prefix. Walls are axis-aligned,
// so p.x+p.z runs along any wall and p.y up it.
const PATTERNS = { laterite: 'patLaterite', terrazzo: 'patTerrazzo' };
const albedoExpr = (m) => {
  const k = Object.keys(PATTERNS).find((name) => m.name.toLowerCase().startsWith(name));
  return k ? `${PATTERNS[k]}(p,${v3(m.color)})` : v3(m.color);
};

const HELPERS = `float hash2(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float vnoise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash2(i),hash2(i+vec2(1,0)),f.x),mix(hash2(i+vec2(0,1)),hash2(i+vec2(1,1)),f.x),f.y);}
// Laterite: 40 x 20 cm blocks in running bond, 1.8 cm grey mortar, pitted red-brown stone.
vec3 patLaterite(vec3 p,vec3 c){
  vec2 u=vec2(p.x+p.z,p.y)/vec2(.40,.20);float row=floor(u.y);u.x+=.5*mod(row,2.);
  vec2 f=fract(u),id=floor(u);
  float m=min(min(f.x,1.-f.x)*.40,min(f.y,1.-f.y)*.20);
  float blk=.8+.35*hash2(id);
  float pit=vnoise(u*vec2(28.,14.))*.6+vnoise(u*vec2(70.,35.))*.4;
  vec3 stone=c*blk*mix(.55,1.25,pit);
  return mix(vec3(.42,.4,.37),stone,smoothstep(.007,.011,m));
}
// Terrazzo: base colour with dense small chips, dark and light.
vec3 patTerrazzo(vec3 p,vec3 c){
  vec2 u=p.xz/.012,i=floor(u),f=fract(u);float h=hash2(i);
  float chip=step(.5,h)*step(length(f-.5),.22+.2*hash2(i+7.));
  vec3 cc=h>.85?vec3(.08):h>.7?vec3(.85,.82,.78):c*.6;
  return mix(c*(.92+.16*vnoise(p.xz*3.)),cc,chip);
}
float sdBox(vec3 p,vec3 b){vec3 q=abs(p)-b;return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.);}
// Box with its four vertical edges chamfered at 45 degrees (Forma bevel(vertical,w), segs=1).
float sdBoxCh(vec3 p,vec3 b,float w){return max(sdBox(p,b),(abs(p.x)+abs(p.z)-(b.x+b.z-w))*.70710678);}
// Cylinder along y: radius r, half-height h.
float sdCyl(vec3 p,float r,float h){vec2 d=abs(vec2(length(p.xz),p.y))-vec2(r,h);return min(max(d.x,d.y),0.)+length(max(d,0.));}
// Capped cone along y: half-height h, radius r1 at the bottom, r2 at the top.
float sdCone(vec3 p,float h,float r1,float r2){vec2 q=vec2(length(p.xz),p.y);vec2 k1=vec2(r2,h),k2=vec2(r2-r1,2.*h);
  vec2 ca=vec2(q.x-min(q.x,q.y<0.?r1:r2),abs(q.y)-h);vec2 cb=q-k1+k2*clamp(dot(k1-q,k2)/dot(k2,k2),0.,1.);
  float s=(cb.x<0.&&ca.y<0.)?-1.:1.;return s*sqrt(min(dot(ca,ca),dot(cb,cb)));}
// Torus in the xz plane.
float sdTorus(vec3 p,float R,float r){return length(vec2(length(p.xz)-R,p.y))-r;}
vec2 opU(vec2 a,vec2 b){return a.x<b.x?a:b;}
// Subtract b from a; the cut face keeps a's material.
vec2 opS(vec2 a,vec2 b){return -b.x>a.x?vec2(-b.x,a.y):a;}
vec2 opI(vec2 a,vec2 b){return a.x>b.x?a:b;}`;

function primSDF(n) {
  const q = `p-${v3(toShader(n.c))}`;
  switch (n.k) {
    case 'box': {
      const h = [n.s[0] / 2, n.s[2] / 2, n.s[1] / 2]; // Forma (sx,sy,sz) -> shader half (x,y,z)
      return n.chamfer > 0
        ? `sdBoxCh(${q},${v3(h)},${f(n.chamfer)})`
        : `sdBox(${q},${v3(h)})`;
    }
    case 'sphere': return `length(${q})-${f(n.r)}`;
    case 'cyl': {
      // Forma axis -> shader axis: x->x, y->z, z->y. sdCyl runs along shader y.
      const sw = { x: '.yxz', y: '.xzy', z: '' }[n.axis];
      return `sdCyl((${q})${sw},${f(n.r)},${f(n.h / 2)})`;
    }
    case 'cone': return `sdCone(${q},${f(n.h / 2)},${f(n.r0)},${f(n.r1)})`;
    case 'torus': return `sdTorus(${q},${f(n.R)},${f(n.r)})`;
  }
  throw new Error(`glsl: no SDF for ${n.k}`);
}

export function emitScene({ parts, exported, materials }, { part } = {}) {
  const name = part ?? exported;
  const root = parts.get(name);
  if (!root || typeof root.k !== 'string') throw new Error(`no solid named '${name}'`);

  // Material ids in order of first appearance in the tree.
  const ids = new Map();
  (function walk(n) {
    if (n.c) { if (!ids.has(n.part)) ids.set(n.part, ids.size + 1); return; }
    walk(n.a); walk(n.b);
  })(root);

  const lines = [];
  let tmp = 0;
  function emit(n) {
    if (n.c) {
      const v = `d${tmp++}`;
      lines.push(`  vec2 ${v}=vec2(${primSDF(n)},${f(ids.get(n.part))});`);
      return v;
    }
    const a = emit(n.a), b = emit(n.b);
    const fn = { union: 'opU', cut: 'opS', intersect: 'opI' }[n.k];
    lines.push(`  ${a}=${fn}(${a},${b});`);
    return a;
  }
  const out = emit(root);

  const mats = [...ids.entries()].map(([pname, id]) => {
    const m = materials.get(pname) ?? {};
    return { name: pname, id, color: m.color ?? PALETTE[(id - 1) % PALETTE.length], roughness: m.roughness ?? 0.6 };
  });

  const bb = bbox(root);
  const sb = [toShader(bb.min), toShader(bb.max)];
  const smin = [0, 1, 2].map((i) => Math.min(sb[0][i], sb[1][i]));
  const smax = [0, 1, 2].map((i) => Math.max(sb[0][i], sb[1][i]));

  const chain = (field, fallback) => mats
    .map((m) => `  if(id<${f(m.id + 0.5)})return ${field(m)};`)
    .concat(`  return ${fallback};`).join('\n');

  const glsl = `// ---- generated by photo2shader/translator from Forma part '${name}' ----
// Shader space is Y-up metres; Forma (x,y,z) -> shader (x,z,-y).
// Scene bounds (shader space): ${v3(smin)} .. ${v3(smax)}
// Material ids:
${mats.map((m) => `//   ${m.id} = ${m.name}`).join('\n')}
${HELPERS}
vec2 map(vec3 p){
${lines.join('\n')}
  return ${out};
}
vec3 matAlbedo(float id,vec3 p){
${chain((m) => albedoExpr(m), 'vec3(.5)')}
}
float matRough(float id){
${chain((m) => f(m.roughness), '.6')}
}
// ---- end generated ----`;

  return { glsl, materials: mats, bounds: { min: smin, max: smax }, part: name };
}
