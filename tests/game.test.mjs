import test from "node:test";
import assert from "node:assert/strict";
import { Game, cpuShot, resolveShot, validPlacement } from "../js/game.js";
import { STEP_SECONDS } from "../js/physics.js";
import { MAX_SHOT_SPEED } from "../js/input.js";

const order = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
const groups = { p1: "solid", p2: "stripe" };
const clean = { first: "solid", scratched: false, target: null, pots: [] };

test("a legal pot assigns groups; a miss gives up the turn", () => {
  const pot = resolveShot({ ...clean, pots: ["solid"] }, "p1", {});
  assert.deepEqual(pot.groups, groups);
  assert.equal(pot.turn, "p1");
  const miss = resolveShot({ ...clean, target: "solid" }, "p1", groups);
  assert.equal(miss.turn, "p2");
  assert.equal(miss.ballInHand, false);
});

test("every foul passes ball in hand, even after potting another ball", () => {
  for (const violation of [{ first: null }, { first: "eight" }, { scratched: true }, { first: "stripe" }]) {
    const result = resolveShot({ ...clean, target: "solid", pots: ["solid"], ...violation }, "p1", groups);
    assert.equal(result.turn, "p2");
    assert.equal(result.ballInHand, true);
    assert.equal(result.foul.by, "p1");
    assert.deepEqual(result.groups, groups);
  }
});

test("the eight must be legal at the start and end of a shot", () => {
  const eight = { ...clean, first: "eight", target: "eight", pots: ["eight"] };
  assert.equal(resolveShot(eight, "p1", groups).gameOver.winner, "p1");
  assert.equal(resolveShot({ ...eight, scratched: true }, "p1", groups).gameOver.winner, "p2");
  assert.equal(resolveShot({ ...clean, target: "solid", pots: ["solid", "eight"] }, "p1", groups).gameOver.winner, "p2");
});

test("a weak shot settles, lifts the cue and requires a valid placement", () => {
  const game = new Game("duel", order);
  game.strike(60, 0);
  for (let i = 0; i < 120 && game.shot; i++) game.tick();
  assert.equal(game.turn, "p2");
  assert.equal(game.cue.potted, true);
  assert.equal(game.place(77, 77), false);
  assert.equal(game.place(game.balls[0].x, game.balls[0].y), false);
  assert.equal(game.place(330, 330), true);
  assert.equal(game.place(550, 330), false);
  assert.equal(game.cue.potted, false);
  assert.equal(game.foul, null);
});

test("CPU places the cue safely and chooses a bounded shot", () => {
  const game = new Game("cpu", order);
  game.turn = "p2";
  game.ballInHand = game.cue.potted = true;
  const { vx, vy } = cpuShot(game, MAX_SHOT_SPEED);
  assert.ok(validPlacement(game.cue.x, game.cue.y, game));
  assert.equal(game.cue.potted, false);
  assert.ok(Math.hypot(vx, vy) <= MAX_SHOT_SPEED + 1e-6);
  assert.ok(vx > 0);
});

test("breaks are repeatable across frame rates; pending shots replay from rest", () => {
  function run(hz) {
    const game = new Game("online", order);
    game.strike(MAX_SHOT_SPEED, 0);
    let elapsed = 0;
    let ticks = 0;
    while (game.shot && ticks < 1200) {
      elapsed += 1 / hz;
      while (elapsed >= STEP_SECONDS && game.shot) {
        elapsed -= STEP_SECONDS;
        ticks++;
        game.tick();
      }
    }
    assert.ok(ticks * STEP_SECONDS < 6);
    assert.ok(game.balls.every(b => b.speed === 0));
    return { ticks, positions: game.positions(), turn: game.turn };
  }
  const result = run(30);
  for (const hz of [60, 90, 144]) assert.deepEqual(run(hz), result);
});
