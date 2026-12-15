// Wraps a generated scene fragment (map + materials) in a standalone WebGL1
// preview page, structured like reference/house-v1.html: sphere tracing, soft
// shadows, AO, an analytic sky for rays that miss, ACES tone mapping, and a
// time-of-day uniform driving the sun.
//
// URL parameters (handy for headless renders): ?view=iso|front|top|side,
// ?hour=6..19, ?yaw=<rad>, ?pitch=<rad>, ?dist=<m>, ?focal=<1/tan(fovY/2)>, ?mode=0|1.
// window.__frame counts drawn frames; window.__glError holds compile errors.

// The shading fragment shared by the preview page and the scorer, so both
// render the scene identically. Uniforms: uR (px), uHour, uRo/uTa (camera
// position/target), uUp (camera up, for roll; (0,1,0) when level), uFocal (focal length in units of half the image height,
// i.e. 1/tan(fovY/2)), uMode (0 shaded, 1 material ids).
const NOISE = `float hash2(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float vnoise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash2(i),hash2(i+vec2(1,0)),f.x),mix(hash2(i+vec2(0,1)),hash2(i+vec2(1,1)),f.x),f.y);}
`;

// GLSL from before matAlbedo took p (matAlbedo(float id)) still renders.
export function fragmentSource(glsl) {
  return `precision highp float;
uniform vec2 uR;uniform float uHour,uFocal,uMode;uniform vec3 uRo,uTa,uUp;
uniform vec4 uSun,uLight;
#define PI 3.14159265
vec3 sunD,sunC,skyC;float sunI;
${glsl}
${/float vnoise\(/.test(glsl) ? '' : NOISE}
vec3 nor(vec3 p){vec2 e=vec2(.0005,0.);return normalize(vec3(map(p+e.xyy).x-map(p-e.xyy).x,map(p+e.yxy).x-map(p-e.yxy).x,map(p+e.yyx).x-map(p-e.yyx).x));}
float shadow(vec3 ro,vec3 rd){float r=1.,t=.02;for(int i=0;i<48;i++){float h=map(ro+rd*t).x;r=min(r,10.*h/t);t+=clamp(h,.02,.4);if(r<.001||t>20.)break;}return clamp(r,0.,1.);}
float ao(vec3 p,vec3 n){float o=0.,s=1.;for(int i=1;i<=5;i++){float h=.03*float(i);o+=(h-map(p+n*h).x)*s;s*=.7;}return clamp(1.-2.5*o,0.,1.);}
vec3 sky(vec3 rd){
  vec3 c=mix(skyC*1.1,skyC*.45,clamp(rd.y,0.,1.));
  c=mix(c,vec3(.12,.11,.1),smoothstep(0.,-.06,rd.y));
  if(uLight.w>0.){
    // Garden backdrop: a band of sunlit foliage below a ragged canopy line.
    float az=atan(rd.z,rd.x);vec2 q=vec2(az*9.,rd.y*9.);
    float line=.42+.18*vnoise(vec2(az*4.,1.))+.08*vnoise(vec2(az*17.,3.));
    float leaf=vnoise(q*3.)*.6+vnoise(q*9.)*.4;
    vec3 g=mix(vec3(.05,.12,.03),vec3(.35,.55,.15),leaf)*(.6+.8*max(dot(normalize(vec3(rd.x,0.,rd.z)),normalize(vec3(sunD.x,0.,sunD.z))),0.));
    c=mix(c,g*uLight.w*2.,smoothstep(line,line-.04,rd.y));
  }
  return c+sunC*sunI*pow(max(dot(rd,sunD),0.),400.)*4.;
}
vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}
void main(){
  vec2 uv=(2.*gl_FragCoord.xy-uR)/uR.y;
  float k=(uHour-6.)/12.5;
  float el=sin(clamp(k,-.1,1.1)*PI)*1.05-.03;
  sunD=normalize(vec3(-cos(el)*.8,sin(el),cos(el)*mix(-1.,1.,clamp(k,0.,1.))*.75));
  sunI=smoothstep(-.02,.12,el);
  // A fitted sun (uSun.w > 0: direction toward the sun, intensity) overrides the hour.
  if(uSun.w>0.){sunD=normalize(uSun.xyz);sunI=uSun.w;el=asin(clamp(sunD.y,-1.,1.));}
  sunC=mix(vec3(1.,.45,.2),vec3(1.,.93,.82),smoothstep(.05,.6,el))*3.;
  skyC=mix(vec3(.45,.32,.32),vec3(.5,.62,.85),smoothstep(.05,.5,el));
  vec3 ro=uRo,fw=normalize(uTa-ro),rt=normalize(cross(fw,uUp)),up=cross(rt,fw);
  vec3 rd=normalize(fw*uFocal+uv.x*rt+uv.y*up);
  float t=.01,id=-1.;
  for(int i=0;i<128;i++){
    vec2 h=map(ro+rd*t);
    if(h.x<.0005*t){id=h.y;break;}
    t+=h.x;if(t>60.)break;
  }
  // Mode 1: material id map (id/255 in red, 0 = nothing hit), for the scorer.
  if(uMode>.5){gl_FragColor=vec4(max(id,0.)/255.,0.,0.,1.);return;}
  vec3 col;
  if(id<0.)col=sky(rd);
  else{
    vec3 p=ro+rd*t,n=nor(p),a=${/matAlbedo\(float id\)/.test(glsl) ? 'matAlbedo(id)' : 'matAlbedo(id,p)'};
    float o=ao(p,n),dif=max(dot(n,sunD),0.),sh=dif>0.?shadow(p+n*.01,sunD):0.;
    // uLight: x sky-light gain (0 = 1), y bounce light from the room, z exposure (0 = .55), w garden backdrop.
    float ag=uLight.x>0.?uLight.x:1.;
    vec3 amb=(skyC*(.25+.2*n.y)*ag+vec3(.03)+vec3(1.,.93,.85)*uLight.y)*o;
    col=a*(sunC*sunI*dif*sh+amb);
    float g=1.-matRough(id);
    col+=sunC*sunI*sh*pow(max(dot(n,normalize(sunD-rd)),0.),8.+80.*g)*g*.3;
  }
  col=aces(col*(uLight.z>0.?uLight.z:.55));
  gl_FragColor=vec4(pow(col,vec3(1./2.2)),1.);
}`;
}

// camera.light (optional, from a stage 4 fit): { sun: [x,y,z] toward the sun,
// sunI, sky, bounce, exposure, garden }. Absent fields keep the hour model.
export function lightUniforms(l = {}) {
  return {
    sun: l.sun ? [...l.sun, l.sunI ?? 1] : [0, 1, 0, 0],
    light: [l.sky ?? 0, l.bounce ?? 0, l.exposure ?? 0, l.garden ?? 0],
  };
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

// camera: { ro, ta, up?, fovY, hour? } turns on step-in mode (see docs/TRANSLATOR.md);
// photo: { dataUrl, width, height }, only together with camera.
export function emitHtml({ glsl, bounds, part, materials }, { title = 'photo2shader preview', camera, photo } = {}) {
  if (photo && !camera) throw new Error('photo needs a camera');
  const cam = camera && { ro: camera.ro, ta: camera.ta, up: camera.up ?? [0, 1, 0], fovY: camera.fovY, hour: camera.hour ?? 10, ...lightUniforms(camera.light) };
  const c = bounds.min.map((x, i) => (x + bounds.max[i]) / 2);
  const ext = Math.hypot(...bounds.max.map((x, i) => x - bounds.min[i]));
  const legend = materials
    .map((m) => `<li><i style="background:rgb(${m.color.map((x) => Math.round(255 * Math.pow(x, 1 / 2.2))).join(',')})"></i>${esc(m.name)}</li>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
html,body{margin:0;height:100%;background:#111;color:#ddd;font:13px/1.4 system-ui,sans-serif}
#stage{position:fixed;inset:0;background:#000;touch-action:none;overflow:hidden}
canvas,#ph{position:absolute;left:0;top:0;width:100%;height:100%;display:block}
canvas{touch-action:none;cursor:grab}
#ph{pointer-events:none;opacity:0}
.pad{position:fixed;left:12px;bottom:12px;display:grid;grid-template-columns:repeat(3,48px);gap:4px;touch-action:none}
.pad.r{left:auto;right:12px;grid-template-columns:48px}
.pad button{width:48px;height:48px;font:600 15px system-ui;border:0;border-radius:8px;background:#000a;color:#ddd;touch-action:none;user-select:none;-webkit-user-select:none}
.pad button:active{background:#555c}
#ui{position:fixed;left:12px;top:12px;background:#000a;padding:10px 12px;border-radius:8px}
#ui ul{list-style:none;margin:6px 0 0;padding:0}#ui li{display:flex;gap:6px;align-items:center}
#ui i{width:10px;height:10px;border-radius:2px;display:inline-block}
#err{display:none;position:fixed;inset:0;place-items:center;background:#300;color:#fcc;white-space:pre-wrap;padding:20px}
</style>
</head>
<body>
<div id="stage"><canvas id="cv"></canvas>${photo ? `<img id="ph" alt="" src="${photo.dataUrl}">` : ''}</div>
<div id="ui"><b>${esc(part)}</b> &middot; ${cam ? 'drag to look, WASD/QE move, wheel zoom, R reset' + (photo ? ', P photo' : '') : 'drag to orbit, wheel to zoom'}<br>
<label>Hour <input id="hour" type="range" min="6" max="19" step=".1" value="10"></label>
${cam ? `<br><span id="hud"></span><br><button id="reset">Reset</button>${photo ? ' <label>Photo <input id="photo" type="range" min="0" max="1" step=".01" value="0"></label>' : ''}` : ''}
<ul>${legend}</ul></div>
${cam ? `<div class="pad"><span></span><button data-m="f">W</button><span></span><button data-m="l">A</button><button data-m="b">S</button><button data-m="r">D</button></div>
<div class="pad r"><button data-m="u">&uarr;</button><button data-m="d">&darr;</button></div>` : ''}
<pre id="err"></pre>
<script id="fs" type="x-shader/x-fragment">
${fragmentSource(glsl)}
</script>
<script>
(()=>{
const C=${JSON.stringify(c.map((x) => +x.toFixed(4)))},EXT=${ext.toFixed(4)};
const CAM=${JSON.stringify(cam) ?? 'null'},PHOTO=${photo ? JSON.stringify({ w: photo.width, h: photo.height }) : 'null'};
// Step-in limits: leash from the solved position (m), walking speed (m/s), fovY range (deg).
const LEASH=1.5,SPEED=.8,FOV_MIN=20,FOV_MAX=100;
const q=new URLSearchParams(location.search);
const VIEWS={iso:[.785,.62],front:[0,.12],side:[1.5708,.12],top:[0,1.55]};
let [yaw,pitch]=VIEWS[q.get('view')]||VIEWS.iso;
if(q.has('yaw'))yaw=+q.get('yaw');if(q.has('pitch'))pitch=+q.get('pitch');
let dist=q.has('dist')?+q.get('dist'):EXT*1.05,hour=q.has('hour')?+q.get('hour'):CAM?CAM.hour:10;
const hs=document.getElementById('hour');hs.value=hour;
const cv=document.getElementById('cv'),gl=cv.getContext('webgl',{antialias:false,preserveDrawingBuffer:true});
const fail=m=>{window.__glError=m;const e=document.getElementById('err');e.textContent=m;e.style.display='grid';};
if(!gl){fail('WebGL is not available');return;}
const sh=(t,s)=>{const o=gl.createShader(t);gl.shaderSource(o,s);gl.compileShader(o);
  if(!gl.getShaderParameter(o,gl.COMPILE_STATUS))fail(gl.getShaderInfoLog(o));return o;};
const pr=gl.createProgram();
gl.attachShader(pr,sh(gl.VERTEX_SHADER,'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));
gl.attachShader(pr,sh(gl.FRAGMENT_SHADER,document.getElementById('fs').textContent));
gl.bindAttribLocation(pr,0,'a');gl.linkProgram(pr);
if(!gl.getProgramParameter(pr,gl.LINK_STATUS)){fail(gl.getProgramInfoLog(pr)||'link failed');return;}
gl.useProgram(pr);
gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);
const u={};['uR','uHour','uRo','uTa','uUp','uFocal','uMode','uSun','uLight'].forEach(n=>u[n]=gl.getUniformLocation(pr,n));
gl.uniform3f(u.uUp,0,1,0);if(CAM){gl.uniform4fv(u.uSun,CAM.sun);gl.uniform4fv(u.uLight,CAM.light);}gl.uniform1f(u.uFocal,q.has('focal')?+q.get('focal'):1.6);gl.uniform1f(u.uMode,+(q.get('mode')||0));
let dirty=true;window.__frame=0;
const sub=(a,b)=>a.map((x,i)=>x-b[i]),foc=f=>1/Math.tan(f*Math.PI/360);
let ro0,D,yaw0,pitch0,focal,sro,held=new Set(),last=performance.now();
const stage=document.getElementById('stage'),ph=document.getElementById('ph'),hud=document.getElementById('hud');
const sdir=()=>[Math.cos(pitch)*Math.sin(yaw),Math.sin(pitch),Math.cos(pitch)*Math.cos(yaw)];
function layout(){
  if(!PHOTO)return;
  const W=innerWidth,H=innerHeight,s=Math.min(W/PHOTO.w,H/PHOTO.h),w=Math.round(PHOTO.w*s),h=Math.round(PHOTO.h*s);
  for(const e of [cv,ph])Object.assign(e.style,{left:Math.round((W-w)/2)+'px',top:Math.round((H-h)/2)+'px',width:w+'px',height:h+'px'});
}
function reset(){sro=CAM.ro.slice();yaw=yaw0;pitch=pitch0;focal=foc(CAM.fovY);dirty=true;}
if(CAM){
  ro0=CAM.ro;const f=sub(CAM.ta,CAM.ro);D=Math.hypot(...f);
  yaw0=Math.atan2(f[0],f[2]);pitch0=Math.asin(f[1]/D);reset();layout();
  Object.defineProperty(window,'__cam',{get:()=>{const f=sdir();return{ro:sro.slice(),ta:sro.map((x,i)=>x+f[i]*D),up:CAM.up.slice(),focal};}});
}
function draw(){
  const d=Math.min(devicePixelRatio||1,2),w=Math.round(cv.clientWidth*d),h=Math.round(cv.clientHeight*d);
  if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h;}
  const cp=Math.cos(pitch);let ro=[C[0]+dist*cp*Math.sin(yaw),C[1]+dist*Math.sin(pitch),C[2]+dist*cp*Math.cos(yaw)],ta=C;
  if(CAM){const c=window.__cam;ro=c.ro;ta=c.ta;gl.uniform3fv(u.uUp,c.up);gl.uniform1f(u.uFocal,focal);
    const o=sub(ro,ro0);hud.textContent='offset '+Math.hypot(...o).toFixed(2)+' m \u00b7 fovY '+(2*Math.atan(1/focal)*180/Math.PI).toFixed(1)+'\u00b0 \u00b7 '+(12*focal).toFixed(1)+' mm (35mm eq.)';}
  gl.viewport(0,0,w,h);gl.uniform2f(u.uR,w,h);gl.uniform1f(u.uHour,hour);
  gl.uniform3fv(u.uRo,ro);gl.uniform3fv(u.uTa,ta);
  gl.drawArrays(gl.TRIANGLES,0,3);window.__frame++;
}
function walk(dt){
  const m=k=>held.has(k)?1:0,f=m('f')-m('b'),r=m('r')-m('l'),v=m('u')-m('d');
  if(!(f||r||v))return;
  const sy=Math.sin(yaw),cy=Math.cos(yaw),k=SPEED*dt;
  sro[0]+=(sy*f-cy*r)*k;sro[2]+=(cy*f+sy*r)*k;sro[1]+=v*k;
  const o=sub(sro,ro0),l=Math.hypot(...o);
  if(l>LEASH)sro=o.map((x,i)=>ro0[i]+x*LEASH/l);
  dirty=true;
}
// Credit elapsed time under the current key state; called before any change to the held keys so walking is frame-rate independent.
function flush(){const n=performance.now();if(CAM)walk(Math.max(0,Math.min((n-last)/1000,.5)));last=n;}
(function loop(){requestAnimationFrame(loop);flush();if(dirty){dirty=false;draw();}})();
addEventListener('resize',()=>{layout();dirty=true;});
hs.oninput=()=>{hour=+hs.value;if(CAM)gl.uniform4f(u.uSun,0,1,0,0);dirty=true;};
let drag=null;
if(CAM){
  const KEYS={w:'f',arrowup:'f',s:'b',arrowdown:'b',a:'l',arrowleft:'l',d:'r',arrowright:'r',q:'d',pagedown:'d',e:'u',pageup:'u'};
  const lens=k=>{focal=Math.max(foc(FOV_MAX),Math.min(foc(FOV_MIN),focal*k));dirty=true;};
  const ph=document.getElementById('photo'),setPh=v=>{ph.value=v;document.getElementById('ph').style.opacity=v;};
  if(ph)ph.oninput=()=>setPh(ph.value);
  document.getElementById('reset').onclick=reset;
  addEventListener('keydown',e=>{
    if(e.target.tagName==='INPUT'&&e.target.type!=='range'||e.ctrlKey||e.metaKey||e.altKey)return;
    const k=e.key.toLowerCase();
    if(KEYS[k]){flush();held.add(KEYS[k]);e.preventDefault();}
    else if(k==='r')reset();
    else if(k==='p'&&ph)setPh(+ph.value?0:.5);
  });
  addEventListener('keyup',e=>{flush();held.delete(KEYS[e.key.toLowerCase()]);});
  addEventListener('blur',()=>{flush();held.clear();});
  document.querySelectorAll('.pad button').forEach(b=>{
    b.addEventListener('pointerdown',e=>{flush();held.add(b.dataset.m);b.setPointerCapture(e.pointerId);});
    for(const t of ['pointerup','pointercancel','lostpointercapture'])b.addEventListener(t,()=>{flush();held.delete(b.dataset.m);});
    b.addEventListener('contextmenu',e=>e.preventDefault());
  });
  const ptrs=new Map(),pd=()=>{const[a,b]=[...ptrs.values()];return Math.hypot(a[0]-b[0],a[1]-b[1]);};
  stage.addEventListener('pointerdown',e=>{ptrs.set(e.pointerId,[e.clientX,e.clientY]);stage.setPointerCapture(e.pointerId);});
  stage.addEventListener('pointermove',e=>{
    const p=ptrs.get(e.pointerId);if(!p)return;
    if(ptrs.size===2){const d0=pd();ptrs.set(e.pointerId,[e.clientX,e.clientY]);if(d0>0)lens(pd()/d0);return;}
    yaw+=(e.clientX-p[0])*.004;pitch=Math.max(-1.4835,Math.min(1.4835,pitch+(e.clientY-p[1])*.004));
    ptrs.set(e.pointerId,[e.clientX,e.clientY]);dirty=true;
  });
  for(const t of ['pointerup','pointercancel'])stage.addEventListener(t,e=>ptrs.delete(e.pointerId));
  stage.addEventListener('wheel',e=>{e.preventDefault();lens(Math.exp(-e.deltaY*.001));},{passive:false});
}else{
cv.addEventListener('pointerdown',e=>{drag=[e.clientX,e.clientY];cv.setPointerCapture(e.pointerId);});
cv.addEventListener('pointermove',e=>{if(!drag)return;yaw-=(e.clientX-drag[0])*.005;
  pitch=Math.max(-.2,Math.min(1.55,pitch+(e.clientY-drag[1])*.004));drag=[e.clientX,e.clientY];dirty=true;});
['pointerup','pointercancel'].forEach(t=>cv.addEventListener(t,()=>drag=null));
cv.addEventListener('wheel',e=>{e.preventDefault();dist=Math.max(.5,dist*Math.exp(e.deltaY*.001));dirty=true;},{passive:false});
}
})();
</script>
</body>
</html>
`;
}
