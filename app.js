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
const SIZE = { width: { ideal: 1920 }, height: { ideal: 1080 } };

const video = $('#preview');
let stream = null, track = null, facing = 'environment', shutter = 50, manual = false, starting = null, tuneGen = 0;
let recorder = null, chunks = [], recT0 = 0, recTimer = null, wakeLock = null, stopAfterRec = false;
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
  tuneGen++;
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; track = null; video.srcObject = null;
  releaseWake();
}

function startCamera() {
  if (starting) return starting;
  $('#flipBtn').disabled = true;
  starting = (async () => {
    stopCamera();
    if (!window.isSecureContext) return blocked('insecure');
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return blocked('nosupport');
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: facing }, ...SIZE, frameRate: { ideal: FPS } } });
    } catch (e) {
      if (e.name !== 'OverconstrainedError') return blocked(e.name);
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: facing } }); }
      catch (e2) { return blocked(e2.name); }
    }
    track = stream.getVideoTracks()[0];
    track.addEventListener('ended', () => { if (current === 'camera' && !recorder) toast('The camera stopped. Tap Back and start again.'); });
    video.srcObject = stream;
    video.classList.toggle('mirror', facing === 'user');
    show('camera');   // before play(): Safari may not settle play() on a hidden element
    video.play().catch(() => { /* muted inline video: plays on its own */ });
    holdWake();
    checkCameras();
    await tune();
  })().finally(() => { starting = null; $('#flipBtn').disabled = false; });
  return starting;
}

const clamp = (v, r) => r ? Math.min(r.max ?? v, Math.max(r.min ?? v, v)) : v;
const settings = () => (track && track.getSettings ? track.getSettings() : {});
let tuneVariant = '';   // which constraint form the phone accepted (shown in the debug panel)

// poll getSettings() until ok() or ~1.5 s
async function settled(t, gen, ok) {
  for (let i = 0; i < 8; i++) {
    if (gen !== tuneGen) return false;
    if (ok(t.getSettings ? t.getSettings() : {})) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

// One applyConstraints call carries everything: each call replaces the whole constraint set, so a separate
// frameRate call would be undone by the exposure call (and the size from getUserMedia would be dropped).
async function tune() {
  const gen = ++tuneGen, t = track;
  if (!t) return;
  const caps = t.getCapabilities ? t.getCapabilities() : {};
  const fps = caps.frameRate ? clamp(FPS, caps.frameRate) : FPS;
  const canManual = !IS_IOS && caps.exposureMode && caps.exposureMode.includes('manual') && caps.exposureTime;
  let isManual = false;
  tuneVariant = '';
  if (canManual) {
    const et = clamp(UNITS_PER_S / shutter, caps.exposureTime);
    const iso = caps.iso ? { iso: caps.iso.min } : {};
    // Chrome reports the new exposure in getSettings() some frames later, so each variant is polled before the next.
    // Variants go from the full set to the plain Image Capture form; separate advanced entries are applied one by one,
    // so an unsupported one (ISO, fps) is skipped without dropping manual exposure.
    const variants = [
      ['full', { ...SIZE, frameRate: { ideal: fps }, advanced: [{ exposureMode: 'manual', exposureTime: et, ...iso, frameRate: fps }] }],
      ['split', { advanced: [{ exposureMode: 'manual' }, { exposureTime: et }, iso, { frameRate: fps }].filter(o => Object.keys(o).length) }],
      ['plain', { advanced: [{ exposureMode: 'manual', exposureTime: et }] }],
    ];
    for (const [name, c] of variants) {
      try { await t.applyConstraints(c); } catch (e) { console.warn('exposure refused', name, e); continue; }
      if (gen !== tuneGen) return;
      if (await settled(t, gen, s => s.exposureMode === 'manual')) { isManual = true; tuneVariant = name; break; }
      if (gen !== tuneGen) return;
    }
    // none confirmed: keep the last request in place (a frameRate-only call would reset the phone to auto exposure)
    if (!isManual) tuneVariant = 'unconfirmed';
  }
  if (!isManual && !canManual) {
    // iPhone (and Android without manual exposure): 25 fps is the only lever, it keeps the exposure at 1/25-1/50 s
    const tries = IS_IOS ? [{ exact: fps }, { ideal: fps }] : [{ ideal: fps }];
    for (const fr of tries) {
      try { await t.applyConstraints({ ...SIZE, frameRate: fr }); break; } catch (e) { /* next try */ }
    }
  }
  if (gen !== tuneGen) return;
  manual = isManual;
  renderStatus();
  // some phones apply the exposure a few frames later: read the real values back again
  setTimeout(() => { if (gen === tuneGen) renderStatus(); }, 700);
  setTimeout(() => { if (gen === tuneGen) renderStatus(); }, 2000);
}

function renderStatus() {
  if (!track) return;
  const s = settings();
  const fps = s.frameRate ? Math.round(s.frameRate) : null;
  let text, ok;
  if (s.exposureMode === 'manual') manual = true;   // applied later than our polling window
  if (manual && s.exposureTime) {
    const want = UNITS_PER_S / shutter;
    text = [`1/${Math.round(UNITS_PER_S / s.exposureTime)} s`, s.iso != null ? `ISO ${Math.round(s.iso)}` : '', fps ? `${fps} fps` : ''].filter(Boolean).join(' · ');
    ok = Math.abs(s.exposureTime - want) <= want * 0.25;
  } else if (IS_IOS) {
    text = `${fps ?? FPS} fps mode`;
    ok = !fps || fps <= FPS + 1;
  } else {
    text = ['Auto', s.exposureTime ? `1/${Math.round(UNITS_PER_S / s.exposureTime)} s` : '', fps ? `${fps} fps` : ''].filter(Boolean).join(' · ');
    ok = false;
  }
  const st = $('#status');
  st.textContent = '';
  const dot = document.createElement('span'); dot.className = 'dot' + (ok ? '' : ' warn'); dot.setAttribute('aria-hidden', 'true');
  const sr = document.createElement('span'); sr.className = 'sr'; sr.textContent = ok ? 'Settings applied: ' : 'Not fully applied: ';
  st.append(dot, sr, text);
  // the chips also show when manual is offered but not confirmed: tapping one retries
  $('#shutterChips').hidden = !(manual || tuneVariant === 'unconfirmed');
  $('#debug').textContent = debugText(s);
}

function debugText(s) {
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  const pick = o => Object.fromEntries(['exposureMode', 'exposureTime', 'iso', 'frameRate', 'width', 'height', 'focusMode', 'whiteBalanceMode', 'exposureCompensation']
    .filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  return `settings ${JSON.stringify(pick(s))}\ncaps ${JSON.stringify(pick(caps))}\nmanual ${manual} (${tuneVariant || '-'})  ios ${IS_IOS}  rec ${pickMime() || 'default'}\n${navigator.userAgent}`;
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
  try {
    if (!('wakeLock' in navigator) || wakeLock) return;
    const lock = await navigator.wakeLock.request('screen');
    if (stream) wakeLock = lock; else lock.release().catch(() => {});   // the camera stopped while we waited
  } catch (e) { wakeLock = null; }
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
  let rec;
  try { rec = new MediaRecorder(stream, opts); }
  catch (e) { try { rec = new MediaRecorder(stream); } catch (e2) { toast('Video could not start.'); return; } }
  recorder = rec; chunks = [];
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  // also runs when the recording ends by itself (camera taken by a call, track ended)
  rec.onstop = () => {
    recUiOff();
    if (recorder === rec) recorder = null;
    const type = (rec.mimeType || mime || 'video/webm').split(';')[0];
    if (chunks.length) finish(new Blob(chunks, { type }), 'video');
    else toast('Recording failed, please try again.');
    chunks = [];
    if (stopAfterRec) { stopAfterRec = false; stopCamera(); }
  };
  rec.onerror = e => { console.warn('recorder error', e); try { if (rec.state !== 'inactive') rec.stop(); } catch (err) { /* already stopped */ } };
  // Safari writes fragmented mp4 with a timeslice; one chunk at the end is safer (20 s at 8 Mbps is ~20 MB)
  if (IS_IOS) rec.start(); else rec.start(1000);
  recT0 = Date.now();
  $('#camera').classList.add('recording');
  $('#recBtn').setAttribute('aria-label', 'Stop recording');
  const rt = $('#recTime'); rt.hidden = false; rt.textContent = '0:00';
  recTimer = setInterval(() => {
    const s = Math.floor((Date.now() - recT0) / 1000);
    rt.textContent = `0:${String(Math.min(s, MAX_REC_S)).padStart(2, '0')}`;
    if (s >= MAX_REC_S) stopRec();
  }, 250);
}

function recUiOff() {
  clearInterval(recTimer); recTimer = null;
  $('#camera').classList.remove('recording');
  $('#recBtn').setAttribute('aria-label', 'Record video');
  $('#recTime').hidden = true;
}

function stopRec() {
  recUiOff();
  if (recorder && recorder.state !== 'inactive') recorder.stop();   // onstop builds the clip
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
// the camera keeps running behind the result screen: Retake then needs no new getUserMedia (iOS may re-prompt)
function finish(blob, kind) {
  dropShot();
  shot = { blob, kind, url: URL.createObjectURL(blob), name: fileName(kind, blob.type) };
  const m = $('#media');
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
  let canShare = false;
  try { canShare = !!(navigator.canShare && navigator.canShare({ files: [toFile()] })); } catch (e) { canShare = false; }
  $('#shareBtn').hidden = !canShare;
  save.classList.toggle('primary', !canShare);
  $('#saveHint').textContent = !IS_IOS ? ''
    : canShare ? (kind === 'video' ? 'Tap Share, then "Save Video" to keep it in Photos.' : 'Tap Share, then "Save Image" to keep it in Photos.')
    : 'To keep it, open this page in Safari, or press and hold the picture to save it.';
  video.pause();
  show('result');
}

function toFile() { return new File([shot.blob], shot.name, { type: shot.blob.type }); }

function dropShot() {
  if (shot) URL.revokeObjectURL(shot.url);
  shot = null;
  $('#media').textContent = '';
  $('#saveBtn').removeAttribute('href');
}

async function share() {
  if (!shot) return;
  try { await navigator.share({ files: [toFile()], title: 'HYPERVSN' }); }
  catch (e) { if (e.name !== 'AbortError') toast('Sharing failed. Use Save instead.'); }
}

async function retake() {
  if (stream && track && track.readyState === 'live') {
    show('camera');
    video.play().catch(() => {});
    holdWake();
  } else {
    await startCamera();
  }
  dropShot();
}

// ---------- wiring ----------
$('#startBtn').addEventListener('click', startCamera);
$('#retryBtn').addEventListener('click', startCamera);
$('#backBtn').addEventListener('click', () => { stopCamera(); show('landing'); });
$('#recBtn').addEventListener('click', () => (recorder ? stopRec() : startRec()));
$('#photoBtn').addEventListener('click', takePhoto);
$('#flipBtn').addEventListener('click', () => {
  if (starting || recorder) return;
  facing = facing === 'environment' ? 'user' : 'environment';
  startCamera();
});
$('#status').addEventListener('click', () => {
  const d = $('#debug'); d.hidden = !d.hidden;
  $('#status').setAttribute('aria-expanded', String(!d.hidden));
  if (!d.hidden) renderStatus();
});
$('#shutterChips').addEventListener('click', e => {
  const b = e.target.closest('button[data-s]'); if (!b) return;
  shutter = +b.dataset.s;
  document.querySelectorAll('#shutterChips button').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', String(x === b)); });
  tune();
});
$('#shareBtn').addEventListener('click', share);
$('#retakeBtn').addEventListener('click', retake);
if (DEBUG) $('#debug').hidden = false;

// leaving the page: finish the clip (the camera stops once the recorder has flushed) and free the camera;
// coming back to the camera screen restarts it
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (recorder) { stopAfterRec = true; stopRec(); }
    else if (stream) stopCamera();
  } else if (current === 'camera' && !stream && !starting) startCamera();
});
