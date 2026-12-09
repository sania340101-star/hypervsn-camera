# HYPERVSN Camera

One-page web app: a visitor scans the QR code next to a HYPERVSN holographic fan and films it with their own phone,
with camera settings that match the spinning blades (no stripes, torn edges or holes). No install, no backend.

- Android (Chrome / Chromium browsers): manual exposure 1/50 s (`exposureTime` 200, unit 100 us), lowest ISO, 25 fps.
  The real values are read back from `track.getSettings()` and shown in the status pill (green dot = applied,
  amber = the phone kept something else). Shutter chips 1/25 - 1/50 - 1/100 for on-site tuning.
- iPhone (all iOS browsers are WebKit): no manual exposure from the web, so the camera is locked to 25 fps (keeps the
  exposure long) and the landing page says so honestly.
- Video: MediaRecorder (mp4/avc1 where supported, else webm), 8 Mbps, auto stop at 20 s. Photo: a frame from the live
  video (keeps the tuned exposure), JPEG 0.92.
- Share via the phone share sheet (`navigator.share` with files); Save = download link. On iPhone: Share - Save Video.
- Nothing is uploaded. Media stays in the browser as blobs until saved or shared.

## Files
`index.html`, `styles.css`, `app.js`, `img/` - static, no build step, no external requests.

## URL parameters (optional, from the QR)
- `d=<event>` and `device=<id>` - only used in the file name: `hypervsn-<event>-<device>-<date>.mp4`.
- `debug` - show the camera settings/capabilities panel at start (tap the status pill to toggle it anyway).

## Deploy
Any static web server, but it MUST be HTTPS (browsers allow the camera only in a secure context; `localhost` is the
exception for development). Planned: D30 behind a Cloudflare tunnel, like checklist.hypervsn.com.
Local dev: `python -m http.server 8811` and open http://localhost:8811/.

## Test checklist
- Android x2 (one Samsung): status shows ~1/50 s and the lowest ISO with a green dot; video and photo of a running fan
  have no stripes compared with the stock camera; Share saves to Gallery.
- iPhone Safari: status "25 fps mode"; compare with the stock camera; Share - Save Video lands in Photos.
- Camera denied -> "Camera access is off" screen; landscape; 20 s recording; Instagram/Telegram in-app browser hint.

## Version
`version.json` holds the version shown on the start screen, in the debug panel (tap the status pill) and on the
camera.hypervsn.com router page. Every change: bump `version.json` AND the `?v=N` on the css/js links in index.html
(same N as the minor version, e.g. 1.16 -> ?v=16).
