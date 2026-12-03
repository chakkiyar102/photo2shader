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
export function fragmentSource(glsl) {
  return `precision highp float;
uniform vec2 uR;uniform float uHour,uFocal,uMode;uniform vec3 uRo,uTa,uUp;
#define PI 3.14159265
vec3 sunD,sunC,skyC;float sunI;
${glsl}
vec3 nor(vec3 p){vec2 e=vec2(.0005,0.);return normalize(vec3(map(p+e.xyy).x-map(p-e.xyy).x,map(p+e.yxy).x-map(p-e.yxy).x,map(p+e.yyx).x-map(p-e.yyx).x));}
float shadow(vec3 ro,vec3 rd){float r=1.,t=.02;for(int i=0;i<48;i++){float h=map(ro+rd*t).x;r=min(r,10.*h/t);t+=clamp(h,.02,.4);if(r<.001||t>20.)break;}return clamp(r,0.,1.);}
float ao(vec3 p,vec3 n){float o=0.,s=1.;for(int i=1;i<=5;i++){float h=.03*float(i);o+=(h-map(p+n*h).x)*s;s*=.7;}return clamp(1.-2.5*o,0.,1.);}
vec3 sky(vec3 rd){
  vec3 c=mix(skyC*1.1,skyC*.45,clamp(rd.y,0.,1.));
  c=mix(c,vec3(.12,.11,.1),smoothstep(0.,-.06,rd.y));
  return c+sunC*sunI*pow(max(dot(rd,sunD),0.),400.)*4.;
}
vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}
void main(){
  vec2 uv=(2.*gl_FragCoord.xy-uR)/uR.y;
  float k=(uHour-6.)/12.5;
  float el=sin(clamp(k,-.1,1.1)*PI)*1.05-.03;
  sunD=normalize(vec3(-cos(el)*.8,sin(el),cos(el)*mix(-1.,1.,clamp(k,0.,1.))*.75));
  sunI=smoothstep(-.02,.12,el);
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
    vec3 p=ro+rd*t,n=nor(p),a=matAlbedo(id);
    float o=ao(p,n),dif=max(dot(n,sunD),0.),sh=dif>0.?shadow(p+n*.01,sunD):0.;
    vec3 amb=skyC*(.25+.2*n.y)*o+vec3(.03)*o;
    col=a*(sunC*sunI*dif*sh+amb);
    float g=1.-matRough(id);
    col+=sunC*sunI*sh*pow(max(dot(n,normalize(sunD-rd)),0.),8.+80.*g)*g*.3;
  }
  col=aces(col*.55);
  gl_FragColor=vec4(pow(col,vec3(1./2.2)),1.);
}`;
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export function emitHtml({ glsl, bounds, part, materials }, { title = 'photo2shader preview' } = {}) {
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
canvas{width:100%;height:100%;display:block;touch-action:none;cursor:grab}
#ui{position:fixed;left:12px;top:12px;background:#000a;padding:10px 12px;border-radius:8px}
#ui ul{list-style:none;margin:6px 0 0;padding:0}#ui li{display:flex;gap:6px;align-items:center}
#ui i{width:10px;height:10px;border-radius:2px;display:inline-block}
#err{display:none;position:fixed;inset:0;place-items:center;background:#300;color:#fcc;white-space:pre-wrap;padding:20px}
</style>
</head>
<body>
<canvas id="cv"></canvas>
<div id="ui"><b>${esc(part)}</b> &middot; drag to orbit, wheel to zoom<br>
<label>Hour <input id="hour" type="range" min="6" max="19" step=".1" value="10"></label>
<ul>${legend}</ul></div>
<pre id="err"></pre>
<script id="fs" type="x-shader/x-fragment">
${fragmentSource(glsl)}
</script>
<script>
(()=>{
const C=${JSON.stringify(c.map((x) => +x.toFixed(4)))},EXT=${ext.toFixed(4)};
const q=new URLSearchParams(location.search);
const VIEWS={iso:[.785,.62],front:[0,.12],side:[1.5708,.12],top:[0,1.55]};
let [yaw,pitch]=VIEWS[q.get('view')]||VIEWS.iso;
if(q.has('yaw'))yaw=+q.get('yaw');if(q.has('pitch'))pitch=+q.get('pitch');
let dist=q.has('dist')?+q.get('dist'):EXT*1.05,hour=q.has('hour')?+q.get('hour'):10;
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
const u={};['uR','uHour','uRo','uTa','uUp','uFocal','uMode'].forEach(n=>u[n]=gl.getUniformLocation(pr,n));
gl.uniform3f(u.uUp,0,1,0);gl.uniform1f(u.uFocal,q.has('focal')?+q.get('focal'):1.6);gl.uniform1f(u.uMode,+(q.get('mode')||0));
let dirty=true;window.__frame=0;
function draw(){
  const d=Math.min(devicePixelRatio||1,2),w=Math.round(cv.clientWidth*d),h=Math.round(cv.clientHeight*d);
  if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h;}
  const cp=Math.cos(pitch),ro=[C[0]+dist*cp*Math.sin(yaw),C[1]+dist*Math.sin(pitch),C[2]+dist*cp*Math.cos(yaw)];
  gl.viewport(0,0,w,h);gl.uniform2f(u.uR,w,h);gl.uniform1f(u.uHour,hour);
  gl.uniform3fv(u.uRo,ro);gl.uniform3fv(u.uTa,C);
  gl.drawArrays(gl.TRIANGLES,0,3);window.__frame++;
}
(function loop(){requestAnimationFrame(loop);if(dirty){dirty=false;draw();}})();
addEventListener('resize',()=>dirty=true);
hs.oninput=()=>{hour=+hs.value;dirty=true;};
let drag=null;
cv.addEventListener('pointerdown',e=>{drag=[e.clientX,e.clientY];cv.setPointerCapture(e.pointerId);});
cv.addEventListener('pointermove',e=>{if(!drag)return;yaw-=(e.clientX-drag[0])*.005;
  pitch=Math.max(-.2,Math.min(1.55,pitch+(e.clientY-drag[1])*.004));drag=[e.clientX,e.clientY];dirty=true;});
['pointerup','pointercancel'].forEach(t=>cv.addEventListener(t,()=>drag=null));
cv.addEventListener('wheel',e=>{e.preventDefault();dist=Math.max(.5,dist*Math.exp(e.deltaY*.001));dirty=true;},{passive:false});
})();
</script>
</body>
</html>
`;
}
