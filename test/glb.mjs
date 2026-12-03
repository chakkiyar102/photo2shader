// Minimal GLB reader for Forma's output: one mesh, float positions,
// uint32 indices, identity node transform. Positions are glTF Y-up, which is
// the shader's space.
import { readFileSync } from 'node:fs';

export function readGlb(path) {
  const b = readFileSync(path);
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error(`${path}: not a GLB`);
  const jsonLen = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + jsonLen).toString('utf8'));
  const binStart = 20 + jsonLen + 8;
  const bin = b.subarray(binStart);

  if (json.nodes.some((n) => n.matrix || n.translation || n.rotation || n.scale)) {
    throw new Error(`${path}: node transforms are not handled`);
  }
  const read = (accIdx, Ctor, comps) => {
    const acc = json.accessors[accIdx];
    const view = json.bufferViews[acc.bufferView];
    const off = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const stride = view.byteStride ?? Ctor.BYTES_PER_ELEMENT * comps;
    if (stride !== Ctor.BYTES_PER_ELEMENT * comps) throw new Error('interleaved buffers are not handled');
    const ab = bin.buffer.slice(bin.byteOffset + off, bin.byteOffset + off + acc.count * stride);
    return new Ctor(ab);
  };

  const positions = [];
  const triangles = [];
  for (const mesh of json.meshes) {
    for (const prim of mesh.primitives) {
      if ((prim.mode ?? 4) !== 4) throw new Error('only triangle lists are handled');
      const pos = read(prim.attributes.POSITION, Float32Array, 3);
      const acc = json.accessors[prim.indices];
      const idx = acc.componentType === 5125 ? read(prim.indices, Uint32Array, 1)
        : acc.componentType === 5123 ? read(prim.indices, Uint16Array, 1)
          : (() => { throw new Error('unsupported index type'); })();
      const base = positions.length;
      for (let i = 0; i < pos.length; i += 3) positions.push([pos[i], pos[i + 1], pos[i + 2]]);
      for (let i = 0; i < idx.length; i += 3) triangles.push([base + idx[i], base + idx[i + 1], base + idx[i + 2]]);
    }
  }
  return { positions, triangles };
}

const sub = (a, b) => a.map((x, i) => x - b[i]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// Ray-parity point-in-mesh test. Forma's strict mode guarantees a watertight
// mesh, so the crossing count along any ray is a reliable inside/outside
// answer. The ray direction is skewed to avoid running along edges.
const DIR = (() => { const d = [0.5773, 0.6123, 0.5401]; const l = Math.hypot(...d); return d.map((x) => x / l); })();
export function insideMesh({ positions, triangles }, p) {
  let n = 0;
  for (const [a, b, c] of triangles) {
    const A = positions[a];
    const e1 = sub(positions[b], A), e2 = sub(positions[c], A);
    const h = cross(DIR, e2);
    const det = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
    if (Math.abs(det) < 1e-12) continue;
    const s = sub(p, A);
    const u = (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]) / det;
    if (u < 0 || u > 1) continue;
    const q = cross(s, e1);
    const v = (DIR[0] * q[0] + DIR[1] * q[1] + DIR[2] * q[2]) / det;
    if (v < 0 || u + v > 1) continue;
    const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det;
    if (t > 1e-9) n++;
  }
  return n % 2 === 1;
}

// Probe points: every vertex (expect d ~ 0), and each triangle's centroid
// pushed out and in along its normal by `off`. The expected side of the
// offset points comes from the mesh itself, not from the normal, because near
// a concave crease "out along the normal" can land inside a neighbouring part.
export function probePoints(mesh, off = 0.01) {
  const { positions, triangles } = mesh;
  const pts = [];
  for (const p of positions) pts.push({ p, kind: 'surface' });
  for (const [a, b, c] of triangles) {
    const A = positions[a], B = positions[b], C = positions[c];
    const n = cross(sub(B, A), sub(C, A));
    const len = Math.hypot(...n);
    if (len < 1e-9) continue; // degenerate sliver
    const nn = n.map((x) => x / len);
    const g = [0, 1, 2].map((i) => (A[i] + B[i] + C[i]) / 3);
    for (const sgn of [1, -1]) {
      const p = g.map((x, i) => x + sgn * nn[i] * off);
      pts.push({ p, kind: insideMesh(mesh, p) ? 'inside' : 'outside' });
    }
  }
  return pts;
}
