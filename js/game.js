import { createRack } from "./rack.js";
import { isSettled, stepPhysics } from "./physics.js";
import { PLAY_LEFT, PLAY_RIGHT, PLAY_TOP, PLAY_BOTTOM, POCKETS } from "./table.js";

export const opponent = slot => slot === "p1" ? "p2" : "p1";
const groupOf = b => b.number === 8 ? "eight" : b.number < 8 ? "solid" : "stripe";

export function validPlacement(x, y, { balls, cue }) {
  const r = cue.r;
  return x >= PLAY_LEFT + r && x <= PLAY_RIGHT - r &&
    y >= PLAY_TOP + r && y <= PLAY_BOTTOM - r &&
    POCKETS.every(p => Math.hypot(x - p.x, y - p.y) >= p.r) &&
    balls.every(b => b.isCue || b.potted || Math.hypot(b.x - x, b.y - y) >= b.r + r);
}

// Determine legal first contact before the shot (potting the last ball and
// the eight together must not retroactively make the eight a legal target).
export function targetGroup(game) {
  const group = game.groups[game.turn];
  if (!group) return null;
  return game.balls.some(b => !b.isCue && !b.potted && groupOf(b) === group) ? group : "eight";
}

export function resolveShot(shot, turn, groups) {
  const other = opponent(turn);
  const { scratched, first, target, pots } = shot;
  let reason = "";
  if (scratched) reason = "Blanca embocada";
  else if (!first) reason = "Sin contacto";
  else if (first === "eight" && target !== "eight") reason = "Contacto prematuro con la 8";
  else if (target && target !== first) reason = "Primer contacto incorrecto";

  if (pots.includes("eight")) {
    const legal = !reason && target === "eight";
    const winner = legal ? turn : other;
    return { turn, groups, ballInHand: false, foul: null,
      gameOver: { winner, reason: legal ? "Bola 8 legal" : reason || "Bola 8 antes de tiempo" } };
  }
  if (reason) {
    return { turn: other, groups, ballInHand: true, foul: { by: turn, reason }, gameOver: null };
  }
  if (!target && pots.length) {
    groups = { [turn]: pots[0], [other]: pots[0] === "solid" ? "stripe" : "solid" };
  }
  return { turn: pots.includes(groups[turn]) ? turn : other, groups,
    ballInHand: false, foul: null, gameOver: null };
}

export class Game {
  constructor(mode, order) {
    Object.assign(this, createRack(order));
    this.mode = mode;
    this.turn = "p1";
    this.groups = {};
    this.ballInHand = false;
    this.foul = null;
    this.gameOver = null;
    this.shot = null;
  }

  get remaining() {
    return this.balls.filter(b => !b.isCue && !b.potted).length;
  }

  positions() {
    return this.balls.map(({ x, y, potted }) => ({ x, y, potted }));
  }

  restore(positions) {
    this.shot = null;
    this.balls.forEach((b, i) => Object.assign(b, positions[i], { vx: 0, vy: 0 }));
  }

  place(x, y) {
    if (!this.ballInHand || !validPlacement(x, y, this)) return false;
    Object.assign(this.cue, { x, y, potted: false });
    this.ballInHand = false;
    this.foul = null;
    return true;
  }

  strike(vx, vy) {
    this.shot = { target: targetGroup(this), first: null, pots: [], scratched: false };
    this.foul = null;
    this.cue.vx = vx;
    this.cue.vy = vy;
  }

  // Only advance whole ticks. Return the shot exactly once, at rest.
  tick(onPot, onCollision) {
    const shot = this.shot;
    stepPhysics(this.balls, ball => {
      if (ball.isCue) shot.scratched = true;
      else shot.pots.push(groupOf(ball));
      onPot?.(ball);
    }, (kind, speed, a, b) => {
      if (!shot.first && kind === "ball" && (a.isCue || b.isCue)) {
        shot.first = groupOf(a.isCue ? b : a);
      }
      onCollision?.(kind, speed, a, b);
    });
    if (!isSettled(this.balls)) return null;
    for (const b of this.balls) b.vx = b.vy = 0;
    this.shot = null;
    if (this.mode === "solo") {
      if (!this.remaining) this.gameOver = { winner: "p1" };
      else if (shot.scratched) this.ballInHand = true;
    } else {
      Object.assign(this, resolveShot(shot, this.turn, this.groups));
    }
    if (this.ballInHand) this.cue.potted = true;
    return shot;
  }
}

function clearPath(a, b, obstacles, diameter) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (!lengthSq) return false;
  return obstacles.every(o => {
    const t = Math.max(0, Math.min(1, ((o.x - a.x) * dx + (o.y - a.y) * dy) / lengthSq));
    return Math.hypot(o.x - a.x - t * dx, o.y - a.y - t * dy) >= diameter;
  });
}

// Prefer short, straight pots with both paths clear. Otherwise hit a visible
// legal ball, or make a best-effort shot if snookered.
export function cpuShot(game, maxSpeed) {
  const { cue, balls } = game;
  const target = targetGroup(game);
  const live = balls.filter(b => !b.isCue && !b.potted);
  const legal = live.filter(b => target ? groupOf(b) === target : b.number !== 8);
  if (game.ballInHand) {
    for (let x = PLAY_LEFT + 160; x < PLAY_RIGHT; x += 80) {
      for (let y = PLAY_TOP + 90; y < PLAY_BOTTOM; y += 80) {
        if (game.place(x, y)) break;
      }
      if (!game.ballInHand) break;
    }
  }
  let best;
  function consider(x, y, cost, speed) {
    if (best && best.cost <= cost) return;
    const angle = Math.atan2(y - cue.y, x - cue.x);
    best = { cost, vx: speed * Math.cos(angle), vy: speed * Math.sin(angle) };
  }
  const diameter = 2 * cue.r;
  for (const b of legal.length ? legal : live) {
    const others = live.filter(o => o !== b);
    const visible = clearPath(cue, b, others, diameter);
    const distance = Math.hypot(cue.x - b.x, cue.y - b.y);
    consider(b.x, b.y, (visible ? 5000 : 10000) + distance, maxSpeed * 0.88);
    for (const p of POCKETS) {
      const d = Math.hypot(p.x - b.x, p.y - b.y);
      const nx = (p.x - b.x) / d, ny = (p.y - b.y) / d;
      const aim = { x: b.x - diameter * nx, y: b.y - diameter * ny };
      const travel = Math.hypot(aim.x - cue.x, aim.y - cue.y);
      const alignment = ((aim.x - cue.x) * nx + (aim.y - cue.y) * ny) / travel;
      if (!(alignment > 0.55) || !clearPath(cue, aim, others, diameter) ||
          !clearPath(b, p, others, diameter)) continue;
      const cost = travel + d / (alignment * alignment);
      consider(aim.x, aim.y, cost, Math.min(maxSpeed, Math.sqrt(400 * cost) + 90));
    }
  }
  return best;
}
