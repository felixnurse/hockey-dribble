/*
 * game.js — the iPad screen: pairing, input, menu, HUD, countdown and the main loop.
 *
 * The actual games live in their own files and register themselves in GAME_TYPES:
 *   dribble.js  — gates scroll down, steer the ball through the gaps
 *   keeper.js   — goalkeeper games: "angles" (positioning) and "shots" (shot stopping)
 *   reactions.js — goalkeeper reactions: reach the balls with your hands or feet (body tracking)
 *
 * Input: x from -1 (far left) … 0 (centre) … +1 (far right), either from the
 * iPhone sensor or from the mouse / a finger ("simulate" mode).
 *
 * Messages from the sensor (iPhone):  { type: 'pos', x, y, conf, area, t, rtt }
 * Messages back to the sensor:        { type: 'echo', t }  (t copied from the sensor,
 *   so the sensor can work out the round-trip time and send it back as `rtt`)
 *
 * A game type is an object with:
 *   label                 name shown in results
 *   statLabel, stat(now)  the 4th HUD stat (e.g. dribbles/s)
 *   missLabel             what a miss is called in practice mode ("Walls", "Goals")
 *   trackedThing          'BALL' or 'MARKER', for the "… LOST" warning
 *   difficulty            { easy, medium, hard } settings for this game
 *   init(game)            set up game-specific state
 *   update(game, dt, now) advance the game; call scoreSuccess()/scoreMiss()
 *   draw(now, game)       draw everything (game is null in the menu before a game)
 *   summary(game)         extra text for the results panel
 *   autopilot(game, now)  the x a good player would aim for (drives the About page demos)
 *   demoStep(game, dt, now) optional: run the demo player itself instead of using autopilot
 */
'use strict';

// ======================= Tunables =======================
const COUNTDOWN_SECONDS = 3;      // "3, 2, 1, GO" before play starts or resumes
const START_LIVES = 3;
const TIMED_SECONDS = 60;
const SMOOTH_TAU = 0.07;          // smoothing time constant in seconds (bigger = smoother, laggier)
const CONF_LOST = 0.15;           // below this confidence the ball counts as lost
const LOST_DELAY_MS = 250;        // ...for at least this long, before the warning shows
const SIGNAL_TIMEOUT_MS = 1000;   // no messages for this long = "no signal"
const DIR_VEL_THRESHOLD = 1.5;    // x units/second: slower movements don't count as a direction change
const DCPS_WINDOW_S = 3;          // direction changes per second are averaged over this window

const GAME_TYPES = {};            // filled in by dribble.js and keeper.js

// Demo mode (used by the About page): game.html?demo=dribble plays itself, with no
// pairing and no menu. Each game type provides autopilot(game, now) -> target x.
const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.get('demo');  // null, or a key in GAME_TYPES
const DEMO_REACTION_MS = 250;     // the autopilot reacts this late…
const DEMO_SPEED = 3;             // …and moves at most this many x units per second

// ======================= DOM =======================
const canvas = document.getElementById('field');
const ctx = canvas.getContext('2d');
const el = (id) => document.getElementById(id);
const menu = el('menu');
const warningEl = el('warning');

// ======================= State =======================
const settings = {
  game: loadSetting('game', 'dribble'),      // key in GAME_TYPES
  difficulty: loadSetting('difficulty', 'medium'),
  mode: loadSetting('mode', 'lives'),        // 'lives' | 'practice' | 'timed'
  smoothing: loadSetting('smoothing', true),
  simulate: loadSetting('simulate', false),  // true = steer with mouse / finger instead of the camera
};
if (DEMO) {
  // Demos never read or change the player's own settings.
  Object.assign(settings, { game: DEMO, difficulty: PARAMS.get('difficulty') || 'medium',
                            mode: 'practice', smoothing: true, simulate: false });
}

let game = null;      // the current game, or null before the first one
let inputX = 0;       // latest target x from the sensor or the mouse
let displayX = 0;     // what the marker shows (inputX, maybe smoothed)

// Sensor connection
let peer = null;
let conn = null;
let roomCode = null;
let lastSensorAt = 0;   // performance.now() of the last 'pos' message
let sensorConf = 0;
let lowConfSince = 0;   // when confidence first dropped below CONF_LOST (0 = it hasn't)
let sensorRtt = null;   // round trip time in ms, as measured by the sensor
let msgTimes = [];      // arrival times of recent messages, to show the message rate
let latestPose = null;  // body tracking: { pts, aspect, at } from the camera page in body mode
let pointerPx = null;   // last mouse / finger position on screen { x, y } (simulate mode)

// Direction-change tracking (a measure of dribble / footwork speed)
const dir = { lastX: null, lastT: 0, lastSign: 0, changes: [] };

// ======================= Canvas sizing =======================
let W = 0, H = 0;
function resize() {
  const dpr = window.devicePixelRatio || 1;
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // draw in CSS pixels
}
window.addEventListener('resize', resize);
resize();

// The field is the playing area. x -1..1 maps to its width.
function fieldRect() {
  const margin = W * 0.04;
  return { left: margin, width: W - margin * 2 };
}
const xToPx = (x) => { const f = fieldRect(); return f.left + ((x + 1) / 2) * f.width; };
const pxToX = (px) => { const f = fieldRect(); return ((px - f.left) / f.width) * 2 - 1; };

// ======================= Pairing (PeerJS) =======================
function setupPeer(code) {
  roomCode = code;
  el('roomCode').textContent = code;
  setConnStatus('Connecting to pairing server…', 'warn');

  peer = new Peer(PEER_PREFIX + code, PEER_OPTIONS);

  peer.on('open', () => {
    saveSetting('roomCode', code); // reuse the same code next time, so the phone can reconnect
    if (!conn || !conn.open) setConnStatus('Waiting for the camera. Enter this code on the camera page.', 'warn');
  });

  // The sensor connects to us.
  peer.on('connection', (c) => {
    if (conn && conn !== c) conn.close(); // only one sensor at a time: newest wins
    conn = c;
    c.on('open', () => {
      if (conn !== c) return;
      setConnStatus('Camera connected ✓', 'ok');
      resetDirectionTracking();
    });
    c.on('data', (msg) => { if (conn === c) onSensorMessage(msg); });
    c.on('close', () => {
      if (conn !== c) return;
      conn = null;
      setConnStatus('Camera disconnected. Waiting for it to reconnect…', 'bad');
    });
    c.on('error', (err) => console.warn('Connection error', err));
  });

  // Lost the signalling server (e.g. WiFi blip). Existing P2P links keep working;
  // reconnect so a new sensor can still find us.
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    setConnStatus('Pairing server lost, reconnecting…', 'warn');
    setTimeout(() => { if (!peer.destroyed) peer.reconnect(); }, 1500);
  });

  peer.on('error', (err) => {
    console.warn('Peer error', err.type, err);
    if (err.type === 'unavailable-id') {
      // Someone (maybe our own old tab) already has this code: pick a new one.
      peer.destroy();
      setupPeer(makeRoomCode());
    } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
      setConnStatus('Can\'t reach the pairing server. Check the internet connection.', 'bad');
    } else {
      setConnStatus('Pairing error: ' + err.type, 'bad');
    }
  });
}

function setConnStatus(text, cls) {
  const s = el('connStatus');
  s.textContent = text;
  s.className = 'status ' + (cls || '');
}

function onSensorMessage(msg) {
  if (!msg || msg.type !== 'pos') return;
  const now = performance.now();

  // Echo the sensor's timestamp straight back so it can measure the round trip.
  try { conn.send({ type: 'echo', t: msg.t }); } catch (e) { /* ignore */ }

  lastSensorAt = now;
  msgTimes.push(now);
  sensorConf = msg.conf;
  if (typeof msg.rtt === 'number') sensorRtt = msg.rtt;
  if (msg.pose && Array.isArray(msg.pose.pts)) latestPose = { pts: msg.pose.pts, aspect: msg.pose.aspect, at: now };

  if (msg.conf < CONF_LOST) {
    if (!lowConfSince) lowConfSince = now;
  } else {
    lowConfSince = 0;
  }

  if (!settings.simulate && msg.conf >= CONF_LOST) {
    inputX = clamp(msg.x, -1, 1);
    // Use the sensor's own timestamps for velocity: they're steadier than arrival times.
    trackDirection(inputX, msg.t);
  }
}

// ======================= Simulated sensor (mouse / touch) =======================
function onPointer(e) {
  if (!settings.simulate) return;
  pointerPx = { x: e.clientX, y: e.clientY };
  inputX = clamp(pxToX(e.clientX), -1, 1);
  trackDirection(inputX, performance.now());
}
window.addEventListener('pointermove', onPointer);
window.addEventListener('pointerdown', onPointer);

// ======================= Direction changes per second =======================
// Count sign changes of the x velocity, ignoring slow movements (sensor noise).
function trackDirection(x, tMs) {
  if (dir.lastX !== null) {
    const dt = (tMs - dir.lastT) / 1000;
    if (dt < 0.008) return; // too close together to measure a velocity; wait for the next sample
    const v = (x - dir.lastX) / dt;
    if (Math.abs(v) > DIR_VEL_THRESHOLD) {
      const sign = Math.sign(v);
      if (dir.lastSign !== 0 && sign !== dir.lastSign) {
        dir.changes.push(performance.now()); // local clock, for the rolling window
        if (game && game.running) game.dirChanges++;
      }
      dir.lastSign = sign;
    }
  }
  dir.lastX = x;
  dir.lastT = tMs;
}

function resetDirectionTracking() {
  dir.lastX = null;
  dir.lastSign = 0;
  dir.changes = [];
}

function directionChangesPerSecond(now) {
  const cutoff = now - DCPS_WINDOW_S * 1000;
  while (dir.changes.length && dir.changes[0] < cutoff) dir.changes.shift();
  return dir.changes.length / DCPS_WINDOW_S;
}

// ======================= Game lifecycle =======================
function newGame() {
  const typeName = settings.game in GAME_TYPES ? settings.game : 'dribble';
  const type = GAME_TYPES[typeName];
  game = {
    typeName,
    type,
    running: true,
    paused: false,
    mode: settings.mode,
    difficultyName: settings.difficulty,
    diff: type.difficulty[settings.difficulty],
    elapsed: 0,
    score: 0,
    streak: 0,
    bestStreak: 0,
    misses: 0,
    lives: START_LIVES,
    dirChanges: 0,
    flashUntil: 0,
    countdownUntil: performance.now() + COUNTDOWN_SECONDS * 1000, // nothing moves until then
  };
  type.init(game);
  el('result').hidden = true;
  hideMenu();
  if (!DEMO) keepScreenAwake();
}

// Demo autopilot: chase the game's suggested target, a little late and at a human speed.
const demoTargets = [];
function demoStep(dt, now) {
  if (game.type.demoStep) { game.type.demoStep(game, dt, now); return; }
  demoTargets.push({ t: now, x: game.type.autopilot(game, now) });
  while (demoTargets.length > 1 && demoTargets[1].t <= now - DEMO_REACTION_MS) demoTargets.shift();
  const target = demoTargets[0].x;
  const maxStep = DEMO_SPEED * dt;
  inputX = clamp(inputX + clamp(target - inputX, -maxStep, maxStep), -1, 1);
  trackDirection(inputX, now);
}

function updateGame(dt, now) {
  game.elapsed += dt;
  if (game.mode === 'timed' && game.elapsed >= TIMED_SECONDS) {
    endGame();
    return;
  }
  game.type.update(game, dt, now);
}

// Game types call these when the player succeeds (gate passed, shot saved) or fails.
function scoreSuccess() {
  game.score++;
  game.streak++;
  game.bestStreak = Math.max(game.bestStreak, game.streak);
}

function scoreMiss(now) {
  game.misses++;
  game.streak = 0;
  game.flashUntil = now + 300;
  if (game.mode === 'lives') {
    game.lives--;
    if (game.lives <= 0) endGame();
  }
}

function endGame() {
  game.running = false;
  const bestKey = `best.${game.typeName}.${game.mode}.${game.difficultyName}`;
  const best = loadSetting(bestKey, 0);
  const isBest = game.score > best;
  if (isBest) saveSetting(bestKey, game.score);

  const r = el('result');
  r.innerHTML =
    `${game.type.label}: ${game.mode === 'timed' ? 'time!' : 'game over'} Score <strong>${game.score}</strong>` +
    (isBest ? ' 🏆 New best!' : ` (best ${best})`) +
    `<br>Best streak ${game.bestStreak} · ${game.type.summary(game)} · Time ${Math.round(game.elapsed)} s`;
  r.hidden = false;
  showMenu();
}

function pauseGame() {
  if (game && game.running) game.paused = true;
  showMenu();
}

function showMenu() {
  el('resumeBtn').hidden = !(game && game.running && game.paused);
  el('startBtn').textContent = game ? 'New game' : 'Start';
  menu.hidden = false;
}

function hideMenu() {
  menu.hidden = true;
}

// The game type to show: the running game's, otherwise the one picked in the menu.
function activeType() {
  if (game && game.running) return game.type;
  return GAME_TYPES[settings.game] || GAME_TYPES.dribble;
}

// ======================= Settings UI =======================
function refreshSettingButtons() {
  document.querySelectorAll('.seg').forEach((seg) => {
    const key = seg.dataset.setting;
    seg.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', String(settings[key]) === b.dataset.value);
    });
  });
}

document.querySelectorAll('.seg').forEach((seg) => {
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const key = seg.dataset.setting;
    let value = b.dataset.value;
    if (value === 'true' || value === 'false') value = value === 'true';
    settings[key] = value;
    saveSetting(key, value);
    if (key === 'simulate') resetDirectionTracking();
    refreshSettingButtons();
  });
});
refreshSettingButtons();

el('startBtn').addEventListener('click', newGame);
el('resumeBtn').addEventListener('click', () => {
  game.paused = false;
  game.countdownUntil = performance.now() + COUNTDOWN_SECONDS * 1000; // time to get back in position
  hideMenu();
});
el('pauseBtn').addEventListener('click', pauseGame);

// ---- Running the camera on this same device ----
// The camera page with our room code in the link connects by itself.
function cameraLink() {
  return new URL('sensor.html?code=' + encodeURIComponent(roomCode || ''), location.href).href;
}
el('openCameraBtn').addEventListener('click', () => {
  // A separate small window (not a tab), so it stays visible next to the game.
  window.open(cameraLink(), 'dribble-camera', 'popup,width=460,height=900');
});
el('copyLinkBtn').addEventListener('click', async () => {
  const btn = el('copyLinkBtn');
  try {
    await navigator.clipboard.writeText(cameraLink());
    btn.textContent = 'Link copied ✓';
  } catch (e) {
    window.prompt('Copy this link into another browser:', cameraLink());
  }
  setTimeout(() => { btn.textContent = 'Copy camera link'; }, 2500);
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') pauseGame();
  if ((e.key === ' ' || e.key === 'Enter') && !menu.hidden) { e.preventDefault(); newGame(); }
});

// ======================= Drawing (shared overlays) =======================
function drawOverlays(now) {
  // Red flash on a miss
  if (game && now < game.flashUntil) {
    ctx.fillStyle = `rgba(248,81,73,${0.35 * ((game.flashUntil - now) / 300)})`;
    ctx.fillRect(0, 0, W, H);
  }

  // Countdown: 3, 2, 1, then "GO!" for half a second
  if (game && game.running && !game.paused) {
    const left = game.countdownUntil - now;
    let text = null;
    if (left > 0) text = String(Math.ceil(left / 1000));
    else if (left > -500) text = 'GO!';
    if (text) {
      ctx.font = `900 ${Math.round(H * 0.3)}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 10;
      ctx.strokeStyle = 'rgba(0,0,0,0.6)';
      ctx.strokeText(text, W / 2, H * 0.45);
      ctx.fillStyle = text === 'GO!' ? '#3fb950' : '#fff';
      ctx.fillText(text, W / 2, H * 0.45);
    }
  }
}

// ======================= HUD + warnings =======================
// True when the camera is in use but can't currently see the ball / marker.
function isTrackingLost(now) {
  if (settings.simulate || !conn || !conn.open) return false;
  if (now - lastSensorAt > SIGNAL_TIMEOUT_MS) return true;
  return lowConfSince !== 0 && now - lowConfSince > LOST_DELAY_MS;
}

function updateHud(now, type) {
  el('hudScore').textContent = game ? game.score : 0;
  el('hudStreak').textContent = game ? game.streak : 0;
  if (game && game.mode === 'timed') {
    el('hudThirdLabel').textContent = 'Time';
    el('hudThird').textContent = Math.max(0, Math.ceil(TIMED_SECONDS - game.elapsed));
  } else if (game && game.mode === 'practice') {
    el('hudThirdLabel').textContent = type.missLabel;
    el('hudThird').textContent = game.misses;
  } else {
    el('hudThirdLabel').textContent = 'Lives';
    el('hudThird').textContent = game ? '♥'.repeat(Math.max(0, game.lives)) || '0' : START_LIVES;
  }
  el('hudStatLabel').textContent = type.statLabel;
  el('hudStat').textContent = type.stat(now, game && game.type === type ? game : null);

  // Connection pill: status · message rate · latency
  while (msgTimes.length && msgTimes[0] < now - 1000) msgTimes.shift();
  const pill = el('hudStatus');
  if (settings.simulate) {
    pill.textContent = '🖱️ Simulated input';
    pill.className = 'pill';
  } else if (conn && conn.open) {
    const rtt = sensorRtt === null ? '–' : Math.round(sensorRtt);
    pill.textContent = `📷 ${msgTimes.length} Hz · RTT ${rtt} ms`;
    pill.className = 'pill ' + (msgTimes.length > 10 ? 'ok' : 'warn');
  } else {
    pill.textContent = roomCode ? `Code ${roomCode} · no camera` : 'Starting…';
    pill.className = 'pill bad';
  }

  // Big warning in the middle of the screen
  if (isTrackingLost(now)) {
    warningEl.textContent = now - lastSensorAt > SIGNAL_TIMEOUT_MS ? 'NO SIGNAL' : type.trackedThing + ' LOST';
    warningEl.hidden = false;
  } else {
    warningEl.hidden = true;
  }
}

// ======================= Main loop =======================
let lastFrameAt = performance.now();
function frame() {
  // Use performance.now() rather than the time requestAnimationFrame passes in: inside an
  // iframe (the About page demos) that can be on a different clock from our other timers.
  const now = performance.now();
  // cap dt so a stall doesn't teleport things, and never let time run backwards
  const dt = clamp((now - lastFrameAt) / 1000, 0, 0.05);
  lastFrameAt = now;

  if (DEMO && game) demoStep(dt, now);

  // Light exponential smoothing (frame-rate independent), or none.
  if (settings.smoothing) {
    displayX += (inputX - displayX) * (1 - Math.exp(-dt / SMOOTH_TAU));
  } else {
    displayX = inputX;
  }

  if (game && game.running && !game.paused && now >= game.countdownUntil) updateGame(dt, now);

  const type = activeType();
  type.draw(now, game && game.type === type ? game : null);
  drawOverlays(now);
  updateHud(now, type);
  requestAnimationFrame(frame);
}

// ======================= Start up =======================
// Runs once every script (including the game types) has loaded.
window.addEventListener('DOMContentLoaded', () => {
  if (DEMO && GAME_TYPES[DEMO]) {
    document.body.classList.add('demo'); // hides the menu and connection UI
    newGame();
    game.countdownUntil = 0;
    requestAnimationFrame(frame);
    return;
  }
  if (typeof Peer === 'undefined') {
    setConnStatus('Couldn\'t load PeerJS (offline?). Mouse/touch simulation still works.', 'bad');
  } else {
    setupPeer(loadSetting('roomCode', null) || makeRoomCode());
  }
  showMenu();
  requestAnimationFrame(frame);
});
