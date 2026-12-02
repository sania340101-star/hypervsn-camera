// HYPERVSN Camera: films a holographic fan (blades at 750 RPM) with the visitor's own phone.
// Android Chrome: manual exposure 1/50 s, lowest ISO, 25 fps (MediaStreamTrack image-capture constraints).
// iPhone (WebKit): no manual exposure from the web, so the camera is locked to 25 fps, which keeps the exposure long.
// Nothing leaves the phone: photos and videos are blobs, saved or shared through the phone's own share sheet.

const $ = s => document.querySelector(s);
const params = new URLSearchParams(location.search);
const clean = v => (v || '').replace(/[^\w-]/g, '').slice(0, 24);
const EVENT = clean(params.get('d'));
const DEVICE = clean(params.get('device'));
const DEBUG = params.has('debug');
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IN_APP = /FBAN|FBAV|Instagram|Line\/|Telegram|WhatsApp|LinkedInApp|Snapchat|TikTok/i.test(navigator.userAgent);
const MAX_REC_S = 20;
const FPS = 25;
const UNITS_PER_S = 10000;   // exposureTime is in 100 microsecond units: 1/50 s = 200

const video = $('#preview');
let stream = null, track = null, facing = 'environment', shutter = 50, manual = false, starting = null;
let recorder = null, chunks = [], recT0 = 0, recTimer = null, wakeLock = null;
let shot = null;   // { blob, url, name, kind }

// ---------- screens ----------
let current = 'landing';
function show(id) {
  current = id;
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('on', s.id === id));
}

let toastT = null;
function toast(text, ms = 2800) {
  const t = $('#toast'); t.textContent = text; t.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), ms);
}

$('#platHint').textContent = IN_APP
  ? 'Tip: open this page in Chrome or Safari (menu - Open in browser). Apps like Instagram or Telegram may block the camera.'
  : IS_IOS
    ? 'iPhone: the browser cannot set the shutter by hand, so we lock the camera to 25 fps. This removes most stripes; in very bright light a few may stay.'
    : '';

// ---------- camera ----------
function stopCamera() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; track = null; video.srcObject = null;
  releaseWake();
}

function startCamera() {
  if (starting) return starting;
  starting = (async () => {
    stopCamera();
    if (!window.isSecureContext) return blocked('insecure');
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return blocked('nosupport');
    const base = { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, frameRate: { ideal: FPS } } });
    } catch (e) {
      if (e.name !== 'OverconstrainedError') return blocked(e.name);
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: facing } }); }
      catch (e2) { return blocked(e2.name); }
    }
    track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    video.classList.toggle('mirror', facing === 'user');
    try { await video.play(); } catch (e) { /* autoplay muted inline: plays on its own */ }
    show('camera');
    holdWake();
    checkCameras();
    await tune();
  })().finally(() => { starting = null; });
  return starting;
}

const clamp = (v, r) => r ? Math.min(r.max ?? v, Math.max(r.min ?? v, v)) : v;

async function tune() {
  manual = false;
  if (!track) return;
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  // 25 fps first: on iPhone this is the only lever, it keeps the exposure at 1/25-1/50 s
  try { await track.applyConstraints({ frameRate: caps.frameRate ? { ideal: clamp(FPS, caps.frameRate) } : { ideal: FPS } }); }
  catch (e) { /* not adjustable: keep the camera's own rate */ }
  if (!IS_IOS && caps.exposureMode && caps.exposureMode.includes('manual') && caps.exposureTime) {
    const c = { exposureMode: 'manual', exposureTime: clamp(UNITS_PER_S / shutter, caps.exposureTime) };
    if (caps.iso) c.iso = caps.iso.min;
    try { await track.applyConstraints({ advanced: [c] }); manual = true; }
    catch (e) { console.warn('manual exposure refused', e); }
  }
  renderStatus();
  // some phones apply the exposure a few frames later: read the real values back again
  setTimeout(renderStatus, 700);
  setTimeout(renderStatus, 2000);
}

function renderStatus() {
  if (!track) return;
  const s = track.getSettings ? track.getSettings() : {};
  const fps = s.frameRate ? Math.round(s.frameRate) : null;
  let text, ok;
  if (manual && s.exposureTime) {
    const want = UNITS_PER_S / shutter;
    text = [`1/${Math.round(UNITS_PER_S / s.exposureTime)} s`, s.iso != null ? `ISO ${Math.round(s.iso)}` : '', fps ? `${fps} fps` : ''].filter(Boolean).join(' · ');
    ok = Math.abs(s.exposureTime - want) <= want * 0.25;
  } else if (IS_IOS) {
    text = `${fps ?? FPS} fps mode`;
    ok = !fps || fps <= FPS + 1;
  } else {
    text = `Auto exposure · ${fps ?? '-'} fps`;
    ok = false;
  }
  const st = $('#status');
  st.textContent = '';
  const dot = document.createElement('span'); dot.className = 'dot' + (ok ? '' : ' warn');
  st.append(dot, text);
  $('#shutterChips').hidden = !manual;
  $('#debug').textContent = debugText(s);
}

function debugText(s) {
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  const pick = o => Object.fromEntries(['exposureMode', 'exposureTime', 'iso', 'frameRate', 'width', 'height', 'focusMode', 'whiteBalanceMode', 'exposureCompensation']
    .filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  return `settings ${JSON.stringify(pick(s))}\ncaps ${JSON.stringify(pick(caps))}\nmanual ${manual}  ios ${IS_IOS}  rec ${pickMime() || 'default'}\n${navigator.userAgent}`;
}

async function checkCameras() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    $('#flipBtn').hidden = cams.length < 2;
  } catch (e) { /* keep the button */ }
}

function blocked(reason) {
  stopCamera();
  const t = $('#blockedT'), p = $('#blockedP');
  if (reason === 'NotAllowedError' || reason === 'SecurityError') {
    t.textContent = 'Camera access is off';
    p.textContent = IN_APP
      ? 'This app blocks the camera. Open the page in Chrome or Safari (menu - Open in browser).'
      : 'Allow the camera for this page in your browser settings, then try again.';
  } else if (reason === 'insecure') {
    t.textContent = 'Secure link needed';
    p.textContent = 'The camera only works on an https:// address. Scan the QR code again.';
  } else if (reason === 'nosupport') {
    t.textContent = 'Camera not available';
    p.textContent = 'This browser cannot use the camera. Open the page in Chrome or Safari.';
  } else {
    t.textContent = 'Camera not available';
    p.textContent = 'The camera could not start. Close other apps that use it, then try again.';
  }
  show('blocked');
}

// keep the screen awake while filming
async function holdWake() {
  try { if ('wakeLock' in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { wakeLock = null; }
}
function releaseWake() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }

// ---------- record / photo ----------
function pickMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  for (const m of ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'])
    if (MediaRecorder.isTypeSupported(m)) return m;
  return '';
}

function startRec() {
  if (!stream) return;
  if (!window.MediaRecorder) { toast('Video is not supported in this browser. Use the photo button.'); return; }
  const mime = pickMime();
  const opts = { videoBitsPerSecond: 8000000 };
  if (mime) opts.mimeType = mime;
  try { recorder = new MediaRecorder(stream, opts); }
  catch (e) { try { recorder = new MediaRecorder(stream); } catch (e2) { toast('Video could not start.'); return; } }
  chunks = [];
  const rec = recorder;
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onstop = () => {
    const type = (rec.mimeType || mime || 'video/webm').split(';')[0];
    if (chunks.length) finish(new Blob(chunks, { type }), 'video');
    chunks = [];
  };
  rec.start(1000);
  recT0 = Date.now();
  $('#camera').classList.add('recording');
  $('#recBtn').setAttribute('aria-label', 'Stop recording');
  const rt = $('#recTime'); rt.hidden = false; rt.textContent = '0:00';
  recTimer = setInterval(() => {
    const s = Math.floor((Date.now() - recT0) / 1000);
    rt.textContent = `0:${String(s).padStart(2, '0')}`;
    if (s >= MAX_REC_S) stopRec();
  }, 250);
}

function stopRec() {
  clearInterval(recTimer); recTimer = null;
  $('#camera').classList.remove('recording');
  $('#recBtn').setAttribute('aria-label', 'Record video');
  $('#recTime').hidden = true;
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  recorder = null;
}

function takePhoto() {
  if (!stream || !video.videoWidth) return;
  // a frame from the live video keeps the tuned exposure (ImageCapture.takePhoto resets it on some phones)
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);
  const f = $('#flash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go');
  c.toBlob(b => { if (b) finish(b, 'photo'); else toast('Photo failed, please try again.'); }, 'image/jpeg', 0.92);
}

function fileName(kind, type) {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const ext = kind === 'photo' ? 'jpg' : (type.includes('mp4') ? 'mp4' : 'webm');
  return ['hypervsn', EVENT, DEVICE, stamp].filter(Boolean).join('-') + '.' + ext;
}

// ---------- result ----------
function finish(blob, kind) {
  stopCamera();
  dropShot();
  shot = { blob, kind, url: URL.createObjectURL(blob), name: fileName(kind, blob.type) };
  const m = $('#media'); m.textContent = '';
  let el;
  if (kind === 'video') {
    el = document.createElement('video');
    Object.assign(el, { src: shot.url, controls: true, loop: true, muted: true, autoplay: true, playsInline: true });
    el.setAttribute('playsinline', '');
  } else {
    el = document.createElement('img'); el.src = shot.url; el.alt = 'Your photo';
  }
  m.append(el);
  $('#resultTitle').textContent = kind === 'video' ? 'Your video' : 'Your photo';
  const save = $('#saveBtn'); save.href = shot.url; save.download = shot.name;
  const canShare = !!(navigator.canShare && navigator.canShare({ files: [toFile()] }));
  $('#shareBtn').hidden = !canShare;
  save.classList.toggle('primary', !canShare);
  $('#saveHint').textContent = IS_IOS
    ? (kind === 'video' ? 'Tap Share, then "Save Video" to keep it in Photos.' : 'Tap Share, then "Save Image" to keep it in Photos.')
    : '';
  show('result');
}

function toFile() { return new File([shot.blob], shot.name, { type: shot.blob.type }); }

function dropShot() {
  if (shot) URL.revokeObjectURL(shot.url);
  shot = null;
  $('#media').textContent = '';
}

async function share() {
  if (!shot) return;
  try { await navigator.share({ files: [toFile()], title: 'HYPERVSN' }); }
  catch (e) { if (e.name !== 'AbortError') toast('Sharing failed. Use Save instead.'); }
}

// ---------- wiring ----------
$('#startBtn').addEventListener('click', startCamera);
$('#retryBtn').addEventListener('click', startCamera);
$('#backBtn').addEventListener('click', () => { stopCamera(); show('landing'); });
$('#recBtn').addEventListener('click', () => (recorder ? stopRec() : startRec()));
$('#photoBtn').addEventListener('click', takePhoto);
$('#flipBtn').addEventListener('click', () => { facing = facing === 'environment' ? 'user' : 'environment'; startCamera(); });
$('#status').addEventListener('click', () => { const d = $('#debug'); d.hidden = !d.hidden; if (!d.hidden) renderStatus(); });
$('#shutterChips').addEventListener('click', e => {
  const b = e.target.closest('button[data-s]'); if (!b) return;
  shutter = +b.dataset.s;
  document.querySelectorAll('#shutterChips button').forEach(x => x.classList.toggle('on', x === b));
  tune();
});
$('#shareBtn').addEventListener('click', share);
$('#retakeBtn').addEventListener('click', () => { dropShot(); startCamera(); });
if (DEBUG) $('#debug').hidden = false;

// leaving the page: finish the clip and free the camera; coming back to the camera screen restarts it
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (recorder) stopRec(); if (current === 'camera') stopCamera(); }
  else if (current === 'camera' && !stream) startCamera();
});
