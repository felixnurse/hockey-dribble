/*
 * dribble.js — the dribbling game: gates (walls with a gap) scroll down the screen
 * and you steer the ball through the gaps.
 *
 * Coordinates: x -1 (far left) … +1 (far right); y 0 (top of screen) … 1 (bottom).
 */
'use strict';

const LANES = [-0.67, 0, 0.67];   // gap centres: left, centre, right
const LANE_CHANGE_CHANCE = 0.75;  // how often the next gap is in a different lane
const PLAYER_Y = 0.85;            // where the ball marker sits (0..1 down the screen)
const PLAYER_RADIUS = 0.06;       // marker radius in x units
const GATE_THICKNESS = 0.035;     // wall thickness in screen heights

GAME_TYPES.dribble = {
  label: 'Dribble',
  statLabel: 'Dribbles / s',
  missLabel: 'Walls',
  trackedThing: 'BALL',

  difficulty: {
    //        speed: screen heights per second; interval: seconds between gates;
    //        gap: gap width in x units (the field is 2 units wide)
    easy:   { speed: 0.32, interval: 1.7,  gap: 0.62 },
    medium: { speed: 0.45, interval: 1.15, gap: 0.48 },
    hard:   { speed: 0.60, interval: 0.85, gap: 0.38 },
  },

  init(g) {
    g.gates = [];
    g.spawnTimer = 0; // spawn the first gate straight away
    g.lastLane = null;
  },

  update(g, dt, now) {
    g.spawnTimer -= dt;
    if (g.spawnTimer <= 0) {
      spawnGate(g);
      g.spawnTimer += g.diff.interval;
    }
    for (const gate of g.gates) {
      gate.y += g.diff.speed * dt;
      if (!gate.resolved && gate.y >= PLAYER_Y) resolveGate(gate, now);
      if (!g.running) return; // the game ended on that gate
    }
    g.gates = g.gates.filter((gate) => gate.y < 1.15);
  },

  stat(now) {
    return directionChangesPerSecond(now).toFixed(1);
  },

  // Demo: aim for the next gap, with a small side-to-side wobble like a real dribble.
  autopilot(g, now) {
    const next = g.gates.find((gate) => !gate.resolved);
    const lane = next ? (next.gapL + next.gapR) / 2 : 0;
    return lane + 0.1 * Math.sin((now / 1000) * Math.PI * 2 * 3);
  },

  summary(g) {
    const avg = g.elapsed > 0 ? g.dirChanges / g.elapsed : 0;
    return `Walls hit ${g.misses} · Avg dribbles/s ${avg.toFixed(1)}`;
  },

  draw(now, g) {
    const f = fieldRect();

    // Pitch background
    ctx.fillStyle = '#0b3d2e';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#0e4a37';
    ctx.fillRect(f.left, 0, f.width, H);

    // Faint lane guides
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.lineWidth = 2;
    ctx.setLineDash([16, 18]);
    for (const lane of LANES) {
      ctx.beginPath();
      ctx.moveTo(xToPx(lane), 0);
      ctx.lineTo(xToPx(lane), H);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Gates
    if (g) {
      const th = GATE_THICKNESS * H;
      for (const gate of g.gates) {
        const y = gate.y * H - th / 2;
        let colour = '#f0f3f6';
        if (gate.result === 'pass') colour = '#3fb950';
        if (gate.result === 'hit') colour = '#f85149';
        // fade resolved gates out
        ctx.globalAlpha = gate.resolved ? Math.max(0.15, 1 - (now - gate.resolvedAt) / 600) : 1;
        ctx.fillStyle = colour;
        const gl = xToPx(gate.gapL);
        const gr = xToPx(gate.gapR);
        if (gl > f.left) ctx.fillRect(f.left, y, gl - f.left, th);
        if (gr < f.left + f.width) ctx.fillRect(gr, y, f.left + f.width - gr, th);
        // goal-post markers at the gap edges
        ctx.fillStyle = '#ff8a00';
        ctx.fillRect(gl - 6, y - th * 0.4, 12, th * 1.8);
        ctx.fillRect(gr - 6, y - th * 0.4, 12, th * 1.8);
        ctx.globalAlpha = 1;
      }
    }

    // Player marker (the ball)
    ctx.beginPath();
    ctx.arc(xToPx(displayX), PLAYER_Y * H, (PLAYER_RADIUS * f.width) / 2, 0, Math.PI * 2);
    ctx.fillStyle = isTrackingLost(now) ? '#6e7681' : '#ff8a00';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  },
};

function spawnGate(g) {
  let lane;
  if (g.lastLane === null || Math.random() < LANE_CHANGE_CHANCE) {
    // pick a lane, preferring a different one so the player has to move
    const choices = LANES.filter((l) => l !== g.lastLane);
    lane = choices[Math.floor(Math.random() * choices.length)];
  } else {
    lane = g.lastLane;
  }
  g.lastLane = lane;
  const half = g.diff.gap / 2;
  g.gates.push({
    y: -GATE_THICKNESS,
    gapL: lane - half,
    gapR: lane + half,
    resolved: false,
    result: null,     // 'pass' | 'hit'
    resolvedAt: 0,
  });
}

// The gate has reached the player: did they get through the gap?
function resolveGate(gate, now) {
  gate.resolved = true;
  gate.resolvedAt = now;
  if (displayX >= gate.gapL && displayX <= gate.gapR) {
    gate.result = 'pass';
    scoreSuccess();
  } else {
    gate.result = 'hit';
    scoreMiss(now);
  }
}
