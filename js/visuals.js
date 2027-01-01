import { CANVAS_W, CANVAS_H, RAIL, POCKETS, getTableBase } from "./table.js";

const EFFECTS_KEY = "billar-effects";
let enabled = true;
try { enabled = localStorage.getItem(EFFECTS_KEY) !== "off"; } catch {}

export function effectsEnabled() {
  return enabled;
}

export function setEffectsEnabled(on) {
  enabled = on;
  try { localStorage.setItem(EFFECTS_KEY, on ? "on" : "off"); } catch {}
  document.documentElement.classList.toggle("effects-off", !on);
  document.documentElement.classList.toggle("effects-reduced", matchMedia("(prefers-reduced-motion: reduce)").matches);
}

export function initEffectsToggle(button) {
  const sync = () => {
    const on = effectsEnabled();
    document.documentElement.classList.toggle("effects-off", !on);
    document.documentElement.classList.toggle("effects-reduced", matchMedia("(prefers-reduced-motion: reduce)").matches);
    if (button) {
      button.textContent = on ? "Efectos: on" : "Efectos: off";
      button.setAttribute("aria-pressed", String(on));
    }
  };
  sync();
  button?.addEventListener("click", () => {
    setEffectsEnabled(!effectsEnabled());
    sync();
  });
}

const flares = [];
const bursts = [];
const BURST_MS = 900;

export function flarePocket(x, y) {
  let best = POCKETS[0];
  let bestD = Infinity;
  for (const p of POCKETS) {
    const d = Math.hypot(p.x - x, p.y - y);
    if (d < bestD) { bestD = d; best = p; }
  }
  const t = performance.now();
  flares.push({ x: best.x, y: best.y, t });
  if (!effectsEnabled()) return;
  const flames = Array.from({ length: 6 }, (_, i) => ({
    dx: (i - 2.5) * best.r * 0.22,
    h: best.r * (1.6 + (i % 3) * 0.45),
    w: best.r * (0.32 + (i % 2) * 0.1),
    delay: i * 28,
  }));
  const embers = Array.from({ length: 8 }, (_, i) => ({
    dx: ((i % 4) - 1.5) * 6,
    vx: ((i % 5) - 2) * 18,
    vy: -(70 + (i % 4) * 28),
    size: 2.4 + (i % 3) * 0.8,
  }));
  bursts.push({ x: best.x, y: best.y, t, flames, embers });
  if (bursts.length > 4) bursts.shift();
}

function drawBursts(ctx, now) {
  for (const burst of bursts) {
    const age = now - burst.t;
    if (age > BURST_MS) continue;
    const k = age / BURST_MS;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const flame of burst.flames) {
      const local = Math.max(0, age - flame.delay) / (BURST_MS - flame.delay);
      if (local <= 0 || local >= 1) continue;
      const rise = local * flame.h;
      const fade = 1 - local;
      const x = burst.x + flame.dx;
      const y = burst.y - rise;
      ctx.beginPath();
      ctx.moveTo(x, y + flame.w);
      ctx.quadraticCurveTo(x + flame.w, y, x, y - flame.h * 0.45 * fade);
      ctx.quadraticCurveTo(x - flame.w, y, x, y + flame.w);
      ctx.fillStyle = "rgba(255, " + Math.round(90 + 110 * fade) + ", 30, " + (0.75 * fade) + ")";
      ctx.fill();
    }
    for (const ember of burst.embers) {
      const fade = 1 - k;
      const x = burst.x + ember.dx + ember.vx * k;
      const y = burst.y + ember.vy * k;
      ctx.beginPath();
      ctx.fillStyle = "rgba(255, 190, 70, " + (0.9 * fade) + ")";
      ctx.arc(x, y, ember.size * fade, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  for (let i = bursts.length - 1; i >= 0; i--) if (now - bursts[i].t > BURST_MS) bursts.splice(i, 1);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function hexagonPath(ctx, cx, cy, r) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i - Math.PI / 2;
    const x = cx + r * Math.cos(angle);
    const y = cy + r * Math.sin(angle);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

export function drawTableEffects(ctx, now) {
  const on = effectsEnabled();
  const reduced = document.documentElement.classList.contains("effects-reduced");
  const t = on ? now / 1000 : 0;
  const intensity = !on ? 0.55 : reduced ? 0.75 : 1;

  ctx.save();

  const inset = RAIL / 2;
  const flicker = on ? 0.72 + 0.28 * Math.sin(t * 7.3) * Math.sin(t * 3.1 + 1.2) : 0.85;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  ctx.strokeStyle = `rgba(255, 70, 16, ${0.55 * intensity * flicker})`;
  ctx.lineWidth = 14;
  roundRect(ctx, inset, inset, CANVAS_W - inset * 2, CANVAS_H - inset * 2, 12);
  ctx.stroke();

  ctx.setLineDash([18, 14, 6, 16]);
  ctx.lineDashOffset = on ? -t * 46 : 0;
  ctx.strokeStyle = `rgba(255, 150, 60, ${0.95 * intensity})`;
  ctx.lineWidth = 3.6;
  roundRect(ctx, inset, inset, CANVAS_W - inset * 2, CANVAS_H - inset * 2, 12);
  ctx.stroke();

  ctx.setLineDash([3, 22]);
  ctx.lineDashOffset = on ? t * 70 : 0;
  ctx.strokeStyle = `rgba(255, 220, 140, ${0.8 * intensity * flicker})`;
  ctx.lineWidth = 2;
  roundRect(ctx, inset, inset, CANVAS_W - inset * 2, CANVAS_H - inset * 2, 12);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();

  // Restore the cloth if the lava stroke spilled inward, keeping the border on the rail.
  const base = getTableBase();
  ctx.drawImage(base, RAIL, RAIL, CANVAS_W - RAIL * 2, CANVAS_H - RAIL * 2, RAIL, RAIL, CANVAS_W - RAIL * 2, CANVAS_H - RAIL * 2);

  for (const p of POCKETS) {
    const pulse = on ? 0.5 + 0.5 * Math.sin(t * 2.4 + p.x * 0.01) : 0.45;
    ctx.save();
    hexagonPath(ctx, p.x, p.y, p.r + 3);
    ctx.strokeStyle = `rgba(255, 80, 24, ${(0.35 + 0.45 * pulse) * intensity})`;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.save();
    hexagonPath(ctx, p.x, p.y, p.r - 2);
    ctx.clip();
    const spin = on ? t * (reduced ? 0.6 : 1.4) : 0;
    for (let i = 0; i < 3; i++) {
      const a = spin + (i * Math.PI * 2) / 3;
      ctx.beginPath();
      ctx.strokeStyle = `rgba(255, 120, 40, ${0.35 + 0.25 * pulse})`;
      ctx.lineWidth = 1.4;
      ctx.arc(p.x, p.y, 8 + i * 6, a, a + 1.5);
      ctx.stroke();
    }
    ctx.restore();

    const flare = flares.find((f) => f.x === p.x && f.y === p.y && now - f.t < 700);
    if (flare && on) {
      const k = (now - flare.t) / 700;
      ctx.beginPath();
      ctx.strokeStyle = `rgba(255, 190, 80, ${1 - k})`;
      ctx.lineWidth = 3;
      ctx.arc(p.x, p.y, p.r * (0.4 + k * 1.3), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
  for (let i = flares.length - 1; i >= 0; i--) if (now - flares[i].t > 800) flares.splice(i, 1);
  if (on) drawBursts(ctx, now);
}

export function startTableEffects(table, isActive) {
  const layer = document.createElement("canvas");
  layer.id = "tableEffects";
  layer.width = CANVAS_W;
  layer.height = CANVAS_H;
  layer.setAttribute("aria-hidden", "true");
  table.before(layer);
  const c = layer.getContext("2d");
  let timer = null;

  function paint(now = performance.now()) {
    const base = getTableBase();
    c.clearRect(0, 0, CANVAS_W, CANVAS_H);
    c.drawImage(base, 0, 0);
    drawTableEffects(c, now);
  }

  function tick() {
    timer = null;
    if (document.hidden || !isActive()) return;
    paint();
    if (effectsEnabled()) timer = setTimeout(tick, 1000 / 30);
  }

  function restart() {
    clearTimeout(timer);
    timer = null;
    tick();
  }

  document.addEventListener("visibilitychange", restart);
  const changes = new MutationObserver(restart);
  for (const node of [document.body, document.documentElement]) {
    changes.observe(node, { attributes: true, attributeFilter: ["class"] });
  }
  return restart;
}

export function startSoulPool(canvas) {
  const ctx = canvas.getContext("2d");
  let w = 0, h = 0;
  let souls = [];
  let raf = 0;
  let last = 0;
  const fps = 30;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.round(Math.min(28, Math.max(12, (w * h) / 70000)));
    souls = Array.from({ length: count }, (_, i) => ({
      x: Math.random() * w,
      y: Math.random() * h,
      s: 10 + Math.random() * 22,
      sp: 8 + Math.random() * 18,
      ph: Math.random() * Math.PI * 2,
      drift: 0.3 + Math.random() * 0.8,
    }));
  }

  const sprite = document.createElement("canvas");
  const spriteSize = 128;
  sprite.width = spriteSize;
  sprite.height = spriteSize;
  const sg = sprite.getContext("2d");
  sg.translate(spriteSize / 2, spriteSize / 2);
  const glow = sg.createRadialGradient(0, 0, 2, 0, 0, 62);
  glow.addColorStop(0, "rgba(255, 120, 70, 0.55)");
  glow.addColorStop(0.45, "rgba(140, 20, 24, 0.28)");
  glow.addColorStop(1, "rgba(20, 0, 0, 0)");
  sg.fillStyle = glow;
  sg.beginPath();
  sg.ellipse(0, 0, 28, 46, 0, 0, Math.PI * 2);
  sg.fill();
  sg.fillStyle = "rgba(255, 190, 150, 0.7)";
  sg.beginPath();
  sg.ellipse(-7.2, -6, 3.2, 4.8, 0, 0, Math.PI * 2);
  sg.ellipse(7.2, -6, 3.2, 4.8, 0, 0, Math.PI * 2);
  sg.fill();

  function drawSoul(s, t, alpha) {
    const x = s.x;
    const y = s.y + Math.sin(t * s.drift + s.ph) * 10;
    const size = s.s * 3.2;
    ctx.globalAlpha = alpha;
    ctx.drawImage(sprite, x - size / 2, y - size / 2, size, size);
    ctx.globalAlpha = 1;
  }

  function frame(now) {
    if (document.hidden) return;
    if (!effectsEnabled()) {
      if (canvas.dataset.cleared !== "1") {
        ctx.clearRect(0, 0, w, h);
        canvas.dataset.cleared = "1";
      }
      return;
    }
    raf = setTimeout(() => frame(performance.now()), 1000 / fps);
    canvas.dataset.cleared = "0";
    if (now - last < 1000 / fps) return;
    const dt = Math.min(0.08, (now - last) / 1000 || 0.033);
    last = now;
    const t = now / 1000;
    const reduced = document.documentElement.classList.contains("effects-reduced");

    ctx.clearRect(0, 0, w, h);
    const river = ctx.createLinearGradient(0, 0, w, h);
    river.addColorStop(0, "rgba(40, 4, 6, 0.0)");
    river.addColorStop(0.5, "rgba(90, 8, 12, 0.22)");
    river.addColorStop(1, "rgba(30, 2, 4, 0.0)");
    ctx.fillStyle = river;
    ctx.fillRect(0, 0, w, h);

    const n = reduced ? Math.ceil(souls.length * 0.6) : souls.length;
    for (let i = 0; i < n; i++) {
      const s = souls[i];
      s.x += s.sp * dt * (reduced ? 0.45 : 1);
      s.y += Math.sin(t * 0.4 + s.ph) * 6 * dt;
      if (s.x > w + 40) s.x = -40;
      drawSoul(s, t, reduced ? 0.35 : 0.55);
    }
  }

  function restart() {
    clearTimeout(raf);
    raf = setTimeout(() => frame(performance.now()), 0);
  }
  resize();
  window.addEventListener("resize", resize);
  document.addEventListener("visibilitychange", restart);
  const changes = new MutationObserver(restart);
  for (const node of [document.body, document.documentElement]) {
    changes.observe(node, { attributes: true, attributeFilter: ["class"] });
  }
  restart();
}
