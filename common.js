/*
 * common.js — small helpers shared by game.html (iPad) and sensor.html (iPhone).
 */
'use strict';

// Every room code is turned into a PeerJS id with this prefix, so our ids
// don't collide with other apps using the free PeerJS cloud server.
const PEER_PREFIX = 'hockey-dribble-v1-';

// Options passed to `new Peer()`. With no host given, PeerJS uses its free
// cloud signalling server (0.peerjs.com). Signalling is only used to set up
// the connection; after that, data flows peer-to-peer (WebRTC) over WiFi.
const PEER_OPTIONS = { debug: 1 };

// Room-code alphabet: no 0/O or 1/I, so codes are easy to read across a room.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeRoomCode(length = 4) {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

// ---- localStorage helpers (wrapped in try/catch: private mode / quota can throw) ----
function loadSetting(key, fallback) {
  try {
    const raw = localStorage.getItem('hd.' + key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function saveSetting(key, value) {
  try {
    localStorage.setItem('hd.' + key, JSON.stringify(value));
  } catch (e) {
    /* ignore: settings just won't persist */
  }
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// ---- Screen Wake Lock: keep the screen from sleeping while in use ----
// Supported in Safari from iOS/iPadOS 16.4. Must be requested after a user tap.
// The lock is dropped when the page is hidden, so we re-request it on return.
let wakeLock = null;
let wakeLockWanted = false;

async function keepScreenAwake() {
  wakeLockWanted = true;
  if (!('wakeLock' in navigator) || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (e) {
    console.warn('Wake lock failed:', e);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wakeLockWanted) keepScreenAwake();
});

// ---- Body tracking (pose) points sent from the camera page to the game ----
// MediaPipe's pose model finds 33 body landmarks; we send these 17, in this order.
// "l"/"r" are the player's own left and right.
const POSE_IDS = [0, 11, 12, 13, 14, 15, 16, 19, 20, 23, 24, 25, 26, 27, 28, 31, 32];
const POSE_NAMES = ['nose', 'lShoulder', 'rShoulder', 'lElbow', 'rElbow', 'lWrist', 'rWrist',
  'lHand', 'rHand', 'lHip', 'rHip', 'lKnee', 'rKnee', 'lAnkle', 'rAnkle', 'lFoot', 'rFoot'];
