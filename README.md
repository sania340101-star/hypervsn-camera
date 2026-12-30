# HYPERVSN Camera

One-page web app: a visitor scans the QR code next to a HYPERVSN holographic fan and films it with their own phone,
with camera settings that match the spinning blades (no stripes, torn edges or holes). No install, no backend.

- Android (Chrome / Chromium browsers): manual exposure 1/50 s (`exposureTime` 200, unit 100 us), lowest ISO, 30 fps.
  The applied constraint set is kept and re-applied every 3 s and at recording start, rotation and camera unmute
  (`keep()`), because Android can fall back to auto exposure. If the manual shutter has not applied for more than 2 s
  without a break (read every 250 ms; a re-apply in progress restarts the count, so it never flashes), the user sees
  "Manual shutter unavailable. Captured content may have stripes." above the panel; it hides as soon as it applies.
  30 fps is asked as "ideal" in getUserMedia and every constraint set (also without manual exposure).
- iPhone (all iOS browsers are WebKit): no manual exposure from the web, so the camera is locked to 25 fps (keeps the
  exposure long) and the landing page says so honestly. (The iOS App Clip is a separate native app.)
- Camera screen (APP-2642, v1.20 look): live preview, Sound toggle top right (microphone icons; position deviates from the
  spec's bottom-left, CTO), zoom slider below it, a tip banner above the panel (once per session in portrait, Info in the
  panel corner re-opens it), panel Lens | Shutter | ISO, bottom bar Photo | Video | Flip. No in-app Back button.
  Compact panel (v1.27, docs/camera-panel-compact-spec.md): fixed 112 px, name-only tabs with a sliding indicator and
  "changed" dots, value + slider per tab, Info in the tab row; "Reset to Default" above it (only when something
  differs, hidden while recording). Lens opens first on the back camera, Shutter on the front. Lens pills are named
  "Wide" and "Standard" (v1.35); the zoom slider still shows the real minimum (0.6x on Samsung).
- Full screen (v1.37, Android only): Start hides the address bar (`requestFullscreen`, allowed on a tap only; Chrome shows
  its own short hint). On the first visit, after the camera question; left by Back or a swipe, the next tap brings it
  back (not Share / Save). The start and "blocked" screens keep the address bar. Not supported (some in-app browsers): as before.
- Turning the phone while recording (v1.38, Android): with auto-rotate the camera track swaps width and height, which breaks
  an mp4 at that moment. The page's direction is locked for the length of the recording (`screen.orientation.lock`, full
  screen only); refused, the clip is recorded from a canvas of a fixed size that turns the picture back.
- Settings per camera (v1.35): front and back keep their own Shutter, ISO, Zoom and open tab for the session (the back
  also its lens). Flip restores the target camera's last values, a first use gets the defaults; Reset to Default and
  changes touch only the current camera. The front camera has no zoom control (no slider, no pinch).
- Several back cameras without a wide hint (Samsung Chrome: "camera2 N, facing back", zoom min 1): the Lens tab shows
  two pills, "Wide" and "Standard", each bound to one back camera. Once per phone the back cameras are opened briefly
  (~2 s at most, cached in localStorage by the camera list) to read their capabilities. Standard = Android camera id 0
  ("camera 0" / "camera2 0"; without it the browser's default back camera unless it is the ultra-wide); Wide = another
  back camera with fixed focus or a short focus range (Samsung ultra-wide 0.05-0.79 m vs main 0.10-4.79 m), or the only
  other back camera when it is not identified as a telephoto (clearly farther nearest focus). Telephoto and further
  lenses are not offered; without a Wide camera the Wide pill is dimmed ("Not available on this phone"). The default
  camera (facingMode environment) is not assumed to be the main one (on a Samsung it was the ultra-wide). Default lens
  = Wide when available, else Standard, decided after the probe. A pill tap is shown at once
  (spinner on the pill + the last frame frozen under a dark veil with "Switching lens..." until the new camera's first
  frame) and queued while the camera starts; a busy camera is retried (3x, growing pause). The tester panel has a
  lens event log (taps, switch, getUserMedia request/result, retries, tune) and lists every back camera with focus /
  zoom / max size.
- Taps on the lens pills, the 0.5x / 1x pair and the Lens / Shutter / ISO tabs act on pointerup inside the same element
  (a 10-25 px finger slide still counts; touch-action none there), the following click is ignored as a duplicate;
  pills have 48 px hit areas without dead gaps (slide tolerance 20 px). The bottom bar container passes touches through
  (only its buttons take them; its top padding used to cover the lower part of the pills). The lens map (pill order +
  label per deviceId) is frozen per phone once the probe has run. Lens log (30 lines): every touch on the camera screen
  with target and the element under the finger, pointerup act / no-act, click acted / ignored (dup), pills built.
- Front camera: photos and videos are saved mirrored like the preview (video via a mirrored canvas stream + the mic).
  - Lens: Wide by default when the phone has it (the camera zooms below 1x, a back camera labelled "ultra wide", or
    the probed back cameras above), otherwise Standard with Wide dimmed.
  - Shutter: smooth 1/40..1/62 in 0.1 steps (fan RPM drifts: 1/49, 1/59), snaps to exactly 1/50 within +-0.4;
    ticks 1/40 1/45 1/50 1/55 1/60 are labels only (1/62 = end of the track).
  - Lens tab always on the back camera; without a wide lens Wide is disabled with "Not available on this phone". ISO: phone minimum .. 200, default minimum.
  - Look: the v1.20 visual design (glass panel, tabs with values, white Photo shutter, captions); APP-2642 changed
    the behaviour, not the style.
  - Reset to Recommended Settings: Wide (if any), 1/50, lowest ISO.
  - Zoom (back camera only): up to 2x of the Standard lens (Wide 0.5x..2x), static end labels, live value next to the
    thumb; pinch and lens switches clamp to it; each camera keeps its own zoom across Flip.
  - Sound is ON at every new session; muting stays for the session (Retake, Flip), not across visits.
  - Tap on the preview focuses there where the browser supports `pointsOfInterest`; the same call carries the manual
    exposure set (never exposureMode continuous/auto); if the focus reset the exposure it is re-applied at once
    (checked after 0.3 s, re-applied again at 0.8 s and 2 s).
- Video: MediaRecorder (mp4/avc1 where supported, else webm), 6 Mbps video + 128 kbps sound, up to 60 s (~46 MB),
  auto stop at 60 s. Chrome's mp4 is fragmented and its header holds the first fragment's length only (Android galleries
  showed 3 s for every clip): `mp4Index` puts a full header and frame index before the untouched data (v1.36); on any
  error the recording is saved as it came. While recording only the timer, Stop (with a red progress ring) and zoom are shown.
  Before recording a rough storage check (`navigator.storage.estimate`, the browser quota, not the exact free space)
  shows "Not Enough Storage" when less than one 60 s clip fits.
- Photo: a frame from the live video (keeps the tuned exposure), JPEG 0.92.
- Result: video = first frame + Play + duration, tap = full-screen player (play/pause, scrub, sound, close); photo =
  the picture in its own proportions. Share via the phone share sheet (`navigator.share` with files); Save =
  download link. On iPhone: Share - Save Video. Retake keeps Lens, Shutter, ISO and the same camera.
- System Back: on the camera = back to the start screen; during a recording = own dialog (keep recording / stop and
  keep the video); on an unsaved result = asks before discarding; in the player = closes it. Leaving the page while
  recording stops and keeps the clip.
- Camera refused: the blocked screen asks the Permissions API where the block is - the browser remembered "Block" for
  this site (steps: menu - Open in Chrome if in a Custom Tab, site icon - Permissions - Allow / Reset), not asked yet
  (Try again makes the browser ask), or the phone blocks the browser (Android Settings - Apps - Chrome - Permissions).
  "How?" shows numbered steps; coming back (visibilitychange / focus) starts the camera when it is allowed now.
  In-app browsers keep their "open in Chrome or Safari" text.
- Nothing is uploaded. Media stays in the browser as blobs until saved or shared.

## Files
`index.html`, `styles.css`, `app.js`, `img/` - static, no build step, no external requests.

## URL parameters (optional, from the QR)
- `d=<event>` and `device=<id>` - only used in the file name: `hypervsn-<event>-<device>-<date>.mp4`.
- `debug` - show the tester panel (applied exposure, capabilities, lens, storage) at start. Without it: press and
  hold the Info (i) button on the camera screen.

## Test hooks
- `window.__hvMaxRec = <seconds>` shortens the 60 s recording limit (automated tests).

## Deploy
Any static web server, but it MUST be HTTPS (browsers allow the camera only in a secure context; `localhost` is the
exception for development). Live: GitHub Pages.
Local dev: `python -m http.server 8811` and open http://localhost:8811/.

## Test checklist
- Android x2 (one Samsung): tester panel shows ~1/50 s and the lowest ISO ("OK"); video and photo of a running fan
  have no stripes compared with the stock camera; Share saves to Gallery; Lens default (Wide where available).
- iPhone Safari: tester panel "25 fps mode"; compare with the stock camera; Share - Save Video lands in Photos.
- Camera denied -> "Camera access is off" screen, allow in settings, come back -> camera starts; landscape;
  60 s recording auto stop; system Back while recording; Instagram/Telegram in-app browser hint.

## Version
`version.json` holds the version shown on the start screen, in the tester panel and on the camera.hypervsn.com
router page. Every change: bump `version.json` AND the `?v=N` on the css/js links in index.html
(same N as the minor version, e.g. 1.16 -> ?v=16).
