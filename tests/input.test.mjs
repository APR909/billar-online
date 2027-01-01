import assert from "node:assert/strict";
import test from "node:test";
import { createInput, raycastAim, MAX_SHOT_SPEED } from "../js/input.js";
import { BALL_RADIUS, CANVAS_W, CANVAS_H, PLAY_LEFT, PLAY_RIGHT, POCKETS } from "../js/table.js";

const ball = (x, y = 300) => ({ x, y, r: BALL_RADIUS });

test("guide picks the first approaching contact, including zero and slight overlap", () => {
  const cue = ball(100);
  for (const gap of [0, -0.01, 0.01, 1000]) {
    const target = ball(132 + gap);
    const balls = [cue, ball(1250), { ...ball(120), potted: true }, target];
    const hit = raycastAim(cue, 1, 0, balls);
    assert.equal(hit.ball, target);
    assert.ok(Math.abs(hit.dist - Math.max(0, gap)) < 1e-8);
    assert.equal(raycastAim(cue, -1, 0, balls).kind, "rail");
  }
  const cut = raycastAim(cue, 1, 0, [ball(180, 316)]);
  assert.equal(cut.dist, 80 - Math.sqrt(32 ** 2 - 16 ** 2));
});

test("guide sees the full table, immediate rails, and pockets before cushions", () => {
  const cue = ball(PLAY_LEFT + BALL_RADIUS);
  assert.equal(raycastAim(cue, -1, 0, []).dist, 0);
  assert.equal(raycastAim(cue, 1, 0, []).dist, PLAY_RIGHT - cue.r - cue.x);
  const pocket = POCKETS[1];
  const hit = raycastAim(ball(pocket.x), 0, -1, []);
  assert.equal(hit.kind, "pocket");
  assert.equal(hit.dist, 300 - pocket.y - (pocket.r - cue.r * 0.35));
});

function setup(t, scale = 0.5, coarse = false) {
  const elements = {
    powerSlider: Object.assign(new EventTarget(), { value: "75" }),
    powerPercent: {},
    shootBtn: new EventTarget(),
    touchControls: { classList: { toggle: (_, hidden) => { elements.hidden = hidden; } } },
  };
  const media = Object.assign(new EventTarget(), { matches: coarse });
  globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => media });
  globalThis.document = { getElementById: id => elements[id] };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });

  let captured;
  const canvas = Object.assign(new EventTarget(), {
    width: CANVAS_W, height: CANVAS_H,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: CANVAS_W * scale, height: CANVAS_H * scale }),
    setPointerCapture: id => { captured = id; },
    hasPointerCapture: id => id === captured,
    releasePointerCapture: () => { captured = null; },
  });
  const cue = ball(80, 200);
  const shots = [];
  const game = { ready: true, redraws: 0 };
  const state = createInput(canvas, () => cue, () => game.ready,
    (vx, vy) => shots.push([vx, vy]), () => game.redraws++);
  t.after(() => { state.reset(); delete globalThis.window; delete globalThis.document; });
  function send(type, clientX, clientY, pointerType = "mouse", pointerId = 1) {
    canvas.dispatchEvent(Object.assign(new Event(type), {
      clientX, clientY, pointerType, pointerId, button: 0, isPrimary: true,
    }));
  }
  return { elements, game, shots, send, state, canvas };
}

function clock(t) {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  return ms => { now += ms; };
}

// Cue at (80, 200) in canvas pixels; canvas starts at (10, 20).
const at = (scale, x, y) => [10 + x * scale, 20 + y * scale];

test("mouse movement aims toward the cursor without pressing a button", t => {
  assert.equal(MAX_SHOT_SPEED, 1100);
  for (const scale of [0.25, 1]) {
    const { send, state, shots, game } = setup(t, scale);
    send("pointermove", ...at(scale, 380, 200));
    assert.deepEqual(state.aim, { x: 1, y: 0 });
    send("pointermove", ...at(scale, 80, 100));
    assert.deepEqual(state.aim, { x: 0, y: -1 });
    assert.equal(state.power, 0);
    assert.equal(shots.length, 0);
    assert.ok(game.redraws >= 2);
  }
});

test("holding charges with a bouncing meter, locks aim and release shoots once", t => {
  const advance = clock(t);
  const { send, state, shots, elements, canvas } = setup(t);
  const target = at(0.5, 380, 200);
  send("pointermove", ...target);
  send("pointerdown", ...target);
  assert.equal(state.power, 0);
  // Releasing reads the charge at the moment of release.
  advance(600);
  send("pointermove", ...at(0.5, 80, 500));
  assert.deepEqual(state.aim, { x: 1, y: 0 });
  state.aimMouse();
  assert.deepEqual(state.aim, { x: 1, y: 0 });
  send("pointerup", ...target);
  assert.deepEqual(shots, [[550, 0]]);
  assert.equal(state.power, 0);
  assert.equal(canvas.hasPointerCapture(1), false);
  assert.equal(elements.powerPercent.textContent, "0%");
  send("pointerup", ...target);

  send("pointerdown", ...target);
  advance(1800); // Past the maximum and halfway back down.
  send("pointerup", ...target);
  send("pointerdown", ...target);
  advance(3000); // Second rise.
  send("pointerup", ...target);
  send("pointerdown", ...target);
  send("pointerup", ...target); // No charge, no shot.
  assert.deepEqual(shots, [[550, 0], [550, 0], [550, 0]]);
});

test("meter updates while charging and right-click or Escape cancel the charge", async t => {
  const advance = clock(t);
  const { send, state, shots, elements, canvas, game } = setup(t);
  const target = at(0.5, 80, 400);
  send("pointerdown", ...target);
  advance(300);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(state.power, 0.25);
  assert.equal(elements.powerPercent.textContent, "25%");
  advance(1200);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(state.power, 0.75);
  advance(150);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(state.power, 0.625);

  window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  assert.equal(state.power, 0);
  assert.deepEqual(state.aim, { x: 0, y: 1 });
  send("pointerup", ...target);

  send("pointerdown", ...target);
  advance(400);
  window.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 2 }));
  send("pointerup", ...target);

  send("pointerdown", ...target);
  advance(400);
  canvas.dispatchEvent(Object.assign(new Event("pointermove"), {
    clientX: target[0], clientY: target[1], pointerType: "mouse", pointerId: 1, buttons: 3,
  }));
  send("pointerup", ...target);

  send("pointerdown", ...target);
  advance(400);
  game.ready = false; // Ball in hand or another player's turn.
  send("pointerup", ...target);
  assert.equal(shots.length, 0);
});

test("touch aims toward the target and fires once only on confirmation", t => {
  const { send, state, shots, elements } = setup(t);
  assert.equal(elements.hidden, true);
  send("pointerdown", 150, 120, "touch");
  assert.equal(elements.hidden, false);
  assert.equal(elements.shootBtn.disabled, true);
  assert.deepEqual(state.aim, { x: 1, y: 0 });
  send("pointermove", 50, 60, "touch");
  send("pointerup", 50, 60, "touch");
  send("lostpointercapture", 50, 60, "touch");
  assert.equal(state.power, 0.75);
  assert.equal(elements.shootBtn.disabled, false);
  elements.powerSlider.value = "50";
  elements.powerSlider.dispatchEvent(new Event("input"));
  assert.equal(elements.powerPercent.textContent, "50%");
  assert.equal(state.power, 0.5);
  assert.equal(shots.length, 0);
  elements.shootBtn.dispatchEvent(new Event("click"));
  elements.shootBtn.dispatchEvent(new Event("click"));
  assert.deepEqual(shots, [[0, -550]]);
  assert.equal(elements.shootBtn.disabled, true);
  assert.equal(state.aim, null);
  send("pointerdown", 150, 120);
  assert.equal(elements.hidden, true);
});

test("foreign pointers, capture loss, cancellation, reset and turn changes cannot shoot", t => {
  const { send, game, state, canvas, shots, elements } = setup(t, 0.5, true);
  assert.equal(elements.hidden, false);
  for (const cancel of ["pointercancel", "lostpointercapture", "reset", "blur"]) {
    send("pointerdown", 180, 130);
    send("pointermove", 0, 130);
    send("pointerup", 0, 130, "mouse", 2);
    assert.equal(state.dragging, true);
    if (cancel === "reset") state.reset();
    else if (cancel === "blur") window.dispatchEvent(new Event("blur"));
    else send(cancel, 0, 130);
    assert.equal(canvas.hasPointerCapture(1), false);
    assert.equal(state.dragging, false);
    send("pointerup", 0, 130);
  }
  send("pointerdown", 150, 120, "touch");
  send("pointerup", 150, 120, "touch");
  game.ready = false;
  elements.shootBtn.dispatchEvent(new Event("click"));
  assert.equal(elements.shootBtn.disabled, true);
  assert.equal(shots.length, 0);
});
