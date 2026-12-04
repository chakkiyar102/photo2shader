// Forma-Pipe front end: tokenizer, parser and evaluator.
//
// Evaluates a Forma-Pipe script into a CSG tree (the IR) in Forma space
// (Z-up, metres). Only the subset the GLSL back end can express is accepted;
// anything else is a hard error naming the construct, never a silent skip.
//
// IR nodes (all coordinates in Forma space):
//   { k:'box',    c:[x,y,z], s:[sx,sy,sz], chamfer:0, part }
//   { k:'sphere', c, r, part }
//   { k:'cyl',    c, r, h, axis:'x'|'y'|'z', part }
//   { k:'cone',   c, r0, r1, h, part }          (axis z, r0 at the bottom)
//   { k:'torus',  c, R, r, part }               (axis z)
//   { k:'union' | 'cut' | 'intersect', a, b }
// `part` is the material slot: the name of the statement a primitive was first
// built in, or the name given by mat().

export class FormaError extends Error {
  constructor(msg, line) {
    super(line ? `line ${line}: ${msg}` : msg);
    this.line = line;
  }
}

// ---------------------------------------------------------------- tokenizer

function tokenize(src) {
  const toks = [];
  let line = 1;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') { toks.push({ t: 'nl', line }); line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
    if (ch === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { toks.push({ t: 'num', v: parseFloat(num[0]), line }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { toks.push({ t: 'id', v: id[0], line }); i += id[0].length; continue; }
    const str = /^"([^"\n]*)"/.exec(src.slice(i));
    if (str) { toks.push({ t: 'str', v: str[1], line }); i += str[0].length; continue; }
    if ('=|(),[]+-*/'.includes(ch)) { toks.push({ t: ch, line }); i++; continue; }
    throw new FormaError(`unexpected character '${ch}'`, line);
  }
  toks.push({ t: 'eof', line });
  return toks;
}

// ------------------------------------------------------------------- parser
// AST: {n:'num',v} {n:'id',v} {n:'str',v} {n:'tuple',items} {n:'list',items}
//      {n:'neg',e} {n:'bin',op,a,b} {n:'call',name,args:[{key?,val}]}
//      {n:'pipe',head,ops:[call]}

export function parse(src) {
  const toks = tokenize(src);
  let p = 0;
  let depth = 0; // newlines are insignificant inside brackets
  const peek = () => {
    if (depth > 0) while (toks[p].t === 'nl') p++;
    return toks[p];
  };
  const next = () => { const t = peek(); p++; return t; };
  const expect = (t) => {
    const tok = next();
    if (tok.t !== t) throw new FormaError(`expected '${t}' but found '${tok.v ?? tok.t}'`, tok.line);
    return tok;
  };

  function primary() {
    const tok = next();
    if (tok.t === 'num') return { n: 'num', v: tok.v };
    if (tok.t === 'str') return { n: 'str', v: tok.v };
    if (tok.t === '-') return { n: 'neg', e: primary() };
    if (tok.t === 'id') {
      if (peek().t === '(') return call(tok);
      return { n: 'id', v: tok.v, line: tok.line };
    }
    if (tok.t === '(' || tok.t === '[') {
      const close = tok.t === '(' ? ')' : ']';
      depth++;
      const items = [];
      let comma = false;
      while (peek().t !== close) {
        items.push(pipeline());
        if (peek().t === ',') { next(); comma = true; } else break;
      }
      expect(close);
      depth--;
      if (close === ']') return { n: 'list', items };
      if (items.length === 1 && !comma) return items[0];
      return { n: 'tuple', items };
    }
    throw new FormaError(`unexpected '${tok.v ?? tok.t}'`, tok.line);
  }

  function call(nameTok) {
    expect('(');
    depth++;
    const args = [];
    while (peek().t !== ')') {
      if (peek().t === 'id' && toks[p + 1]?.t === '=') {
        const key = next().v; next();
        args.push({ key, val: pipeline() });
      } else {
        args.push({ val: pipeline() });
      }
      if (peek().t === ',') next(); else break;
    }
    expect(')');
    depth--;
    return { n: 'call', name: nameTok.v, args, line: nameTok.line };
  }

  function factor() {
    let a = primary();
    while (peek().t === '*' || peek().t === '/') {
      const op = next().t;
      a = { n: 'bin', op, a, b: primary() };
    }
    return a;
  }

  function expr() {
    let a = factor();
    while (peek().t === '+' || peek().t === '-') {
      const op = next().t;
      a = { n: 'bin', op, a, b: factor() };
    }
    return a;
  }

  function pipeline() {
    const head = expr();
    const ops = [];
    for (;;) {
      // A pipe may continue on the next line: `x = a\n  | b`.
      let q = p;
      while (toks[q].t === 'nl') q++;
      if (toks[q].t !== '|') break;
      p = q + 1;
      const tok = next();
      if (tok.t !== 'id' || peek().t !== '(') {
        throw new FormaError(`expected an operation after '|'`, tok.line);
      }
      ops.push(call(tok));
    }
    return ops.length ? { n: 'pipe', head, ops } : head;
  }

  const stmts = [];
  for (;;) {
    while (peek().t === 'nl') next();
    if (peek().t === 'eof') break;
    const name = expect('id');
    expect('=');
    stmts.push({ name: name.v, line: name.line, body: pipeline() });
    const end = next();
    if (end.t !== 'nl' && end.t !== 'eof') {
      throw new FormaError(`unexpected '${end.v ?? end.t}' after statement`, end.line);
    }
    if (end.t === 'eof') break;
  }
  return stmts;
}

// ---------------------------------------------------------------- evaluator

const PRIMS = new Set(['box', 'sphere', 'cyl', 'cone', 'torus']);
const OPS = new Set(['add', 'cut', 'intersect', 'move', 'bevel', 'mat', 'color']);
const KNOWN_UNSUPPORTED = new Set([
  'revolve', 'arc_tube', 'tube', 'extrude2d', 'pipe', 'loft', 'thread',
  'mirror', 'array', 'radial', 'shell', 'subsurf', 'extrude', 'inset',
  'rot', 'scale', 'align', 'on', 'align_z0', 'clearance', 'section',
]);

const isSolid = (v) => v && typeof v === 'object' && typeof v.k === 'string';
const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number');

export function translate(node, d) {
  if (node.c) return { ...node, c: node.c.map((x, i) => x + d[i]) };
  return { ...node, a: translate(node.a, d), b: translate(node.b, d) };
}

function retag(node, fn) {
  if (node.c) return fn(node);
  return { ...node, a: retag(node.a, fn), b: retag(node.b, fn) };
}

export function evaluate(stmts) {
  const env = new Map();
  const materials = new Map(); // part name -> { color?, roughness?, metallic? }
  let current = null; // statement being evaluated: names fresh primitives
  let line = 0;
  const fail = (msg) => { throw new FormaError(msg, line); };

  function argsOf(call, spec) {
    // spec: ordered positional names; returns {name: value}
    const out = {};
    let pos = 0;
    for (const a of call.args) {
      const key = a.key ?? spec[pos++];
      if (key === undefined) fail(`${call.name}(): too many positional arguments`);
      out[key] = ev(a.val);
    }
    return out;
  }

  function num(v, what) {
    if (typeof v !== 'number') fail(`${what} must be a number`);
    return v;
  }

  function placed(solid, a) {
    let c = [0, 0, 0];
    if (a.at !== undefined) {
      if (!isVec3(a.at)) {
        if (Array.isArray(a.at)) fail(`at=[...] lists of positions are not supported by the translator yet`);
        fail(`at= must be (x,y,z)`);
      }
      c = a.at.slice();
    }
    solid = translate(solid, c);
    if (a.z0 !== undefined) {
      const bb = bbox(solid);
      solid = translate(solid, [0, 0, num(a.z0, 'z0') - bb.min[2]]);
    }
    return solid;
  }

  function prim(call) {
    const part = current;
    switch (call.name) {
      case 'box': {
        const a = argsOf(call, ['sx', 'sy', 'sz']);
        const s = ['sx', 'sy', 'sz'].map((k) => num(a[k], `box ${k}`));
        return placed({ k: 'box', c: [0, 0, 0], s, chamfer: 0, part }, a);
      }
      case 'sphere': {
        const a = argsOf(call, ['r']);
        return placed({ k: 'sphere', c: [0, 0, 0], r: num(a.r, 'sphere r'), part }, a);
      }
      case 'cyl': {
        const a = argsOf(call, ['r', 'h']);
        const axis = a.axis ?? 'z';
        if (!['x', 'y', 'z'].includes(axis)) fail(`cyl axis must be x, y or z`);
        if (a.segs !== undefined && a.segs < 16) {
          fail(`cyl segs=${a.segs} is a prism, which the translator does not model yet`);
        }
        return placed({ k: 'cyl', c: [0, 0, 0], r: num(a.r, 'cyl r'), h: num(a.h, 'cyl h'), axis, part }, a);
      }
      case 'cone': {
        const a = argsOf(call, ['r0', 'r1', 'h']);
        return placed({ k: 'cone', c: [0, 0, 0], r0: num(a.r0, 'cone r0'), r1: num(a.r1, 'cone r1'), h: num(a.h, 'cone h'), part }, a);
      }
      case 'torus': {
        const a = argsOf(call, ['R', 'r']);
        return placed({ k: 'torus', c: [0, 0, 0], R: num(a.R, 'torus R'), r: num(a.r, 'torus r'), part }, a);
      }
    }
    fail(`unknown primitive ${call.name}`);
  }

  function op(target, call) {
    if (!isSolid(target)) fail(`${call.name}() needs a solid to act on`);
    switch (call.name) {
      case 'add': case 'cut': case 'intersect': {
        const a = argsOf(call, ['b']);
        if (!isSolid(a.b)) fail(`${call.name}() argument must be a solid`);
        let b = a.b;
        if (a.at !== undefined) {
          if (call.name === 'intersect') fail(`intersect() takes no at=`);
          if (!isVec3(a.at)) fail(`${call.name}(at=) must be (x,y,z); position lists are not supported yet`);
          b = translate(b, a.at);
        }
        const k = call.name === 'add' ? 'union' : call.name;
        return { k, a: target, b };
      }
      case 'move': {
        const a = argsOf(call, ['x', 'y', 'z']);
        return translate(target, ['x', 'y', 'z'].map((k) => num(a[k] ?? 0, `move ${k}`)));
      }
      case 'bevel': {
        const a = argsOf(call, ['edges', 'w', 'segs']);
        if (a.edges !== 'vertical') fail(`bevel(${a.edges}) is not supported yet; only bevel(vertical, w)`);
        if ((a.segs ?? 1) !== 1) fail(`bevel segs>1 is not supported yet`);
        if (target.k !== 'box') fail(`bevel(vertical) is only supported on a bare box`);
        return { ...target, chamfer: num(a.w, 'bevel w') };
      }
      case 'mat': case 'color': {
        const a = call.name === 'mat'
          ? argsOf(call, ['name'])
          : argsOf(call, ['r', 'g', 'b']);
        const name = call.name === 'mat' ? String(a.name) : current;
        const color = call.name === 'mat' ? a.color : [a.r, a.g, a.b];
        const m = materials.get(name) ?? {};
        if (color !== undefined) {
          if (!isVec3(color)) fail(`color must be (r,g,b)`);
          m.color = color;
        }
        if (a.roughness !== undefined) m.roughness = num(a.roughness, 'roughness');
        if (a.metallic !== undefined) m.metallic = num(a.metallic, 'metallic');
        materials.set(name, m);
        return retag(target, (n) => ({ ...n, part: name }));
      }
    }
    fail(`unknown operation ${call.name}`);
  }

  function ev(node) {
    if (node.line) line = node.line;
    switch (node.n) {
      case 'num': return node.v;
      case 'str': return node.v;
      case 'neg': {
        const v = ev(node.e);
        return typeof v === 'number' ? -v : fail(`cannot negate a non-number`);
      }
      case 'bin': {
        const a = ev(node.a), b = ev(node.b);
        if (typeof a !== 'number' || typeof b !== 'number') fail(`'${node.op}' needs numbers`);
        return { '+': a + b, '-': a - b, '*': a * b, '/': a / b }[node.op];
      }
      case 'tuple': case 'list': return node.items.map(ev);
      case 'id': {
        if (env.has(node.v)) return env.get(node.v);
        if (node.v === 'pi') return Math.PI;
        return node.v; // bare symbol, e.g. `vertical` or `z`
      }
      case 'call': {
        const name = node.name;
        if (name === 'sqrt' || name === 'sin' || name === 'cos') {
          if (node.args.length !== 1) fail(`${name}() takes one argument`);
          return Math[name](num(ev(node.args[0].val), `${name}() argument`));
        }
        if (PRIMS.has(name)) return prim(node);
        if (OPS.has(name)) {
          // Functional form: op(m, ...) == m | op(...)
          if (!node.args.length || node.args[0].key) fail(`${name}() needs a solid as its first argument`);
          const target = ev(node.args[0].val);
          return op(target, { ...node, args: node.args.slice(1) });
        }
        if (KNOWN_UNSUPPORTED.has(name)) fail(`${name}() is valid Forma but not supported by the translator yet`);
        fail(`unknown function ${name}()`);
      }
      case 'pipe': {
        let v = ev(node.head);
        for (const c of node.ops) {
          line = c.line;
          if (KNOWN_UNSUPPORTED.has(c.name)) fail(`${c.name}() is valid Forma but not supported by the translator yet`);
          v = op(v, c);
        }
        return v;
      }
    }
    fail(`internal: unknown AST node ${node.n}`);
  }

  let last = null;
  // Names starting with '_' are locals (Forma >= 0.4: "_tmp local"): usable
  // in later statements but neither parts nor exported.
  const isLocal = (name) => name.startsWith('_');
  for (const s of stmts) {
    current = s.name;
    line = s.line;
    const v = ev(s.body);
    env.set(s.name, v);
    if (isSolid(v) && !isLocal(s.name)) last = s.name;
  }
  if (!last) throw new FormaError('script defines no solid');
  const parts = new Map([...env].filter(([name]) => !isLocal(name)));
  return { parts, exported: last, materials };
}

// ---------------------------------------------------------- bounding boxes
// Axis-aligned bounds in Forma space. Exact for primitives and unions; for
// cuts it trims the side of `a` that a box cutter removes when the cutter
// spans `a` completely on the other two axes (the common slab cut), and is
// otherwise conservative.

export function bbox(n) {
  const box = (c, h) => ({ min: c.map((x, i) => x - h[i]), max: c.map((x, i) => x + h[i]) });
  switch (n.k) {
    case 'box': return box(n.c, n.s.map((x) => x / 2));
    case 'sphere': return box(n.c, [n.r, n.r, n.r]);
    case 'cyl': {
      const h = [n.r, n.r, n.r];
      h['xyz'.indexOf(n.axis)] = n.h / 2;
      return box(n.c, h);
    }
    case 'cone': { const r = Math.max(n.r0, n.r1); return box(n.c, [r, r, n.h / 2]); }
    case 'torus': return box(n.c, [n.R + n.r, n.R + n.r, n.r]);
    case 'union': {
      const a = bbox(n.a), b = bbox(n.b);
      return { min: a.min.map((x, i) => Math.min(x, b.min[i])), max: a.max.map((x, i) => Math.max(x, b.max[i])) };
    }
    case 'intersect': {
      const a = bbox(n.a), b = bbox(n.b);
      return { min: a.min.map((x, i) => Math.max(x, b.min[i])), max: a.max.map((x, i) => Math.min(x, b.max[i])) };
    }
    case 'cut': {
      const a = bbox(n.a);
      if (n.b.k !== 'box' || n.b.chamfer) return a;
      const b = bbox(n.b);
      const out = { min: a.min.slice(), max: a.max.slice() };
      for (let ax = 0; ax < 3; ax++) {
        const others = [0, 1, 2].filter((i) => i !== ax);
        if (!others.every((i) => b.min[i] <= a.min[i] && b.max[i] >= a.max[i])) continue;
        if (b.min[ax] <= a.min[ax] && b.max[ax] < a.max[ax]) out.min[ax] = Math.max(out.min[ax], b.max[ax]);
        if (b.max[ax] >= a.max[ax] && b.min[ax] > a.min[ax]) out.max[ax] = Math.min(out.max[ax], b.min[ax]);
      }
      return out;
    }
  }
  throw new Error(`bbox: unknown node ${n.k}`);
}

export function compile(src) {
  return evaluate(parse(src));
}
