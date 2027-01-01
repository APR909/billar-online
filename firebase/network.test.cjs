// Run only against a fresh local RTDB emulator. No project config, Auth API,
// admin credentials or CDN imports are loaded by this test.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");
const { initializeTestEnvironment, assertFails } = require("@firebase/rules-unit-testing");
const sdk = require("firebase/database");
const { cleanRooms } = require("./cleanup");
const source = name => readFileSync(join(__dirname, "..", name), "utf8");
const rack = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
const balls = Array.from({ length: 16 }, (_, i) => ({ x: 200 + 35 * i, y: 150, potted: false }));
const projectId = "demo-billar-network";
let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId,
    database: {
      host: "127.0.0.1",
      port: Number(process.env.BILLAR_EMULATOR_PORT || 19007),
      rules: source("database.rules.json"),
    },
  });
  await env.clearDatabase();
});
after(async () => env?.cleanup());

// Link the unmodified browser module to real emulator-only SDK clients.
async function client(uid, anonymous = false) {
  const db = env.authenticatedContext(uid).database();
  const user = { uid, isAnonymous: anonymous, displayName: uid };
  const auth = { authStateReady: async () => { if (!anonymous) auth.currentUser = user; } };
  let attempts = 0;
  const imports = {
    "firebase-config.js": { firebaseConfig: {} },
    "rack.js": { generateRackOrder: () => rack },
    "firebase-app.js": { initializeApp: () => ({}) },
    "firebase-auth.js": {
      getAuth: () => auth, GoogleAuthProvider: class {}, signInWithPopup: () => ({ user }),
      signInAnonymously: async () => {
        if (++attempts === 1) throw new Error("Transient sign-in failure");
        auth.currentUser = user;
        return { user };
      },
    },
    "firebase-database.js": { ...sdk, getDatabase: () => db._delegate },
  };
  const mod = new vm.SourceTextModule(source("js/network.js"));
  await mod.link(async path => {
    const exports = imports[path.split("/").at(-1)];
    return new vm.SyntheticModule(Object.keys(exports), function () {
      Object.entries(exports).forEach(([key, value]) => this.setExport(key, value));
    });
  });
  await mod.evaluate();
  return { db, net: mod.namespace };
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail("Timed out waiting for emulator event");
}

test("auth restoration, retry, append-only scores and bounded queries", async () => {
  const { net, db } = await client("guest", true);
  assert.equal(net.getProfile(), null);
  await assert.rejects(net.submitScore("name", 2000), /Transient/);
  await net.submitScore("  name  ", 2000);
  let rows;
  const off = await net.listenLeaderboard(value => { rows = value; });
  await until(() => rows?.length === 1);
  assert.equal(rows[0].name, "name");
  off();
  const board = db.ref("leaderboard");
  await assertFails(board.once("value"));
  await assertFails(board.orderByChild("timeMs").limitToFirst(101).once("value"));
  await assertFails(board.child(rows[0].id).remove());
  await assertFails(board.child(rows[0].id).update({ timeMs: 1000 }));
  const entry = { name: "Ana", timeMs: 1500, createdAt: sdk.serverTimestamp() };
  for (const bad of [{ name: "" }, { name: "  " }, { name: "X".repeat(25) }, { createdAt: 0 },
    { timeMs: 0 }, { timeMs: 1200.5 }, { timeMs: 86400001 }, { timeMs: "1200" }, { other: true }]) {
    await assertFails(board.push().set({ ...entry, ...bad }));
  }
  await assertFails(env.unauthenticatedContext().database().ref("leaderboard").push().set(entry));
});

test("concurrent join, seat ownership, shots, placement, rematch, disconnect and leave", async () => {
  const a = await client("a");
  const b = await client("b");
  const c = await client("c");
  assert.equal(a.net.getProfile().name, "a");
  const { code, rackOrder } = await a.net.createRoom();
  assert.deepEqual(rackOrder, rack);
  const path = `rooms/${code}`;
  // Keep the raw rules probes separate: SDK writes optimistically emit
  // locally even when the server will reject the invalid snapshot.
  const room = env.authenticatedContext("a").database().ref(path);
  const game = room.child("game");
  const read = async ref => (await ref.once("value")).val();
  let state, connected;
  const errors = [];
  const off = a.net.listenRoom(code, {
    onRoom: value => { state = value; },
    onError: e => errors.push(e),
    onConnected: value => { connected = value; },
  });
  await until(() => connected && state?.status === "waiting");
  assert.equal(state.players.p1.online, true);
  await assert.rejects(a.net.joinRoom(code));
  const result = await Promise.allSettled([b.net.joinRoom(code.toLowerCase()), c.net.joinRoom(code)]);
  assert.equal(result.filter(r => r.status === "fulfilled").length, 1);
  const [second, outsider] = result[0].status === "fulfilled" ? [b, c] : [c, b];
  await until(() => state?.players.p2?.online);
  assert.equal(state.status, "playing");
  const uid = state.players.p2.uid;
  await assertFails(outsider.db.ref(path).once("value"));
  await assertFails(outsider.db.ref(path).remove());
  await assert.rejects(outsider.net.rejoinRoom(code, "p2", uid));
  await assert.rejects(second.net.rejoinRoom(code, "p1", "a"));
  await assertFails(room.child("players/p2/uid").set("a"));
  await assertFails(room.child("players/p2/presence").remove());
  await assertFails(room.child("players/p3").set({ uid: "a" }));
  await assertFails(room.child("players/p1").remove());
  await assertFails(game.update({ seq: 1, round: 2 }));
  await assertFails(game.update({ seq: 1, "scores/p1": 10 }));
  await assertFails(second.db.ref(`${path}/game`).update({ seq: 1, shot: { ts: 1, by: "p1", vx: 3, vy: 4 } }));
  await assert.rejects(a.net.claimTimeout(code, "p1"));
  await assert.rejects(a.net.sendShot(code, "p1", 900, 900));
  await a.net.sendShot(code, "p1", 1100, 0);
  await until(() => state?.shot);
  const shot = state.shot;
  await assert.rejects(a.net.sendShot(code, "p1", 10, 10));
  await assert.rejects(a.net.sendCorrection(code, "p1", balls.slice(0, 15), "p2"));
  await a.net.sendCorrection(code, "p1", balls, "p2", {
    groups: { p1: "solid", p2: "stripe" }, ballInHand: true, foul: { reason: "Falta" },
  });
  await until(() => state?.foul);
  assert.equal(state.shot, undefined);
  assert.notEqual(state.correction.ts, shot.ts);
  await assert.rejects(second.net.sendShot(code, "p2", 20, 20));
  const placed = structuredClone(balls);
  placed[0].x++;
  await assert.rejects(second.net.sendCorrection(code, "p2", placed, "p2", { ballInHand: false }));
  placed[0].x--;
  placed[15].x++;
  await second.net.sendCorrection(code, "p2", placed, "p2", { ballInHand: false });
  await second.net.sendShot(code, "p2", 10, 80);
  await until(() => state?.shot?.by === "p2");
  assert.equal(state.correction.balls[15].x, placed[15].x);
  const reload = await client(uid);
  assert.equal((await reload.net.rejoinRoom(code, "p2", "forged")).name, uid);
  second.db.goOffline();
  await until(async () => Object.keys((await read(room)).players.p2.presence.connections).length === 1);
  assert.equal(state.players.p2.online, true);
  await reload.net.sendCorrection(code, "p2", placed, "p2", {
    gameOver: { winner: "p2", reason: null }, scoreSlot: "p2", scoreValue: 1,
  });
  await until(() => state?.gameOver);
  await a.net.requestRematch(code, "p1");
  await until(() => state?.rematch?.p1);
  await a.net.requestRematch(code, "p1");
  assert.equal(state.round, 1);
  await assertFails(game.update({ seq: state.seq + 1, "rematch/p2": true }));
  await reload.net.requestRematch(code, "p2");
  await until(() => state?.round === 2);
  assert.equal(state.turn, "p2");
  assert.equal(state.scores.p2, 1);
  assert.equal(state.correction, undefined);
  assert.equal(state.gameOver, undefined);
  await reload.net.sendShot(code, "p2", 5, 20);
  // A long uninterrupted connection must get a fresh grace window on drop.
  const agePresence = () => env.withSecurityRulesDisabled(ctx =>
    ctx.database().ref(`${path}/players/p2/presence/disconnectedAt`).set(Date.now() - 61000));
  await agePresence();
  reload.db.goOffline();
  await until(() => state?.players.p2.online === false);
  await until(() => state.players.p2.disconnectedAt > Date.now() - 5000);
  await assert.rejects(a.net.claimTimeout(code, "p1"));
  reload.db.goOnline();
  await until(() => state?.players.p2.online === true);
  reload.db.goOffline();
  await until(() => state?.players.p2.online === false);
  await agePresence();
  await assert.rejects((await client(uid)).net.rejoinRoom(code, "p2", uid));
  await a.net.claimTimeout(code, "p1");
  await until(() => state?.gameOver?.winner === "p1");
  assert.equal(state.scores.p1, 1);
  assert.equal(state.shot, undefined);
  reload.db.goOnline();
  await until(() => state.players.p2.online);
  await Promise.all([a.net.requestRematch(code, "p1"), reload.net.requestRematch(code, "p2")]);
  await until(() => state?.round === 3);
  await reload.net.leaveRoom(code, "p2");
  await until(() => state === null);
  assert.deepEqual(errors, []);
  off();
});

test("cleanup paginates, preserves live and recently disconnected seats", async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    const rooms = ctx.database().ref("cleanup-fixtures");
    const old = { createdAt: 1, players: { p1: { presence: { disconnectedAt: 1 } } } };
    const live = { presence: { connections: { tab: true }, disconnectedAt: 1 } };
    const fixtures = Object.fromEntries(Array.from({ length: 101 }, (_, i) =>
      [`active${i}`, { ...old, players: { ...old.players, p2: live } }]));
    fixtures.waiting = old;
    fixtures.offline = { ...old, players: { ...old.players, p2: old.players.p1 } };
    fixtures.recent = { ...old, players: { p1: { presence: { disconnectedAt: Date.now() } } } };
    await rooms.set(fixtures);
    assert.equal(await cleanRooms(rooms), 2);
    const kept = (await rooms.once("value")).val();
    assert.ok(kept.active100 && kept.recent && !kept.offline && !kept.waiting);
  });
});
