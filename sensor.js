/*
 * sensor.js — the camera page. Runs on any device with a camera: an iPhone on the floor,
 * an iPad, or a laptop webcam (even the same device as the game, in a second window).
 *
 * Every animation frame:
 *   1. draw the video, scaled down to PROC_WIDTH px wide, onto a hidden canvas
 *   2. mark each pixel whose HSV colour is close to the sampled ball colour
 *   3. find the largest connected blob of marked pixels: that's the ball
 *   4. turn its centre into a lane position from -1 to 1 using the lane calibration
 *   5. send { type:'pos', x, y, conf, area, t, rtt } to the game screen
 * The game echoes `t` back, which lets us measure the round-trip time (rtt).
 */
'use strict';

const PROC_WIDTH = 160; // processing resolution; lower = faster but less precise

// ======================= DOM =======================
const $ = (id) => document.getElementById(id);
const video = $('video');
const overlay = $('overlay');
const overlayCtx = overlay.getContext('2d');
const procCanvas = document.createElement('canvas');
const procCtx = procCanvas.getContext('2d', { willReadFrequently: true });

// ======================= Saved settings =======================
const cfg = Object.assign(
  { hueTol: 15, satTol: 35, valTol: 35, minBlob: 10 },
  loadSetting('sensorCfg', {})
);
let target = loadSetting('target', null);  // sampled ball colour: { r, g, b, h, s, v }
const DEFAULT_LANES = { left: 0.2, centre: 0.5, right: 0.8 };
let lanes = Object.assign({}, DEFAULT_LANES, loadSetting('lanes2', {})); // raw x (0..1) of each position
// Crop box {x0, y0, x1, y1} as fractions 0..1 of the image; null = search the whole image.
let crop = loadSetting('crop2', null);
// Mirror the image (like a selfie camera) so the player's left is on the left of the picture.
// On by default because the camera faces the player, whether it's a Mac webcam or the iPhone on
// the floor. Lane calibration, the crop box and colour taps all use the mirrored picture.
// ("lanes2" / "crop2": positions saved before mirroring existed would now be the wrong way round.)
let mirror = loadSetting('mirror', true);
// Which camera to use: 'environment' (back) or 'user' (front / selfie). Laptops just use their webcam.
let facing = loadSetting('facing', 'environment');
let cropMode = false;  // true while waiting for the user to drag a new crop box
let cropDrag = null;   // the box being dragged, or null

// ======================= Processing buffers =======================
let procW = 0, procH = 0;
let srcW = 0, srcH = 0;
let mask = null;      // Uint8Array: 1 = pixel matches the ball colour
let labels = null;    // Int32Array: blob id of each pixel
let stack = null;     // Int32Array: flood-fill work stack
let overlayImg = null;
let lastFrame = null; // last ImageData, used when the user taps to sample a colour

// Latest tracking result
const track = { found: false, rawX: 0.5, rawY: 0.5, x: 0, conf: 0, area: 0 };

// ======================= Camera =======================
let cameraStarted = false;

async function startCamera() {
  if (cameraStarted || DEMO) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus('No camera access. The page must be opened over HTTPS (or localhost).', 'bad');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: facing },        // back or front camera
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 60 },
      },
    });
    video.srcObject = stream;
    await video.play();
    cameraStarted = true;
  } catch (e) {
    console.error(e);
    setStatus('Camera error: ' + (e.name || e.message) + '. Allow camera access and try again.', 'bad');
  }
}

// (Re)size buffers to match the video's aspect ratio (it changes if the phone rotates).
function sizeBuffers() {
  srcW = video.videoWidth;
  srcH = video.videoHeight;
  procW = PROC_WIDTH;
  procH = Math.max(1, Math.round((PROC_WIDTH * srcH) / srcW));
  procCanvas.width = overlay.width = procW;
  procCanvas.height = overlay.height = procH;
  const n = procW * procH;
  mask = new Uint8Array(n);
  labels = new Int32Array(n);
  stack = new Int32Array(n);
  overlayImg = overlayCtx.createImageData(procW, procH);
}

// ======================= Colour helpers =======================
function hueOf(r, g, b, max, min) {
  const d = max - min;
  if (d === 0) return 0;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

function rgbToHsv(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return { h: hueOf(r, g, b, max, min), s: max === 0 ? 0 : (max - min) / max, v: max / 255 };
}

// ======================= Tracking =======================
function processFrame() {
  if (mirror) {
    procCtx.setTransform(-1, 0, 0, 1, procW, 0); // flip left-right
    procCtx.drawImage(video, 0, 0, procW, procH);
    procCtx.setTransform(1, 0, 0, 1, 0, 0);
  } else {
    procCtx.drawImage(video, 0, 0, procW, procH);
  }
  lastFrame = procCtx.getImageData(0, 0, procW, procH);
  const d = lastFrame.data;
  const n = procW * procH;

  track.found = false;
  track.conf = 0;
  track.area = 0;
  mask.fill(0);
  if (!target) return 0;

  // ---- 1. colour mask (only inside the crop box) ----
  const th = target.h, ts = target.s, tv = target.v;
  const hueTol = cfg.hueTol, satTol = cfg.satTol / 100, valTol = cfg.valTol / 100;
  const useHue = ts >= 0.18; // white/grey has no meaningful hue
  const box = cropPixels();
  for (let y = box.y0; y < box.y1; y++) for (let x = box.x0, i = y * procW + box.x0, p = i * 4; x < box.x1; x++, i++, p += 4) {
    const r = d[p], g = d[p + 1], b = d[p + 2];
    const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const v = max / 255;
    if (Math.abs(v - tv) > valTol) continue;
    const s = max === 0 ? 0 : (max - min) / max;
    if (Math.abs(s - ts) > satTol) continue;
    if (useHue) {
      let dh = Math.abs(hueOf(r, g, b, max, min) - th);
      if (dh > 180) dh = 360 - dh; // hue wraps around (red is at both 0 and 360)
      if (dh > hueTol) continue;
    }
    mask[i] = 1;
  }

  // ---- 2. connected blobs (4-neighbour flood fill), keep the largest ----
  labels.fill(0);
  let label = 0;
  let bestLabel = 0, bestArea = 0, bestSx = 0, bestSy = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i] || labels[i]) continue;
    label++;
    let area = 0, sx = 0, sy = 0, sp = 0;
    stack[sp++] = i;
    labels[i] = label;
    while (sp > 0) {
      const j = stack[--sp];
      const x = j % procW;
      const y = (j / procW) | 0;
      area++; sx += x; sy += y;
      // push unvisited matching neighbours (each pixel is labelled once, so the stack never overflows)
      if (x > 0 && mask[j - 1] && !labels[j - 1]) { labels[j - 1] = label; stack[sp++] = j - 1; }
      if (x < procW - 1 && mask[j + 1] && !labels[j + 1]) { labels[j + 1] = label; stack[sp++] = j + 1; }
      if (y > 0 && mask[j - procW] && !labels[j - procW]) { labels[j - procW] = label; stack[sp++] = j - procW; }
      if (y < procH - 1 && mask[j + procW] && !labels[j + procW]) { labels[j + procW] = label; stack[sp++] = j + procW; }
    }
    if (area > bestArea) { bestArea = area; bestLabel = label; bestSx = sx; bestSy = sy; }
  }

  // ---- 3. result ----
  track.area = bestArea;
  if (bestArea >= cfg.minBlob) {
    track.found = true;
    track.rawX = (bestSx / bestArea + 0.5) / procW; // 0..1 across the image
    track.rawY = (bestSy / bestArea + 0.5) / procH;
    // Confidence grows with blob size, reaching 1 at 4x the minimum size.
    track.conf = Math.min(1, bestArea / (cfg.minBlob * 4));
    track.x = laneX(track.rawX);
  }
  return bestLabel;
}

// The crop box in processing pixels (end values are exclusive). No crop = the whole image.
function cropPixels() {
  if (!crop) return { x0: 0, y0: 0, x1: procW, y1: procH };
  return {
    x0: clamp(Math.floor(crop.x0 * procW), 0, procW),
    y0: clamp(Math.floor(crop.y0 * procH), 0, procH),
    x1: clamp(Math.ceil(crop.x1 * procW), 0, procW),
    y1: clamp(Math.ceil(crop.y1 * procH), 0, procH),
  };
}

// Map raw image x (0..1) to the lane value (-1 far left … 0 centre … +1 far right).
// Works whichever way round the camera is (left can have a bigger raw x than right).
function laneX(rawX) {
  const { left: l, centre: c, right: r } = lanes;
  const onLeftSide = l < c ? rawX < c : rawX > c;
  let v = onLeftSide ? -(rawX - c) / (l - c) : (rawX - c) / (r - c);
  if (!isFinite(v)) v = 0;
  return clamp(v, -1, 1);
}

// ======================= Debug overlay =======================
function drawOverlay(bestLabel) {
  const od = overlayImg.data;
  const n = procW * procH;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (!mask[i]) { od[p + 3] = 0; continue; }
    if (track.found && labels[i] === bestLabel) {
      od[p] = 0; od[p + 1] = 255; od[p + 2] = 120; od[p + 3] = 170; // the ball: green
    } else {
      od[p] = 255; od[p + 1] = 0; od[p + 2] = 255; od[p + 3] = 120;  // other matches: purple
    }
  }
  overlayCtx.putImageData(overlayImg, 0, 0);

  // Darken everything outside the crop box
  if (crop) {
    const b = cropPixels();
    overlayCtx.fillStyle = 'rgba(0,0,0,0.6)';
    overlayCtx.fillRect(0, 0, procW, b.y0);                      // above
    overlayCtx.fillRect(0, b.y1, procW, procH - b.y1);           // below
    overlayCtx.fillRect(0, b.y0, b.x0, b.y1 - b.y0);             // left
    overlayCtx.fillRect(b.x1, b.y0, procW - b.x1, b.y1 - b.y0);  // right
    overlayCtx.strokeStyle = 'rgba(255,255,255,0.8)';
    overlayCtx.lineWidth = 1;
    overlayCtx.strokeRect(b.x0 + 0.5, b.y0 + 0.5, b.x1 - b.x0 - 1, b.y1 - b.y0 - 1);
  }

  // The crop box being dragged right now
  if (cropDrag) {
    const r = normaliseRect(cropDrag);
    overlayCtx.strokeStyle = '#ffeb3b';
    overlayCtx.lineWidth = 1;
    overlayCtx.strokeRect(r.x0 * procW, r.y0 * procH, (r.x1 - r.x0) * procW, (r.y1 - r.y0) * procH);
  }

  // Calibrated lane positions
  overlayCtx.fillStyle = 'rgba(80,160,255,0.85)';
  for (const k of ['left', 'centre', 'right']) {
    overlayCtx.fillRect(Math.round(lanes[k] * procW), 0, 1, procH);
  }

  // Centroid cross
  if (track.found) {
    const cx = Math.round(track.rawX * procW);
    const cy = Math.round(track.rawY * procH);
    overlayCtx.fillStyle = '#ffeb3b';
    overlayCtx.fillRect(cx - 6, cy, 13, 1);
    overlayCtx.fillRect(cx, cy - 6, 1, 13);
  }
}

// Pointer position as fractions 0..1 of the preview.
function pointerPos(e) {
  const rect = overlay.getBoundingClientRect();
  return {
    x: clamp((e.clientX - rect.left) / rect.width, 0, 1),
    y: clamp((e.clientY - rect.top) / rect.height, 0, 1),
  };
}

// Put the corners in order, whichever direction the box was dragged.
function normaliseRect(r) {
  return {
    x0: Math.min(r.x0, r.x1), y0: Math.min(r.y0, r.y1),
    x1: Math.max(r.x0, r.x1), y1: Math.max(r.y0, r.y1),
  };
}

// In crop mode, dragging on the preview draws the crop box. Otherwise a tap samples the ball colour.
overlay.addEventListener('pointerdown', (e) => {
  if (cropMode) {
    const p = pointerPos(e);
    cropDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    overlay.setPointerCapture(e.pointerId); // keep getting moves even if the finger leaves the preview
    return;
  }
  sampleColour(e);
});
overlay.addEventListener('pointermove', (e) => {
  if (!cropDrag) return;
  const p = pointerPos(e);
  cropDrag.x1 = p.x;
  cropDrag.y1 = p.y;
});
overlay.addEventListener('pointerup', () => {
  if (!cropDrag) return;
  const r = normaliseRect(cropDrag);
  cropDrag = null;
  if (r.x1 - r.x0 > 0.05 && r.y1 - r.y0 > 0.05) { // ignore accidental taps
    crop = r;
    saveSetting('crop2', crop);
  }
  setCropMode(false);
});
overlay.addEventListener('pointercancel', () => { cropDrag = null; });

function setCropMode(on) {
  cropMode = on;
  $('cropBtn').textContent = on ? 'Cancel' : 'Draw crop box';
  $('tapHint').firstChild.textContent = on ? 'Drag a box around the dribbling area ' : 'Tap the ball ';
}
$('cropBtn').addEventListener('click', () => setCropMode(!cropMode));
$('clearCropBtn').addEventListener('click', () => {
  crop = null;
  saveSetting('crop2', null);
  setCropMode(false);
});

// Sample the ball colour at the tapped point (average of a 5x5 patch).
function sampleColour(e) {
  if (!lastFrame) return;
  const pos = pointerPos(e);
  const px = Math.min(procW - 1, Math.floor(pos.x * procW));
  const py = Math.min(procH - 1, Math.floor(pos.y * procH));
  let r = 0, g = 0, b = 0, count = 0;
  for (let y = py - 2; y <= py + 2; y++) {
    for (let x = px - 2; x <= px + 2; x++) {
      if (x < 0 || y < 0 || x >= procW || y >= procH) continue;
      const p = (y * procW + x) * 4;
      r += lastFrame.data[p]; g += lastFrame.data[p + 1]; b += lastFrame.data[p + 2];
      count++;
    }
  }
  if (!count) return;
  r = Math.round(r / count); g = Math.round(g / count); b = Math.round(b / count);
  target = Object.assign({ r, g, b }, rgbToHsv(r, g, b));
  saveSetting('target', target);
  showSwatch();
}

function showSwatch() {
  $('swatch').style.background = target ? `rgb(${target.r},${target.g},${target.b})` : 'transparent';
}

// ======================= Sliders =======================
for (const key of ['hueTol', 'satTol', 'valTol', 'minBlob']) {
  const input = $(key);
  const out = $(key + 'Out');
  input.value = cfg[key];
  out.textContent = cfg[key];
  input.addEventListener('input', () => {
    cfg[key] = Number(input.value);
    out.textContent = input.value;
    saveSetting('sensorCfg', cfg);
  });
}

// ======================= Lane calibration =======================
document.querySelectorAll('[data-lane]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!track.found) { setStatus('Can\'t see the ball or marker, so nothing was saved. Tap it on the preview first.', 'warn'); return; }
    lanes[btn.dataset.lane] = track.rawX;
    saveSetting('lanes2', lanes);
    showLaneInfo();
  });
});
// Mirror switch. Flipping also flips the saved lanes and crop box, so they stay correct.
function applyMirror() {
  $('mirror').checked = mirror;
  video.style.transform = mirror ? 'scaleX(-1)' : ''; // the preview matches what's tracked
}
$('mirror').addEventListener('change', () => {
  mirror = $('mirror').checked;
  saveSetting('mirror', mirror);
  lanes = { left: 1 - lanes.left, centre: 1 - lanes.centre, right: 1 - lanes.right };
  saveSetting('lanes2', lanes);
  if (crop) {
    crop = { x0: 1 - crop.x1, y0: crop.y0, x1: 1 - crop.x0, y1: crop.y1 };
    saveSetting('crop2', crop);
  }
  applyMirror();
  showLaneInfo();
});
applyMirror();

$('resetLanes').addEventListener('click', () => {
  lanes = Object.assign({}, DEFAULT_LANES);
  saveSetting('lanes2', lanes);
  showLaneInfo();
});
function showLaneInfo() {
  $('laneInfo').textContent =
    `Saved raw x: left ${lanes.left.toFixed(2)} · centre ${lanes.centre.toFixed(2)} · right ${lanes.right.toFixed(2)}`;
}

// ======================= Pairing (PeerJS) =======================
let peer = null;
let conn = null;
let code = '';
let wantConnection = false;
let retryTimer = null;
let rttMs = null; // smoothed round-trip time

function setStatus(text, cls) {
  const s = $('status');
  s.textContent = text;
  s.className = 'status ' + (cls || '');
}

function connect() {
  code = $('codeInput').value.trim().toUpperCase();
  if (code.length !== 4) { setStatus('The code has 4 characters. Check the game screen.', 'warn'); return; }
  saveSetting('lastCode', code);
  wantConnection = true;

  if (typeof Peer === 'undefined') { setStatus('Couldn\'t load PeerJS. Are you online?', 'bad'); return; }

  if (!peer || peer.destroyed) {
    setStatus('Contacting pairing server…', 'warn');
    peer = new Peer(PEER_OPTIONS); // random id: the game doesn't need to find us
    peer.on('open', openConnection);
    peer.on('disconnected', () => {
      // lost the signalling server; P2P data keeps flowing, but reconnect for future retries
      setTimeout(() => { if (peer && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 1500);
    });
    peer.on('error', (err) => {
      console.warn('Peer error', err.type, err);
      if (err.type === 'peer-unavailable') {
        setStatus(`No game screen found with code ${code}. Is the game page open? Retrying…`, 'bad');
      } else {
        setStatus('Connection problem (' + err.type + '). Retrying…', 'bad');
      }
      conn = null;
      scheduleRetry();
    });
  } else if (peer.open) {
    openConnection();
  }
}

function openConnection() {
  if (!wantConnection) return;
  if (conn) { const old = conn; conn = null; old.close(); }
  setStatus(`Connecting to ${code}…`, 'warn');
  // JSON keeps messages simple. reliable:false lets the browser drop late messages
  // instead of queueing them, so a stale position never delays a fresh one.
  const c = peer.connect(PEER_PREFIX + code, { serialization: 'json', reliable: false });
  conn = c;
  c.on('open', () => {
    if (conn !== c) return;
    setStatus(`Connected to screen ${code} ✓`, 'ok');
    keepScreenAwake();
  });
  c.on('data', (msg) => {
    if (msg && msg.type === 'echo' && typeof msg.t === 'number') {
      const rtt = performance.now() - msg.t;
      rttMs = rttMs === null ? rtt : rttMs * 0.9 + rtt * 0.1;
    }
  });
  c.on('close', () => {
    if (conn !== c) return;
    conn = null;
    setStatus('Disconnected from the screen. Retrying…', 'bad');
    scheduleRetry();
  });
  c.on('error', (err) => console.warn('Connection error', err));
}

function scheduleRetry() {
  if (!wantConnection || retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!peer || peer.destroyed) { connect(); return; }
    if (peer.open) openConnection();
    else if (peer.disconnected) peer.reconnect(); // 'open' fires again, then openConnection runs
  }, 2500);
}

function send(msg) {
  if (conn && conn.open) {
    try { conn.send(msg); } catch (e) { /* channel closing; ignore */ }
  }
}

$('connectBtn').addEventListener('click', () => {
  connect();
  startCamera();
  keepScreenAwake();
});
$('codeInput').value = loadSetting('lastCode', '');
$('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('connectBtn').click(); });

// ======================= Body (pose) tracking =======================
// Uses Google's MediaPipe Pose Landmarker, loaded from a CDN only when body mode is first used.
// It finds the player's body in each frame; we send 17 points (see POSE_NAMES in common.js) as
// fractions 0..1 of the image, plus the hip centre as the ordinary x (so the other keeper games
// work with body tracking too, using the lane calibration).
const MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
const BONES = [ // pairs of indices into POSE_NAMES, for drawing the stick figure
  [1, 2], [1, 3], [3, 5], [5, 7], [2, 4], [4, 6], [6, 8], [1, 9], [2, 10], [9, 10],
  [9, 11], [11, 13], [13, 15], [10, 12], [12, 14], [14, 16],
];

let trackMode = loadSetting('trackMode', 'colour'); // 'colour' | 'pose'
let poseLandmarker = null;
let poseLoading = false;
let lastVideoTime = -1;
let lastPose = null;    // [[x, y, visibility], …] in POSE_NAMES order, or null
const poseCanvas = $('poseCanvas');
const poseCtx = poseCanvas.getContext('2d');

async function loadPoseModel() {
  if (poseLandmarker || poseLoading) return;
  poseLoading = true;
  $('poseStatus').textContent = 'Loading the body tracking model (about 15 MB the first time)…';
  try {
    const vision = await import(MP_BASE + '/vision_bundle.mjs');
    const files = await vision.FilesetResolver.forVisionTasks(MP_BASE + '/wasm');
    const make = (delegate) => vision.PoseLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: POSE_MODEL_URL, delegate },
      runningMode: 'VIDEO',
      numPoses: 1,
    });
    try {
      poseLandmarker = await make('GPU');
    } catch (e) {
      console.warn('GPU pose tracking failed, using the CPU instead', e);
      poseLandmarker = await make('CPU');
    }
    $('poseStatus').textContent = 'Body tracking ready ✓ Stand back so your whole body is in view.';
  } catch (e) {
    console.error(e);
    $('poseStatus').textContent = 'Couldn\'t load body tracking: ' + e.message;
  } finally {
    poseLoading = false;
  }
}

function processPose(now) {
  if (!poseLandmarker) return;
  if (video.currentTime === lastVideoTime) return; // no new camera frame yet
  lastVideoTime = video.currentTime;
  const result = poseLandmarker.detectForVideo(video, now);
  const lm = result.landmarks && result.landmarks[0];
  track.area = 0;
  if (!lm) {
    lastPose = null;
    track.found = false;
    track.conf = 0;
    return;
  }
  lastPose = POSE_IDS.map((i) => {
    const p = lm[i];
    const x = mirror ? 1 - p.x : p.x;
    return [+x.toFixed(4), +p.y.toFixed(4), +(p.visibility ?? 1).toFixed(2)];
  });
  // Confidence: how clearly the shoulders and hips are seen.
  const core = [1, 2, 9, 10].map((i) => lastPose[i][2]);
  track.conf = core.reduce((a, b) => a + b, 0) / core.length;
  track.found = track.conf > 0.3;
  track.rawX = (lastPose[9][0] + lastPose[10][0]) / 2; // hip centre
  track.rawY = (lastPose[9][1] + lastPose[10][1]) / 2;
  track.x = laneX(track.rawX);
}

function drawPose() {
  const w = 480;
  const h = Math.round((w * video.videoHeight) / video.videoWidth) || 360;
  if (poseCanvas.width !== w || poseCanvas.height !== h) { poseCanvas.width = w; poseCanvas.height = h; }
  poseCtx.clearRect(0, 0, w, h);
  // calibrated lane positions
  poseCtx.fillStyle = 'rgba(80,160,255,0.85)';
  for (const k of ['left', 'centre', 'right']) poseCtx.fillRect(Math.round(lanes[k] * w) - 1, 0, 2, h);
  if (!lastPose) return;
  poseCtx.lineWidth = 5;
  poseCtx.lineCap = 'round';
  poseCtx.strokeStyle = '#00ff78';
  for (const [a, b] of BONES) {
    const p = lastPose[a], q = lastPose[b];
    if (p[2] < 0.3 || q[2] < 0.3) continue;
    poseCtx.beginPath();
    poseCtx.moveTo(p[0] * w, p[1] * h);
    poseCtx.lineTo(q[0] * w, q[1] * h);
    poseCtx.stroke();
  }
  poseCtx.fillStyle = '#ffeb3b';
  for (const p of lastPose) {
    if (p[2] < 0.3) continue;
    poseCtx.beginPath();
    poseCtx.arc(p[0] * w, p[1] * h, 5, 0, Math.PI * 2);
    poseCtx.fill();
  }
}

function applyTrackMode() {
  $('trackMode').value = trackMode;
  document.body.classList.toggle('pose-mode', trackMode === 'pose');
  $('previewTitle').textContent = trackMode === 'pose'
    ? '2 · Stand back so your whole body is in view'
    : '2 · Tap the ball (or keeper marker) to pick its colour';
  if (trackMode === 'pose') loadPoseModel();
  else $('poseStatus').textContent = '';
  lastPose = null;
}
$('trackMode').addEventListener('change', () => {
  trackMode = $('trackMode').value;
  saveSetting('trackMode', trackMode);
  applyTrackMode();
});

// ======================= Main loop =======================
let frames = 0;
let fpsT0 = performance.now();

function loop() {
  requestAnimationFrame(loop);
  // performance.now(), not requestAnimationFrame's time: the echo handler measures the round trip
  // with performance.now(), so the timestamp we send must come from the same clock.
  const now = performance.now();

  frames++;
  if (now - fpsT0 >= 1000) {
    $('fps').textContent = Math.round((frames * 1000) / (now - fpsT0)) + ' fps';
    frames = 0;
    fpsT0 = now;
  }

  if ($('testMode').checked) {
    // Pretend the ball is wherever the slider is (to test pairing without a camera).
    track.found = true;
    track.conf = 1;
    track.area = 0;
    track.x = Number($('testSlider').value);
    track.rawY = 0.5;
  } else {
    if (!cameraStarted || video.readyState < 2 || !video.videoWidth) return;
    if (trackMode === 'pose') {
      processPose(now);
      drawPose();
    } else {
      if (video.videoWidth !== srcW || video.videoHeight !== srcH) sizeBuffers();
      const bestLabel = processFrame();
      drawOverlay(bestLabel);
    }
  }

  // Send every frame. When the ball is lost we send conf 0 and the last known x.
  send({
    type: 'pos',
    x: +track.x.toFixed(4),
    y: +track.rawY.toFixed(4),
    conf: +track.conf.toFixed(3),
    area: track.area,
    t: now,
    rtt: rttMs === null ? null : Math.round(rttMs),
    // body mode only: the stick figure points, and the picture's width/height ratio
    pose: trackMode === 'pose' && lastPose && !$('testMode').checked
      ? { pts: lastPose, aspect: +(video.videoWidth / video.videoHeight).toFixed(3) }
      : undefined,
  });

  updateReadouts();
}

function updateReadouts() {
  $('rawX').textContent = track.found ? track.rawX.toFixed(2) : '–';
  $('calX').textContent = track.found ? track.x.toFixed(2) : '–';
  $('rawY').textContent = track.found ? track.rawY.toFixed(2) : '–';
  $('conf').textContent = track.conf.toFixed(2);
  $('area').textContent = track.area;
  $('rtt').textContent = rttMs === null ? '–' : Math.round(rttMs) + ' ms';
  $('xdot').style.left = ((track.x + 1) / 2) * 100 + '%';
}

// ======================= Front / back camera =======================
$('facing').value = facing;
$('facing').addEventListener('change', () => {
  facing = $('facing').value;
  saveSetting('facing', facing);
  if (!cameraStarted) return;
  video.srcObject.getTracks().forEach((t) => t.stop()); // restart with the other camera
  cameraStarted = false;
  startCamera();
});

// ======================= Demo mode (About page) =======================
// sensor.html?demo=1 tracks a computer-drawn ball instead of a real camera, and never
// connects or saves anything. It shows what the tracking overlay looks like.
function startDemo() {
  document.body.classList.add('demo');
  saveSetting = () => {}; // never touch the visitor's real settings
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 480;
  const g = c.getContext('2d');
  const t0 = performance.now();
  function paint() {
    const t = (performance.now() - t0) / 1000;
    // wooden floor
    g.fillStyle = '#5a4030';
    g.fillRect(0, 0, 640, 480);
    g.fillStyle = 'rgba(0,0,0,0.18)';
    for (let y = 0; y < 480; y += 60) g.fillRect(0, y, 640, 3);
    // an orange cone in the corner, outside the crop box (so it's ignored)
    g.fillStyle = '#ff7a10';
    g.beginPath(); g.moveTo(40, 100); g.lineTo(70, 20); g.lineTo(100, 100); g.fill();
    // the ball, dribbled left and right at a varying pace
    const phase = t * 2.6 + Math.sin(t * 0.7) * 1.5;
    const bx = 320 + 210 * Math.sin(phase), by = 320 + 18 * Math.sin(phase * 2);
    // the stick, following the ball
    g.strokeStyle = '#1d2733'; g.lineWidth = 14; g.lineCap = 'round';
    g.beginPath(); g.moveTo(520, 480); g.lineTo(bx + 38, by + 10); g.lineTo(bx + 30, by + 34); g.stroke();
    g.fillStyle = '#ff7a10';
    g.beginPath(); g.arc(bx, by, 26, 0, Math.PI * 2); g.fill();
    g.fillStyle = 'rgba(255,255,255,0.35)'; // highlight
    g.beginPath(); g.arc(bx - 8, by - 9, 7, 0, Math.PI * 2); g.fill();
  }
  setInterval(paint, 33);
  paint();
  mirror = false;
  applyMirror();
  Object.assign(cfg, { hueTol: 15, satTol: 35, valTol: 35, minBlob: 10 });
  target = Object.assign({ r: 255, g: 122, b: 16 }, rgbToHsv(255, 122, 16));
  lanes = Object.assign({}, DEFAULT_LANES);
  crop = { x0: 0.2, y0: 0.25, x1: 0.98, y1: 0.98 };
  showSwatch();
  video.srcObject = c.captureStream(30);
  video.play().then(() => { cameraStarted = true; });
}

// ======================= Start up =======================
const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.has('demo');
if (DEMO) trackMode = 'colour';
applyTrackMode();
if (DEMO) {
  startDemo();
} else if (PARAMS.get('code')) {
  // Opened from the game's "Open camera window" / "Copy camera link": connect straight away.
  $('codeInput').value = PARAMS.get('code').toUpperCase();
  connect();
  startCamera();
}
showSwatch();
showLaneInfo();
requestAnimationFrame(loop);
