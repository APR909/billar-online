import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceLimiter } from "../js/sound.js";

test("voice limiter caps overlapping sounds and frees them when they end", () => {
  const limiter = createVoiceLimiter(8, 3);
  for (let i = 0; i < 8; i++) assert.equal(limiter.claim(0, 0.2), true);
  assert.equal(limiter.claim(0.05, 0.2), false);
  assert.equal(limiter.active(0.05), 8);
  assert.equal(limiter.claim(0.21, 0.2), true);
  assert.equal(limiter.active(0.21), 1);
});

test("a break keeps only the loudest collisions of a frame", () => {
  const limiter = createVoiceLimiter(8, 3);
  const hits = Array.from({ length: 40 }, (_, i) => ({ kind: i % 2 ? "ball" : "cushion", speed: i * 10 }));
  const picked = limiter.pickHits(hits);
  assert.equal(picked.length, 3);
  assert.deepEqual(picked.map(h => h.speed), [390, 380, 370]);
  assert.equal(hits.length, 40);
});
