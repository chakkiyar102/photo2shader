const $ = (id) => document.getElementById(id);
let run = null;

const fail = (msg) => { $('err').textContent = msg; $('err').hidden = !msg; };

async function api(path, init) {
  const r = await fetch(path, init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `request failed (${r.status})`);
  return body;
}

async function upload(file) {
  fail('');
  $('busy').hidden = false;
  try {
    show(await api('/api/runs', { method: 'POST', body: file }));
  } catch (e) { fail(e.message); } finally { $('busy').hidden = true; }
}

function show(state) {
  run = state;
  history.replaceState(null, '', `?run=${state.id}`);
  const { x, y, z } = state.counts;
  $('info').textContent = `Detected lines: x ${x}, vertical ${y}, z ${z}.` + (state.focal35mm ? ` EXIF focal length: ${state.focal35mm} mm (35 mm equivalent).` : '');
  const q = new URLSearchParams({ photo: state.image, ann: state.annotations ?? state.draft });
  $('annot').src = `/annotate.html?${q}`;
  $('s2').hidden = $('s3').hidden = false;
  $('s4').hidden = !state.result;
  if (state.result) result(state.result);
}

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');

function result(r) {
  const rows = [['fovY', `${fmt(r.camera.fovY, 1)}°`], ['Focal source', r.focalSource], ['Scale source', r.scaleSource], ['Residual', `${fmt(r.residualPx)} px`]];
  if (r.room && r.roomSize) rows.push(['Room', `${fmt(r.roomSize.x)} × ${fmt(r.roomSize.z)} × ${r.roomSize.height ? fmt(r.roomSize.height) : '?'} m`]);
  if (r.score) rows.push(['Loss', fmt(r.score.loss, 4)], ['MAE', fmt(r.score.mae)], ['Edge F1', fmt(r.score.edge.f1, 3)]);
  $('facts').replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = k; dd.textContent = v;
    if (k === 'fovY') dd.id = 'fov';
    if (k === 'Scale source') dd.id = 'scale';
    return [dt, dd];
  }));
  $('needfloor').hidden = r.room;
  $('room').hidden = !r.room;
  if (r.room) {
    const t = Date.now(), base = `/runs/${run.id}`;
    $('compare').src = `${base}/compare.png?t=${t}`;
    $('viewer').src = `${base}/viewer.html`;
    $('full').href = `${base}/viewer.html`;
  } else { $('viewer').removeAttribute('src'); }
  $('s4').hidden = false;
}

$('solve').onclick = async () => {
  fail('');
  $('solve').disabled = true; $('solving').hidden = false;
  try {
    const spec = $('annot').contentWindow.__spec();
    if (!spec.image) throw new Error('the photo is still loading');
    const r = await api(`/api/runs/${run.id}/solve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) });
    result(r);
    $('s4').scrollIntoView();
  } catch (e) { fail(e.message); } finally { $('solve').disabled = false; $('solving').hidden = true; }
};

$('file').onchange = (e) => { if (e.target.files[0]) upload(e.target.files[0]); };
const drop = $('drop');
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) upload(e.dataTransfer.files[0]); };

const id = new URLSearchParams(location.search).get('run');
if (id) api(`/api/runs/${encodeURIComponent(id)}`).then(show).catch((e) => fail(e.message));
