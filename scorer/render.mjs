// Headless renderer for the scorer: draws a scene fragment from a camera into
// RGBA8 pixels (shaded image and material-id map), and decodes/resizes the
// reference photo to the same size. Chromium runs WebGL on SwiftShader, so
// results don't depend on a GPU.
import { chromium } from 'playwright';
import { fragmentSource, lightUniforms } from '../translator/html.mjs';

export function launch() {
  return chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
}

// camera: { ro:[x,y,z], ta:[x,y,z], up?:[x,y,z], fovY?:deg, focal?:1/tan(fovY/2), hour? }
// in shader space (Y-up metres).
export function focalOf(camera) {
  if (camera.focal) return camera.focal;
  if (camera.fovY) return 1 / Math.tan((camera.fovY * Math.PI) / 360);
  throw new Error('camera needs fovY (degrees) or focal');
}

const b64ToBytes = (s) => new Uint8ClampedArray(Buffer.from(s, 'base64'));

// Returns the photo's natural size and the photo resized to `width` (keeping
// its aspect ratio). photo: Buffer of a PNG or JPEG.
export async function loadPhoto(page, photo, mime, width) {
  const url = `data:${mime};base64,${photo.toString('base64')}`;
  const r = await page.evaluate(async ({ url, width }) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = width ?? img.naturalWidth, h = Math.round((w * img.naturalHeight) / img.naturalWidth);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const g = cv.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    let s = '';
    for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
    return { w, h, nw: img.naturalWidth, nh: img.naturalHeight, b64: btoa(s) };
  }, { url, width });
  return { w: r.w, h: r.h, natural: [r.nw, r.nh], data: b64ToBytes(r.b64) };
}

// Renders shaded (mode 0) and id (mode 1) passes at w x h. Returns
// { image, ids } with ids a Uint8Array of material ids per pixel (0 = miss).
export async function renderScene(page, glsl, camera, w, h) {
  const r = await page.evaluate(({ fs, w, h, ro, ta, up, focal, hour, sun, light }) => {
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const gl = cv.getContext('webgl', { antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error('no WebGL');
    const sh = (t, s) => {
      const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o);
      if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o));
      return o;
    };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(pr, 0, 'a');
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.viewport(0, 0, w, h);
    const U = (n) => gl.getUniformLocation(pr, n);
    gl.uniform2f(U('uR'), w, h);
    gl.uniform3fv(U('uRo'), ro);
    gl.uniform3fv(U('uTa'), ta);
    gl.uniform3fv(U('uUp'), up);
    gl.uniform1f(U('uFocal'), focal);
    gl.uniform1f(U('uHour'), hour);
    gl.uniform4fv(U('uSun'), sun);
    gl.uniform4fv(U('uLight'), light);
    const pass = (mode) => {
      gl.uniform1f(U('uMode'), mode);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // GL rows are bottom-up; flip to top-down.
      const out = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) out.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      let s = '';
      for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
      return btoa(s);
    };
    return { shaded: pass(0), ids: pass(1) };
  }, { fs: fragmentSource(glsl), w, h, ro: camera.ro, ta: camera.ta, up: camera.up ?? [0, 1, 0], focal: focalOf(camera), hour: camera.hour ?? 10, ...lightUniforms(camera.light) });
  const idRgba = b64ToBytes(r.ids);
  const ids = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) ids[p] = idRgba[p * 4];
  return { image: { w, h, data: b64ToBytes(r.shaded) }, ids };
}
