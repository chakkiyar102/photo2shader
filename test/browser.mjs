// Headless WebGL1 helpers (Playwright + Chromium on SwiftShader, so results
// don't depend on a GPU).
import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';

export async function launch() {
  return chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
}

// Evaluates the generated map() at each point (shader space) on the GPU and
// returns [{d, id}]. Points go in through a float texture; each result is
// packed into one RGBA8 pixel: distance in RGB (24-bit fixed point over
// [-1, 1) m), material id in A.
export async function evalMap(browser, glsl, points) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(({ glsl, pts }) => {
      const W = 256, H = Math.ceil(pts.length / W);
      const cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      const gl = cv.getContext('webgl', { antialias: false, preserveDrawingBuffer: true });
      if (!gl) throw new Error('no WebGL');
      if (!gl.getExtension('OES_texture_float')) throw new Error('no OES_texture_float');
      const fs = `precision highp float;
uniform sampler2D uP;uniform vec2 uS;
${glsl}
void main(){
  vec3 p=texture2D(uP,gl_FragCoord.xy/uS).xyz;
  vec2 h=map(p);
  float v=clamp((h.x+1.)*.5,0.,.99999994)*16777216.;
  vec3 e=floor(vec3(v/65536.,mod(v/256.,256.),mod(v,256.)));
  gl_FragColor=vec4(e/255.,h.y/255.);
}`;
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
      const data = new Float32Array(W * H * 4);
      pts.forEach((p, i) => data.set(p, i * 4));
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.FLOAT, data);
      gl.uniform1i(gl.getUniformLocation(pr, 'uP'), 0);
      gl.uniform2f(gl.getUniformLocation(pr, 'uS'), W, H);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.viewport(0, 0, W, H);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return pts.map((_, i) => {
        const v = px[i * 4] * 65536 + px[i * 4 + 1] * 256 + px[i * 4 + 2];
        return { d: (v / 16777216) * 2 - 1, id: px[i * 4 + 3] };
      });
    }, { glsl, pts: points });
  } finally {
    await page.close();
  }
}

// Opens a generated preview page and saves a screenshot. Throws on GLSL errors.
export async function screenshot(browser, htmlPath, outPng, query = '', size = { width: 960, height: 600 }) {
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 1 });
  try {
    await page.goto(pathToFileURL(htmlPath).href + query);
    await page.waitForFunction(() => window.__glError || window.__frame > 0, null, { timeout: 60000 });
    const err = await page.evaluate(() => window.__glError);
    if (err) throw new Error(`shader error in ${htmlPath}:\n${err}`);
    await page.screenshot({ path: outPng });
  } finally {
    await page.close();
  }
}
