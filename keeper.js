/*
 * keeper.js — goalkeeper games.
 *
 *   angles: an attacker moves around the D. Get on the right angle (the line that splits
 *           the attacker's view of the two posts) before they shoot.
 *   shots:  the attacker shoots at the goal. Be on the angle, then move to block the shot.
 *
 * The camera tracks a coloured marker on the keeper (a bib, or tape on the helmet).
 * Input x (-1 … +1) moves the keeper sideways along an arc in front of the goal.
 *
 * World coordinates are in metres: origin = centre of the goal line,
 * +x = the keeper's right (screen right), +y = out towards the pitch.
 *
 * The screen has two parts:
 *   - top: an overhead view of the goal, the D, the attacker and the keeper
 *   - bottom: a zoomed "position bar" showing just the keeper's sideways position,
 *     big enough to read from a couple of metres away
 */
'use strict';

(() => {
  // ---- Pitch geometry (real hockey sizes) ----
  const GOAL_HALF = 1.83;      // half the goal width (goal is 3.66 m wide)
  const GOAL_DEPTH = 0.9;      // how deep the goal is drawn
  const D_RADIUS = 14.63;      // the shooting circle
  const PENALTY_SPOT = 6.4;

  // ---- Keeper ----
  const KEEPER_ARC = 2.0;          // the keeper moves on an arc this far from the goal centre
  const KEEPER_RANGE = 1.9;        // input -1..1 maps to this many metres left/right
  const KEEPER_HALF_WIDTH = 0.55;  // how far either side of centre the keeper can block (body + pads)
  const BALL_RADIUS = 0.1;         // a bit bigger than a real ball, so it's easier to see

  // ---- Attacker positions ----
  const ATTACK_MAX_ANGLE = 1.0;    // radians either side of straight ahead (~57°)
  const ATTACK_R_MIN = 8;          // metres from the goal centre
  const ATTACK_R_MAX = 14;

  // ---- Screen layout (fractions of screen height) ----
  const VIEW_TOP = 0.13, VIEW_BOTTOM = 0.74;   // overhead view (goal line at the bottom)
  const VIEW_DEPTH = 16.5;                     // metres of pitch shown in the overhead view
  const BAR_TOP = 0.80, BAR_BOTTOM = 0.95;     // position bar

  const KEEPER_COLOUR = '#d4f53c';
  const ATTACKER_COLOUR = '#f85149';

  // ======================= Geometry helpers =======================
  const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
  const dot = (a, b) => a.x * b.x + a.y * b.y;
  const len = (a) => Math.hypot(a.x, a.y);
  const norm = (a) => { const l = len(a) || 1; return { x: a.x / l, y: a.y / l }; };
  const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const polar = (th, r) => ({ th, r, x: r * Math.sin(th), y: r * Math.cos(th) });

  // Where the keeper is, from the input x (-1..1).
  function keeperPos(x) {
    const kx = clamp(x, -1, 1) * KEEPER_RANGE;
    return { x: kx, y: Math.sqrt(Math.max(0, KEEPER_ARC * KEEPER_ARC - kx * kx)) };
  }

  // The ideal keeper x for an attacker at A: follow the line that splits the angle
  // between the two posts (as seen from A) until it meets the keeper's arc.
  function idealKeeperX(A) {
    const toL = norm(sub({ x: -GOAL_HALF, y: 0 }, A));
    const toR = norm(sub({ x: GOAL_HALF, y: 0 }, A));
    const d = norm({ x: toL.x + toR.x, y: toL.y + toR.y });
    // solve |A + t·d| = KEEPER_ARC, taking the first crossing coming from A
    const b = dot(A, d);
    const c = dot(A, A) - KEEPER_ARC * KEEPER_ARC;
    const disc = b * b - c;
    if (disc < 0) return 0;
    const t = -b - Math.sqrt(disc);
    return clamp(A.x + t * d.x, -KEEPER_RANGE, KEEPER_RANGE);
  }

  // Fraction (0..1) of the way along the shot A→T where it crosses the keeper's arc.
  function arcCrossing(A, T) {
    const D = sub(T, A);
    const a = dot(D, D), b = dot(A, D), c = dot(A, A) - KEEPER_ARC * KEEPER_ARC;
    const disc = b * b - a * c;
    if (disc < 0) return 1;
    return clamp((-b - Math.sqrt(disc)) / a, 0, 1);
  }

  // A random attacking position, not too close (in angle) to the previous one.
  function randomAttacker(prev) {
    let p;
    for (let i = 0; i < 20; i++) {
      p = polar((Math.random() * 2 - 1) * ATTACK_MAX_ANGLE,
                ATTACK_R_MIN + Math.random() * (ATTACK_R_MAX - ATTACK_R_MIN));
      if (!prev || Math.abs(p.th - prev.th) > 0.35) break;
    }
    return p;
  }

  // ======================= Drawing helpers =======================
  // World (metres) → screen (CSS pixels) for the overhead view.
  function makeView() {
    const top = VIEW_TOP * H, bottom = VIEW_BOTTOM * H;
    const s = (bottom - top) / VIEW_DEPTH; // pixels per metre
    return { s, X: (x) => W / 2 + x * s, Y: (y) => bottom - y * s };
  }

  // Keeper x (metres) → screen x in the position bar. Lines up with the mouse in simulate mode.
  const barX = (kx) => xToPx(kx / KEEPER_RANGE);

  function drawPitch(v) {
    ctx.fillStyle = '#0b3d2e';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 3;

    // The D: two quarter circles around the posts joined by a straight line
    ctx.beginPath();
    for (let a = Math.PI; a >= Math.PI / 2; a -= 0.05) {
      ctx.lineTo(v.X(-GOAL_HALF + D_RADIUS * Math.cos(a)), v.Y(D_RADIUS * Math.sin(a)));
    }
    for (let a = Math.PI / 2; a >= 0; a -= 0.05) {
      ctx.lineTo(v.X(GOAL_HALF + D_RADIUS * Math.cos(a)), v.Y(D_RADIUS * Math.sin(a)));
    }
    ctx.lineTo(v.X(GOAL_HALF + D_RADIUS), v.Y(0));
    ctx.stroke();

    // Back line
    ctx.beginPath();
    ctx.moveTo(0, v.Y(0));
    ctx.lineTo(W, v.Y(0));
    ctx.stroke();

    // Penalty spot
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(v.X(0), v.Y(PENALTY_SPOT), 3, 0, Math.PI * 2);
    ctx.fill();

    // Goal (behind the line)
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(v.X(-GOAL_HALF), v.Y(0), GOAL_HALF * 2 * v.s, GOAL_DEPTH * v.s);
    ctx.lineWidth = 5;
    ctx.strokeRect(v.X(-GOAL_HALF), v.Y(0), GOAL_HALF * 2 * v.s, GOAL_DEPTH * v.s);

    // The keeper's arc (faint)
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 8]);
    ctx.beginPath();
    for (let kx = -KEEPER_RANGE; kx <= KEEPER_RANGE + 1e-6; kx += 0.1) {
      const p = keeperPos(kx / KEEPER_RANGE);
      ctx.lineTo(v.X(p.x), v.Y(p.y));
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Lines from the attacker to both posts, and (optionally) the angle-splitting line.
  function drawAngleLines(v, A, showBisector) {
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(v.X(A.x), v.Y(A.y));
    ctx.lineTo(v.X(-GOAL_HALF), v.Y(0));
    ctx.lineTo(v.X(GOAL_HALF), v.Y(0));
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = 'rgba(255,255,255,0.4)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(v.X(-GOAL_HALF), v.Y(0));
    ctx.lineTo(v.X(A.x), v.Y(A.y));
    ctx.lineTo(v.X(GOAL_HALF), v.Y(0));
    ctx.stroke();

    if (showBisector) {
      const ideal = keeperPos(idealKeeperX(A) / KEEPER_RANGE);
      ctx.strokeStyle = 'rgba(255,235,59,0.8)';
      ctx.setLineDash([10, 8]);
      ctx.beginPath();
      ctx.moveTo(v.X(A.x), v.Y(A.y));
      ctx.lineTo(v.X(ideal.x), v.Y(ideal.y));
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function drawAttacker(v, A, highlight) {
    const r = Math.max(10, 0.6 * v.s);
    ctx.beginPath();
    ctx.arc(v.X(A.x), v.Y(A.y), r, 0, Math.PI * 2);
    ctx.fillStyle = ATTACKER_COLOUR;
    ctx.fill();
    ctx.lineWidth = highlight ? 5 : 3;
    ctx.strokeStyle = highlight ? '#ffeb3b' : '#fff';
    ctx.stroke();
  }

  function drawBall(v, P) {
    ctx.beginPath();
    ctx.arc(v.X(P.x), v.Y(P.y), Math.max(6, BALL_RADIUS * v.s * 1.6), 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#111';
    ctx.stroke();
  }

  // The keeper, seen from above: a wide bar (body + pads) facing out from the goal.
  function drawKeeper(v, now) {
    const p = keeperPos(displayX);
    ctx.save();
    ctx.translate(v.X(p.x), v.Y(p.y));
    ctx.rotate(Math.atan2(p.x, p.y));
    const w = KEEPER_HALF_WIDTH * 2 * v.s;
    const h = 0.45 * v.s;
    ctx.fillStyle = isTrackingLost(now) ? '#6e7681' : KEEPER_COLOUR;
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(-w / 2, -h / 2, w, h, h / 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath(); // helmet
    ctx.arc(0, 0, 0.22 * v.s, 0, Math.PI * 2);
    ctx.fillStyle = '#222';
    ctx.fill();
    ctx.restore();
  }

  // The zoomed position bar: posts, the target zone, the ball and the keeper.
  function drawBar(now, opts) {
    const f = fieldRect();
    const top = BAR_TOP * H, bottom = BAR_BOTTOM * H, mid = (top + bottom) / 2;
    const h = bottom - top;

    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.beginPath();
    ctx.roundRect(f.left, top, f.width, h, 16);
    ctx.fill();

    // Target zone (where the keeper should be)
    if (opts.target !== undefined) {
      ctx.fillStyle = opts.targetColour || 'rgba(63,185,80,0.45)';
      const l = barX(opts.target - opts.tolerance), r = barX(opts.target + opts.tolerance);
      ctx.fillRect(l, top + 4, r - l, h - 8);
    }

    // Goal posts and centre mark
    ctx.fillStyle = '#fff';
    for (const px of [-GOAL_HALF, GOAL_HALF]) ctx.fillRect(barX(px) - 4, top, 8, h);
    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    ctx.fillRect(barX(0) - 1, top + h * 0.3, 2, h * 0.4);

    // Keeper: a pill as wide as what they can block, plus a centre line
    const kx = keeperPos(displayX).x;
    const kl = barX(kx - KEEPER_HALF_WIDTH), kr = barX(kx + KEEPER_HALF_WIDTH);
    ctx.fillStyle = isTrackingLost(now) ? '#6e7681' : KEEPER_COLOUR;
    ctx.beginPath();
    ctx.roundRect(kl, mid - h * 0.28, kr - kl, h * 0.56, h * 0.28);
    ctx.fill();
    ctx.fillStyle = '#111';
    ctx.fillRect(barX(kx) - 2, mid - h * 0.28, 4, h * 0.56);

    // Incoming ball (pinned to the edge of the bar while it's still wide of it)
    if (opts.ballX !== undefined) {
      ctx.beginPath();
      ctx.arc(barX(clamp(opts.ballX, -KEEPER_RANGE * 1.02, KEEPER_RANGE * 1.02)), mid, h * 0.18, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#111';
      ctx.stroke();
    }
  }

  // Big "SAVED" / "GOAL" text just above the goal.
  function drawResultText(v, saved) {
    ctx.font = `900 ${Math.round(H * 0.09)}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 8;
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    const text = saved ? 'SAVED!' : 'GOAL';
    const y = v.Y(PENALTY_SPOT + 2.5);
    ctx.strokeText(text, W / 2, y);
    ctx.fillStyle = saved ? '#3fb950' : ATTACKER_COLOUR;
    ctx.fillText(text, W / 2, y);
  }

  const DEMO_ATTACKER = polar(0.5, 11); // shown in the menu before a game starts

  // ======================= Game: angles =======================
  // Phases: 'move' (attacker runs to a new spot) → 'set' (attacker stops; you have
  // `hold` seconds to be on the angle) → 'result' (shot: saved or goal) → 'move' …
  GAME_TYPES.angles = {
    label: 'Keeper angles',
    statLabel: 'On angle',
    missLabel: 'Goals',
    trackedThing: 'MARKER',

    difficulty: {
      //        moveSpeed: attacker speed (radians/s around the goal); hold: seconds before the shot;
      //        tol: how close (metres) to the ideal spot counts; guide: show the angle line + target
      easy:   { moveSpeed: 0.55, hold: 1.6, tol: 0.35, guide: true },
      medium: { moveSpeed: 0.8,  hold: 1.1, tol: 0.25, guide: true },
      hard:   { moveSpeed: 1.15, hold: 0.7, tol: 0.17, guide: false },
    },

    init(g) {
      g.att = randomAttacker(null);
      g.from = g.to = g.att;
      g.phase = 'set';
      g.phaseT = 0;
      g.phaseDur = g.diff.hold + 1; // a little extra time for the first one
      g.onAngleTime = 0;  // seconds spent on the right angle…
      g.trackedTime = 0;  // …out of this many
      g.lastSaved = false;
    },

    update(g, dt, now) {
      g.phaseT += dt;
      const ideal = idealKeeperX(g.att);
      const onAngle = Math.abs(keeperPos(displayX).x - ideal) <= g.diff.tol;

      if (g.phase !== 'result') {
        g.trackedTime += dt;
        if (onAngle) g.onAngleTime += dt;
      }

      if (g.phase === 'move') {
        const t = Math.min(1, g.phaseT / g.phaseDur);
        const e = t * t * (3 - 2 * t); // ease in and out
        g.att = polar(g.from.th + (g.to.th - g.from.th) * e, g.from.r + (g.to.r - g.from.r) * e);
        if (t >= 1) { g.phase = 'set'; g.phaseT = 0; g.phaseDur = g.diff.hold; }
      } else if (g.phase === 'set') {
        if (g.phaseT >= g.phaseDur) {
          // The attacker shoots: were you on the angle?
          g.lastSaved = onAngle;
          g.phase = 'result';
          g.phaseT = 0;
          g.phaseDur = 0.8;
          if (onAngle) scoreSuccess(); else scoreMiss(now);
        }
      } else if (g.phase === 'result') {
        if (g.phaseT >= g.phaseDur) {
          g.from = g.att;
          g.to = randomAttacker(g.att);
          g.phase = 'move';
          g.phaseT = 0;
          g.phaseDur = Math.max(0.5, Math.abs(g.to.th - g.from.th) / g.diff.moveSpeed);
        }
      }
    },

    // Demo: stand on the angle.
    autopilot(g) {
      return idealKeeperX(g.att) / KEEPER_RANGE;
    },

    stat(now, g) {
      return g && g.trackedTime > 0 ? Math.round((100 * g.onAngleTime) / g.trackedTime) + '%' : '–';
    },

    summary(g) {
      const pct = g.trackedTime > 0 ? Math.round((100 * g.onAngleTime) / g.trackedTime) : 0;
      return `Goals conceded ${g.misses} · On angle ${pct}% of the time`;
    },

    draw(now, g) {
      const v = makeView();
      const diff = g ? g.diff : this.difficulty[settings.difficulty] || this.difficulty.medium;
      const A = g ? g.att : DEMO_ATTACKER;
      const result = g && g.phase === 'result';
      const showGuide = diff.guide || result; // on Hard, the answer only shows after the shot

      drawPitch(v);
      drawAngleLines(v, A, showGuide);
      drawKeeper(v, now);
      drawAttacker(v, A, g && g.phase === 'set');
      if (result) drawResultText(v, g.lastSaved);

      const ideal = idealKeeperX(A);
      drawBar(now, showGuide ? {
        target: ideal,
        tolerance: diff.tol,
        targetColour: result && !g.lastSaved ? 'rgba(248,81,73,0.45)' : undefined,
      } : {});
    },
  };

  // ======================= Game: shots =======================
  // Phases: 'windup' (attacker on the ball: get on the angle) → 'flight' (the shot:
  // move to block it) → 'rest' → next shot.
  GAME_TYPES.shots = {
    label: 'Keeper shots',
    statLabel: 'Save %',
    missLabel: 'Goals',
    trackedThing: 'MARKER',

    difficulty: {
      //        windup: seconds before the shot; flight: seconds for the ball to reach the goal;
      //        rest: pause between shots; guide: show the angle target during the wind-up
      easy:   { windup: 1.4, flight: 1.5,  rest: 0.9, guide: true },
      medium: { windup: 1.0, flight: 1.05, rest: 0.7, guide: false },
      hard:   { windup: 0.7, flight: 0.75, rest: 0.5, guide: false },
    },

    init(g) {
      g.att = null;
      newShot(g, true);
    },

    update(g, dt, now) {
      g.phaseT += dt;
      const shot = g.shot;

      if (g.phase === 'windup') {
        if (g.phaseT >= g.phaseDur) { g.phase = 'flight'; g.phaseT = 0; }
      } else if (g.phase === 'flight') {
        shot.s = g.phaseT / g.diff.flight;
        if (!shot.resolved && shot.s >= shot.sCross) {
          // The ball reaches the keeper's arc: is the keeper in the way?
          const P = lerp(shot.from, shot.to, shot.sCross);
          shot.saved = len(sub(P, keeperPos(displayX))) <= KEEPER_HALF_WIDTH + BALL_RADIUS;
          shot.resolved = true;
          shot.hitPoint = P;
          shot.resolvedT = g.phaseT;
          if (shot.saved) scoreSuccess(); else scoreMiss(now);
          if (!g.running) return;
        }
        const doneAfter = shot.saved ? shot.resolvedT + 0.5 : g.diff.flight * 1.08;
        if (shot.resolved && g.phaseT >= doneAfter) { g.phase = 'rest'; g.phaseT = 0; }
      } else if (g.phase === 'rest') {
        if (g.phaseT >= g.diff.rest) newShot(g, false);
      }
    },

    // Demo: get on the angle during the wind-up, then move to where the shot crosses the arc.
    autopilot(g) {
      if (g.phase === 'flight' && !g.shot.resolved) {
        return lerp(g.shot.from, g.shot.to, g.shot.sCross).x / KEEPER_RANGE;
      }
      return idealKeeperX(g.att) / KEEPER_RANGE;
    },

    stat(now, g) {
      const n = g ? g.score + g.misses : 0;
      return n ? Math.round((100 * g.score) / n) + '%' : '–';
    },

    summary(g) {
      const n = g.score + g.misses;
      return `Saves ${g.score}/${n} (${n ? Math.round((100 * g.score) / n) : 0}%)`;
    },

    draw(now, g) {
      const v = makeView();
      const diff = g ? g.diff : this.difficulty[settings.difficulty] || this.difficulty.medium;
      const A = g ? g.att : DEMO_ATTACKER;
      const phase = g ? g.phase : 'windup';
      const shot = g && g.shot;

      drawPitch(v);
      drawAngleLines(v, A, diff.guide && phase === 'windup');
      drawKeeper(v, now);
      drawAttacker(v, A, phase === 'windup' && g);

      // Ball: at the attacker's stick, in flight, or deflected away after a save
      let ballPos = null;
      if (phase === 'windup') {
        ballPos = { x: A.x * 0.95, y: A.y * 0.95 }; // just in front of the attacker
      } else if (phase === 'flight' || (phase === 'rest' && shot && !shot.saved)) {
        if (shot.saved && g.phaseT > shot.resolvedT) {
          // bounce back out from the keeper
          const out = norm(shot.hitPoint);
          const d = (g.phaseT - shot.resolvedT) * 9;
          ballPos = { x: shot.hitPoint.x + out.x * d, y: shot.hitPoint.y + out.y * d };
        } else {
          ballPos = lerp(shot.from, shot.to, Math.min(shot.s, 1.08));
        }
      }
      if (ballPos) drawBall(v, ballPos);
      if (shot && shot.resolved) drawResultText(v, shot.saved);

      const barOpts = {};
      if (diff.guide && phase === 'windup') {
        barOpts.target = idealKeeperX(A);
        barOpts.tolerance = 0.25;
      }
      if (g && phase === 'flight' && ballPos) barOpts.ballX = ballPos.x;
      drawBar(now, barOpts);
    },
  };

  // Set up the next shot: a new attacker position and a random target inside the goal.
  function newShot(g, first) {
    g.att = randomAttacker(g.att);
    const target = { x: (Math.random() * 2 - 1) * (GOAL_HALF - 0.25), y: 0 };
    const from = { x: g.att.x * 0.95, y: g.att.y * 0.95 };
    g.shot = {
      from,
      to: target,
      s: 0,
      sCross: arcCrossing(from, target),
      resolved: false,
      saved: false,
    };
    g.phase = 'windup';
    g.phaseT = 0;
    g.phaseDur = g.diff.windup + (first ? 1 : 0);
  }
})();
