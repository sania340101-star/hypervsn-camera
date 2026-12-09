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
// With manual exposure 1/50 s each frame already spans one full blade pass (750 RPM x 4 blades = 50 Hz), so the
// frame rate does not matter for stripes: 30 fps (smooth, standard). Without manual exposure the 25 fps lock is the
// lever that keeps the exposure long (iPhone web fallback).
const FPS = 30, FPS_AUTO = 25;
const UNITS_PER_S = 10000;   // exposureTime is in 100 microsecond units: 1/50 s = 200
const SIZE = { width: { ideal: 1920 }, height: { ideal: 1080 } };

const video = $('#preview');
let stream = null, track = null, facing = 'environment', shutter = 50, manual = false, starting = null, tuneGen = 0;
let recorder = null, chunks = [], recT0 = 0, recTimer = null, wakeLock = null, stopAfterRec = false;
let shot = null;   // { blob, url, name, kind }
const ISO_MAX = 300;                 // Alex: ISO from the phone's minimum up to 300
let isoSel = null, zoomSel = null, zoomTouchedAt = 0;   // null = default (lowest ISO, current zoom)
let lensId = null, backCams = [];    // a chosen back camera (wide / main / tele) when the browser lists several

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
  $('#camera').classList.remove('live');   // animation hook: shimmer until the next frame plays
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
      const where = lensId ? { deviceId: { exact: lensId } } : { facingMode: { ideal: facing } };
      const v = { ...where, ...SIZE, frameRate: { ideal: FPS } };
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO, video: v }); }
      catch (ea) { if (ea.name === 'OverconstrainedError') throw ea; stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: v }); }   // mic refused or missing: video only
    } catch (e) {
      if (e.name !== 'OverconstrainedError') return blocked(e.name);
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: facing } }); }
      catch (e2) { return blocked(e2.name); }
    }
    track = stream.getVideoTracks()[0];
    mic = stream.getAudioTracks()[0] || null;
    if (mic) mic.enabled = soundOn;
    renderSound();
    track.addEventListener('ended', () => { if (current === 'camera' && !recorder) toast('The camera stopped. Tap Back and start again.'); });
    track.addEventListener('unmute', () => setTimeout(keep, 300));   // the camera came back from an interruption
    video.srcObject = stream;
    video.classList.toggle('mirror', facing === 'user');
    show('camera');   // before play(): Safari may not settle play() on a hidden element
    video.play().catch(() => { /* muted inline video: plays on its own */ });
    holdWake();
    checkCameras();
    findLenses();
    await tune();
  })().finally(() => { starting = null; $('#flipBtn').disabled = false; });
  return starting;
}

// ---------- sound: recorded with the video, mute toggle top right (remembered on this phone) ----------
// raw room sound: no echo cancelling / noise suppression (they eat music and the fan's hum oddly)
const AUDIO = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };
let mic = null, soundOn = true;
try { soundOn = localStorage.getItem('hvSound') !== 'off'; } catch (e) { /* private mode */ }
function renderSound() {
  const b = $('#soundBtn'); if (!b) return;
  b.hidden = false;
  const on = !!mic && soundOn;
  b.classList.toggle('off', !on);
  b.classList.toggle('nomic', !mic);
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', !mic ? 'No microphone - video without sound' : on ? 'Sound on - tap to mute' : 'Sound off - tap to record sound');
  b.querySelector('.s-on').style.display = on ? '' : 'none';
  b.querySelector('.s-off').style.display = on ? 'none' : '';
}
function toggleSound() {
  if (!mic) { toast('No microphone access: videos are recorded without sound.'); return; }
  soundOn = !soundOn;
  mic.enabled = soundOn;   // works mid-recording too
  try { localStorage.setItem('hvSound', soundOn ? 'on' : 'off'); } catch (e) { /* private mode */ }
  renderSound();
  toast(soundOn ? 'Sound on' : 'Sound off', 1200);
}

const clamp = (v, r) => r ? Math.min(r.max ?? v, Math.max(r.min ?? v, v)) : v;
const settings = () => (track && track.getSettings ? track.getSettings() : {});
let tuneVariant = '';   // which constraint form the phone accepted (shown in the debug panel)
let goodVariant = '';   // the last form that worked on this phone

// Samsung reports exposureMode 'continuous' while it does run the requested exposure time: a match counts as applied
const hits = (have, want) => !!have && Math.abs(have - want) <= want * 0.06;

// a camera call that never answers (seen on Samsung) must not freeze the controls: give up after 2.5 s
const apply = (t, c) => Promise.race([t.applyConstraints(c),
  new Promise((_, no) => setTimeout(() => no(new Error('applyConstraints timeout')), 2500))]);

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
// The camera can quietly fall back to its own auto exposure (recording start, rotation, the app coming back,
// another app touching the camera) while getSettings() still reports our values. So the constraint set that worked
// is kept and re-applied at those moments and every few seconds; re-applying identical constraints is a no-op
// for the camera when nothing drifted.
let keepC = null, keepBusy = false, tuning = false;
async function keep() {
  const t = track;
  if (!t || !keepC || keepBusy || tuning || t.readyState !== 'live' || starting) return;   // never over a tune in progress (it would put the old ISO back)
  keepBusy = true;
  try { await apply(t, keepC); } catch (e) { /* keep the last state; next tick tries again */ }
  keepBusy = false;
}
setInterval(keep, 3000);
addEventListener('resize', () => setTimeout(keep, 400));

async function tune() {
  const gen = ++tuneGen, t = track;
  if (!t) return;
  tuning = true;
  try { await tuneRun(gen, t); } finally { if (gen === tuneGen) tuning = false; }
}
async function tuneRun(gen, t) {
  keepC = null;
  const caps = t.getCapabilities ? t.getCapabilities() : {};
  const canManual = !IS_IOS && caps.exposureMode && caps.exposureMode.includes('manual') && caps.exposureTime;
  const want = canManual ? FPS : FPS_AUTO;
  const fps = caps.frameRate ? clamp(want, caps.frameRate) : want;
  let isManual = false;
  tuneVariant = '';
  // zoom rides along in every constraint set (a call without it would reset the zoom, and vice versa)
  const zoom = caps.zoom && zoomSel != null ? { zoom: clamp(zoomSel, caps.zoom) } : {};
  if (canManual) {
    const et = clamp(UNITS_PER_S / shutter, caps.exposureTime);
    const iso = caps.iso ? { iso: clamp(isoSel ?? caps.iso.min, { min: caps.iso.min, max: Math.max(caps.iso.min, Math.min(ISO_MAX, caps.iso.max)) }) } : {};
    // Chrome reports the new exposure in getSettings() some frames later, so each variant is polled before the next.
    // Variants go from the full set to the plain Image Capture form; separate advanced entries are applied one by one,
    // so an unsupported one (ISO, fps) is skipped without dropping manual exposure.
    const variants = [
      ['full', { ...SIZE, frameRate: { ideal: fps }, advanced: [{ exposureMode: 'manual', exposureTime: et, ...iso, frameRate: fps, ...zoom }] }],
      ['split', { advanced: [{ exposureMode: 'manual' }, { exposureTime: et }, iso, { frameRate: fps }, zoom].filter(o => Object.keys(o).length) }],
      ['plain', { advanced: [{ exposureMode: 'manual', exposureTime: et }, zoom].filter(o => Object.keys(o).length) }],
    ];
    // the form that worked last time goes first (slider moves then apply at once)
    const last = variants.findIndex(v => v[0] === goodVariant);
    if (last > 0) variants.unshift(variants.splice(last, 1)[0]);
    for (const [name, c] of variants) {
      try { await apply(t, c); } catch (e) { console.warn('exposure refused', name, e); continue; }
      if (gen !== tuneGen) return;
      if (await settled(t, gen, s => s.exposureMode === 'manual' || hits(s.exposureTime, et) || (iso.iso != null && name !== 'plain' && Math.abs((s.iso ?? -99) - iso.iso) <= 1))) { isManual = true; tuneVariant = goodVariant = name; keepC = c; break; }
      if (gen !== tuneGen) return;
    }
    // none confirmed: put the fullest form the phone takes back and keep it (the plain form has no ISO: leaving it
    // in place reset the ISO and the slider looked dead until a reload). A frameRate-only call would mean auto exposure.
    if (!isManual) {
      tuneVariant = 'unconfirmed';
      for (const [, c] of variants.filter(v => v[0] !== 'plain' || !iso.iso)) {
        if (gen !== tuneGen) return;
        try { await apply(t, c); keepC = c; break; } catch (e) { /* next form */ }
      }
    }
  }
  if (!isManual && !canManual) {
    // iPhone (and Android without manual exposure): 25 fps is the only lever, it keeps the exposure at 1/25-1/50 s
    const tries = IS_IOS ? [{ exact: fps }, { ideal: fps }] : [{ ideal: fps }];
    for (const fr of tries) {
      const c = { ...SIZE, frameRate: fr, ...(zoom.zoom != null ? { advanced: [zoom] } : {}) };
      try { await apply(t, c); keepC = c; break; } catch (e) { /* next try */ }
    }
  }
  if (gen !== tuneGen) return;
  manual = isManual;
  setupControls(caps, canManual);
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
  if (s.exposureMode === 'manual' || (tuneVariant === 'unconfirmed' && hits(s.exposureTime, UNITS_PER_S / shutter))) manual = true;   // applied later than our polling window
  if (manual && s.exposureTime) {
    const want = UNITS_PER_S / shutter;
    text = [`1/${Math.round(UNITS_PER_S / s.exposureTime)} s`, s.iso != null ? `ISO ${Math.round(s.iso)}` : '', fps ? `${fps} fps` : ''].filter(Boolean).join(' · ');
    ok = Math.abs(s.exposureTime - want) <= want * 0.25;
  } else if (IS_IOS) {
    text = `${fps ?? FPS_AUTO} fps mode`;
    ok = !fps || fps <= FPS_AUTO + 1;
  } else {
    text = ['Auto', s.exposureTime ? `1/${Math.round(UNITS_PER_S / s.exposureTime)} s` : '', s.iso != null ? `ISO ${Math.round(s.iso)}` : '', fps ? `${fps} fps` : ''].filter(Boolean).join(' · ');
    ok = false;
  }
  const st = $('#status');
  st.textContent = '';
  const dot = document.createElement('span'); dot.className = 'dot' + (ok ? '' : ' warn'); dot.setAttribute('aria-hidden', 'true');
  const sr = document.createElement('span'); sr.className = 'sr'; sr.textContent = ok ? 'Settings applied: ' : 'Not fully applied: ';
  st.append(dot, sr, text);
  if (s.zoom != null && caps0().zoom && !retuneT && Date.now() - zoomTouchedAt > 2500) setOut('#zoomVal', `${(+s.zoom).toFixed(1).replace(/\.0$/, '')}x`);
  $('#debug').textContent = debugText(s);
}

function debugText(s) {
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  const pick = o => Object.fromEntries(['exposureMode', 'exposureTime', 'iso', 'frameRate', 'zoom', 'width', 'height', 'focusMode', 'whiteBalanceMode', 'exposureCompensation']
    .filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  return `${VERSION ? `HYPERVSN Camera ${VERSION}\n` : ''}settings ${JSON.stringify(pick(s))}\ncaps ${JSON.stringify(pick(caps))}\nmanual ${manual} (${tuneVariant || '-'})  ios ${IS_IOS}  rec ${pickMime() || 'default'}\n${navigator.userAgent}`;
}

async function checkCameras() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    $('#flipBtn').classList.toggle('ghost', cams.length < 2);   // invisible but keeps its slot: record stays centred
  } catch (e) { /* keep the button */ }
}

function blocked(reason) {
  stopCamera();
  const t = $('#blockedT'), p = $('#blockedP');
  if (reason === 'NotAllowedError' || reason === 'SecurityError') {
    t.textContent = 'Camera access is off';
    p.textContent = IN_APP
      ? 'This app blocks the camera. Open the page in Chrome or Safari (menu - Open in browser).'
      : /Android/.test(navigator.userAgent)
        ? 'Allow the camera for your browser: Android Settings - Apps - Chrome (or your browser) - Permissions - Camera - Allow. Then tap Try again.'
        : 'Tap the lock icon next to the address, set Camera to Allow, then reload the page.';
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
  // with a mic track the container needs an audio codec too: try the audio+video forms first
  const list = mic ? ['video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus'] : [];
  for (const m of [...list, 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'])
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
  try { rec = new MediaRecorder(stream, opts); }   // the stream carries the mic track when there is one; mute = track disabled (silent audio)
  catch (e) { try { rec = new MediaRecorder(stream); } catch (e2) { toast('Video could not start.'); return; } }
  recorder = rec; chunks = [];
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  // also runs when the recording ends by itself (camera taken by a call, track ended)
  rec.onstop = () => {
    recUiOff();
    if (recorder === rec) recorder = null;
    if (retuneLater) { retuneLater = false; retune(0); }
    const type = (rec.mimeType || mime || 'video/webm').split(';')[0];
    if (chunks.length) finish(new Blob(chunks, { type }), 'video');
    else toast('Recording failed, please try again.');
    chunks = [];
    if (stopAfterRec) { stopAfterRec = false; stopCamera(); }
  };
  rec.onerror = e => { console.warn('recorder error', e); try { if (rec.state !== 'inactive') rec.stop(); } catch (err) { /* already stopped */ } };
  // Safari writes fragmented mp4 with a timeslice; one chunk at the end is safer (20 s at 8 Mbps is ~20 MB)
  if (IS_IOS) rec.start(); else rec.start(1000);
  setTimeout(keep, 300); setTimeout(keep, 1500);   // starting the recorder can reconfigure the camera
  recT0 = Date.now();
  $('#camera').classList.add('recording');
  $('#recBtn').setAttribute('aria-label', 'Stop recording');
  const rc = $('.rec-cap'); if (rc) rc.textContent = 'Stop';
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
  const rc = $('.rec-cap'); if (rc) rc.textContent = 'Video';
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
    keep();   // the camera ran behind the result screen: make sure it is still on our exposure
  } else {
    await startCamera();
  }
  dropShot();
}

// ---------- animation hooks (visual only) ----------
// button spinner while getUserMedia resolves (the permission prompt can take a while)
function startWithSpinner(e) {
  const b = e.currentTarget;
  b.classList.add('busy');
  Promise.resolve(startCamera()).finally(() => b.classList.remove('busy'));
}
// the viewfinder fades in and the guide locks on once real frames arrive
let hintT = null;
video.addEventListener('playing', () => {
  if (!stream) return;
  const cam = $('#camera'); cam.classList.add('live');
  // the circle hint stays for the first seconds even when the manual panel is up
  cam.classList.add('hint-on'); clearTimeout(hintT); hintT = setTimeout(() => cam.classList.remove('hint-on'), 4000);
});
// tap feedback on Save (a download link gives no signal of its own)
let saveFxT = null;
$('#saveBtn').addEventListener('click', e => {
  const s = e.currentTarget;
  if (!s.getAttribute('href')) return;
  s.classList.remove('done'); void s.offsetWidth; s.classList.add('done');
  s.querySelector('.save-l').textContent = IS_IOS ? 'Save' : 'Saved';
  clearTimeout(saveFxT);
  saveFxT = setTimeout(() => { s.classList.remove('done'); s.querySelector('.save-l').textContent = 'Save'; }, 1800);
});

// manual controls (visual only; the camera logic owns values, ranges and each #...Ctl [hidden]).
// Call paintRanges() after setting a range's value/min/max from code (input events repaint on their own).
function paintRanges() {
  document.querySelectorAll('#zoomRange, #shutterRange, #isoRange').forEach(r => {
    const span = (+r.max - +r.min) || 1;
    r.style.setProperty('--f', String(Math.min(1, Math.max(0, (+r.value - +r.min) / span))));
    const h = r.closest('.hslider');
    if (h && h.classList.contains('detents')) h.dataset.idx = r.value;
    if (r.dataset.default != null) r.closest('.ctl').classList.toggle('is-default', r.value === r.dataset.default);
  });
}
function selectTab(tab) {
  const ctl = document.getElementById(tab.dataset.for);
  if (!ctl) return;
  document.querySelectorAll('#manual .tab[data-for]').forEach(t => t.setAttribute('aria-selected', String(t === tab)));
  document.querySelectorAll('#manual .ctl').forEach(c => c.classList.toggle('sel', c === ctl));
  if (tab.dataset.hint && $('#ctlHint').textContent !== tab.dataset.hint) $('#ctlHint').textContent = tab.dataset.hint;
}
// panel shows when at least one control is available; tabs follow their control; values mirror into the tabs
function syncManual() {   // writes only on change: it runs from a MutationObserver on the same subtree
  let any = false;
  document.querySelectorAll('#manual .tab[data-for]').forEach(t => {
    const off = document.getElementById(t.dataset.for).hidden;
    if (t.hidden !== off) t.hidden = off;
    any = any || !off;
  });
  any = any || !$('#lensTab').hidden;
  if ($('#manual').hidden === any) $('#manual').hidden = !any;
  $('#camera').classList.toggle('has-manual', any);
  const sel = $('#manual .ctl.sel');
  if (any && (!sel || sel.hidden)) selectTab($('#manual .tab[data-for]:not([hidden])'));
  document.querySelectorAll('#manual .tab-v[data-of]').forEach(v => {
    const txt = document.getElementById(v.dataset.of).textContent;
    if (v.textContent !== txt) v.textContent = txt;
  });
  paintRanges();
}
new MutationObserver(syncManual).observe($('#manual'), { subtree: true, attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true });
$('#manual .tabs').addEventListener('click', e => { const t = e.target.closest('.tab[data-for]'); if (t) selectTab(t); });
document.addEventListener('input', e => {
  const r = e.target;
  if (!r.matches || !r.matches('#zoomRange, #shutterRange, #isoRange')) return;
  paintRanges();
  const out = r.id === 'zoomRange' ? $('#zoomVal') : r.closest('.ctl').querySelector('.ctl-cur');
  out.classList.remove('bump'); void out.offsetWidth; out.classList.add('bump');
  if (r.id === 'shutterRange' && r.value === r.dataset.default && navigator.vibrate) navigator.vibrate(8);   // tick when passing 1/50
});
syncManual();

// ---------- manual controls: camera logic ----------
// shutter 1/40..1/60 (5 stops, 1/50 default), ISO phone min..300, zoom if the camera offers it, lens if several
const caps0 = () => (track && track.getCapabilities ? track.getCapabilities() : {});
function setOut(sel, text) { const o = $(sel); if (o && o.textContent !== text) o.textContent = text; }

function setupControls(caps, canManual) {
  const showExp = canManual && (manual || tuneVariant === 'unconfirmed');   // unconfirmed: moving a slider retries
  $('#shutterCtl').hidden = !showExp;
  const isoOk = showExp && !!caps.iso;
  $('#isoCtl').hidden = !isoOk;
  if (isoOk) {
    const r = $('#isoRange'), lo = Math.round(caps.iso.min), hi = Math.max(lo, Math.round(Math.min(ISO_MAX, caps.iso.max)));
    r.min = lo; r.max = hi; r.step = Math.max(1, Math.round(caps.iso.step || 1));
    r.value = String(Math.round(clamp(isoSel ?? lo, { min: lo, max: hi })));
    setOut('#isoVal', r.value);
  }
  const zoomOk = !!(caps.zoom && caps.zoom.max > caps.zoom.min);
  $('#zoomCtl').hidden = !zoomOk;
  if (zoomOk) {
    const r = $('#zoomRange'), s = settings();
    r.min = caps.zoom.min; r.max = Math.min(caps.zoom.max, caps.zoom.min * 10); r.step = caps.zoom.step || 0.1;
    r.value = String(zoomSel ?? s.zoom ?? caps.zoom.min);
    setOut('#zoomVal', `${(+r.value).toFixed(1).replace(/\.0$/, '')}x`);
  }
  paintRanges();
}

// re-apply after a slider settles; tune() carries shutter + ISO + zoom in one constraint set
let retuneT = null;
// while recording the camera is not reconfigured; a slider moved meanwhile is applied when the recording ends
let retuneLater = false;
function retune(ms = 120) { clearTimeout(retuneT); retuneT = setTimeout(() => { retuneT = null; if (!track) return; if (recorder) retuneLater = true; else tune(); }, ms); }

$('#shutterRange').addEventListener('input', e => {
  // smooth 1/40..1/60 in 0.1 steps; within +-0.4 of 1/50 it snaps to exactly 1/50
  let v = +e.target.value;
  if (Math.abs(v - 50) <= 0.4 && v !== 50) { v = 50; e.target.value = '50'; paintRanges(); }
  shutter = v;
  const lbl = `1/${Math.round(shutter)}`;
  setOut('#shutterVal', lbl);
  e.target.setAttribute('aria-valuetext', `${lbl} second`);
  retune();
});
$('#isoRange').addEventListener('input', e => { isoSel = +e.target.value; setOut('#isoVal', String(isoSel)); e.target.setAttribute('aria-valuetext', `ISO ${isoSel}`); retune(); });
$('#zoomRange').addEventListener('input', e => { setZoom(+e.target.value, false); });

function setZoom(z, moveSlider = true) {
  const r = $('#zoomRange');
  if (!Number.isFinite(z)) return;
  z = Math.min(+r.max, Math.max(+r.min, z));
  zoomSel = z; zoomTouchedAt = Date.now();
  r.setAttribute('aria-valuetext', `${z.toFixed(1)} times zoom`);
  if (moveSlider) { r.value = String(z); paintRanges(); }
  setOut('#zoomVal', `${z.toFixed(1).replace(/\.0$/, '')}x`);
  retune(80);
}

// pinch on the viewfinder = camera zoom (the page itself does not scale)
let pinch = null;
const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
$('#camera').addEventListener('touchstart', e => {
  if (e.touches.length !== 2 || $('#zoomCtl').hidden || recorder) return;
  if ([...e.touches].some(t => t.target.closest && t.target.closest('input, button, .panel, .zoom'))) return;
  const d = dist(e.touches);
  if (d > 20) pinch = { d, z: zoomSel ?? +$('#zoomRange').value };
}, { passive: true });
$('#camera').addEventListener('touchmove', e => {
  if (pinch && e.touches.length === 2) setZoom(pinch.z * dist(e.touches) / pinch.d);
}, { passive: true });
$('#camera').addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; }, { passive: true });

// lens: Android Chrome lists each back camera (wide / main / tele) as its own device
async function findLenses() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    backCams = cams.filter(d => /back|rear|environment/i.test(d.label));
  } catch (e) { backCams = []; }
  const show = facing === 'environment' && backCams.length > 1;
  $('#lensTab').hidden = !show;
  if (show) {
    const cur = settings().deviceId;
    const i = Math.max(0, backCams.findIndex(d => d.deviceId === cur));
    setOut('#lensVal', `${i + 1} / ${backCams.length}`);
  }
}
$('#lensTab').addEventListener('click', () => {
  if (starting || recorder || backCams.length < 2) return;
  const cur = settings().deviceId;
  const i = backCams.findIndex(d => d.deviceId === cur);
  lensId = backCams[(i + 1) % backCams.length].deviceId;
  zoomSel = null;   // zoom ranges differ per lens
  startCamera();
});

// ---------- wiring ----------
$('#startBtn').addEventListener('click', startWithSpinner);
$('#retryBtn').addEventListener('click', startWithSpinner);
$('#backBtn').addEventListener('click', () => { stopCamera(); show('landing'); });
$('#recBtn').addEventListener('click', () => (recorder ? stopRec() : startRec()));
$('#photoBtn').addEventListener('click', takePhoto);
// version label (landing + debug panel): one source, version.json - bump it together with the ?v= asset links
let VERSION = '';
fetch('version.json', { cache: 'no-store' }).then(r => r.json()).then(v => {
  VERSION = `v${v.version} · ${v.date}`;
  const el = $('#verLanding'); if (el) el.textContent = `HYPERVSN Camera ${VERSION}`;
}).catch(() => {});
$('#soundBtn').addEventListener('click', toggleSound);
$('#flipBtn').addEventListener('click', () => {
  if (starting || recorder) return;
  facing = facing === 'environment' ? 'user' : 'environment';
  lensId = null; zoomSel = null;
  startCamera();
});
$('#status').addEventListener('click', () => {
  const d = $('#debug'); d.hidden = !d.hidden;
  $('#status').setAttribute('aria-expanded', String(!d.hidden));
  if (!d.hidden) renderStatus();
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
