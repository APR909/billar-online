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
let social;
let initialBalls;
const source = name => readFileSync(join(__dirname, "..", name), "utf8");
const rack = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15];
const balls = Array.from({ length: 16 }, (_, i) => ({ x: 200 + 35 * i, y: 150, potted: false }));
const projectId = "demo-billar-network";
let env;

before(async () => {
  social = await import("../js/social.js");
  const { createRack } = await import("../js/rack.js");
  initialBalls = createRack(rack).balls.map(({ x, y, potted }) => ({ x, y, potted }));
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
const uiTimers = new Set();
function uiTimeout(fn, ms) {
  const timer = setTimeout(() => { uiTimers.delete(timer); fn(); }, ms);
  uiTimers.add(timer);
  return timer;
}
function clearUiTimeout(timer) {
  uiTimers.delete(timer);
  clearTimeout(timer);
}
after(async () => {
  for (const timer of uiTimers) clearTimeout(timer);
  uiTimers.clear();
  await env?.cleanup();
});

// Link the unmodified browser module to real emulator-only SDK clients.
async function client(uid, anonymous = false) {
  const db = env.authenticatedContext(uid).database();
  const user = { uid, isAnonymous: anonymous, displayName: uid };
  const auth = { authStateReady: async () => { if (!anonymous) auth.currentUser = user; } };
  let attempts = 0;
  const imports = {
    "firebase-config.js": { firebaseConfig: {} },
    "rack.js": { generateRackOrder: () => rack, createRack: () => ({ balls: structuredClone(initialBalls) }) },
    "social.js": social,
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

// Minimal DOM for exercising the real online controller against the emulator.
async function onlineUI(net, seat) {
  const elements = {};
  const element = id => elements[id] ??= {
    textContent: "", value: "", disabled: false, open: false,
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    close() {},
  };
  await net.rejoinRoom(seat.code, seat.playerId);
  const storage = new Map([["billar-seat", JSON.stringify({ code: seat.code, playerId: seat.playerId })]]);
  const state = { screen: null, left: 0, room: null, paused: false, queued: [], warnings: [] };
  const overrides = {};
  const loader = {
    ...net,
    listenRoom(code, callbacks) {
      state.resume = () => {
        state.paused = false;
        for (const room of state.queued.splice(0)) callbacks.onRoom(room);
      };
      return net.listenRoom(code, {
        ...callbacks,
        onRoom(room) {
          if (state.paused) state.queued.push(room);
          else callbacks.onRoom(room);
        },
      });
    },
    sendShot: (...args) => (overrides.sendShot ?? net.sendShot)(...args),
    sendCorrection: (...args) => (overrides.sendCorrection ?? net.sendCorrection)(...args),
  };
  const context = vm.createContext({
    document: { getElementById: element },
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    loadNetwork: () => Promise.resolve(loader),
    setTimeout: uiTimeout, clearTimeout: clearUiTimeout,
    console: { ...console, warn: (...args) => state.warnings.push(args), error: (...args) => state.warnings.push(args) },
  });
  const mod = new vm.SourceTextModule(
    source("js/online.js").replaceAll('import("./network.js")', "loadNetwork()"),
    { context },
  );
  await mod.link(async path => {
    const exports = path.endsWith("social.js") ? social :
      { opponent: slot => slot === "p1" ? "p2" : "p1" };
    return new vm.SyntheticModule(Object.keys(exports), function () {
      Object.entries(exports).forEach(([key, value]) => this.setExport(key, value));
    }, { context });
  });
  await mod.evaluate();
  const online = mod.namespace.initOnline({
    screen(id) { state.screen = id; },
    leaveGame() { state.left++; },
    start() { state.screen = "gameStage"; },
    sync(room) { state.room = room; },
    strike() {},
    updateStatus() {},
    connectionChanged() {},
    atTitle() { return state.screen === null; },
  });
  await until(() => state.screen === "gameStage");
  return { online, state, element, overrides };
}

test("duplicate and stale writes from the same seat keep the online tab connected", async () => {
  const a = await client("dup-a");
  const dup = await client("dup-a");
  const b = await client("dup-b");
  const seat = await a.net.createRoom();
  const { code } = seat;
  await b.net.joinRoom(code);
  const first = await onlineUI(a.net, seat);
  const second = await onlineUI(dup.net, seat);
  await until(() => first.online.canAct() && second.online.canAct());
  const game = env.authenticatedContext("dup-a").database().ref("rooms/" + code + "/game");
  const read = async () => (await game.once("value")).val();
  const stale = [];
  second.overrides.sendShot = (...args) => dup.net.sendShot(...args).catch(error => { stale.push(error.code); throw error; });
  second.overrides.sendCorrection = (...args) => dup.net.sendCorrection(...args).catch(error => { stale.push(error.code); throw error; });

  // Both tabs send a shot at the same time; only one is committed.
  await Promise.all([first.online.shoot(1100, 0), second.online.shoot(900, 0)]);
  await until(() => first.state.room?.shot && second.state.room?.shot);
  assert.equal((await read()).seq, 1);
  for (const tab of [first, second]) {
    assert.equal(tab.state.screen, "gameStage");
    assert.equal(tab.state.left, 0);
  }

  // The second tab reports its result after the first tab already committed it.
  const result = extra => ({
    turn: "p1", ballInHand: false, groups: {}, foul: null, gameOver: null,
    positions: () => balls, ...extra,
  });
  stale.length = 0;
  second.state.paused = true;
  first.online.settle(result({ gameOver: { winner: "p1", reason: "Bola 8 legal" } }));
  await until(() => Boolean(first.state.room?.gameOver));
  const afterFirst = await read();
  assert.equal(afterFirst.seq, 2);
  second.online.settle(result({ gameOver: { winner: "p1", reason: "Bola 8 legal" } }));
  await until(() => stale.length === 1);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(await read(), afterFirst);
  assert.equal(second.state.screen, "gameStage");
  assert.equal(second.state.left, 0);
  assert.deepEqual(second.state.warnings, []);
  second.state.resume();
  assert.equal(second.state.room.correction.ts, 2);

  // Duplicate shot after the game ended is also ignored.
  await second.online.shoot(50, 0);
  assert.equal(second.state.screen, "gameStage");
  assert.deepEqual(await read(), afterFirst);
  assert.deepEqual(stale, ["billar/stale-move", "billar/stale-move"]);

  // Other write errors are still fatal for that tab.
  second.overrides.sendShot = async () => { throw new Error("PERMISSION_DENIED"); };
  await second.online.shoot(50, 0);
  assert.equal(second.state.screen, "mpLobby");
  assert.equal(second.state.left, 1);

  // Closing the room still sends the remaining player out of the game.
  await b.net.leaveRoom(code, "p2");
  await until(() => first.state.screen === "mpLobby");
  assert.equal(first.state.left, 1);
});

test("finished games clear disconnect status and allow a rematch vote", async () => {
  const a = await client("end-a");
  const b = await client("end-b");
  const seat = await a.net.createRoom();
  const { code } = seat;
  await b.net.joinRoom(code);
  const ui = await onlineUI(a.net, seat);
  await until(() => ui.online.canAct());

  b.db.goOffline();
  await until(() => ui.online.status().startsWith("Rival desconectado"));
  assert.equal(Boolean(ui.online.canAct()), false);

  await env.withSecurityRulesDisabled(ctx =>
    ctx.database().ref("rooms/" + code + "/players/p2/presence/disconnectedAt").set(Date.now() - 61000));
  await until(() => {
    ui.online.checkTimeout();
    return Boolean(ui.state.room?.gameOver);
  });
  assert.equal(ui.state.room.gameOver.reason, "Desconexión del rival");
  assert.equal(ui.online.status(), "");
  assert.equal(ui.element("rematchBtn").disabled, false);
  assert.equal(ui.element("rematchStatus").textContent, "");

  ui.online.rematch();
  await until(() => ui.element("rematchStatus").textContent === "Esperando a tu rival…");
  assert.equal(ui.element("rematchBtn").disabled, true);

  b.db.goOnline();
  await until(async () => {
    let online;
    await env.withSecurityRulesDisabled(async ctx => {
      online = (await ctx.database().ref("rooms/" + code + "/players/p2/presence/connections").once("value")).exists();
    });
    return online;
  });
  await b.net.requestRematch(code, "p2");
  await until(() => ui.state.room?.round === 2);
  assert.equal(ui.online.status(), "");

  // A new round still shows disconnects.
  b.db.goOffline();
  await until(() => ui.online.status().startsWith("Rival desconectado"));
  b.db.goOnline();
  await until(() => ui.online.status() === "");
  await a.net.leaveRoom(code, "p1");
});

test("creating a room deletes this browser's abandoned rooms older than 15 minutes", async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => store.set(key, String(value)),
  };
  const a = await client("sweep-a");
  const old = await a.net.createRoom();
  const recent = await a.net.createRoom();
  await a.net.leaveRoom(old.code, "p1").catch(() => {});
  // Recreate abandoned rooms directly, since leaving deletes them.
  const stamp = Date.now();
  const put = async (code, age) => {
    const body = {
      createdAt: stamp - age,
      players: { p1: { uid: "sweep-a", name: "Jugador 1", presence: { disconnectedAt: stamp - age } } },
      game: { round: 1, seq: 0, scores: { p1: 0, p2: 0 }, turn: "p1", rackOrder: "0123456789abcd" },
    };
    const res = await fetch("http://127.0.0.1:19007/rooms/" + code + ".json?ns=demo-billar-network", {
      method: "PUT", headers: { Authorization: "Bearer owner", "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error("seed " + res.status + " " + await res.text());
  };
  await put(old.code, 16 * 60 * 1000);
  await put(recent.code, 2 * 60 * 1000);
  store.set("billar-room-history", JSON.stringify([{ code: recent.code }, { code: old.code }]));
  const next = await a.net.createRoom();
  await until(async () => (await a.db.ref("rooms/" + old.code).once("value")).val() === null);
  assert.equal((await a.db.ref("rooms/" + recent.code).once("value")).val() !== null, true);
  assert.equal((await a.db.ref("rooms/" + next.code).once("value")).val() !== null, true);
  await a.net.leaveRoom(next.code, "p1");
});

test("nicknames and reactions are owner-only, validated and rate-limited", async () => {
  const a = await client("social-a", false);
  const b = await client("social-b", false);
  const c = await client("social-c", false);
  await assert.rejects(c.net.joinRoom("ZZZZZ"), /no existe/);
  const { code } = await a.net.createRoom("  <Ana>  ");
  await b.net.joinRoom(code, "Bruno el de nombre larguísimo");
  await assert.rejects(c.net.joinRoom(code), /llena/);

  const path = "rooms/" + code + "/players/";
  const db = uid => env.authenticatedContext(uid).database();
  const A = db("social-a"), B = db("social-b"), C = db("social-c");
  const anon = env.unauthenticatedContext().database();
  const read = async p => (await A.ref(path + p).once("value")).val();
  assert.equal(await read("p1/nickname"), "Ana");
  assert.equal(await read("p2/nickname"), "Bruno el de nomb");

  for (const [own, slot, otherSlot] of [[A, "p1", "p2"], [B, "p2", "p1"]]) {
    const nick = own.ref(path + slot + "/nickname");
    await nick.set("Nombre válido");
    await nick.set("1234567890123456");
    for (const bad of ["", "  ", " Ana", "Ana ", "12345678901234567", "<img>", "A>B", "A\nB", 12, { a: "b" }]) {
      await assertFails(nick.set(bad));
    }
    await assertFails(own.ref(path + otherSlot + "/nickname").set("Suplantado"));
    await assertFails(own.ref(path + otherSlot + "/reaction").set({ emote: "fire", ts: sdk.serverTimestamp() }));
  }
  for (const other of [C, anon]) {
    await assertFails(other.ref(path + "p1/nickname").set("Nadie"));
    await assertFails(other.ref(path + "p1/reaction").set({ emote: "fire", ts: sdk.serverTimestamp() }));
  }

  const reaction = A.ref(path + "p1/reaction");
  for (const bad of [
    { emote: "texto libre", ts: sdk.serverTimestamp() },
    { emote: "fire" },
    { ts: sdk.serverTimestamp() },
    { emote: "fire", ts: 123 },
    { emote: "fire", ts: sdk.serverTimestamp(), extra: true },
    "fire",
  ]) await assertFails(reaction.set(bad));

  let state;
  const off = b.net.listenRoom(code, { onRoom: room => { state = room; } });
  await a.net.sendReaction(code, "p1", "fire");
  await until(() => state?.players.p1.reaction?.emote === "fire");
  await assertFails(reaction.set({ emote: "skull", ts: sdk.serverTimestamp() }));
  await assertFails(reaction.child("emote").set("skull"));
  await assertFails(reaction.remove());
  await assert.rejects(a.net.sendReaction(code, "p1", "skull"));
  await assert.rejects(a.net.sendReaction(code, "p1", "texto libre"), /no válida/);

  // Each seat has its own limit.
  await b.net.sendReaction(code, "p2", "devil");
  await until(() => state?.players.p2.reaction?.emote === "devil");

  await new Promise(resolve => setTimeout(resolve, 2100));
  await a.net.sendReaction(code, "p1", "clap");
  await until(() => state?.players.p1.reaction?.emote === "clap");
  const stored = await read("p1/reaction");
  assert.deepEqual(Object.keys(stored).sort(), ["emote", "ts"]);
  assert.equal(stored.emote, "clap");
  off();

  // Invalid nicknames are also rejected when the seat is first created.
  const fresh = await c.net.createRoom();
  const b2 = db("social-new");
  await assertFails(b2.ref("rooms/" + fresh.code + "/players/p2").set({
    uid: "social-new", name: "Jugador 2", nickname: "X".repeat(17),
    presence: { disconnectedAt: sdk.serverTimestamp() },
  }));
  await c.net.leaveRoom(fresh.code, "p1");
  await a.net.leaveRoom(code, "p1");
});

async function inviteUI(net, { search = "", saved = null, overrides = {} } = {}) {
  const elements = {};
  const element = id => elements[id] ??= {
    textContent: "", value: "", disabled: false, open: false,
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    close() {},
  };
  const storage = new Map(saved ? [["billar-seat", JSON.stringify({ code: saved.code, playerId: saved.playerId })]] : []);
  const state = { screen: null, snapshots: 0, emotes: [], warnings: [] };
  const loader = {
    ...net,
    listenRoom(code, callbacks) {
      return net.listenRoom(code, {
        ...callbacks,
        onRoom(room) { callbacks.onRoom(room); state.snapshots++; },
      });
    },
    ...overrides,
  };
  const wrap = {
    querySelectorAll: () => [],
    append(node) { state.emotes.push({ slot: node.dataset.slot, text: node.textContent }); },
  };
  const location = { href: "http://localhost/billar-online/" + search, search };
  const context = vm.createContext({
    document: { getElementById: element, querySelector: () => wrap, createElement: () => ({ dataset: {}, append() {}, remove() {} }) },
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    location, URL,
    history: { replaceState() {} },
    loadNetwork: () => Promise.resolve(loader),
    setTimeout: uiTimeout,
    clearTimeout: clearUiTimeout,
    console: { ...console, warn: (...args) => state.warnings.push(args), error: (...args) => state.warnings.push(args) },
  });
  const mod = new vm.SourceTextModule(
    source("js/online.js").replaceAll('import("./network.js")', "loadNetwork()"),
    { context },
  );
  await mod.link(async path => {
    const exports = path.endsWith("social.js") ? social :
      { opponent: slot => slot === "p1" ? "p2" : "p1" };
    return new vm.SyntheticModule(Object.keys(exports), function () {
      Object.entries(exports).forEach(([key, value]) => this.setExport(key, value));
    }, { context });
  });
  await mod.evaluate();
  const online = mod.namespace.initOnline({
    screen(id) { state.screen = id; },
    leaveGame() {},
    start() { state.screen = "gameStage"; },
    sync() {}, strike() {}, updateStatus() {}, connectionChanged() {},
    atTitle() { return state.screen === null; },
  });
  return { online, state, element, storage };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test("cancelling a late invite join preserves the host room and releases only the visitor seat", async () => {
  const host = await client("cancel-host");
  const visitor = await client("cancel-visitor");
  const other = await client("cancel-other");
  const seat = await host.net.createRoom();
  const { code } = seat;
  const admin = cb => env.withSecurityRulesDisabled(ctx => cb(ctx.database()));
  let room;
  const read = async () => {
    await admin(async db => { room = (await db.ref("rooms/" + code).once("value")).val(); });
    return room;
  };
  const started = deferred(), proceed = deferred(), cleaned = deferred();
  const ui = await inviteUI(visitor.net, {
    search: "?sala=" + code,
    overrides: {
      async joinRoom(...args) {
        started.resolve();
        await proceed.promise;
        return visitor.net.joinRoom(...args);
      },
      async cancelEntry(...args) {
        try { return await visitor.net.cancelEntry(...args); }
        finally { cleaned.resolve(); }
      },
      async leaveRoom(...args) {
        try { return await visitor.net.leaveRoom(...args); }
        finally { cleaned.resolve(); }
      },
    },
  });
  await started.promise;
  ui.element("btnBackToModeSelect").onclick();
  proceed.resolve();
  await cleaned.promise;

  const after = await read();
  assert.ok(after, "the host room must still exist");
  assert.equal(after.players.p1.uid, "cancel-host");
  assert.ok(after.players.p1.presence.connections);
  assert.equal(after.players.p2, undefined);
  assert.equal(ui.state.screen, "modeSelect");
  assert.equal(ui.storage.has("billar-seat"), false);

  // Another visitor can take the released seat.
  const otherSeat = await other.net.joinRoom(code);
  const p2 = uid => env.authenticatedContext(uid).database().ref("rooms/" + code + "/players/p2");
  await assertFails(p2("cancel-visitor").remove());
  await assertFails(p2("cancel-host").remove());

  // Once the game has started, a cancelled rejoin keeps the existing seat and only disconnects.
  await until(async () => (await read())?.players.p2?.presence.connections);
  await host.net.sendShot(code, "p1", 50, 20);
  await assertFails(p2("cancel-other").remove());
  for (const [who, current] of [[host, seat], [other, otherSeat]]) {
    const reached = deferred(), resume = deferred(), done = deferred();
    const rejoin = await inviteUI(who.net, {
      search: "?sala=" + code, saved: current,
      overrides: {
        async rejoinRoom(...args) {
          const result = await who.net.rejoinRoom(...args);
          reached.resolve();
          await resume.promise;
          return result;
        },
        async cancelEntry(...args) {
          try { return await who.net.cancelEntry(...args); }
          finally { done.resolve(); }
        },
        async leaveRoom(...args) {
          try { return await who.net.leaveRoom(...args); }
          finally { done.resolve(); }
        },
      },
    });
    await reached.promise;
    rejoin.element("btnBackToModeSelect").onclick();
    resume.resolve();
    await done.promise;
    const remaining = await read();
    assert.ok(remaining);
    assert.equal(remaining.players.p1.uid, "cancel-host");
    assert.equal(remaining.players.p2.uid, "cancel-other");
    assert.equal(remaining.players[current.playerId].presence.connections, undefined);
  }

  // A fresh join cancelled after the host's first shot falls back to disconnecting.
  await admin(db => db.ref("rooms/" + code + "/players/p2").remove());
  const late = await visitor.net.joinRoom(code);
  await visitor.net.cancelEntry(code, late.playerId, true);
  const final = await read();
  assert.equal(final.players.p2.uid, "cancel-visitor");
  assert.equal(final.players.p2.presence.connections, undefined);
  await visitor.net.leaveRoom(code, "p2");
});

test("invite links restore this tab's existing match", async () => {
  const host = await client("restore-host");
  const guest = await client("restore-guest");
  const second = await client("restore-other");
  const seat = await host.net.createRoom();
  const guestSeat = await guest.net.joinRoom(seat.code);
  const other = await second.net.createRoom();

  for (const search of ["?sala=" + other.code, "?sala=invalid"]) {
    const ui = await inviteUI(guest.net, {
      search, saved: guestSeat,
      overrides: { leaveRoom: async () => {} },
    });
    await until(() => ui.state.screen === "gameStage");
    assert.equal(JSON.parse(ui.storage.get("billar-seat")).code, seat.code);
    ui.online.leave();
  }
  let untouched;
  await env.withSecurityRulesDisabled(async ctx => {
    untouched = (await ctx.database().ref("rooms/" + other.code).once("value")).val();
  });
  assert.equal(untouched.players.p2, undefined);

  await host.net.leaveRoom(seat.code, "p1");
  // The saved match is gone, so the new invitation is followed.
  const ui = await inviteUI(guest.net, { search: "?sala=" + other.code, saved: guestSeat });
  await until(() => ui.storage.get("billar-seat") && JSON.parse(ui.storage.get("billar-seat")).code === other.code);
  ui.online.leave();
});

test("own reactions appear once after commit and cooldown starts then", async () => {
  const host = await client("react-host");
  const guest = await client("react-guest");
  const seat = await host.net.createRoom();
  const guestSeat = await guest.net.joinRoom(seat.code);
  const commits = [];
  let mode = "delay";
  const ui = await inviteUI(host.net, {
    search: "?sala=" + seat.code, saved: seat,
    overrides: {
      async sendReaction(...args) {
        const pending = host.net.sendReaction(...args);
        pending.catch(() => {});
        if (mode === "delay") {
          await pending;
          const gate = deferred();
          commits.push(gate);
          await gate.promise;
          return;
        }
        await pending;
      },
    },
  });
  await until(() => ui.state.screen === "gameStage" && ui.state.snapshots > 0);

  const sending = ui.element("emote-fire").onclick();
  await until(() => commits.length === 1);
  assert.deepEqual(ui.state.emotes, []);
  await ui.element("emote-skull").onclick();
  assert.equal(ui.element("emote-skull").disabled, true);
  commits[0].resolve();
  await sending;
  assert.deepEqual(ui.state.emotes, [{ slot: "p1", text: "🔥" }]);

  // Real time would exceed the click-based cooldown, but the commit-based one remains.
  await ui.element("emote-skull").onclick();
  assert.equal(ui.state.emotes.length, 1);

  const opponent = await inviteUI(guest.net, { search: "?sala=" + seat.code, saved: guestSeat });
  await until(() => opponent.state.screen === "gameStage" && opponent.state.snapshots > 0);

  await new Promise(resolve => setTimeout(resolve, 2100));
  mode = "normal";
  await ui.element("emote-clap").onclick();
  await until(() => opponent.state.emotes.length === 1);
  assert.deepEqual(ui.state.emotes.map(e => e.text), ["🔥", "👏"]);
  assert.deepEqual(opponent.state.emotes, [{ slot: "p1", text: "👏" }]);

  // A server rejection must not replay the previous reaction.
  await new Promise(resolve => setTimeout(resolve, 2100));
  await host.net.sendReaction(seat.code, "p1", "devil");
  await ui.element("emote-skull").onclick();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(ui.element("reactionStatus").textContent, "No se pudo enviar la reacción.");
  assert.deepEqual(ui.state.emotes.map(e => e.text), ["🔥", "👏"]);

  ui.online.leave();
});

async function match(name, options = {}) {
  const a = await client(name + "-a");
  const b = await client(name + "-b");
  const seat = await a.net.createRoom("", options);
  const { code } = seat;
  const guest = await b.net.joinRoom(code);
  const path = "rooms/" + code;
  const admin = cb => env.withSecurityRulesDisabled(ctx => cb(ctx.database()));
  const read = async () => {
    let value;
    await admin(async db => { value = (await db.ref(path).once("value")).val(); });
    return value;
  };
  const setAdmin = (childPath, value) => admin(db => db.ref(path + "/" + childPath).set(value));
  const raw = uid => env.authenticatedContext(uid).database().ref(path);
  const clients = { p1: a, p2: b };
  const win = async slot => {
    await clients[slot].net.sendShot(code, slot, 30, 20);
    await clients[slot].net.sendCorrection(code, slot, balls, slot, {
      gameOver: { winner: slot, reason: "Bola 8 legal" },
    });
  };
  await until(async () => {
    const r = await read();
    return r.players.p1.presence.connections && r.players.p2.presence.connections;
  });
  return { a, b, code, seat, guest, path, read, setAdmin, raw, clients, win };
}

test("turn expiry resolves once, leaves moving balls alone and coexists with disconnect forfeits", async () => {
  const m = await match("timer", { turnSeconds: 30 });
  const { a, b, code } = m;
  let room = await m.read();
  const expected = () => ({ round: room.game.round, seq: room.game.seq });
  const early = await a.net.claimTurnTimeout(code, "p1", expected()).catch(e => e);
  assert.ok(early instanceof Error);
  assert.equal((await m.read()).game.seq, 0);

  await m.setAdmin("players/p2/joinedAt", Date.now() - 31000);
  room = await m.read();
  const first = expected();
  const results = await Promise.allSettled([
    a.net.claimTurnTimeout(code, "p1", first),
    b.net.claimTurnTimeout(code, "p2", first),
  ]);
  if (results.every(r => r.status === "rejected")) throw results[0].reason;
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  room = await m.read();
  assert.equal(room.game.seq, 1);
  assert.equal(room.game.turn, "p2");
  assert.equal(room.game.correction.ballInHand, true);
  assert.deepEqual(room.game.correction.balls, initialBalls);
  assert.deepEqual(room.game.foul, { by: "p1", reason: "Tiempo agotado", ts: 1 });
  assert.equal(room.game.gameOver, undefined);

  // A reconnect cannot replay the same expiry.
  const reloaded = await client("timer-b");
  await reloaded.net.rejoinRoom(code, "p2");
  await assert.rejects(reloaded.net.claimTurnTimeout(code, "p2", first), { code: "billar/stale-move" });

  const started = room.game.turnAt;
  await b.net.sendCorrection(code, "p2", initialBalls, "p2", { ballInHand: false });
  room = await m.read();
  assert.equal(room.game.turnAt, started);

  await b.net.sendShot(code, "p2", 30, 20);
  await m.setAdmin("game/turnAt", Date.now() - 31000);
  room = await m.read();
  await assert.rejects(a.net.claimTurnTimeout(code, "p1", expected()));
  assert.deepEqual((await m.read()).game.shot, { by: "p2", vx: 30, vy: 20, ts: 3 });
  await b.net.sendCorrection(code, "p2", balls, "p2", { ballInHand: false });
  room = await m.read();
  assert.ok(room.game.turnAt > Date.now() - 5000);

  // While disconnected, the turn timer waits; the existing disconnect forfeit still works.
  await m.setAdmin("game/turnAt", Date.now() - 31000);
  b.db.goOffline();
  await reloaded.db.goOffline();
  await until(async () => !(await m.read()).players.p2.presence.connections);
  room = await m.read();
  await assert.rejects(a.net.claimTurnTimeout(code, "p1", expected()));
  await m.setAdmin("players/p2/presence/disconnectedAt", Date.now() - 61000);
  await a.net.claimTimeout(code, "p1");
  room = await m.read();
  assert.equal(room.game.gameOver.reason, "Desconexión del rival");
  assert.equal(room.game.gameOver.winner, "p1");
  await env.withSecurityRulesDisabled(ctx => ctx.database().ref(m.path).remove());
  b.db.goOnline();
  await reloaded.db.goOnline();
});

test("best of 3 and best of 5 advance automatically and rematch starts a new series", async () => {
  for (const [bestOf, winners] of [
    [3, ["p1", "p1"]],
    [3, ["p1", "p2", "p1"]],
    [5, ["p2", "p1", "p2", "p1", "p2"]],
  ]) {
    const m = await match("series-" + bestOf + "-" + winners.length, { turnSeconds: 60, bestOf });
    const { a, b, code } = m;
    const score = { p1: 0, p2: 0 };
    for (let i = 0; i < winners.length; i++) {
      let room = await m.read();
      const breaker = i % 2 === 0 ? "p1" : "p2";
      assert.equal(room.game.round, i + 1);
      assert.equal(room.game.turn, breaker);

      // Give the next winner the turn through a timer expiry when needed.
      if (winners[i] !== room.game.turn) {
        if (room.game.turnAt) await m.setAdmin("game/turnAt", Date.now() - 61000);
        else await m.setAdmin("players/p2/joinedAt", Date.now() - 61000);
        const g = (await m.read()).game;
        await a.net.claimTurnTimeout(code, "p1", { round: g.round, seq: g.seq });
        const placed = (await m.read()).game.correction.balls;
        await m.clients[winners[i]].net.sendCorrection(code, winners[i], placed, winners[i], { ballInHand: false });
      }
      await m.win(winners[i]);
      score[winners[i]]++;
      room = await m.read();
      assert.deepEqual(room.game.series, score);
      const expected = { round: room.game.round, seq: room.game.seq };
      if (i < winners.length - 1) {
        await a.net.requestRematch(code, "p1");
        assert.equal((await m.read()).game.rematch, undefined);
        const races = await Promise.allSettled([
          a.net.advanceSeries(code, "p1", expected),
          b.net.advanceSeries(code, "p2", expected),
        ]);
        assert.equal(races.filter(r => r.status === "fulfilled").length, 1);
        room = await m.read();
        assert.equal(room.game.gameOver, undefined);
        assert.deepEqual(room.game.series, score);
      } else {
        await assert.rejects(a.net.advanceSeries(code, "p1", expected));
      }
    }
    const last = (await m.read()).game;
    await a.net.requestRematch(code, "p1");
    await b.net.requestRematch(code, "p2");
    const fresh = (await m.read()).game;
    assert.equal(fresh.round, last.round + 1);
    assert.equal(fresh.turn, fresh.round % 2 ? "p1" : "p2");
    assert.deepEqual(fresh.series, { p1: 0, p2: 0 });

    // Disconnect forfeits end the series instead of starting another game.
    b.db.goOffline();
    await until(async () => !(await m.read()).players.p2.presence.connections);
    await m.setAdmin("players/p2/presence/disconnectedAt", Date.now() - 61000);
    await a.net.claimTimeout(code, "p1");
    const forfeited = (await m.read()).game;
    assert.deepEqual(forfeited.series, { p1: 1, p2: 0 });
    await assert.rejects(a.net.advanceSeries(code, "p1", { round: forfeited.round, seq: forfeited.seq }));
    await env.withSecurityRulesDisabled(ctx => ctx.database().ref(m.path).remove());
    b.db.goOnline();
  }

  const defaults = await match("defaults", {});
  const room = await defaults.read();
  assert.equal(room.settings, undefined);
  assert.equal(room.game.series, undefined);
  assert.equal(room.game.turnAt, undefined);
  await defaults.a.net.leaveRoom(defaults.code, "p1");
});

test("rules restrict room settings, timer expiry, series scores and heartbeats", async () => {
  const m = await match("qol-rules", { turnSeconds: 30, bestOf: 3 });
  const A = m.raw("qol-rules-a"), B = m.raw("qol-rules-b"), C = m.raw("qol-rules-c");
  await assertFails(A.child("settings/turnSeconds").set(60));
  await assertFails(B.child("settings/bestOf").set(5));
  await assertFails(A.child("settings").remove());
  await assertFails(B.child("players/p2/joinedAt").set(sdk.serverTimestamp()));

  const creator = env.authenticatedContext("qol-creator").database();
  const initial = {
    createdAt: sdk.serverTimestamp(),
    players: { p1: { uid: "qol-creator", name: "Host", presence: { disconnectedAt: sdk.serverTimestamp() } } },
    game: { round: 1, seq: 0, turn: "p1", scores: { p1: 0, p2: 0 }, rackOrder: "12345679abcdef" },
  };
  for (const settings of [{ turnSeconds: 10 }, { bestOf: 2 }, { bestOf: 3, extra: true }]) {
    await assertFails(creator.ref("rooms/ABCDE").set({ ...initial, settings }));
  }
  await assertFails(creator.ref("rooms/ABCDE").set({ ...initial, settings: { bestOf: 3 } }));
  await creator.ref("rooms/ABCDE").set({ ...initial, settings: { turnSeconds: 60 } });
  await creator.ref("rooms/ABCDE").remove();

  let room = await m.read();
  const expired = g => ({
    ...g, seq: g.seq + 1, turn: "p2", turnAt: sdk.serverTimestamp(),
    correction: { balls: initialBalls, by: "p1", ballInHand: true, ts: g.seq + 1 },
    foul: { by: "p1", reason: "Tiempo agotado", ts: g.seq + 1 },
  });
  await assertFails(B.child("game").set(expired(room.game)));
  await m.setAdmin("players/p2/joinedAt", Date.now() - 31000);
  room = await m.read();
  const g = room.game;
  await assertFails(B.child("game").set({ ...expired(g), turn: "p1" }));
  await assertFails(B.child("game").set({
    ...expired(g), correction: { ...expired(g).correction, ballInHand: false },
  }));
  await assertFails(B.child("game").set({ ...expired(g), series: { p1: 0, p2: 1 } }));
  await assertFails(C.child("game").set(expired(g)));
  const fabricated = structuredClone(initialBalls);
  fabricated[0].potted = true;
  for (const invalid of [balls, fabricated]) {
    await assertFails(B.child("game").set({
      ...expired(g), correction: { ...expired(g).correction, balls: invalid },
    }));
  }
  await B.child("game").set(expired(g));

  const changed = (await m.read()).game;
  const moved = structuredClone(changed.correction.balls);
  moved[0].x += 10;
  await m.setAdmin("game/turnAt", Date.now() - 31000);
  const latest = (await m.read()).game;
  await assertFails(A.child("game").set({
    ...latest, seq: latest.seq + 1, turn: "p1", turnAt: sdk.serverTimestamp(),
    correction: { balls: moved, by: "p2", ballInHand: true, ts: latest.seq + 1 },
    foul: { by: "p2", reason: "Tiempo agotado", ts: latest.seq + 1 },
  }));

  // Expired turns reject cue placement until the timeout is resolved.
  await assert.rejects(m.b.net.sendCorrection(m.code, "p2", initialBalls, "p2", { ballInHand: false }));
  await m.setAdmin("game/turnAt", Date.now());

  // p2 places the cue and finishes a game; check direct series validation afterward.
  await m.b.net.sendCorrection(m.code, "p2", initialBalls, "p2", { ballInHand: false });
  await m.b.net.sendShot(m.code, "p2", 30, 20);
  const shooting = (await m.read()).game;
  const end = {
    ...shooting, seq: shooting.seq + 1, shot: null,
    correction: { balls, by: "p2", ballInHand: false, ts: shooting.seq + 1 },
    foul: null,
    gameOver: { winner: "p2", reason: "Bola 8 legal", ts: shooting.seq + 1 },
    scores: { ...shooting.scores, p2: shooting.scores.p2 + 1 },
    turnAt: sdk.serverTimestamp(),
  };
  await assertFails(B.child("game").set({ ...end, series: { p1: 0, p2: 2 } }));
  await assertFails(B.child("game").set({ ...end, series: { p1: 1, p2: 0 } }));
  await assertFails(B.child("game").set({ ...end, series: { p1: 0, p2: 0 } }));
  await B.child("game").set({ ...end, series: { p1: 0, p2: 1 } });

  const ended = (await m.read()).game;
  const nextGame = {
    round: ended.round + 1, seq: ended.seq + 1, scores: ended.scores, series: ended.series,
    turn: "p2", rackOrder: ended.rackOrder, turnAt: sdk.serverTimestamp(),
  };
  await assertFails(A.child("game").set({ ...nextGame, series: { p1: 0, p2: 0 } }));
  await assertFails(A.child("game").set({ ...nextGame, turn: "p1" }));
  await A.child("game").set(nextGame);

  const hb = { ts: sdk.serverTimestamp() };
  await assertFails(B.child("players/p1/heartbeat").set(hb));
  await assertFails(C.child("players/p1/heartbeat").set(hb));
  await assertFails(A.child("players/p1/heartbeat").set({ ts: 123 }));
  await assertFails(A.child("players/p1/heartbeat").set({ ts: sdk.serverTimestamp(), ms: -1 }));
  await assertFails(A.child("players/p1/heartbeat").set({ ts: sdk.serverTimestamp(), extra: 1 }));
  const ms = await m.a.net.sendHeartbeat(m.code, "p1");
  assert.equal((await m.read()).players.p1.heartbeat.ms, ms);
  await assertFails(A.child("players/p1/heartbeat").set({ ts: sdk.serverTimestamp(), ms: 20 }));
  await assertFails(A.child("players/p1/heartbeat").remove());
  await assertFails(B.child("players/p1/heartbeat/ms").set(10));
  await m.setAdmin("players/p1/heartbeat", { ts: Date.now() - 10100, ms: 20 });
  const nextMs = await m.a.net.sendHeartbeat(m.code, "p1", 45);
  assert.equal((await m.read()).players.p1.heartbeat.ms, 45);
  assert.equal(typeof nextMs, "number");
  await m.a.net.leaveRoom(m.code, "p1");
});

test("expired turns reject shots and reconnecting preserves remaining turn time", async () => {
  const m = await match("reconnect-timer", { turnSeconds: 30 });
  const { a, b, code } = m;
  const A = m.raw("reconnect-timer-a");

  await m.setAdmin("players/p2/joinedAt", Date.now() - 31000);
  let room = await m.read();
  await assertFails(A.child("game").set({
    ...room.game, seq: room.game.seq + 1,
    shot: { by: "p1", vx: 30, vy: 20, ts: room.game.seq + 1 },
  }));
  await assert.rejects(a.net.sendShot(code, "p1", 30, 20));

  // Start a turn, consume 10 seconds, then disconnect for 25 seconds.
  const now = Date.now();
  await m.setAdmin("game/turnAt", now - 35000);
  b.db.goOffline();
  await until(async () => !(await m.read()).players.p2.presence.connections);
  await m.setAdmin("players/p2/presence/disconnectedAt", now - 25000);
  b.db.goOnline();
  await until(async () => {
    const r = await m.read();
    return r.players.p2.presence.connections && r.game.resumed?.p2 != null;
  });
  room = await m.read();
  const pause = room.players.p2.presence.pause;
  assert.equal(pause.from, now - 25000);
  assert.equal(room.game.resumed.p2, pause.at);
  assert.equal(room.game.turnAt, now - 35000 + pause.at - pause.from);
  const remaining = room.game.turnAt + 30000 - Date.now();
  assert.ok(remaining > 15000 && remaining <= 20000, "remaining: " + remaining);

  await Promise.all([
    a.net.resumeTurnTimers(code, "p1"),
    b.net.resumeTurnTimers(code, "p2"),
  ]);
  assert.equal((await m.read()).game.seq, room.game.seq);

  // A reconnect cannot grant an arbitrary amount of extra time.
  await assertFails(A.child("game").set({
    ...room.game, seq: room.game.seq + 1, turnAt: room.game.turnAt + 10000,
  }));

  // The restored time can be used, and a later expiry still resolves once.
  await a.net.sendShot(code, "p1", 30, 20);
  await a.net.sendCorrection(code, "p1", balls, "p1", { ballInHand: false });
  room = await m.read();
  assert.equal(room.game.shot, undefined);
  await m.setAdmin("game/turnAt", Date.now() - 31000);
  room = await m.read();
  await assert.rejects(a.net.sendShot(code, "p1", 30, 20));
  await b.net.claimTurnTimeout(code, "p2", { round: room.game.round, seq: room.game.seq });
  assert.equal((await m.read()).game.turn, "p2");
  await a.net.leaveRoom(code, "p1");
});
