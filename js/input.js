import { CANVAS_W, CANVAS_H, PLAY_LEFT, PLAY_RIGHT, PLAY_TOP, PLAY_BOTTOM, POCKETS } from "./table.js";

const MAX_DRAG = 130; // CSS pixels, independent of canvas resolution
export const MAX_SHOT_SPEED = 1100;
const CHARGE_MS = 1200; // Time from 0 to full power; then the meter bounces back.

export function createInput(canvas, getCueBall, canShoot, onShoot, invalidate = () => {}) {
  const controls = document.getElementById("touchControls");
  const slider = document.getElementById("powerSlider");
  const percent = document.getElementById("powerPercent");
  const shoot = document.getElementById("shootBtn");
  const coarse = window.matchMedia("(pointer: coarse)");
  let touch = coarse.matches;
  let pointer = null;
  const state = {
    // The aiming pose stays active while a touch shot awaits confirmation.
    get dragging() { return pointer !== null || state.aim !== null; },
    get charging() { return pointer !== null && !touch; },
    aim: null,
    power: 0,
    reset,
  };

  function updatePercent() {
    const text = `${touch ? slider.value : Math.round(state.power * 100)}%`;
    if (percent.textContent !== text) percent.textContent = text;
  }

  function updateControls() {
    controls.classList.toggle("hidden", !touch);
    updatePercent();
    shoot.disabled = !touch || !state.aim || !!pointer;
  }

  let timer = null;
  let hover = null;

  function releasePointer() {
    if (timer !== null) clearInterval(timer);
    timer = null;
    const id = pointer?.id;
    pointer = null;
    if (id != null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  }

  function reset() {
    const changed = state.dragging;
    releasePointer();
    state.aim = null;
    state.power = 0;
    updateControls();
    if (changed) invalidate();
  }

  function setTouchMode(enabled) {
    if (enabled === touch) return;
    touch = enabled;
    reset();
  }

  function readyCue() {
    const cue = getCueBall();
    return cue && !cue.potted && canShoot() ? cue : null;
  }

  function aimMouse() {
    if (touch || pointer || !hover) return;
    const cue = readyCue();
    if (!cue) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = (hover.x - rect.left) * canvas.width / rect.width - cue.x;
    const dy = (hover.y - rect.top) * canvas.height / rect.height - cue.y;
    const length = Math.hypot(dx, dy);
    if (length > 1) state.aim = { x: dx / length, y: dy / length };
  }
  state.aimMouse = aimMouse;

  function chargePower() {
    const phase = ((performance.now() - pointer.start) / CHARGE_MS) % 2;
    return phase <= 1 ? phase : 2 - phase;
  }

  function updateAim(evt, cue) {
    const { rect } = pointer;
    // Touch points at the target.
    const dx = evt.clientX - rect.left - cue.x * rect.width / canvas.width;
    const dy = evt.clientY - rect.top - cue.y * rect.height / canvas.height;
    const distance = Math.hypot(dx, dy);
    const vx = dx * canvas.width / rect.width;
    const vy = dy * canvas.height / rect.height;
    const length = Math.hypot(vx, vy);
    state.aim = distance > 2 ? { x: vx / length, y: vy / length } : null;
    state.power = !state.aim ? 0 : slider.value / 100;
  }

  function fire() {
    const { aim, power } = state;
    const allowed = aim && readyCue() && (touch || power > 0);
    reset();
    if (allowed) onShoot(aim.x * power * MAX_SHOT_SPEED, aim.y * power * MAX_SHOT_SPEED);
  }

  function cancelCharge() {
    if (!pointer || touch) return false;
    releasePointer();
    state.power = 0;
    updateControls();
    invalidate();
    return true;
  }

  canvas.addEventListener("pointerdown", (evt) => {
    if (pointer || !evt.isPrimary || evt.button !== 0) return;
    // Snapshot before revealing controls on a hybrid screen can move the table.
    const rect = canvas.getBoundingClientRect();
    setTouchMode(evt.pointerType === "touch" || evt.pointerType === "pen");
    const cue = readyCue();
    if (!cue || !rect.width || !rect.height) return reset();
    if (!touch) {
      hover = { x: evt.clientX, y: evt.clientY };
      aimMouse();
      if (!state.aim) return reset();
    }
    try {
      canvas.setPointerCapture(evt.pointerId);
    } catch {
      // A pointer may already have been cancelled by the browser.
      return reset();
    }
    pointer = { id: evt.pointerId, rect, start: performance.now() };
    if (touch) updateAim(evt, cue);
    else {
      state.power = 0;
      timer = setInterval(() => {
        if (!pointer || !readyCue()) return reset();
        state.power = chargePower();
        updatePercent();
        invalidate();
      }, 16);
    }
    updateControls();
    invalidate();
  });

  function track(evt) {
    if (evt.pointerId !== pointer?.id) {
      if (!pointer && evt.type === "pointermove" && evt.pointerType === "mouse") {
        setTouchMode(false);
        hover = { x: evt.clientX, y: evt.clientY };
        const before = state.aim;
        aimMouse();
        if (state.aim || before) invalidate();
      }
      return;
    }
    const cue = readyCue();
    if (!cue) return reset();
    if (!touch) {
      // An additional button pressed while the left one is held arrives as a move.
      if (evt.buttons & 2) return void cancelCharge();
      if (evt.type === "pointerup") {
        state.power = chargePower();
        hover = { x: evt.clientX, y: evt.clientY };
        return fire();
      }
      return; // Keep the aim locked while charging.
    }
    updateAim(evt, cue);
    if (evt.type === "pointerup") {
      releasePointer();
      updateControls();
    }
    invalidate();
  }

  function cancel(evt) {
    if (evt.pointerId === pointer?.id) reset();
  }

  canvas.addEventListener("pointermove", track);
  canvas.addEventListener("pointerup", track);
  canvas.addEventListener("pointercancel", cancel);
  canvas.addEventListener("lostpointercapture", cancel);
  window.addEventListener("blur", reset);
  window.addEventListener("pointerdown", (evt) => {
    if (evt.button === 2) cancelCharge();
  }, true);
  window.addEventListener("keydown", (evt) => {
    if (evt.key === "Escape" && cancelCharge()) {
      evt.preventDefault();
      evt.stopPropagation();
    }
  }, true);
  canvas.addEventListener("contextmenu", (evt) => {
    if (touch) return;
    evt.preventDefault();
    cancelCharge();
  });
  coarse.addEventListener("change", (evt) => setTouchMode(evt.matches));
  slider.addEventListener("input", () => {
    if (touch && state.aim) state.power = slider.value / 100;
    updateControls();
    invalidate();
  });
  shoot.addEventListener("click", () => {
    if (touch && !pointer && state.aim) fire();
  });
  updateControls();

  return state;
}

/** First contact of a moving ball's center along a unit direction. */
export function raycastAim(cue, dirX, dirY, balls, origin = cue) {
  const wallX = dirX > 0 ? PLAY_RIGHT - cue.r : PLAY_LEFT + cue.r;
  const wallY = dirY > 0 ? PLAY_BOTTOM - cue.r : PLAY_TOP + cue.r;
  const tx = dirX ? (wallX - origin.x) / dirX : Infinity;
  const ty = dirY ? (wallY - origin.y) / dirY : Infinity;
  let best = { kind: "rail", dist: Math.max(0, Math.min(tx, ty)), vertical: tx < ty };

  function entry(circle, radius) {
    const x = circle.x - origin.x;
    const y = circle.y - origin.y;
    const along = x * dirX + y * dirY;
    const across = x * dirY - y * dirX;
    if (along <= 0 || Math.abs(across) >= radius) return Infinity;
    // A touching or slightly overlapping ball is an immediate hit only
    // when approaching it. Never select the far side of the circle.
    return Math.max(0, along - Math.sqrt(radius * radius - across * across));
  }

  for (const ball of balls) {
    if (ball === cue || ball.potted) continue;
    const dist = entry(ball, cue.r + ball.r);
    if (dist < best.dist) best = { kind: "ball", dist, ball };
  }
  for (const pocket of POCKETS) {
    // Match the center capture threshold used by checkPocket in physics.js.
    const dist = entry(pocket, pocket.r - cue.r * 0.35);
    if (dist <= best.dist) best = { kind: "pocket", dist };
  }
  return best;
}

function strokeGuide(ctx, color) {
  // Keep the bright core visible even on 1x phones scaling the table to 300px.
  const scale = Math.max(1, 0.56 * CANVAS_W / (ctx.canvas.clientWidth || CANVAS_W));
  ctx.lineWidth = 5 * scale;
  ctx.strokeStyle = "rgba(10,5,8,0.8)";
  ctx.stroke();
  ctx.lineWidth = 2.7 * scale;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function guideLine(ctx, origin, dx, dy, start, end, color) {
  if (end <= start) return;
  ctx.beginPath();
  ctx.moveTo(origin.x + dx * start, origin.y + dy * start);
  ctx.lineTo(origin.x + dx * end, origin.y + dy * end);
  strokeGuide(ctx, color);
}

export function drawAim(ctx, cue, state, stickColor = "#caa06a", balls = []) {
  if (!cue || cue.potted || !state.aim) return;
  const { x: dirX, y: dirY } = state.aim;
  const hit = raycastAim(cue, dirX, dirY, balls);
  const contact = { x: cue.x + dirX * hit.dist, y: cue.y + dirY * hit.dist };

  ctx.save();
  ctx.lineCap = "round";
  ctx.setLineDash([10, 9]);
  guideLine(ctx, cue, dirX, dirY, cue.r + 3, hit.dist, "#fff8e7");
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(contact.x, contact.y, cue.r, 0, Math.PI * 2);
  strokeGuide(ctx, hit.kind === "pocket" ? "#ff785e" : "#fff8e7");

  ctx.setLineDash([6, 8]);
  if (hit.kind === "ball") {
    const { ball } = hit;
    const dx = ball.x - contact.x;
    const dy = ball.y - contact.y;
    const length = Math.hypot(dx, dy);
    const nx = dx / length;
    const ny = dy / length;
    const next = raycastAim(ball, nx, ny, balls);
    guideLine(ctx, ball, nx, ny, ball.r + 2, Math.min(next.dist, 130), "#82ffbf");
    // A contact marker remains visible even when there's no room for a line.
    ctx.beginPath();
    ctx.arc(contact.x + nx * cue.r, contact.y + ny * cue.r, 4, 0, Math.PI * 2);
    ctx.fillStyle = "#82ffbf";
    ctx.fill();
  } else if (hit.kind === "rail") {
    const dx = hit.vertical ? -0.9 * dirX : dirX;
    const dy = hit.vertical ? dirY : -0.9 * dirY;
    const length = Math.hypot(dx, dy);
    const rx = dx / length;
    const ry = dy / length;
    const next = raycastAim(cue, rx, ry, balls, contact);
    guideLine(ctx, contact, rx, ry, cue.r, Math.min(next.dist, 140), "#ffd494");
  }
  ctx.restore();

  // Keep the tip visible even with the cue against the cushion.
  const roomX = dirX > 0 ? cue.x : CANVAS_W - cue.x;
  const roomY = dirY > 0 ? cue.y : CANVAS_H - cue.y;
  const room = Math.min(roomX / Math.abs(dirX), roomY / Math.abs(dirY));
  const pull = state.power * Math.min(MAX_DRAG, Math.max(0, room - cue.r - 56));
  const stickStart = cue.r + 14 + pull;
  const stickEnd = stickStart + 180; // 150 * 1.2 — 20% longer

  ctx.save();
  ctx.strokeStyle = stickColor;
  ctx.lineWidth = 7.2; // 6 * 1.2 — 20% wider
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(cue.x - dirX * stickStart, cue.y - dirY * stickStart);
  ctx.lineTo(cue.x - dirX * stickEnd, cue.y - dirY * stickEnd);
  ctx.stroke();
  ctx.restore();

  // demonic eye set into the butt end, staring down the shaft at the cue ball
  const eyeX = cue.x - dirX * stickEnd;
  const eyeY = cue.y - dirY * stickEnd;
  const irisX = eyeX + dirX * 2;
  const irisY = eyeY + dirY * 2;

  ctx.save();
  // socket
  ctx.beginPath();
  ctx.arc(eyeX, eyeY, 6.5, 0, Math.PI * 2);
  ctx.fillStyle = "#170905";
  ctx.fill();
  ctx.strokeStyle = "#3a1a0e";
  ctx.lineWidth = 1;
  ctx.stroke();

  // glowing iris
  const irisGrad = ctx.createRadialGradient(irisX, irisY, 0.4, irisX, irisY, 3.6);
  irisGrad.addColorStop(0, "#FFD9A0");
  irisGrad.addColorStop(0.45, "#FF5A28");
  irisGrad.addColorStop(1, "#7a1a0a");
  ctx.shadowColor = "rgba(255,90,30,0.9)";
  ctx.shadowBlur = 7;
  ctx.fillStyle = irisGrad;
  ctx.beginPath();
  ctx.arc(irisX, irisY, 3.6, 0, Math.PI * 2);
  ctx.fill();

  // vertical slit pupil
  ctx.shadowBlur = 0;
  ctx.fillStyle = "#0a0302";
  ctx.beginPath();
  ctx.ellipse(irisX, irisY, 0.9, 2.6, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
