/*
 * reactions.js — "Keeper reactions": a goalkeeper reaction game played with your whole body.
 *
 * The camera page (in Body mode) sends 17 body points. The game draws you as a stick figure
 * and puts balls around you: high or wide ones for your hands (yellow ✋), low ones for your
 * feet (blue 🦶). Touch each ball with the right kind of limb before the shrinking ring
 * closes. Your reaction time is measured for every save.
 *
 * Without a camera (mouse/touch mode, and the About page demo) a computer-drawn figure
 * reaches towards the pointer, or towards the ball by itself.
 *
 * "Pose units": X = x × aspect, Y = y, where x, y are 0..1 across the camera picture and
 * aspect is its width / height. So distances are measured in picture heights, the same
 * scale left-right as up-down.
 */
'use strict';

(() => {
  const I = Object.fromEntries(POSE_NAMES.map((n, i) => [n, i])); // name → index
  const BONES = [
    ['lShoulder', 'rShoulder'], ['lShoulder', 'lElbow'], ['lElbow', 'lWrist'], ['lWrist', 'lHand'],
    ['rShoulder', 'rElbow'], ['rElbow', 'rWrist'], ['rWrist', 'rHand'],
    ['lShoulder', 'lHip'], ['rShoulder', 'rHip'], ['lHip', 'rHip'],
    ['lHip', 'lKnee'], ['lKnee', 'lAnkle'], ['lAnkle', 'lFoot'],
    ['rHip', 'rKnee'], ['rKnee', 'rAnkle'], ['rAnkle', 'rFoot'],
  ];

  // Where balls appear, in units of the player's torso length (shoulders to hips).
  // Hand spots are measured from the middle of the shoulders, foot spots from the middle of the hips.
  // Negative X = the player's left (the screen's left, as the camera picture is mirrored).
  const HAND_SPOTS = [[-1.15, -0.85], [1.15, -0.85], [-1.55, 0.35], [1.55, 0.35], [0, -1.45]];
  const FOOT_SPOTS = [[-1.15, 1.75], [1.15, 1.75], [-0.8, 1.4], [0.8, 1.4]];
  const HAND_CHANCE = 0.6;        // share of balls that are for the hands
  const RESULT_SECONDS = 0.5;     // how long the hit/miss feedback shows

  const HAND_COLOUR = '#ffd23f';
  const FOOT_COLOUR = '#3fd0ff';
  const KIT_COLOUR = 'rgba(212,245,60,0.35)';

  const SIM_ASPECT = 4 / 3;       // picture shape for the computer-drawn figure
  const POSE_STALE_MS = 500;      // body data older than this counts as "no body"
  const POSE_SMOOTH_TAU = 0.05;   // seconds; light smoothing of the camera's body points

  let shown = null;   // the figure being drawn: { pts, aspect }
  let body = null;    // the same, measured: { pts, aspect, S, Hc, L }, or null if not clear enough
  let smoothPts = null;
  let lastDrawAt = 0;
  const demo = { reach: null, ext: 0, delay: 0, forTarget: null };

  // ======================= Helpers =======================
  const lerpP = (a, b, t) => ({ X: a.X + (b.X - a.X) * t, Y: a.Y + (b.Y - a.Y) * t });

  // The midpoint of a→b, pushed sideways by amt (for elbows and knees).
  function bend(a, b, amt) {
    const dx = b.X - a.X, dy = b.Y - a.Y, d = Math.hypot(dx, dy) || 1;
    return { X: (a.X + b.X) / 2 + (-dy / d) * amt, Y: (a.Y + b.Y) / 2 + (dx / d) * amt };
  }

  // Shoulder centre S, hip centre Hc and torso length L, or null if the body isn't clear.
  function measure(pts, aspect) {
    const P = (n) => ({ X: pts[I[n]][0] * aspect, Y: pts[I[n]][1], v: pts[I[n]][2] });
    const ls = P('lShoulder'), rs = P('rShoulder'), lh = P('lHip'), rh = P('rHip');
    if (Math.min(ls.v, rs.v, lh.v, rh.v) < 0.4) return null;
    const S = { X: (ls.X + rs.X) / 2, Y: (ls.Y + rs.Y) / 2 };
    const Hc = { X: (lh.X + rh.X) / 2, Y: (lh.Y + rh.Y) / 2 };
    const L = Math.hypot(S.X - Hc.X, S.Y - Hc.Y);
    if (L < 0.05) return null;
    return { pts, aspect, S, Hc, L };
  }

  // Where the camera picture goes on screen (fitted below the HUD).
  function layout(aspect) {
    const top = H * 0.13, bottom = H * 0.99, h = bottom - top;
    let s = h;
    if (s * aspect > W * 0.96) s = (W * 0.96) / aspect;
    const ox = (W - s * aspect) / 2, oy = top + (h - s) / 2;
    return {
      s, ox, oy,
      X: (X) => ox + X * s,
      Y: (Y) => oy + Y * s,
      toPose: (px, py) => ({ X: (px - ox) / s, Y: (py - oy) / s }),
    };
  }

  // ======================= Computer-drawn figure =======================
  // A keeper in a ready stance. If `reach` is given, the nearest hand (above the waist) or
  // foot (below) stretches towards it; ext (0..1) is how far it has got.
  function virtualBody(reach, ext) {
    const a = SIM_ASPECT, L = 0.22;
    const lean = reach ? clamp((reach.X - a / 2) * 0.2 * ext, -0.12, 0.12) : 0;
    const cx = a / 2 + lean;
    const S = { X: cx, Y: 0.3 }, Hc = { X: cx, Y: 0.52 };
    const J = {
      nose: { X: cx, Y: S.Y - 0.55 * L },
      lShoulder: { X: cx - 0.42 * L, Y: S.Y }, rShoulder: { X: cx + 0.42 * L, Y: S.Y },
      lHip: { X: cx - 0.28 * L, Y: Hc.Y }, rHip: { X: cx + 0.28 * L, Y: Hc.Y },
    };
    const ends = { // ready position: hands out at waist height, feet apart
      lHand: { X: cx - 0.95 * L, Y: Hc.Y - 0.15 * L }, rHand: { X: cx + 0.95 * L, Y: Hc.Y - 0.15 * L },
      lFoot: { X: cx - 0.55 * L, Y: Hc.Y + 1.75 * L }, rFoot: { X: cx + 0.55 * L, Y: Hc.Y + 1.75 * L },
    };
    if (reach && ext > 0) {
      const isHand = reach.Y < Hc.Y + 0.6 * L;
      const side = reach.X < cx ? 'l' : 'r';
      const end = side + (isHand ? 'Hand' : 'Foot');
      const root = J[side + (isHand ? 'Shoulder' : 'Hip')];
      const maxLen = (isHand ? 1.6 : 1.85) * L;
      const dx = reach.X - root.X, dy = reach.Y - root.Y, d = Math.hypot(dx, dy) || 1;
      const k = Math.min(1, maxLen / d); // as far as the limb can reach
      ends[end] = lerpP(ends[end], { X: root.X + dx * k, Y: root.Y + dy * k }, ext);
    }
    for (const side of ['l', 'r']) {
      const out = side === 'l' ? -1 : 1;
      const sh = J[side + 'Shoulder'], hand = ends[side + 'Hand'];
      J[side + 'Hand'] = hand;
      J[side + 'Wrist'] = lerpP(sh, hand, 0.88);
      J[side + 'Elbow'] = bend(sh, hand, -out * 0.18 * L);
      const hip = J[side + 'Hip'], foot = ends[side + 'Foot'];
      J[side + 'Foot'] = foot;
      J[side + 'Ankle'] = lerpP(hip, foot, 0.9);
      J[side + 'Knee'] = bend(hip, foot, -out * 0.12 * L);
    }
    return POSE_NAMES.map((n) => [J[n].X / a, J[n].Y, 1]);
  }

  // Work out this frame's body: computer-drawn (demo / mouse) or from the camera.
  function updateBody(now, dt) {
    if (DEMO || settings.simulate) {
      let reach = null, ext = 0;
      if (DEMO) {
        reach = demo.reach;
        ext = demo.ext;
      } else if (pointerPx) {
        const p = layout(SIM_ASPECT).toPose(pointerPx.x, pointerPx.y);
        // the pointer near the body's middle means "stand ready"
        if (Math.hypot(p.X - SIM_ASPECT / 2, p.Y - 0.41) > 0.14) { reach = p; ext = 1; }
      }
      shown = { pts: virtualBody(reach, ext), aspect: SIM_ASPECT };
      body = measure(shown.pts, shown.aspect);
      return;
    }
    if (!latestPose || now - latestPose.at > POSE_STALE_MS) {
      shown = body = smoothPts = null;
      return;
    }
    let pts = latestPose.pts;
    if (settings.smoothing) {
      const k = 1 - Math.exp(-dt / POSE_SMOOTH_TAU);
      if (!smoothPts || smoothPts.length !== pts.length) {
        smoothPts = pts.map((p) => p.slice());
      } else {
        smoothPts = smoothPts.map((q, i) => [q[0] + (pts[i][0] - q[0]) * k, q[1] + (pts[i][1] - q[1]) * k, pts[i][2]]);
      }
      pts = smoothPts;
    }
    shown = { pts, aspect: latestPose.aspect || SIM_ASPECT };
    body = measure(pts, shown.aspect);
  }

  // ======================= Targets =======================
  // Put a ball at a random spot around the player: not the same spot as last time, and not
  // where a hand or foot already is (that would count as an instant save).
  function spawnTarget(g) {
    const hand = Math.random() < HAND_CHANCE;
    const spots = hand ? HAND_SPOTS : FOOT_SPOTS;
    const base = hand ? body.S : body.Hc;
    const r = g.diff.size * body.L;
    const options = [];
    spots.forEach(([dx, dy], i) => {
      const key = (hand ? 'h' : 'f') + i;
      const t = {
        X: clamp(base.X + dx * body.L, 0.05 * body.aspect, 0.95 * body.aspect),
        Y: clamp(base.Y + dy * body.L, 0.04, 0.97),
        kind: hand ? 'hand' : 'foot',
        r: r * 2.5, // "already touching" test with a generous margin
      };
      if (key !== g.lastSpot && !touching(body, t)) options.push({ key, t });
    });
    if (!options.length) return; // try again next frame
    const pick = options[Math.floor(Math.random() * options.length)];
    g.lastSpot = pick.key;
    g.target = Object.assign(pick.t, { r, born: g.elapsed, done: false });
  }

  // Is a hand (or foot, for foot balls) touching the ball?
  function touching(b, t) {
    const names = t.kind === 'hand' ? ['lHand', 'rHand', 'lWrist', 'rWrist'] : ['lFoot', 'rFoot', 'lAnkle', 'rAnkle'];
    return names.some((n) => {
      const p = b.pts[I[n]];
      return p[2] >= 0.4 && Math.hypot(p[0] * b.aspect - t.X, p[1] - t.Y) <= t.r;
    });
  }

  // ======================= Drawing =======================
  function drawFigure(lay, fig, highlight, now) {
    const m = measure(fig.pts, fig.aspect);
    const L = m ? m.L : 0.2;
    const P = (n) => { const p = fig.pts[I[n]]; return { x: lay.X(p[0] * fig.aspect), y: lay.Y(p[1]), v: p[2] }; };
    const lost = isTrackingLost(now);

    // shirt: the shoulders-to-hips shape
    const ls = P('lShoulder'), rs = P('rShoulder'), rh = P('rHip'), lh = P('lHip');
    if (Math.min(ls.v, rs.v, rh.v, lh.v) >= 0.3) {
      ctx.fillStyle = lost ? 'rgba(110,118,129,0.35)' : KIT_COLOUR;
      ctx.beginPath();
      ctx.moveTo(ls.x, ls.y); ctx.lineTo(rs.x, rs.y); ctx.lineTo(rh.x, rh.y); ctx.lineTo(lh.x, lh.y);
      ctx.closePath();
      ctx.fill();
    }

    // bones
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(6, 0.09 * L * lay.s);
    ctx.strokeStyle = lost ? '#6e7681' : '#f0f3f6';
    for (const [a, b] of BONES) {
      const p = P(a), q = P(b);
      if (p.v < 0.3 || q.v < 0.3) continue;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
    }

    // head (helmet)
    const nose = P('nose');
    if (nose.v >= 0.3) {
      ctx.beginPath();
      ctx.arc(nose.x, nose.y, 0.3 * L * lay.s, 0, Math.PI * 2);
      ctx.fillStyle = '#222';
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.stroke();
    }

    // gloves and kickers, glowing when they're the ones needed
    const ends = [['lHand', 'hand'], ['rHand', 'hand'], ['lFoot', 'foot'], ['rFoot', 'foot']];
    for (const [n, kind] of ends) {
      const p = P(n);
      if (p.v < 0.3) continue;
      ctx.save();
      if (highlight === kind) { ctx.shadowColor = kind === 'hand' ? HAND_COLOUR : FOOT_COLOUR; ctx.shadowBlur = 25; }
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(8, 0.16 * L * lay.s), 0, Math.PI * 2);
      ctx.fillStyle = lost ? '#6e7681' : kind === 'hand' ? HAND_COLOUR : FOOT_COLOUR;
      ctx.fill();
      ctx.restore();
    }
  }

  function drawTarget(lay, t, g) {
    const x = lay.X(t.X), y = lay.Y(t.Y), r = t.r * lay.s;
    const colour = t.kind === 'hand' ? HAND_COLOUR : FOOT_COLOUR;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (!t.done) {
      // shrinking ring: closes when time runs out
      const left = 1 - clamp((g.elapsed - t.born) / g.diff.window, 0, 1);
      ctx.beginPath();
      ctx.arc(x, y, r * (1 + 1.4 * left), 0, Math.PI * 2);
      ctx.strokeStyle = colour;
      ctx.lineWidth = 5;
      ctx.stroke();
      // the ball, ringed in the limb colour
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = colour;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, r * 0.72, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.font = `${Math.round(r * 0.9)}px -apple-system, sans-serif`;
      ctx.fillText(t.kind === 'hand' ? '✋' : '🦶', x, y + r * 0.05);
    } else {
      // feedback: a green burst and the reaction time, or a red MISS
      const age = g.elapsed - t.doneAt;
      ctx.globalAlpha = clamp(1 - age / RESULT_SECONDS, 0, 1);
      ctx.beginPath();
      ctx.arc(x, y, r * (1 + age * 3), 0, Math.PI * 2);
      ctx.strokeStyle = t.hit ? '#3fb950' : '#f85149';
      ctx.lineWidth = 8;
      ctx.stroke();
      ctx.font = `900 ${Math.round(H * 0.06)}px -apple-system, sans-serif`;
      ctx.lineWidth = 6;
      ctx.strokeStyle = 'rgba(0,0,0,0.6)';
      const text = t.hit ? `${t.ms} ms` : 'MISS';
      ctx.strokeText(text, x, y - r - H * 0.05);
      ctx.fillStyle = t.hit ? '#3fb950' : '#f85149';
      ctx.fillText(text, x, y - r - H * 0.05);
      ctx.globalAlpha = 1;
    }
  }

  function drawMessage(text) {
    ctx.font = `700 ${Math.round(H * 0.045)}px -apple-system, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f0f3f6';
    ctx.fillText(text, W / 2, H * 0.55);
  }

  // ======================= The game =======================
  GAME_TYPES.reactions = {
    label: 'Keeper reactions',
    statLabel: 'Reaction',
    missLabel: 'Misses',
    trackedThing: 'PLAYER',

    difficulty: {
      //        window: seconds to reach each ball; gap: pause between balls;
      //        size: ball radius as a share of your torso length
      easy:   { window: 2.2, gap: 0.8,  size: 0.36 },
      medium: { window: 1.5, gap: 0.5,  size: 0.29 },
      hard:   { window: 1.0, gap: 0.35, size: 0.23 },
    },

    init(g) {
      g.target = null;
      g.wait = 0.4;
      g.reactions = []; // reaction times (ms) of every save
      g.lastSpot = null;
    },

    update(g, dt, now) {
      const t = g.target;
      if (!t) {
        g.wait -= dt;
        if (g.wait <= 0 && body) spawnTarget(g); // wait until the player can be seen
        return;
      }
      if (!t.done) {
        if (body && touching(body, t)) {
          t.done = true;
          t.hit = true;
          t.doneAt = g.elapsed;
          t.ms = Math.round((g.elapsed - t.born) * 1000);
          g.reactions.push(t.ms);
          scoreSuccess();
        } else if (g.elapsed - t.born >= g.diff.window) {
          t.done = true;
          t.hit = false;
          t.doneAt = g.elapsed;
          scoreMiss(now);
        }
      } else if (g.elapsed - t.doneAt >= RESULT_SECONDS) {
        g.target = null;
        g.wait = g.diff.gap;
      }
    },

    // About page demo: reach for each ball after a human-like delay; now and then be too slow.
    demoStep(g, dt) {
      const t = g.target;
      if (t && t !== demo.forTarget) {
        demo.forTarget = t;
        demo.reach = { X: t.X, Y: t.Y };
        demo.delay = Math.random() < 0.12 ? 99 : 0.25 + Math.random() * 0.3;
      }
      const reaching = t && !t.done && g.elapsed - t.born > demo.delay;
      demo.ext = clamp(demo.ext + (reaching ? 1 : -1) * dt * 4.5, 0, 1);
    },

    stat(now, g) {
      if (!g || !g.reactions.length) return '–';
      return Math.round(g.reactions.reduce((a, b) => a + b, 0) / g.reactions.length) + ' ms';
    },

    summary(g) {
      const n = g.score + g.misses;
      if (!g.reactions.length) return `Hits 0/${n}`;
      const avg = Math.round(g.reactions.reduce((a, b) => a + b, 0) / g.reactions.length);
      return `Hits ${g.score}/${n} · Avg reaction ${avg} ms · Fastest ${Math.min(...g.reactions)} ms`;
    },

    draw(now, g) {
      const dt = clamp((now - lastDrawAt) / 1000, 0, 0.05);
      lastDrawAt = now;
      updateBody(now, dt);

      ctx.fillStyle = '#0d1b2a';
      ctx.fillRect(0, 0, W, H);

      const aspect = shown ? shown.aspect : SIM_ASPECT;
      const lay = layout(aspect);
      // the camera's view
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = 2;
      ctx.strokeRect(lay.ox, lay.oy, lay.s * aspect, lay.s);

      if (shown) drawFigure(lay, shown, g && g.target && !g.target.done ? g.target.kind : null, now);
      if (g && g.target) drawTarget(lay, g.target, g);

      if (!shown) {
        drawMessage(conn && conn.open
          ? 'On the camera page, set Track to "Body", then step into view'
          : 'Connect the camera (Track: Body), or choose Input: Mouse / touch');
      } else if (!body) {
        drawMessage('Step back so your whole body is in view');
      }
    },
  };
})();
