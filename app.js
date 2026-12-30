// HYPERVSN Camera: films a holographic fan (blades at 750 RPM) with the visitor's own phone.
// Android Chrome: manual exposure 1/50 s, lowest ISO, 30 fps (MediaStreamTrack image-capture constraints).
// iPhone (WebKit): no manual exposure from the web, so the camera is locked to 25 fps, which keeps the exposure long.
// Nothing leaves the phone: photos and videos are blobs, saved or shared through the phone's own share sheet.

const $ = s => document.querySelector(s);
const params = new URLSearchParams(location.search);
const clean = v => (v || '').replace(/[^\w-]/g, '').slice(0, 24);
const EVENT = clean(params.get('d'));
const DEVICE = clean(params.get('device'));
const DEBUG = params.has('debug');
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_ANDROID = /Android/.test(navigator.userAgent);
const IN_APP = /FBAN|FBAV|Instagram|Line\/|Telegram|WhatsApp|LinkedInApp|Snapchat|TikTok/i.test(navigator.userAgent);
const MAX_REC_S = 60;   // APP-2642: up to 60 s, auto stop; tests may shorten it with window.__hvMaxRec (seconds)
const maxRec = () => (window.__hvMaxRec > 0 ? window.__hvMaxRec : MAX_REC_S);
// 60 s at 6 Mbps video + 128 kbps sound is ~46 MB: fine for the phone's memory and for sharing (was 8 Mbps x 20 s)
const VIDEO_BPS = 6000000, AUDIO_BPS = 128000;
// With manual exposure 1/50 s each frame already spans one full blade pass (750 RPM x 4 blades = 50 Hz), so the
// frame rate does not matter for stripes: 30 fps (smooth, US standard), asked as "ideal" (never fails) on every Android
// camera. iPhone web has no manual exposure: there the 25 fps lock is the lever that keeps the exposure long.
const FPS = 30, FPS_AUTO = 25;
const UNITS_PER_S = 10000;   // exposureTime is in 100 microsecond units: 1/50 s = 200
const SIZE = { width: { ideal: 1920 }, height: { ideal: 1080 } };
// shutter: smooth 1/40..1/62 in 0.1 steps (fan RPM drifts: 1/49, 1/59 are needed), snaps to exactly 1/50 within +-0.4;
// the stops 1/40 1/45 1/50 1/55 1/60 1/62 are notches/labels only
const SHUTTER_DEF = 50, SHUTTER_STOPS = [40, 45, 50, 55, 60];   // labels (1/62 is the end of the range, no label)
const ISO_MAX = 200;                 // APP-2642: ISO from the phone's minimum up to 200

const video = $('#preview');
let stream = null, track = null, facing = 'environment', shutter = SHUTTER_DEF, manual = false, starting = null, tuneGen = 0;
let recorder = null, chunks = [], recT0 = 0, recDur = 0, recTimer = null, wakeLock = null, stopAfterRec = false;
let shot = null;   // { blob, url, name, kind, dur, done }
let isoSel = null, zoomSel = null, zoomTouchedAt = 0;   // null = default (lowest ISO, current zoom)
// Front and back keep their own Shutter, ISO, Zoom and open tab for this session (the back camera also its lens, which
// the lens variables below only ever describe). Flip saves the current camera's values and restores the target's;
// a camera used for the first time in the session gets the defaults; one camera never changes the other.
const camState = {};
function saveCamState() { camState[facing] = { shutter, isoSel, zoomSel, selTab }; }
function loadCamState() {
  const s = camState[facing];
  shutter = s ? s.shutter : SHUTTER_DEF; isoSel = s ? s.isoSel : null; zoomSel = s ? s.zoomSel : null;
  selTab = s ? s.selTab : facing === 'environment' ? 'lensTab' : 'shutterTab';   // back: Lens first; front: Shutter
}
// lens: 'wide' (0.5x) or 'std' (1x); null = not decided yet (the first back-camera start picks Wide when the phone has it).
// Wide is either a zoom below 1 on the same camera (lensMode 'zoom') or its own ultra-wide back camera ('device').
let lens = null, lensMode = null, lensId = null, wideId = null, stdId = null, wideZoom = 0.5, backCams = [], restartLens = false;

// ---------- screens + system Back ----------
// No in-app Back button (Android uses the system Back): one history entry is pushed when the camera opens, and
// popstate decides what Back means on each screen. An active recording is never dropped by Back.
let current = 'landing', inApp = false;
// Android: from Start on the page fills the whole screen, no address bar (Alex 115204). The browser allows it on a tap only.
// While it still has to ask for the camera the page waits: Android Chrome leaves full screen for a permission question, and
// the start and blocked screens keep the address bar (the blocked one sends people to its permission icon). Out of it by
// Back or a swipe: the next tap in the camera brings it back, except Share and Save (full screen uses up the tap they need).
const FULL = IS_ANDROID && !!document.fullscreenEnabled && !!document.documentElement.requestFullscreen;
function enterFull() {
  if (!FULL || document.fullscreenElement) return;
  try { Promise.resolve(document.documentElement.requestFullscreen({ navigationUI: 'hide' })).catch(() => {}); } catch (e) { /* the page works without it */ }
}
function leaveFull() {
  if (!FULL || !document.fullscreenElement) return;
  try { Promise.resolve(document.exitFullscreen()).catch(() => {}); } catch (e) { /* already out */ }
}
addEventListener('click', e => {
  if ((current === 'camera' || current === 'result') && !(e.target.closest && e.target.closest('#shareBtn, #saveBtn'))) enterFull();
});
function show(id) {
  current = id;
  if (id === 'landing' || id === 'blocked') leaveFull();
  if (id === 'camera') badSince = 0;   // the shutter verdict counts from here (Retake, start)
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('on', s.id === id));
  if ((id === 'camera' || id === 'result') && !inApp) { inApp = true; rearm(); }
}
// exactly one app entry above the start page: re-arm only when Back has just consumed it
function rearm() { try { if (!(history.state && history.state.hv)) history.pushState({ hv: 1 }, ''); } catch (e) { /* sandboxed */ } }
addEventListener('popstate', () => {
  if (!inApp) return;
  if (dlgOpen()) { rearm(); closeDialog(); return; }
  if (recorder) {
    rearm();
    dialog('Stop recording?', 'Your video is still recording.', [
      { label: 'Keep recording', primary: true },
      { label: 'Stop and keep the video', act: stopRec },
    ]);
    return;
  }
  if (!$('#player').hidden) { rearm(); closePlayer(); return; }
  if (current === 'result') {
    rearm();
    if (shot && !shot.done) dialog('Discard this ' + (shot.kind === 'video' ? 'video' : 'photo') + '?', 'It is not saved yet.', [
      { label: 'Keep it', primary: true },
      { label: 'Discard', act: retake },
    ]);
    else retake();
    return;
  }
  inApp = false;
  stopCamera();
  show('landing');
});

let toastT = null;
function toast(text, ms = 2800) {
  const t = $('#toast'); t.textContent = text; t.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), ms);
}

// ---------- own dialog (no native alert/confirm) ----------
const dlgOpen = () => !$('#dlg').hidden;
function dialog(title, text, buttons) {
  $('#dlgT').textContent = title; $('#dlgP').textContent = text;
  const row = $('#dlgBtns'); row.textContent = '';
  for (const b of buttons) {
    const el = document.createElement('button');
    el.type = 'button'; el.className = 'btn' + (b.primary ? ' primary' : ''); el.textContent = b.label;
    el.addEventListener('click', () => { closeDialog(); if (b.act) b.act(); });
    row.append(el);
  }
  $('#dlg').hidden = false;
  row.firstChild.focus();
}
function closeDialog() { $('#dlg').hidden = true; }

$('#platHint').textContent = IN_APP
  ? 'Tip: open this page in Chrome or Safari (menu - Open in browser). Apps like Instagram or Telegram may block the camera.'
  : IS_IOS
    ? 'iPhone: the browser cannot set the shutter by hand, so we lock the camera to 25 fps. This removes most stripes; in very bright light a few may stay.'
    : '';

// ---------- camera ----------
function stopCamera() {
  if (stream) logL('stopCamera');
  tuneGen++;
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; track = null; video.srcObject = null;
  $('#camera').classList.remove('live');   // animation hook: shimmer until the next frame plays
  releaseWake();
}

// lens event log for testers (press and hold Info): the last 30 lens-related events with ms timestamps
const lensLog = [];
window.__hvLensLog = lensLog;   // read by automated tests
const short = id => (id ? String(id).slice(0, 6) : '-');
function logL(msg) {
  lensLog.push(`${String(Math.round(performance.now())).padStart(7)} ${msg}`);
  if (lensLog.length > 30) lensLog.shift();
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// opening a camera right after closing another one can fail for a moment on Android ("could not start video source"):
// retried up to 3 times with a growing pause
async function gum(c) {
  const want = c.video && c.video.deviceId ? c.video.deviceId.exact : c.video && c.video.facingMode ? JSON.stringify(c.video.facingMode) : '-';
  for (let i = 0; ; i++) {
    logL(`gUM ${i ? `retry ${i} ` : ''}req ${typeof want === 'string' && want.length > 12 ? short(want) : want}${c.audio ? ' +mic' : ''}`);
    try {
      const s = await navigator.mediaDevices.getUserMedia(c);
      const t = s.getVideoTracks()[0], st = t && t.getSettings ? t.getSettings() : {};
      logL(`gUM ok ${short(st.deviceId)} ${t ? t.label.slice(0, 26) : ''}`);
      return s;
    } catch (e) {
      logL(`gUM err ${e.name}: ${String(e.message || '').slice(0, 40)}`);
      if (i < 3 && (e.name === 'NotReadableError' || e.name === 'AbortError' || e.name === 'TrackStartError')) { await sleep(300 * (i + 1)); continue; }
      throw e;
    }
  }
}
let camRetry = 0;
// a lens switch takes ~0.8 s on a phone: freeze the last frame under a dark veil with a spinner at once, until the new
// camera's first frame (or 6 s at most, or an error)
let switchT = null;
function beginSwitch() {
  const sw = $('#switching'), cv = $('#freeze');
  try {
    if (video.videoWidth) { cv.width = video.videoWidth; cv.height = video.videoHeight; cv.getContext('2d').drawImage(video, 0, 0); }
    cv.classList.toggle('mirror', facing === 'user');
  } catch (e) { /* no frame: the veil alone */ }
  if (sw.hidden) logL('overlay on');
  sw.hidden = false;
  clearTimeout(switchT); switchT = setTimeout(endSwitch, 6000);
}
function endSwitch() {
  clearTimeout(switchT);
  const sw = $('#switching'); if (sw.hidden) return;
  sw.hidden = true; logL('overlay off (first frame)');
}
function endSwitchOnFirstFrame() {
  if ($('#switching').hidden) return;
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => endSwitch());
  else video.addEventListener('playing', endSwitch, { once: true });
}
function startCamera() {
  if (starting) return starting;
  $('#flipBtn').disabled = true;
  starting = (async () => {
    const hadStream = !!stream;
    stopCamera();
    badSince = 0; setWarn(false);   // a new camera: its own verdict
    if (facing !== warnFacing) { warnFacing = facing; warnClosed = false; }   // closing it on one camera does not silence the other
    logL(`start ${facing === 'user' ? 'front' : 'back'} lensId ${short(lensId)}${hadStream ? ' (after stop)' : ''}`);
    if (!window.isSecureContext) return blocked('insecure');
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return blocked('nosupport');
    // a back camera labelled "ultra wide" (iPhone, some browsers) is known before opening: start on it directly
    if (lens === null && facing === 'environment' && !lensId) {
      await findLenses();
      if (wideId) { lens = 'wide'; lensMode = 'device'; lensId = wideId; }
    }
    // once per phone: open each back camera briefly to learn what it is (names the lens pills); camera closed meanwhile
    if (facing === 'environment' && !pendingCam) { if (!backCams.length) await findLenses(); if (needProbe()) { logL('probe start'); await probeCams(); logL('probe end'); } }
    try {
      const where = lensId ? { deviceId: { exact: lensId } } : { facingMode: { ideal: facing } };
      const v = { ...where, ...SIZE, frameRate: { ideal: FPS } };
      try { stream = await gum({ audio: AUDIO, video: v }); }
      catch (ea) { if (ea.name === 'OverconstrainedError') throw ea; stream = await gum({ audio: false, video: v }); }   // mic refused or missing: video only
    } catch (e) {
      if (e.name !== 'OverconstrainedError') return blocked(e.name);
      try { stream = await gum({ audio: false, video: { facingMode: facing } }); }
      catch (e2) { return blocked(e2.name); }
    }
    track = stream.getVideoTracks()[0];
    mic = stream.getAudioTracks()[0] || null;
    if (mic) mic.enabled = soundOn;
    renderSound();
    track.addEventListener('ended', () => { if (current === 'camera' && !recorder) toast('The camera stopped. Please reload the page.'); });
    track.addEventListener('unmute', () => setTimeout(keep, 300));   // the camera came back from an interruption
    video.srcObject = stream;
    video.classList.toggle('mirror', facing === 'user');
    endSwitchOnFirstFrame();
    show('camera');   // before play(): Safari may not settle play() on a hidden element
    if (navigator.userActivation && navigator.userActivation.isActive) enterFull();   // the questions are answered and the tap on Start still counts
    renderNotes();
    video.play().catch(() => { /* muted inline video: plays on its own */ });
    holdWake();
    checkCameras();
    refreshStorage();
    await findLenses();
    if (facing === 'environment' && !lensId) stdId = settings().deviceId || stdId;
    await tune();
  })().finally(() => {
    starting = null; $('#flipBtn').disabled = false;
    // the browser handed another camera than the one asked for (it was still busy): one more try
    if (!restartLens && lensId && stream && curCam() && curCam() !== lensId && camRetry < 2) { camRetry++; restartLens = true; logL(`got ${short(curCam())} not ${short(lensId)}: stop all + retry ${camRetry}`); }
    // first ever start (no camera names before the permission): reopen once so the probe can run
    if (!restartLens && !pendingCam && stream && facing === 'environment' && lensMode !== 'zoom' && lensMode !== 'device' && needProbe()) restartLens = true;
    if (restartLens) { restartLens = false; setTimeout(startCamera, 0); return; }   // a queued lens switch / the default Wide camera
    camRetry = 0;
    if (pendingCam) { pendingCam = null; if (lensMode === 'list') renderLensList(); }
  });
  return starting;
}

// ---------- sound: recorded with the video; ON for every new session, kept within the session (Retake, Flip) ----------
// raw room sound: no echo cancelling / noise suppression (they eat music and the fan's hum oddly)
const AUDIO = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };
let mic = null, soundOn = true;
function renderSound() {
  const b = $('#soundBtn');
  const on = !!mic && soundOn;
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', !mic ? 'No microphone - video without sound' : on ? 'Sound on - tap to mute' : 'Sound off - tap to record sound');
  b.querySelector('.s-on').style.display = on ? '' : 'none';
  b.querySelector('.s-off').style.display = on ? 'none' : '';
  b.classList.toggle('off', !on);   // red-tinted glass like v1.20
  $('#recTime').classList.toggle('muted', !on);   // the timer shows a crossed speaker when the clip has no sound
}
function toggleSound() {
  if (!mic) { toast('No microphone access: videos are recorded without sound.'); return; }
  soundOn = !soundOn;
  mic.enabled = soundOn;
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
  const t0 = performance.now();
  logL(`tune start #${gen}`);
  try { await tuneRun(gen, t); } finally { if (gen === tuneGen) tuning = false; logL(`tune end #${gen} ${Math.round(performance.now() - t0)} ms${gen !== tuneGen ? ' (superseded)' : ''}`); }
}
async function tuneRun(gen, t) {
  keepC = null;
  const caps = t.getCapabilities ? t.getCapabilities() : {};
  const canManual = !IS_IOS && caps.exposureMode && caps.exposureMode.includes('manual') && caps.exposureTime;
  const want = canManual || !IS_IOS ? FPS : FPS_AUTO;
  const fps = caps.frameRate ? clamp(want, caps.frameRate) : want;
  let isManual = false;
  tuneVariant = '';
  // the first back-camera start on a phone whose camera zooms below 1x: the recommended Wide lens is that zoom
  if (lens === null && facing === 'environment' && caps.zoom && caps.zoom.min < 0.95) {
    lens = 'wide'; lensMode = 'zoom'; wideZoom = wideOf(caps); zoomSel = wideZoom;
  }
  // zoom rides along in every constraint set (a call without it would reset the zoom, and vice versa)
  const zoom = caps.zoom && zoomSel != null ? { zoom: clamp(zoomSel, zoomLimits(caps)) } : {};
  if (canManual) {
    const et = clamp(UNITS_PER_S / shutter, caps.exposureTime);
    const iso = caps.iso ? { iso: clamp(isoSel ?? caps.iso.min, { min: caps.iso.min, max: Math.max(caps.iso.min, Math.min(ISO_MAX, caps.iso.max)) }) } : {};
    // Chrome reports the new exposure in getSettings() some frames later, so each variant is polled before the next.
    // Variants go from the full set to the plain Image Capture form; separate advanced entries are applied one by one,
    // so an unsupported one (ISO, fps) is skipped without dropping manual exposure.
    const variants = [
      ['full', { ...SIZE, frameRate: { ideal: fps }, advanced: [{ exposureMode: 'manual', exposureTime: et, ...iso, frameRate: fps, ...zoom }] }],
      ['split', { ...SIZE, frameRate: { ideal: fps }, advanced: [{ exposureMode: 'manual' }, { exposureTime: et }, iso, { frameRate: fps }, zoom].filter(o => Object.keys(o).length) }],
      ['plain', { ...SIZE, frameRate: { ideal: fps }, advanced: [{ exposureMode: 'manual', exposureTime: et }, zoom].filter(o => Object.keys(o).length) }],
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
    // iPhone: 25 fps is the only lever, it keeps the exposure at 1/25-1/50 s; Android without manual exposure: 30 fps
    const tries = IS_IOS ? [{ exact: fps }, { ideal: fps }] : [{ ideal: fps }];
    for (const fr of tries) {
      const c = { ...SIZE, frameRate: fr, ...(zoom.zoom != null ? { advanced: [zoom] } : {}) };
      try { await apply(t, c); keepC = c; break; } catch (e) { /* next try */ }
    }
  }
  if (gen !== tuneGen) return;
  // the zoom moved while this tune ran (e.g. pinch on a recording started mid-tune): the kept set follows it
  if (keepC && caps.zoom && zoomSel != null) {
    const z = clamp(zoomSel, zoomLimits(caps));
    if (z !== zoom.zoom) { keepC = withZoom(keepC, z); keepSoon(); }
  }
  manual = isManual;
  setupControls(caps, canManual);
  renderStatus();
  // some phones apply the exposure a few frames later: read the real values back again (the warning itself is decided
  // by judgeWarn() over time, see below)
  setTimeout(() => { if (gen === tuneGen) renderStatus(); }, 700);
}

// Status for testers (debug panel: ?debug or press and hold Info); the user only sees a short warning when the
// phone kept auto exposure (Android).
let statusText = '', statusOk = false;
// The warning shows only after the manual shutter has been off for WARN_AFTER_MS without a break (read every 250 ms);
// a camera call in progress (slider move, tune, camera start) is no verdict and restarts the count, so a re-apply
// never flashes it. It goes away on the first read where the shutter is applied.
const WARN_AFTER_MS = 2000;
let badSince = 0;
function judgeWarn(ok) {
  if (IS_IOS || ok) { badSince = 0; setWarn(false); return; }
  if (tuning || retuneT || starting || recorder || !track || current !== 'camera') { badSince = 0; return; }   // recording: no verdict (the auto exposure while recording must not show at Retake)
  const now = performance.now();
  if (!badSince) badSince = now;
  else if (now - badSince >= WARN_AFTER_MS) setWarn(true);
}
setInterval(() => { if (track && current === 'camera') renderStatus(); }, 250);
window.__hvWarnAfter = WARN_AFTER_MS;   // read by automated tests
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
  statusText = text; statusOk = ok;
  judgeWarn(ok);
  if (s.zoom != null && caps0().zoom && !retuneT && Date.now() - zoomTouchedAt > 2500) setOut('#zoomVal', zlabel(s.zoom));
  if (!$('#debug').hidden) $('#debug').textContent = debugText(s);
}

function pillSelected() {
  const p = $('#lensList:not([hidden]) button[aria-pressed="true"]');
  return p ? short(p.dataset.cam) : $('#lensWide').getAttribute('aria-pressed') === 'true' ? 'wide' : 'std';
}
function debugText(s) {
  const caps = caps0();
  const pick = o => Object.fromEntries(['exposureMode', 'exposureTime', 'iso', 'frameRate', 'zoom', 'width', 'height', 'focusMode', 'whiteBalanceMode', 'exposureCompensation']
    .filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  return `${VERSION ? `HYPERVSN Camera ${VERSION}\n` : ''}${statusOk ? 'OK' : 'NOT APPLIED'}: ${statusText}\n` +
    `settings ${JSON.stringify(pick(s))}\ncaps ${JSON.stringify(pick(caps))}\n` +
    `manual ${manual} (${tuneVariant || '-'})  ios ${IS_IOS}  rec ${pickMime() || 'default'}\n` +
    `lens ${lens || '-'} mode ${lensMode || '-'} wide ${wideId ? 'cam' : lensMode === 'zoom' ? wideZoom + 'x' : 'none'} zoom min ${caps.zoom ? caps.zoom.min : '-'}  back cams:\n${backCams.map(d => { const c = camCaps[d.deviceId]; return `  ${d.label || '?'}${d.deviceId === curCam() ? ' *' : ''}${d.deviceId === stdId ? ' default' : ''}${lensMode === 'list' && getLensMap().names[d.deviceId] ? ' = ' + getLensMap().names[d.deviceId] : ''} ${c ? `focus ${c.ff === true ? 'fixed' : c.ff === false ? 'AF' : '?'}${c.fd ? ` ${c.fd[0]}-${c.fd[1]}` : ''} zoom ${c.z ? c.z.join('-') : '-'} max ${c.res ? c.res.join('x') : '-'}` : '(not opened yet)'}`; }).join('\n') || '  -'}\n` +
    `pill selected ${pillSelected()}  live track ${short(curCam())} ${track ? track.label.slice(0, 26) : '-'}  pending ${short(pendingCam)}\n` +
    `lens log:\n${lensLog.join('\n') || '  -'}\n` +
    `storage free ~${freeBytes == null ? '?' : Math.round(freeBytes / 1e6) + ' MB'}\n${navigator.userAgent}`;
}

async function checkCameras() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    $('#flipBtn').classList.toggle('ghost', cams.length < 2);   // invisible but keeps its slot
  } catch (e) { /* keep the button */ }
}

// Camera refused (NotAllowedError): tell the user exactly where the block is. The Permissions API tells the site-level
// state: 'denied' = the browser remembered a "Block" for this site (Android settings can still say Allowed for the
// browser - seen on a Samsung in a Chrome Custom Tab); 'prompt' = no decision yet, Try again makes the browser ask;
// 'granted' (or no API) = the block is at the phone level (Android Settings - Apps - Chrome - Permissions).
const BROWSER = /SamsungBrowser/.test(navigator.userAgent) ? 'Samsung Internet' : /Chrome|CriOS/.test(navigator.userAgent) ? 'Chrome' : 'your browser';
const ARROW = ' → ';
async function permState(name) {
  try { return (await navigator.permissions.query({ name })).state; } catch (e) { return ''; }   // '' = cannot tell
}
function blockedText(title, text, steps) {
  $('#blockedT').textContent = title;
  $('#blockedP').textContent = text;
  const how = $('#how'), ol = $('#howList');
  ol.textContent = '';
  (steps || []).forEach(s => { const li = document.createElement('li'); li.textContent = s; ol.append(li); });
  how.hidden = !(steps && steps.length);
  how.open = false;
}
let blockReason = '', blockKind = '';
function blocked(reason) {
  endSwitch();
  stopCamera();
  blockReason = reason; blockKind = '';
  if (reason === 'NotAllowedError' || reason === 'SecurityError') {
    if (IN_APP) blockedText('Camera access is off', 'This app blocks the camera. Open the page in Chrome or Safari (menu - Open in browser).');
    else {
      blockedText('Camera access is off', 'Checking where the camera is blocked...');
      explainBlock();
    }
  } else if (reason === 'insecure') {
    blockedText('Secure link needed', 'The camera only works on an https:// address. Scan the QR code again.');
  } else if (reason === 'nosupport') {
    blockedText('Camera not available', 'This browser cannot use the camera. Open the page in Chrome or Safari.');
  } else {
    blockedText('Camera not available', 'The camera could not start. Close other apps that use it, then try again.');
  }
  show('blocked');
}
async function explainBlock() {
  const cam = await permState('camera'), micSt = await permState('microphone');
  if (current !== 'blocked' || !/NotAllowed|Security/.test(blockReason)) return;
  const site = location.hostname || 'this site';
  if (cam === 'denied') {
    blockKind = 'site';
    blockedText(`${BROWSER === 'your browser' ? 'The browser' : BROWSER} blocked the camera for this site`,
      `${BROWSER === 'your browser' ? 'The browser' : BROWSER} remembered "Block" for ${site}${micSt === 'denied' ? ' (camera and microphone)' : ''}. Allow it for this site, then tap Try again.`,
      [`If you see an X at the top: tap ⋮ (top right)${ARROW}Open in ${BROWSER === 'your browser' ? 'the browser' : BROWSER}.`,
        'Tap the icon left of the address.',
        'Tap Permissions (or Site settings).',
        `Camera and Microphone${ARROW}Allow (or Reset permissions).`,
        'Come back and tap Try again.']);
  } else if (cam === 'prompt') {
    blockKind = 'prompt';
    blockedText('Allow the camera', `Tap Try again, then tap Allow when ${BROWSER === 'your browser' ? 'the browser' : BROWSER} asks for the camera and microphone.`,
      ['Tap Try again.', `${BROWSER === 'your browser' ? 'The browser' : BROWSER} asks to use your camera and microphone.`, 'Tap Allow.']);
  } else if (IS_ANDROID) {
    blockKind = 'phone';
    blockedText('Camera access is off', `Your phone blocks the camera for ${BROWSER}. Allow it in Android Settings, then come back here.`,
      ['Open Android Settings.', `Apps${ARROW}${BROWSER === 'your browser' ? 'your browser' : BROWSER}.`, `Permissions${ARROW}Camera${ARROW}Allow (and Microphone for sound).`, 'Come back here - the camera starts by itself, or tap Try again.']);
  } else {
    blockKind = 'other';
    blockedText('Camera access is off', 'This page needs the camera. Tap the lock icon next to the address, set Camera to Allow, then reload the page.');
  }
}
// back from the settings (visibilitychange / focus): if the camera is allowed now, start it without another tap;
// otherwise refresh the explanation (the state may have changed meanwhile)
let recheckAt = 0;
async function recheckPermission() {
  if (current !== 'blocked' || starting || !/NotAllowed|Security/.test(blockReason) || IN_APP) return;
  if (Date.now() - recheckAt < 1200) return;   // focus + visibilitychange arrive together
  recheckAt = Date.now();
  const cam = await permState('camera');
  if (current !== 'blocked' || starting) return;
  if (cam === 'granted') startCamera();   // a phone-level block still in place just shows this screen again
  else explainBlock();
}
addEventListener('focus', recheckPermission);

// keep the screen awake while filming
async function holdWake() {
  try {
    if (!('wakeLock' in navigator) || wakeLock) return;
    const lock = await navigator.wakeLock.request('screen');
    if (stream) wakeLock = lock; else lock.release().catch(() => {});   // the camera stopped while we waited
  } catch (e) { wakeLock = null; }
}
function releaseWake() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }

// ---------- storage: approximate (the browser's quota for this page, not the exact free space on the phone) ----------
let freeBytes = null;
const NEED_BYTES = MAX_REC_S * (VIDEO_BPS + AUDIO_BPS) / 8 * 1.1;   // one full 60 s clip, ~50 MB
async function refreshStorage() {
  try {
    const e = await navigator.storage.estimate();
    if (e && e.quota) freeBytes = Math.max(0, e.quota - (e.usage || 0));
  } catch (err) { freeBytes = null; }   // not available: no check
}

// ---------- record / photo ----------
function pickMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  // with a mic track the container needs an audio codec too: try the audio+video forms first
  const list = mic ? ['video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus'] : [];
  for (const m of [...list, 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'])
    if (MediaRecorder.isTypeSupported(m)) return m;
  return '';
}
const buzz = ms => { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) { /* no haptics */ } };
const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// ---------- mp4: a full index before saving ----------
// Chrome records mp4 in fragments: the header holds the length of the first fragment only (about 3 s on a phone), the
// gallery shows that as the video's length (Alex 114917). The picture and sound stay byte for byte as recorded, behind a
// new header with the full length and an index of every frame. null = not such a file, or anything unexpected in it: the
// recording is then saved as it came.
async function mp4Index(blob) {
  const need = (ok, why) => { if (!ok) throw new Error('mp4: ' + why); };
  const str = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  const u64 = (v, o) => v.getUint32(o) * 4294967296 + v.getUint32(o + 4);
  // the boxes inside [o, end) of a view: { t: type, o: the content's start, e: the end, b: the box's start }
  const boxes = (v, o, end) => {
    const out = [];
    while (o + 8 <= end) {
      let n = v.getUint32(o), h = 8;
      if (n === 1) { n = u64(v, o + 8); h = 16; } else if (n === 0) n = end - o;
      need(n >= h && o + n <= end, 'box size');
      out.push({ t: str(v, o + 4), b: o, o: o + h, e: o + n });
      o += n;
    }
    return out;
  };
  const one = (list, t) => { const x = list.find(k => k.t === t); need(x, 'no ' + t); return x; };

  // the top level, read piece by piece (the video data itself is not loaded)
  let at = 0, moov = null; const moofs = [];
  while (at + 8 <= blob.size) {
    const hv = new DataView(await blob.slice(at, at + 16).arrayBuffer());
    let n = hv.getUint32(0); const t = str(hv, 4);
    if (n === 1) n = u64(hv, 8); else if (n === 0) n = blob.size - at;
    need(n >= 8 && at + n <= blob.size, 'top box size');
    if (t === 'moov' || t === 'moof') {
      const v = new DataView(await blob.slice(at, at + n).arrayBuffer());
      if (t === 'moov') moov = v; else moofs.push({ v, at });
    }
    at += n;
  }
  if (!moov || !moofs.length) return null;   // an ordinary mp4 already

  const mv = boxes(moov, 8, moov.byteLength), tracks = new Map();
  for (const tr of mv.filter(x => x.t === 'trak')) {
    const k = boxes(moov, tr.o, tr.e), tkhd = one(k, 'tkhd'), mdia = one(k, 'mdia'), md = boxes(moov, mdia.o, mdia.e);
    const mdhd = one(md, 'mdhd'), hdlr = one(md, 'hdlr'), minf = one(md, 'minf'), mi = boxes(moov, minf.o, minf.e), stbl = one(mi, 'stbl');
    need(!k.some(x => x.t === 'edts'), 'edit list');
    const id = moov.getUint32(tkhd.o + (moov.getUint8(tkhd.o) ? 20 : 12));
    tracks.set(id, { id, tkhd, mdhd, hdlr, mi, stsd: one(boxes(moov, stbl.o, stbl.e), 'stsd'), video: str(moov, hdlr.o + 8) === 'vide',
      scale: moov.getUint32(mdhd.o + (moov.getUint8(mdhd.o) ? 20 : 12)), size: [], dur: [], cts: [], key: [], chunks: [], start: 0, end: 0, trex: null });
  }
  const mvex = one(mv, 'mvex');
  for (const x of boxes(moov, mvex.o, mvex.e)) if (x.t === 'trex') {
    const t = tracks.get(moov.getUint32(x.o + 4)); if (t) t.trex = [8, 12, 16, 20].map(d => moov.getUint32(x.o + d));   // description, duration, size, flags
  }
  for (const { v, at: base } of moofs) for (const tf of boxes(v, 8, v.byteLength).filter(x => x.t === 'traf')) {
    const k = boxes(v, tf.o, tf.e), hd = one(k, 'tfhd'), fl = v.getUint32(hd.o) & 0xffffff, t = tracks.get(v.getUint32(hd.o + 4));
    need(t && t.trex, 'track');
    let o = hd.o + 8, from = base, [desc, dDur, dSize, dFlags] = t.trex;
    if (fl & 1) { from = u64(v, o); o += 8; } else need(fl & 0x20000, 'data base');
    if (fl & 2) { desc = v.getUint32(o); o += 4; }
    if (fl & 8) { dDur = v.getUint32(o); o += 4; }
    if (fl & 16) { dSize = v.getUint32(o); o += 4; }
    if (fl & 32) dFlags = v.getUint32(o);
    need(desc === 1, 'sample description');
    const td = k.find(x => x.t === 'tfdt');
    if (td) {
      const dt = v.getUint8(td.o) ? u64(v, td.o + 4) : v.getUint32(td.o + 4);
      if (!t.size.length) t.start = t.end = dt;
      else if (dt !== t.end) {   // the fragment starts later or earlier than the one before ended: its last frame takes the difference
        const last = t.dur[t.dur.length - 1] + dt - t.end;
        need(last >= 0, 'times go back'); t.dur[t.dur.length - 1] = last; t.end = dt;
      }
    }
    let pos = null;
    for (const r of k.filter(x => x.t === 'trun')) {
      const ver = v.getUint8(r.o), f = v.getUint32(r.o) & 0xffffff, n = v.getUint32(r.o + 4); let p = r.o + 8, first = null;
      if (f & 1) { pos = from + v.getInt32(p); p += 4; }
      need(pos !== null, 'no data offset');
      if (f & 4) { first = v.getUint32(p); p += 4; }
      if (!n) continue;
      t.chunks.push({ at: pos, n });
      for (let i = 0; i < n; i++) {
        let d = dDur, s = dSize, g = i === 0 && first !== null ? first : dFlags, c = 0;
        if (f & 0x100) { d = v.getUint32(p); p += 4; }
        if (f & 0x200) { s = v.getUint32(p); p += 4; }
        if (f & 0x400) { g = v.getUint32(p); p += 4; }
        if (f & 0x800) { c = ver ? v.getInt32(p) : v.getUint32(p); p += 4; }
        t.size.push(s); t.dur.push(d); t.cts.push(c); t.key.push(!(g & 0x10000)); t.end += d; pos += s;
      }
      need(pos <= blob.size, 'data past the end');
    }
  }
  const list = [...tracks.values()].filter(t => t.size.length);
  need(list.some(t => t.video), 'no video');

  // the new header
  const bytes = (v, x) => new Uint8Array(v.buffer.slice(x.b, x.e));
  const box = (t, ...parts) => {
    const n = 8 + parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n); let o = 8;
    new DataView(out.buffer).setUint32(0, n); for (let i = 0; i < 4; i++) out[4 + i] = t.charCodeAt(i);
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const nums = a => { const v = new DataView(new ArrayBuffer(a.length * 4)); a.forEach((x, i) => v.setUint32(i * 4, x >>> 0)); return new Uint8Array(v.buffer); };
  const runs = a => { const out = []; for (const x of a) if (out.length && out[out.length - 1][1] === x) out[out.length - 1][0]++; else out.push([1, x]); return out; };
  // a header box with its duration written in (d32 / d64: where it is in version 0 / 1)
  const timed = (x, d32, d64, val) => {
    const b = bytes(moov, x), v = new DataView(b.buffer), h = x.o - x.b;
    if (b[h]) { v.setUint32(h + d64, Math.floor(val / 4294967296)); v.setUint32(h + d64 + 4, val >>> 0); } else v.setUint32(h + d32, val);
    return b;
  };
  const mvhd = one(mv, 'mvhd'), scale = moov.getUint32(mvhd.o + (moov.getUint8(mvhd.o) ? 20 : 12));
  const zero = Math.min(...list.map(t => t.start / t.scale));   // the first picture or sound is the file's 0:00
  for (const t of list) {
    t.wait = Math.round((t.start / t.scale - zero) * scale);
    t.play = Math.round((t.end - t.start) / t.scale * scale);
  }
  const header = shift => {
    const traks = list.map(t => {
      const cts = runs(t.cts), stsc = [];
      t.chunks.forEach((c, i) => { if (!i || c.n !== t.chunks[i - 1].n) stsc.push(i + 1, c.n, 1); });
      const keys = t.key.flatMap((k, i) => (k ? [i + 1] : []));
      const stbl = box('stbl', bytes(moov, t.stsd),
        box('stts', nums([0, runs(t.dur).length, ...runs(t.dur).flat()])),
        ...(t.cts.some(Boolean) ? [box('ctts', nums([t.cts.some(c => c < 0) ? 0x1000000 : 0, cts.length, ...cts.flat()]))] : []),
        ...(t.video && keys.length < t.key.length ? [box('stss', nums([0, keys.length, ...keys]))] : []),
        box('stsc', nums([0, stsc.length / 3, ...stsc])),
        box('stsz', nums([0, 0, t.size.length, ...t.size])),
        box('stco', nums([0, t.chunks.length, ...t.chunks.map(c => c.at + shift)])));
      const minf = box('minf', ...t.mi.filter(x => x.t !== 'stbl').map(x => bytes(moov, x)), stbl);
      const wait = t.wait ? [box('edts', box('elst', nums([0, 2, t.wait, -1, 0x10000, t.play, 0, 0x10000])))] : [];
      return box('trak', timed(t.tkhd, 20, 28, t.wait + t.play), ...wait, box('mdia', timed(t.mdhd, 16, 24, t.end - t.start), bytes(moov, t.hdlr), minf));
    });
    return box('moov', timed(mvhd, 16, 24, Math.max(...list.map(t => t.wait + t.play))), ...traks);
  };
  const ftyp = box('ftyp', new TextEncoder().encode('isom'), nums([512]), new TextEncoder().encode('isomiso2avc1mp41'));
  const shift = ftyp.length + header(0).length + 8;   // the whole recording follows as this file's data, its offsets moved by this much
  need(shift + blob.size < 4294967296, 'too long');
  const mdat = new Uint8Array(8); new DataView(mdat.buffer).setUint32(0, blob.size + 8); mdat.set([109, 100, 97, 116], 4);
  return new Blob([ftyp, header(shift), mdat, blob], { type: blob.type });
}
// never lets a clip wait or get lost: after 5 s, or on any error, the recording as it came
async function withIndex(blob) {
  if (!blob.type.includes('mp4')) return blob;
  try { return await Promise.race([mp4Index(blob), new Promise((ok, no) => setTimeout(() => no(new Error('mp4: took too long')), 5000))]) || blob; }
  catch (e) { console.warn('saved without the index:', e.message); return blob; }
}

let recStarting = false;
async function startRec() {
  if (!stream || recStarting) return;
  if (!window.MediaRecorder) { toast('Video is not supported in this browser. Use the photo button.'); return; }
  if (freeBytes != null && freeBytes < NEED_BYTES) {
    dialog('Not Enough Storage', "Your device doesn't have enough free storage to record a video. Please free up some space and try again.", [{ label: 'OK', primary: true }]);
    refreshStorage();
    return;
  }
  recStarting = true;
  const locked = await lockTurn();
  recStarting = false;
  if (!stream || recorder || current !== 'camera') { unlockTurn(); return; }   // left the camera meanwhile
  const mime = pickMime();
  const opts = { videoBitsPerSecond: VIDEO_BPS, audioBitsPerSecond: AUDIO_BPS };
  if (mime) opts.mimeType = mime;
  let rec;
  const src = recordStream(locked);   // front camera: a mirrored copy of the picture (+ the same mic track)
  try { rec = new MediaRecorder(src, opts); }   // the stream carries the mic track when there is one; mute = track disabled (silent audio)
  catch (e) { try { rec = new MediaRecorder(src); } catch (e2) { if (mirrorStop) mirrorStop(); unlockTurn(); toast('Video could not start.'); return; } }
  recorder = rec; chunks = [];
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  // also runs when the recording ends by itself (camera taken by a call, track ended)
  rec.onstop = async () => {
    if (mirrorStop) mirrorStop();
    unlockTurn();
    if (!recDur) recDur = (Date.now() - recT0) / 1000;
    const dur = recDur;
    recUiOff();
    const type = (rec.mimeType || mime || 'video/webm').split(';')[0];
    const clip = chunks.length ? await withIndex(new Blob(chunks, { type })) : null;   // recorder is still set: nothing else starts meanwhile
    if (recorder === rec) recorder = null;
    if (retuneLater) { retuneLater = false; retune(0); }
    if (clip) finish(clip, 'video', dur);
    else toast('Recording failed, please try again.');
    chunks = [];
    if (dlgOpen()) closeDialog();
    if (stopAfterRec) { stopAfterRec = false; stopCamera(); }
  };
  rec.onerror = e => { console.warn('recorder error', e); try { if (rec.state !== 'inactive') rec.stop(); } catch (err) { /* already stopped */ } };
  // Safari writes fragmented mp4 with a timeslice; one chunk at the end is safer
  if (IS_IOS) rec.start(); else rec.start(1000);
  recWide = isWide();
  buzz(30);
  setTimeout(keep, 300); setTimeout(keep, 1500);   // starting the recorder can reconfigure the camera
  recT0 = Date.now(); recDur = 0;
  const max = maxRec();
  $('#camera').classList.add('recording');
  $('#recBtn').setAttribute('aria-label', 'Stop recording');
  $('.rec-cap').textContent = 'Stop';
  $('#recTime').hidden = false; $('#recClock').textContent = clock(0);
  const ring = $('#recBtn .prog circle');
  ring.style.strokeDashoffset = '100';
  recTimer = setInterval(() => {
    const el = (Date.now() - recT0) / 1000;
    $('#recClock').textContent = clock(Math.min(el, max));
    ring.style.strokeDashoffset = String(100 * (1 - Math.min(1, el / max)));   // clockwise from 12 o'clock
    if (el >= max) stopRec();
  }, 200);
}

// One clip = one picture size. With auto-rotate on, Android turns the page together with the phone and the camera track
// swaps its width and height in the middle of the recording: the file then freezes and breaks up at that moment (Alex
// 115965). So while recording the page does not turn (the lock is allowed in full screen only), as in the phone's own
// camera app; where the lock is refused the recorder gets a canvas of a fixed size instead of the track.
let turnLocked = false;
async function lockTurn() {
  const o = screen.orientation;
  if (!IS_ANDROID || !o || !o.lock) return false;
  try {
    await Promise.race([o.lock(o.type), new Promise((_, no) => setTimeout(() => no(new Error('lock: no answer')), 500))]);
    turnLocked = true;
  } catch (e) { logL(`turn lock refused: ${e.message}`); }
  return turnLocked;
}
function unlockTurn() { turnLocked = false; try { if (IS_ANDROID && screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) { /* nothing was locked */ } }

// The front-camera preview is mirrored by CSS, the camera track itself is not: for the front camera the recorder gets a
// canvas copy drawn mirrored on every new camera frame (30 fps), with the same mic track (mute keeps working). The
// exposure logic keeps working on the real camera track. Back camera: the track as is, when the page cannot turn.
// The canvas keeps the size and the direction of the first frame: a page turned meanwhile is turned back in the clip.
let mirrorStop = null;
function recordStream(locked) {
  const c = document.createElement('canvas'), mirror = facing === 'user';
  if ((!mirror && (!IS_ANDROID || locked)) || !video.videoWidth || !c.captureStream) return stream;
  c.width = video.videoWidth; c.height = video.videoHeight;
  const g = c.getContext('2d'), angle = () => (screen.orientation && screen.orientation.angle) || 0, a0 = angle();
  const out = c.captureStream(FPS);
  let on = true, oddSince = 0;
  const next = () => { if (on) { if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(draw); else requestAnimationFrame(draw); } };
  const draw = () => {
    if (!on) return;
    const w = video.videoWidth, h = video.videoHeight, swapped = (w > h) !== (c.width > c.height);
    let turn = (angle() - a0 + 360) % 360;
    if (swapped !== (turn % 180 !== 0)) {   // the page and the camera do not turn at the same instant: the last good frame stays
      if (!oddSince) oddSince = performance.now();
      if (performance.now() - oddSince < 700) return next();
      turn = swapped ? 90 : 0;   // a phone whose camera does not follow the page
    } else oddSince = 0;
    const k = swapped ? Math.min(c.width / h, c.height / w) : Math.min(c.width / w, c.height / h);
    g.setTransform(1, 0, 0, 1, c.width / 2, c.height / 2);
    g.rotate(turn * Math.PI / 180); g.scale(mirror ? -k : k, k);
    g.drawImage(video, -w / 2, -h / 2, w, h);
    next();
  };
  draw();
  mirrorStop = () => { on = false; out.getTracks().forEach(t => t.stop()); mirrorStop = null; };
  return new MediaStream([...out.getVideoTracks(), ...stream.getAudioTracks()]);
}
// the lock is lost with full screen (Back, a swipe). If the page then really turns, a clip taken straight from the camera
// ends there, whole: a second picture size would break it
let recWide = false;
const isWide = () => !!(screen.orientation && screen.orientation.type.startsWith('landscape'));
if (IS_ANDROID && screen.orientation && screen.orientation.addEventListener) screen.orientation.addEventListener('change', () => {
  if (recorder && recorder.state === 'recording' && !mirrorStop && isWide() !== recWide) { stopRec(); toast('The phone was turned: recording stopped.'); }
});

function recUiOff() {
  clearInterval(recTimer); recTimer = null;
  $('#camera').classList.remove('recording');
  $('#recBtn').setAttribute('aria-label', 'Record video');
  $('.rec-cap').textContent = 'Video';
  $('#recTime').hidden = true;
  const ring = $('#recBtn .prog circle'); if (ring) ring.style.strokeDashoffset = '100';
}

function stopRec() {
  if (!recorder) return;
  recDur = Math.min((Date.now() - recT0) / 1000, maxRec());
  buzz(20);
  recUiOff();
  if (recorder.state !== 'inactive') recorder.stop();   // onstop builds the clip
}

function takePhoto() {
  if (!stream || !video.videoWidth || recorder) return;   // recorder: the clip just stopped is on its way to the result screen
  // a frame from the live video keeps the tuned exposure (ImageCapture.takePhoto resets it on some phones)
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  const g = c.getContext('2d');
  if (facing === 'user') g.setTransform(-1, 0, 0, 1, c.width, 0);   // front camera: saved mirrored, exactly as previewed
  g.drawImage(video, 0, 0);
  const f = $('#flash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go');
  c.toBlob(b => { if (b) finish(b, 'photo', 0, c.width / c.height); else toast('Photo failed, please try again.'); }, 'image/jpeg', 0.92);
}

function fileName(kind, type) {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const ext = kind === 'photo' ? 'jpg' : (type.includes('mp4') ? 'mp4' : 'webm');
  return ['hypervsn', EVENT, DEVICE, stamp].filter(Boolean).join('-') + '.' + ext;
}

// ---------- result ----------
// the camera keeps running behind the result screen: Retake then needs no new getUserMedia (iOS may re-prompt)
const PLAY_SVG = '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12.5-7.5z"/></svg>';
function finish(blob, kind, dur = 0, ar = 0) {
  dropShot();
  shot = { blob, kind, dur, done: false, url: URL.createObjectURL(blob), name: fileName(kind, blob.type) };
  const m = $('#media');
  let card;
  if (kind === 'video') {
    // no autoplay: the first frame with a Play icon and the length; a tap opens the full-screen player
    card = document.createElement('button');
    card.type = 'button'; card.className = 'thumb'; card.setAttribute('aria-label', `Play your video, ${Math.round(dur)} seconds`);
    const v = document.createElement('video');
    Object.assign(v, { muted: true, playsInline: true, preload: 'auto', src: shot.url + '#t=0.001' });
    v.setAttribute('playsinline', ''); v.setAttribute('aria-hidden', 'true'); v.tabIndex = -1;
    v.addEventListener('loadedmetadata', () => { if (v.videoWidth) card.style.setProperty('--ar', String(v.videoWidth / v.videoHeight)); });
    const play = document.createElement('span'); play.className = 'play-ico'; play.innerHTML = PLAY_SVG;
    const d = document.createElement('span'); d.className = 'dur'; d.textContent = mmss(Math.max(1, Math.round(dur)));
    card.append(v, play, d);
    card.addEventListener('click', openPlayer);
  } else {
    // the picture in its own proportions; no viewer, a tap does nothing
    card = document.createElement('div'); card.className = 'thumb';
    if (ar) card.style.setProperty('--ar', String(ar));
    const img = document.createElement('img'); img.src = shot.url; img.alt = 'Your photo';
    card.append(img);
  }
  m.append(card);
  const isV = kind === 'video';
  $('#resultTitle').textContent = isV ? 'Your video is ready!' : 'Your photo is ready!';
  $('#shareL').textContent = isV ? 'Share video' : 'Share';
  $('#retakeL').textContent = isV ? 'Record again' : 'Retake';
  const save = $('#saveBtn'); save.href = shot.url; save.download = shot.name;
  save.classList.remove('done'); save.querySelector('.save-l').textContent = saveLabel();
  let canShare = false;
  try { canShare = !!(navigator.canShare && navigator.canShare({ files: [toFile()] })); } catch (e) { canShare = false; }
  $('#shareBtn').hidden = !canShare;
  save.classList.toggle('primary', !canShare);
  $('#saveHint').textContent = !IS_IOS ? ''
    : canShare ? (isV ? 'Tap Share, then "Save Video" to keep it in Photos.' : 'Tap Share, then "Save Image" to keep it in Photos.')
    : 'To keep it, open this page in Safari, or press and hold the picture to save it.';
  video.pause();
  show('result');
  refreshStorage();
}
const saveLabel = () => (shot && shot.kind === 'video' ? 'Save to Gallery' : 'Save');

function toFile() { return new File([shot.blob], shot.name, { type: shot.blob.type }); }

function dropShot() {
  closePlayer();
  if (shot) URL.revokeObjectURL(shot.url);
  shot = null;
  $('#media').textContent = '';
  $('#saveBtn').removeAttribute('href');
}

async function share() {
  if (!shot) return;
  try { await navigator.share({ files: [toFile()], title: 'HYPERVSN' }); shot.done = true; }
  catch (e) { if (e.name !== 'AbortError') toast('Sharing failed. Use Save instead.'); }
}

// Retake / Record again: back to the same camera with the same Lens, Shutter, ISO (nothing is reset)
async function retake() {
  closeDialog();
  badSince = 0;
  if (stream && track && track.readyState === 'live') {
    show('camera');
    renderNotes();
    video.play().catch(() => {});
    holdWake();
    keep();   // the camera ran behind the result screen: make sure it is still on our exposure
  } else {
    await startCamera();
  }
  dropShot();
}

// ---------- full-screen player ----------
const pv = $('#pv'), player = $('#player');
const pvDur = () => (Number.isFinite(pv.duration) && pv.duration > 0 ? pv.duration : (shot ? shot.dur : 0));   // Chrome's webm has no duration
function pvPaint() {
  const d = pvDur(), t = Math.min(pv.currentTime || 0, d || 0);
  const f = d ? t / d : 0;
  const s = $('#pvSeek'); if (!pvSeeking) s.value = String(Math.round(f * 1000)); s.style.setProperty('--f', String(+s.value / 1000));
  $('#pvTime').textContent = `${mmss(t)} / ${mmss(Math.round(d))}`;
  player.classList.toggle('paused', pv.paused);
  player.classList.toggle('muted', pv.muted);
  $('#pvPlay').setAttribute('aria-label', pv.paused ? 'Play' : 'Pause');
  $('#pvMute').setAttribute('aria-pressed', String(pv.muted));
}
let pvSeeking = false;
function openPlayer() {
  if (!shot || shot.kind !== 'video') return;
  player.hidden = false;
  pv.src = shot.url; pv.muted = false; pv.currentTime = 0;
  pv.play().catch(() => { pv.muted = true; pv.play().catch(() => {}); pvPaint(); });
  pvPaint();
  $('#pvClose').focus();
}
function closePlayer() {
  if (player.hidden) return;
  pv.pause(); pv.removeAttribute('src'); pv.load();
  player.hidden = true;
}
['timeupdate', 'play', 'pause', 'ended', 'volumechange', 'loadedmetadata'].forEach(ev => pv.addEventListener(ev, pvPaint));
const pvToggle = () => { if (pv.paused || pv.ended) pv.play().catch(() => {}); else pv.pause(); };
$('#pvPlay').addEventListener('click', pvToggle);
pv.addEventListener('click', pvToggle);
$('#pvMute').addEventListener('click', () => { pv.muted = !pv.muted; });
$('#pvClose').addEventListener('click', closePlayer);
$('#pvSeek').addEventListener('input', e => {
  pvSeeking = true;
  const d = pvDur(); if (d) pv.currentTime = (+e.target.value / 1000) * d;
  pvPaint();
});
$('#pvSeek').addEventListener('change', () => { pvSeeking = false; });

// ---------- tip banner, Info, auto-exposure warning ----------
// the tip shows at every new session; closed stays closed for the session (Retake too), Info opens it again
let bannerOn = 'auto', warnOn = false, warnClosed = false, warnFacing = 'environment';   // 'auto' = shown in portrait, in landscape only via Info
const landscape = () => matchMedia('(orientation: landscape) and (max-height: 560px)').matches;
function renderNotes() {
  setTimeout(() => $('#infoBtn').setAttribute('aria-expanded', String(!$('#banner').hidden)), 0);
  $('#banner').hidden = !(bannerOn === true || (bannerOn === 'auto' && !landscape()));
  $('#warn').hidden = !(warnOn && !warnClosed);
}
function setWarn(on) { if (warnOn !== on) { warnOn = on; renderNotes(); } }
$('#bannerX').addEventListener('click', () => { bannerOn = false; renderNotes(); });
// ... and on the first touch of a setting slider (the visitor has found the settings)
['#shutterRange', '#isoRange'].forEach(sel => $(sel).addEventListener('pointerdown', () => { if (!$('#banner').hidden) { bannerOn = false; renderNotes(); } }));
$('#warnX').addEventListener('click', () => { warnClosed = true; renderNotes(); });
// Info: tap = the tip; press and hold = the tester panel (camera values)
let infoHoldT = null, infoHeld = false;
$('#infoBtn').addEventListener('pointerdown', () => {
  infoHeld = false; clearTimeout(infoHoldT);
  infoHoldT = setTimeout(() => { infoHeld = true; toggleDebug(); buzz(10); }, 650);
});
['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => $('#infoBtn').addEventListener(ev, () => clearTimeout(infoHoldT)));
$('#infoBtn').addEventListener('contextmenu', e => e.preventDefault());
$('#infoBtn').addEventListener('click', () => {
  if (infoHeld) { infoHeld = false; return; }
  bannerOn = $('#banner').hidden; renderNotes();
});
addEventListener('resize', renderNotes);
function toggleDebug(force) {
  const d = $('#debug'); d.hidden = force != null ? !force : !d.hidden;
  if (!d.hidden) d.textContent = debugText(settings());
}

// ---------- settings panel: Lens | Shutter | ISO ----------
// Call paintRanges() after setting a range's value/min/max from code (input events repaint on their own).
function paintRanges() {
  document.querySelectorAll('#zoomRange, #shutterRange, #isoRange').forEach(r => {
    const span = (+r.max - +r.min) || 1;
    const f = String(Math.min(1, Math.max(0, (+r.value - +r.min) / span)));
    r.style.setProperty('--f', f);
    if (r.id === 'zoomRange') r.parentElement.style.setProperty('--f', f);
    const h = r.closest('.hslider');
  });
}
// A finger tap that slides 10-20 px is taken by the browser as a swipe and no click fires. Pills and tabs therefore act
// on pointerup when the finger goes up inside the element it went down on (slide <= 20 px); the click that may follow
// is ignored for 500 ms (keyboard clicks still act).
function onTap(root, sel, act, tag) {
  let down = null, lastAct = 0;
  root.addEventListener('pointerdown', e => {
    const el = e.target.closest && e.target.closest(sel);
    down = el && root.contains(el) ? { el, x: e.clientX, y: e.clientY, id: e.pointerId } : null;
  });
  root.addEventListener('pointercancel', () => { if (down) logL(`pointercancel ${tag}`); down = null; });
  root.addEventListener('pointerup', e => {
    const d = down; down = null;
    if (!d || e.pointerId !== d.id) return;
    const r = d.el.getBoundingClientRect(), pad = 6;
    const inside = e.clientX >= r.left - pad && e.clientX <= r.right + pad && e.clientY >= r.top - pad && e.clientY <= r.bottom + pad;
    const dist = Math.hypot(e.clientX - d.x, e.clientY - d.y);
    if (!inside || dist > 20) { logL(`pointerup no-act ${tag} (${inside ? 'slide ' + Math.round(dist) + ' px' : 'left the button'})`); return; }
    lastAct = Date.now();
    logL(`pointerup act ${tag} ${pillTag(d.el)}`);
    act(d.el);
  });
  root.addEventListener('click', e => {
    const el = e.target.closest && e.target.closest(sel);
    if (!el || !root.contains(el)) return;
    if (Date.now() - lastAct < 500) { logL(`click ignored (dup) ${tag}`); return; }
    logL(`click acted ${tag}`);
    act(el);
  });
}
let selTab = null;   // the tab the user picked (kept across retunes and Retake)
const visTabs = () => [...document.querySelectorAll('#manual .tab')].filter(t => !t.hidden);
// compact panel: one sliding indicator (--n visible tabs, --i selected index), roving tabindex, content slides in from
// the side the indicator travels to; the panel height never changes
function selectTab(tab, focus = false) {
  if (!tab) return;
  const vis = visTabs(), i = vis.indexOf(tab), prev = vis.findIndex(t => t.getAttribute('aria-selected') === 'true');
  selTab = tab.id;
  const tabs = $('#manual .tabs');
  tabs.style.setProperty('--n', String(Math.max(1, vis.length)));
  tabs.style.setProperty('--i', String(Math.max(0, i)));
  document.querySelectorAll('#manual .tab').forEach(t => { const on = t === tab; t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1; });
  document.querySelectorAll('#manual .ctl').forEach(c => {
    const on = c.id === tab.dataset.for;
    if (on && !c.classList.contains('sel')) c.classList.toggle('from-l', prev > i);
    c.classList.toggle('sel', on);
  });
  if (focus) tab.focus();
  hideLensTip();
  if (tab.id === 'shutterTab') requestAnimationFrame(fitTicks);
}
// tabs follow what this camera offers; the panel hides when nothing is adjustable
function renderPanel() {
  const vis = visTabs();
  $('#manual').hidden = !vis.length;
  const info = $('#infoBtn'), home = vis.length ? $('#manual .tabrow') : $('.meta');
  if (info.parentElement !== home) home.append(info);
  renderReset();
  if (!vis.length) return;
  const cur = selTab && document.getElementById(selTab);
  selectTab(cur && !cur.hidden ? cur : vis[0]);
}
onTap($('#manual .tabs'), '.tab', t => selectTab(t), 'tab');
$('#manual .tabs').addEventListener('keydown', e => {
  const vis = visTabs(), i = vis.indexOf(document.activeElement);
  if (i < 0) return;
  const k = e.key, n = vis.length;
  const j = k === 'ArrowRight' ? (i + 1) % n : k === 'ArrowLeft' ? (i - 1 + n) % n : k === 'Home' ? 0 : k === 'End' ? n - 1 : -1;
  if (j < 0) return;
  e.preventDefault(); selectTab(vis[j], true);
});
// shutter tick labels: hide 1/45 and 1/55 when two labels would come closer than 6 px (360 px phones, large text)
function fitTicks() {
  const h = $('#shutterCtl .hslider'); if (!h || !h.offsetWidth) return;
  h.classList.remove('narrow');
  const box = [...h.querySelectorAll('.marks i')].map(i => { const g = document.createRange(); g.selectNodeContents(i); const b = g.getBoundingClientRect(); return [b.left, b.right]; });
  h.classList.toggle('narrow', box.some((b, k) => k && b[0] - box[k - 1][1] < 6));
}
if (window.ResizeObserver) new ResizeObserver(() => fitTicks()).observe($('#shutterCtl'));
addEventListener('resize', () => requestAnimationFrame(fitTicks));
document.addEventListener('input', e => {
  const r = e.target;
  if (!r.matches || !r.matches('#zoomRange, #shutterRange, #isoRange')) return;
  paintRanges();
  const out = r.id === 'isoRange' ? $('#isoVal') : null;
  if (out) { out.classList.remove('bump'); void out.offsetWidth; out.classList.add('bump'); }
});

const caps0 = () => (track && track.getCapabilities ? track.getCapabilities() : {});
function setOut(sel, text) { const o = $(sel); if (o && o.textContent !== text) o.textContent = text; }
// zoom labels in lens terms: on its own ultra-wide camera the camera's 1x is the user's 0.5x
const zoomScale = () => (lensMode === 'device' && wideId && lensId === wideId ? 0.5 : 1);
// zoom range: the camera's minimum up to 2x of the Standard lens (mockup; no higher presets), in this camera's units
const ZOOM_MAX_X = 2;
function zoomLimits(caps) {
  const lo = caps.zoom.min;
  return { min: lo, max: Math.max(lo, Math.min(caps.zoom.max, ZOOM_MAX_X / zoomScale())) };
}
const zlabel = z => `${(+z * zoomScale()).toFixed(1).replace(/\.0$/, '')}x`;
function zoomLabels() {
  const r = $('#zoomRange');
  setOut('#zoomMax', zlabel(r.max)); setOut('#zoomMin', zlabel(r.min)); setOut('#zoomVal', zlabel(r.value));
}
// Reset to Recommended Settings shows only when something differs from the recommended set
// plus the "changed" dot on each tab
function renderReset() {
  const isoMin = +$('#isoRange').min;
  const ch = {
    lensTab: facing === 'environment' && (lensMode === 'list' ? !!mapStd() && curCam() !== (listWide() || mapStd()) : !!lensMode && lens !== 'wide'),
    shutterTab: shutter !== SHUTTER_DEF,
    isoTab: isoSel != null && isoSel > isoMin,
  };
  for (const [id, on] of Object.entries(ch)) {
    const t = document.getElementById(id);
    if (t.classList.contains('changed') !== on) { t.classList.toggle('changed', on); t.querySelector('.chg').textContent = on ? ', changed' : ''; }
  }
  const off = Object.entries(ch).some(([id, on]) => on && !document.getElementById(id).hidden);
  const b = $('#resetBtn');
  b.classList.toggle('on', off); b.setAttribute('aria-hidden', String(!off)); b.tabIndex = off ? 0 : -1;
  const meta = $('.meta'); meta.classList.toggle('empty', !off && !meta.querySelector('#infoBtn'));
}

function setupControls(caps, canManual) {
  const showExp = canManual && (manual || tuneVariant === 'unconfirmed');   // unconfirmed: moving a slider retries
  $('#shutterTab').hidden = !showExp;
  const r0 = $('#shutterRange');
  r0.value = String(shutter);
  renderShutter();
  const isoOk = showExp && !!caps.iso;
  $('#isoTab').hidden = !isoOk;
  if (isoOk) {
    const r = $('#isoRange'), lo = Math.round(caps.iso.min), hi = Math.max(lo, Math.round(Math.min(ISO_MAX, caps.iso.max)));
    r.min = lo; r.max = hi; r.step = Math.max(1, Math.round(caps.iso.step || 1));
    r.value = String(Math.round(clamp(isoSel ?? lo, { min: lo, max: hi })));
    setOut('#isoVal', r.value); setOut('#isoMinL', String(lo)); setOut('#isoMaxL', String(hi));
    $('#isoCtl').classList.toggle('at-min', +r.value === lo);
    r.setAttribute('aria-valuetext', `ISO ${r.value}${+r.value === lo ? ', recommended' : ''}`);
  }
  const zl = caps.zoom ? zoomLimits(caps) : null;
  const zoomOk = facing === 'environment' && !!(zl && zl.max > zl.min);   // no zoom control on the front camera
  $('#zoomCtl').hidden = !zoomOk;
  if (zoomOk) {
    const r = $('#zoomRange'), s = settings();
    r.min = zl.min; r.max = zl.max; r.step = caps.zoom.step || 0.1;
    if (zoomSel != null) zoomSel = clamp(zoomSel, zl);   // Flip / lens switch: the kept zoom within this camera's range
    r.value = String(clamp(zoomSel ?? s.zoom ?? zl.min, zl));
  }
  setupLens(caps);
  if (zoomOk) zoomLabels();
  paintRanges();
  renderPanel();
}

// re-apply after a slider settles; tune() carries shutter + ISO + zoom in one constraint set
let retuneT = null;
// while recording the camera is not re-tuned; a slider moved meanwhile is applied when the recording ends
let retuneLater = false;
function retune(ms = 120) { clearTimeout(retuneT); retuneT = setTimeout(() => { retuneT = null; if (!track) return; if (recorder) retuneLater = true; else tune(); }, ms); }

$('#shutterRange').addEventListener('input', e => {
  let v = +e.target.value;
  if (Math.abs(v - SHUTTER_DEF) <= 0.4 && v !== SHUTTER_DEF) { v = SHUTTER_DEF; e.target.value = String(v); paintRanges(); }
  if (v === shutter) return;
  shutter = v;
  renderShutter();
  if (v === SHUTTER_DEF) { buzz(8); const o = $('#shutterVal'); o.classList.remove('pop'); void o.offsetWidth; o.classList.add('pop'); }   // snapped to 1/50
  retune();
});
function renderShutter() {
  const lbl = `1/${Math.round(shutter)}`;
  setOut('#shutterVal', lbl);
  $('#shutterRange').setAttribute('aria-valuetext', `${lbl} second${shutter === SHUTTER_DEF ? ', recommended' : ''}`);
  $('#shutterCtl').classList.toggle('is-default', shutter === SHUTTER_DEF);
  renderReset();
  document.querySelectorAll('#shutterCtl .marks i').forEach((m, i) => m.classList.toggle('near', Math.abs(SHUTTER_STOPS[i] - shutter) < 0.5));
}
$('#isoRange').addEventListener('input', e => { isoSel = +e.target.value; setOut('#isoVal', String(isoSel)); $('#isoCtl').classList.toggle('at-min', isoSel === +e.target.min); renderReset(); e.target.setAttribute('aria-valuetext', `ISO ${isoSel}${isoSel === +e.target.min ? ', recommended' : ''}`); retune(); });
$('#zoomRange').addEventListener('input', e => { setZoom(+e.target.value, false); });

function setZoom(z, moveSlider = true) {
  const r = $('#zoomRange');
  if (!Number.isFinite(z)) return;
  z = Math.min(+r.max, Math.max(+r.min, z));
  zoomSel = z; zoomTouchedAt = Date.now();
  r.setAttribute('aria-valuetext', `${z.toFixed(1)} times zoom`);
  if (moveSlider) { r.value = String(z); paintRanges(); }
  setOut('#zoomVal', zlabel(z));
  zoomBubble();
  if (lensMode === 'zoom') { lens = z < 0.95 ? 'wide' : 'std'; renderLens(); }
  if (recorder) zoomLive(z); else retune(80);
}
// the current value shows next to the thumb while the zoom moves (slider or pinch), the ends keep their static labels
let zoomBubbleT = null;
function zoomBubble() {
  $('#zoomCtl').classList.add('moving');
  clearTimeout(zoomBubbleT);
  zoomBubbleT = setTimeout(() => $('#zoomCtl').classList.remove('moving'), 1200);
}
// the kept constraint set with another zoom value (everything else as it is)
function withZoom(c0, z) {
  const c = JSON.parse(JSON.stringify(c0));
  c.advanced = c.advanced || [];
  const e = c.advanced.find(o => 'zoom' in o);
  if (e) e.zoom = z; else c.advanced.push({ zoom: z });
  return c;
}
// apply the kept set as soon as no other camera call runs
let keepSoonT = null;
function keepSoon() {
  clearTimeout(keepSoonT);
  const go = () => { if (keepBusy || tuning) keepSoonT = setTimeout(go, 120); else keep(); };
  keepSoonT = setTimeout(go, 60);
}
// zoom while recording: only the zoom value changes inside the kept constraint set (the same call keep() makes every
// 3 s), so the exposure stays and the recording is not interrupted. During a tune zoomSel is enough: the tune ends
// by syncing its kept set with zoomSel.
function zoomLive(z) {
  if (!keepC || tuning) return;
  keepC = withZoom(keepC, z);
  keepSoon();
}

// pinch on the viewfinder = camera zoom (the page itself does not scale); works while recording too
let pinch = null, pinchMoved = 0;
const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
$('#camera').addEventListener('touchstart', e => {
  if (e.touches.length !== 2 || $('#zoomCtl').hidden) return;
  if ([...e.touches].some(t => t.target.closest && t.target.closest('input, button, .panel, .zoom'))) return;
  const d = dist(e.touches);
  if (d > 20) pinch = { d, z: zoomSel ?? +$('#zoomRange').value };
}, { passive: true });
$('#camera').addEventListener('touchmove', e => {
  if (pinch && e.touches.length === 2) { pinchMoved = Date.now(); setZoom(pinch.z * dist(e.touches) / pinch.d); }
}, { passive: true });
$('#camera').addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; }, { passive: true });

// ---------- lens: Wide (the phone's real minimum: 0.5x, 0.6x on Samsung...) / Standard 1x ----------
// zoom-based wide = the camera's minimum zoom rounded up to 0.1 (never below the camera's own minimum)
const wideOf = caps => Math.max(0.5, Math.ceil(caps.zoom.min * 10 - 1e-6) / 10);
const wideX = () => (lensMode === 'zoom' ? (+wideZoom).toFixed(1).replace(/\.0$/, '') : '0.5');
// Wide = the same camera zoomed below 1x when it allows it, else a back camera the browser labels "ultra wide".
// Android Chrome usually labels cameras only "camera2 N, facing back": without a zoom below 1x or such a label the
// phone gets 1x only and the Lens tab is hidden (no guessing which unlabelled camera is the wide one).
// Several back cameras without a hint which one is wide (Samsung Chrome: "camera2 N, facing back", zoom min 1):
// lensMode 'list' offers one pill per back camera, like the v1.20 lens chip did. Each camera's capabilities are
// remembered on this phone when it is opened; a fixed-focus camera next to an autofocus main camera is the ultra-wide
// (ultra-wides are usually fixed focus) and is then called "Wide" (and becomes the recommended lens).
const CAMS_KEY = 'hvCamCaps';
let camCaps = {};
try { camCaps = JSON.parse(localStorage.getItem(CAMS_KEY) || '{}') || {}; } catch (e) { camCaps = {}; }
let listSel = null;   // the chosen back camera in list mode (null = the browser's main back camera)
let pendingCam = null;   // a lens pill tapped while the camera (re)starts: shown selected at once, switched when free
const curCam = () => settings().deviceId || '';
const camSig = () => backCams.map(d => d.label).sort().join('|');
function needProbe() {
  return facing === 'environment' && !wideId && backCams.length >= 2 && backCams.every(d => d.label) && camCaps.__probed !== camSig();
}
// a getUserMedia that gives up after ms (a late stream is closed at once)
function gumWithin(c, ms) {
  return new Promise((res, rej) => {
    let late = false;
    const t = setTimeout(() => { late = true; rej(new Error('probe timeout')); }, ms);
    navigator.mediaDevices.getUserMedia(c).then(s => { if (late) s.getTracks().forEach(x => x.stop()); else { clearTimeout(t); res(s); } },
      e => { if (!late) { clearTimeout(t); rej(e); } });
  });
}
// open every back camera once (small size, no sound), read its capabilities, close it; ~2 s at most, never fatal
async function probeCams() {
  const t0 = Date.now();
  for (const d of backCams) {
    if (Date.now() - t0 > 2000) break;
    let s = null;
    try {
      s = await gumWithin({ audio: false, video: { deviceId: { exact: d.deviceId }, width: { ideal: 640 }, height: { ideal: 480 } } }, 900);
      const t = s.getVideoTracks()[0];
      storeCaps(d.deviceId, t && t.getCapabilities ? t.getCapabilities() : {});
    } catch (e) { /* busy / refused / slow: this camera stays unknown */ }
    finally { if (s) s.getTracks().forEach(x => x.stop()); }
  }
  camCaps.__probed = camSig();
  try { localStorage.setItem(CAMS_KEY, JSON.stringify(camCaps)); } catch (e) { /* this session only */ }
}
function rememberCam(caps) {
  const id = curCam(); if (!id || facing !== 'environment') return;
  storeCaps(id, caps);
}
function storeCaps(id, caps) {
  const fm = caps.focusMode || [], fd = caps.focusDistance;
  const af = fm.some(m => m === 'continuous' || m === 'single-shot' || m === 'manual');
  camCaps[id] = {
    ff: fm.length ? !af : fd ? fd.min === fd.max : null,   // fixed focus: true / false / unknown
    fd: fd ? [fd.min, fd.max] : null, z: caps.zoom ? [caps.zoom.min, caps.zoom.max] : null,
    res: caps.width && caps.height ? [caps.width.max, caps.height.max] : null,
  };
  try { localStorage.setItem(CAMS_KEY, JSON.stringify(camCaps)); } catch (e) { /* private mode: this session only */ }
}
// Two pills only (v1.35): "Wide" and "Standard". Evidence (real Samsung data: the camera opened by facingMode
// "environment" was the ULTRA-WIDE):
// - Standard = the main camera: Android camera id 0 ("camera 0" / "camera2 0" in the label); without such a label the
//   browser's default back camera when it is not the identified ultra-wide;
// - Wide = another back camera with fixed focus or a short focus range (focusDistance max < 1.5 m or < 40 % of the
//   main's; Samsung ultra-wide 0.05-0.79 m vs main 0.10-4.79 m); with exactly one other back camera, that one unless
//   it is identified as a telephoto (autofocus, nearest focus clearly farther than the main's);
// - telephoto and any further lenses are not offered. The default camera is not assumed to be the main one.
const isId0 = d => /\bcamera2?\s*0\b/i.test(d.label);
function listMain() {
  const z = backCams.filter(isId0);
  if (z.length === 1) return z[0].deviceId;
  // no id-0 label: with two back cameras, the one that is not the identified ultra-wide
  if (backCams.length === 2) {
    const u = ultraBy(null); if (u) return backCams.find(d => d.deviceId !== u).deviceId;
    // ... or by comparison: the one whose focus range is clearly shorter than the other's is the ultra-wide
    const [a, b] = backCams.map(d => d.deviceId);
    if (ultraBy(b) === a) return b;
    if (ultraBy(a) === b) return a;
  }
  return null;
}
const shortFocus = (c, m) => !!c && (c.ff === true || (c.ff === false && c.fd && (c.fd[1] < 1.5 || (m && m.fd && c.fd[1] < m.fd[1] * 0.4))));
function ultraBy(mainId) {
  const m = mainId && camCaps[mainId];
  const u = backCams.filter(d => d.deviceId !== mainId && shortFocus(camCaps[d.deviceId], m)
    && !(m && m.fd && camCaps[d.deviceId].fd && camCaps[d.deviceId].fd[1] >= m.fd[1] * 0.9 && camCaps[d.deviceId].ff !== true));
  return u.length === 1 ? u[0].deviceId : null;
}
function listStd() {
  const m = listMain(); if (m) return m;
  const u = ultraBy(null);
  if (stdId && stdId !== u && backCams.some(d => d.deviceId === stdId)) return stdId;
  const d = backCams.find(x => x.deviceId !== u);
  return d ? d.deviceId : null;
}
const isTele = (id, mainId) => {
  const m = camCaps[mainId], c = camCaps[id];
  return !!(m && m.fd && c && c.ff === false && c.fd && c.fd[0] >= Math.max(0.2, m.fd[0] * 2.5) && c.fd[1] >= m.fd[1] * 0.8);
};
function wideOfList(mainId) {
  const u = ultraBy(mainId); if (u) return u;
  // 3+ back cameras without evidence: Standard only (+ Wide dimmed), no guess which one is wide
  const others = backCams.filter(d => d.deviceId !== mainId);
  return others.length === 1 && !isTele(others[0].deviceId, mainId) ? others[0].deviceId : null;
}
// The lens map (order + label per deviceId) is built from the evidence and FROZEN once the probe has run (stored per
// phone): positions and labels never change under the finger afterwards (a late relabel / reorder put "0.6x" where
// "1x" had been). Before the probe it follows the evidence so far.
const MAP_KEY = 'hvLensMap2';   // v1.35 names (Wide / Standard); the v1.34 map ('hvLensMap') had 0.6x / 1x / Tele / Lens N
let lensMap = null;
function buildLensMap() {
  const s = listStd(), w = s ? wideOfList(s) : null, names = {};
  if (w) names[w] = 'Wide';
  if (s) names[s] = 'Standard';
  return { sig: camSig(), order: [w, s].filter(Boolean), names };
}
function getLensMap() {
  const sig = camSig();
  if (lensMap && lensMap.sig === sig) return lensMap;
  try {
    const m = JSON.parse(localStorage.getItem(MAP_KEY) || 'null');
    if (m && m.sig === sig && m.order.length && m.order.every(id => backCams.some(d => d.deviceId === id))) return (lensMap = m);
  } catch (e) { /* none stored */ }
  const m = buildLensMap();
  // frozen only when every back camera was read (a probe that ran out of time leaves the map open for the next start)
  // and the main camera is known from evidence (camera id 0 or the focus ranges), never on the default-camera guess
  if (camCaps.__probed === sig && backCams.every(d => camCaps[d.deviceId]) && listMain()) { lensMap = m; try { localStorage.setItem(MAP_KEY, JSON.stringify(m)); } catch (e) { /* this session only */ } }
  return m;
}
// the recommended start (spec: Wide) = the camera the map calls "Wide", else the "Standard" one
function listWide() { const m = getLensMap(); return m.order.find(id => m.names[id] === 'Wide') || null; }
function mapStd() { const m = getLensMap(); return m.order.find(id => m.names[id] === 'Standard') || null; }
// the pills are built once per camera list and only updated afterwards (a rebuild between touch-down and the click
// would swallow the tap)
function renderLensList() {
  const box = $('#lensList'), now = curCam(), cur = pendingCam || now, map = getLensMap();
  // no Wide camera: the Wide pill keeps its place, disabled (a tap explains it), like Wide on the Wide | Standard pair
  const ids = map.order.length && map.names[map.order[0]] === 'Wide' ? map.order : ['', ...map.order];
  const name = id => (id ? map.names[id] : 'Wide');
  const key = ids.map(id => `${id}=${name(id)}`).join('|');
  if (box.dataset.key !== key) {
    logL(`pills built (${ids.map(id => (id ? name(id) : 'Wide n/a')).join(' / ')})${pointerDown ? ' WHILE TOUCHING' : ''}`);
    box.textContent = '';
    ids.forEach(id => {   // deviceId and label set together, from the map only
      const b = document.createElement('button'); b.type = 'button';
      if (id) b.dataset.cam = id; else { b.className = 'na'; b.setAttribute('aria-disabled', 'true'); b.setAttribute('aria-describedby', 'lensNa'); }
      const sp = document.createElement('span'); sp.textContent = name(id); b.append(sp); box.append(b);
    });
    box.dataset.key = key;
  }
  box.style.setProperty('--k', String(ids.length));
  [...box.children].forEach(b => {
    const id = b.dataset.cam || '';
    b.setAttribute('aria-label', !id ? 'Wide lens' : name(id) === 'Wide' ? 'Wide lens, ultra-wide camera' : 'Standard lens, main camera');
    b.setAttribute('aria-pressed', String(!!id && id === cur));
    b.classList.toggle('busy', !!id && id === pendingCam && pendingCam !== now);
  });
  $('#lensNa').textContent = ids[0] ? '' : 'Not available on this phone';
}
// one delegated click listener on the stable container (the pills are never swapped between touch-down and click)
onTap($('#lensList'), 'button', b => { if (b.dataset.cam) selectCam(b.dataset.cam); else showLensTip(); }, 'lens');
const pillTag = b => (b ? `${(b.textContent || '').trim() || b.id}${b.dataset.cam ? ' ' + short(b.dataset.cam) : ''}` : 'gap');
['pointerdown', 'click'].forEach(ev => ['#lensList', '#lensPair'].forEach(sel => $(sel).addEventListener(ev, e => {
  const b = e.target.closest && e.target.closest('button');
  logL(`${ev} ${pillTag(b)} on ${e.target.tagName.toLowerCase()}${e.pointerType ? ' ' + e.pointerType : ''}${e.defaultPrevented ? ' PREVENTED' : ''}`);
}, true)));
// every touch on the camera screen (capture phase): target and what is really under the finger
const elPath = el => (el ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.classList && el.classList.length ? '.' + el.classList[0] : ''}` : 'none');
let pointerDown = false;
['pointerdown', 'pointerup', 'pointercancel'].forEach(ev => document.addEventListener(ev, e => {
  pointerDown = ev === 'pointerdown';
  if (current !== 'camera') return;
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  const b = hit && hit.closest && hit.closest('#lensList button, #lensPair button, #manual .tab');
  logL(`doc ${ev.replace('pointer', 'p')} ${elPath(e.target)} @${Math.round(e.clientX)},${Math.round(e.clientY)} hit ${elPath(hit)}${b ? ' [' + pillTag(b) + ']' : ''}`);
}, true));
// a tap always counts: selected at once; if the camera is still (re)starting the switch is queued, never dropped
function selectCam(id) {
  if (recorder) { logL('switch ignored: recording'); return; }
  if (id === (pendingCam || curCam())) { logL(`switch to ${short(id)}: already ${pendingCam ? 'pending' : 'live'}`); return; }
  logL(`switch to ${short(id)} ${starting ? 'QUEUED (starting)' : 'started'}`);
  listSel = id === stdId ? null : id;
  lensId = listSel; zoomSel = null;   // zoom ranges differ per camera
  lens = id === listWide() ? 'wide' : 'std';
  pendingCam = id; camRetry = 0;
  renderLensList();
  beginSwitch();
  buzz(6);
  if (starting) restartLens = true; else startCamera();
}

async function findLenses() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    backCams = cams.filter(d => /back|rear|environment/i.test(d.label));
    const w = backCams.find(d => /ultra/i.test(d.label));
    wideId = w ? w.deviceId : null;
  } catch (e) { backCams = []; wideId = null; }
}
function setupLens(caps) {
  if (facing !== 'environment') { $('#lensTab').hidden = true; return; }
  rememberCam(caps);
  if (lensMode !== 'device' && lensMode !== 'list' && caps.zoom && caps.zoom.min < 0.95) { lensMode = 'zoom'; wideZoom = wideOf(caps); }
  else if (lensMode !== 'zoom' && lensMode !== 'list' && wideId) lensMode = 'device';
  else if (!lensMode && backCams.length >= 2) lensMode = 'list';
  if (lensMode === 'list') {
    const w = listWide(), target = w || mapStd(), cur = curCam();
    if (lens === null && needProbe()) { /* first visit: the default lens is picked after the probe (named cameras) */ }
    else if (lens === null && target && cur !== target) { lens = w ? 'wide' : 'std'; listSel = lensId = target; zoomSel = null; restartLens = true; pendingCam = target; }   // shown as the coming lens at once
    else lens = w && cur === w ? 'wide' : 'std';
  } else if (lens === null) {
    if (lensMode === 'device' && wideId && lensId !== wideId) { lens = 'wide'; lensId = wideId; zoomSel = null; restartLens = true; }
    else lens = lensMode ? 'wide' : 'std';
  }
  if (lensMode === 'zoom' && lens !== null) { lens = (zoomSel ?? 1) < 0.95 ? 'wide' : 'std'; }
  // the Lens tab is always there on the back camera; without a wide lens 0.5x is shown disabled with a note
  const has = !!lensMode;
  $('#lensTab').hidden = false;
  // unavailable 0.5x: aria-disabled (still tappable: a tap explains it), not disabled
  $('#lensWide').setAttribute('aria-disabled', String(!has));
  $('#lensNa').textContent = has ? '' : 'Not available on this phone';
  if (!selTab) selTab = 'lensTab';   // Lens is the default open tab on the back camera
  renderLens();
}
function renderLens() {
  renderReset();
  const list = lensMode === 'list';
  $('#lensPair').hidden = list; $('#lensList').hidden = !list;
  if (list) renderLensList();
  $('#lensWide').setAttribute('aria-label', lensMode === 'zoom' ? `Wide lens, ${wideX()} times` : 'Wide lens');
  $('#lensWide').setAttribute('aria-pressed', String(lens === 'wide'));
  $('#lensStd').setAttribute('aria-pressed', String(lens !== 'wide'));
}
function selectLens(v) {
  logL(`lens ${v} requested (mode ${lensMode || '-'}, now ${lens}${starting ? ', starting' : ''})`);
  if (recorder || !lensMode || v === lens) return;
  lens = v; renderLens();
  if (lensMode === 'zoom') setZoom(v === 'wide' ? wideZoom : 1);
  else { lensId = v === 'wide' ? wideId : stdId; zoomSel = null; beginSwitch(); if (starting) restartLens = true; else startCamera(); }   // queued while starting
}
onTap($('#lensPair'), 'button', b => {
  if (b.id === 'lensStd') { selectLens('std'); return; }
  if ($('#lensWide').getAttribute('aria-disabled') === 'true') { showLensTip(); return; }
  selectLens('wide');
}, 'pair');
let lensTipT = null;
function showLensTip() {
  $('#lensTip').hidden = false;
  clearTimeout(lensTipT); lensTipT = setTimeout(hideLensTip, 2500);
}
function hideLensTip() { clearTimeout(lensTipT); const t = $('#lensTip'); if (t && !t.hidden) t.hidden = true; }
document.addEventListener('pointerdown', e => { if (!e.target.closest || !e.target.closest('#lensWide, #lensList .na')) hideLensTip(); }, true);

// Reset to Recommended Settings: Wide lens (when the phone has it), 1/50, lowest ISO
$('#resetBtn').addEventListener('click', () => {
  if (starting || recorder) return;
  shutter = SHUTTER_DEF; isoSel = null;
  $('#shutterRange').value = String(SHUTTER_DEF); renderShutter();
  const want = lensMode ? 'wide' : 'std';
  if (facing !== 'environment') { zoomSel = null; tune(); }
  else if (lensMode === 'list') {
    const target = listWide() || mapStd();
    if (target && curCam() !== target) { listSel = lensId = target === stdId ? null : target; zoomSel = null; beginSwitch(); startCamera(); }
    else { zoomSel = null; tune(); }
  } else if (lensMode === 'device' && want !== lens) { lens = want; renderLens(); lensId = wideId; zoomSel = null; startCamera(); }
  else { if (lensMode === 'zoom') { lens = want; renderLens(); zoomSel = wideZoom; } else zoomSel = null; tune(); }
  paintRanges();
  buzz(10);   // no toast: the dots and Reset fade, the values are back
});

// ---------- tap to focus: one call carries the kept exposure set plus the focus point, then the set is re-applied,
// so the tap never hands the exposure back to auto. Only where the browser supports focus points. ----------
function canFocus() {
  const sup = navigator.mediaDevices && navigator.mediaDevices.getSupportedConstraints ? navigator.mediaDevices.getSupportedConstraints() : {};
  const fm = caps0().focusMode || [];
  return !!(sup.pointsOfInterest && (fm.includes('single-shot') || fm.includes('continuous')));
}
let focusBusy = false;
video.addEventListener('click', async e => {
  if (!track || (manual && !keepC) || recorder || starting || tuning || retuneT || focusBusy || Date.now() - pinchMoved < 400 || !canFocus()) return;
  const gen = tuneGen;   // a slider moved after the tap starts a new tune: then the focus follow-ups are skipped
  const r = video.getBoundingClientRect(), vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  // object-fit: cover crops the frame: map the tap into the full frame
  const sc = Math.max(r.width / vw, r.height / vh), dw = vw * sc, dh = vh * sc;
  let x = (e.clientX - r.left + (dw - r.width) / 2) / dw;
  const y = (e.clientY - r.top + (dh - r.height) / 2) / dh;
  if (facing === 'user') x = 1 - x;
  const fr = $('#focusRing'); fr.style.left = `${e.clientX}px`; fr.style.top = `${e.clientY}px`;
  fr.classList.remove('go'); void fr.offsetWidth; fr.classList.add('go');
  const fm = caps0().focusMode.includes('single-shot') ? 'single-shot' : 'continuous';
  const base = keepC ? JSON.parse(JSON.stringify(keepC)) : {};   // never exposureMode continuous/auto: the kept set + the point
  const c = { ...base, advanced: [...(base.advanced || []), { pointsOfInterest: [{ x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }], focusMode: fm }] };
  focusBusy = true;
  logL(`focus tap ${fm}`);
  if (gen === tuneGen && !retuneT) { try { await apply(track, c); } catch (err) { /* focus not taken: nothing changes */ } }
  focusBusy = false;
  const again = () => { if (gen === tuneGen && !retuneT) keep(); };
  // the browser handed the exposure back to auto with the focus: the manual set again at once
  setTimeout(() => {
    if (gen !== tuneGen || retuneT || !manual) return;
    const s = settings();
    if (!(s.exposureMode === 'manual' || hits(s.exposureTime, UNITS_PER_S / shutter))) { logL('focus reset the exposure: manual re-applied'); keep(); }
  }, 300);
  setTimeout(again, 800); setTimeout(again, 2000);   // the manual exposure set again, whatever the focus did
});

// ---------- wiring ----------
// button spinner while getUserMedia resolves (the permission prompt can take a while)
function startWithSpinner(e) {
  const b = e.currentTarget;
  b.classList.add('busy');
  if (FULL) Promise.all([permState('camera'), permState('microphone')]).then(([c, m]) => { if (c === 'granted' && m !== 'prompt') enterFull(); });   // no question to come: at once
  Promise.resolve(startCamera()).finally(() => b.classList.remove('busy'));
}
// the viewfinder fades in once real frames arrive
video.addEventListener('playing', () => { if (stream) { $('#camera').classList.add('live'); watchBlurCost(); } });
// backdrop blur over the live video can cost frames on weak phones: no blur on low-end devices, and switch it off when
// the preview presents clearly fewer frames than the camera delivers (measured once per camera start over ~3 s)
const LOW_END = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) || (navigator.deviceMemory && navigator.deviceMemory <= 3);
if (LOW_END) $('#manual').classList.add('no-blur');
let blurWatch = 0;
function watchBlurCost() {
  const panel = $('#manual');
  if (panel.classList.contains('no-blur') || !video.requestVideoFrameCallback) return;
  const gen = ++blurWatch;
  let n = 0, t0 = 0;
  const step = (now) => {
    if (gen !== blurWatch || !stream) return;
    if (!t0) t0 = now;
    n++;
    if (now - t0 < 3000) { video.requestVideoFrameCallback(step); return; }
    const fps = n * 1000 / (now - t0), want = settings().frameRate || FPS;
    if (!panel.hidden && fps < want * 0.75) panel.classList.add('no-blur');
  };
  video.requestVideoFrameCallback(step);
}
// tap feedback on Save (a download link gives no signal of its own)
let saveFxT = null;
$('#saveBtn').addEventListener('click', e => {
  const s = e.currentTarget;
  if (!s.getAttribute('href')) return;
  if (shot) shot.done = true;
  s.classList.remove('done'); void s.offsetWidth; s.classList.add('done');
  s.querySelector('.save-l').textContent = IS_IOS ? saveLabel() : 'Saved';
  clearTimeout(saveFxT);
  saveFxT = setTimeout(() => { s.classList.remove('done'); s.querySelector('.save-l').textContent = saveLabel(); }, 1800);
});
$('#startBtn').addEventListener('click', startWithSpinner);
$('#retryBtn').addEventListener('click', startWithSpinner);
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
  const svg = $('#flipBtn svg'); svg.classList.remove('turn'); void svg.offsetWidth; svg.classList.add('turn');
  saveCamState();
  facing = facing === 'environment' ? 'user' : 'environment';
  loadCamState();
  $('#shutterRange').value = String(shutter); renderShutter();
  // back to the back camera: its lens and zoom again (tune() clamps the zoom to what the camera supports)
  lensId = facing !== 'environment' ? null : lensMode === 'list' ? listSel : lens === 'wide' && lensMode === 'device' ? wideId : null;
  if (facing === 'environment' && lens === 'wide' && lensMode === 'zoom' && zoomSel == null) zoomSel = wideZoom;
  startCamera();
});
$('#flipBtn svg').addEventListener('animationend', e => e.currentTarget.classList.remove('turn'));
$('#shareBtn').addEventListener('click', share);
$('#retakeBtn').addEventListener('click', retake);
document.addEventListener('keydown', e => { if (e.key === 'Escape') { if (dlgOpen()) closeDialog(); else closePlayer(); } });
setInterval(() => { if (!$('#debug').hidden && track) $('#debug').textContent = debugText(settings()); }, 1000);
if (DEBUG) toggleDebug(true);

// leaving the page: finish the clip (kept on the result screen; the camera stops once the recorder has flushed) and
// free the camera; coming back restarts it, or re-checks the permission on the blocked screen
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (recorder) { stopAfterRec = true; stopRec(); }
    else if (stream) stopCamera();
  } else if (current === 'camera' && !stream && !starting) startCamera();
  else if (current === 'blocked') recheckPermission();
});
