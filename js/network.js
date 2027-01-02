import { firebaseConfig } from "./firebase-config.js";
import { generateRackOrder, createRack } from "./rack.js";
import { sanitizeName, EMOTES } from "./social.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-app.js";
import {
  getAuth, signInAnonymously, GoogleAuthProvider, signInWithPopup,
} from "https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js";
import {
  getDatabase, ref, child, set, update, get, push, query, orderByChild, limitToFirst,
  onValue, remove, onDisconnect, serverTimestamp, runTransaction,
} from "https://www.gstatic.com/firebasejs/12.17.1/firebase-database.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
const connected = ref(db, ".info/connected");

// getProfile() is synchronous immediately after the UI imports this module.
await auth.authStateReady();
let signingIn;

async function ensureSignedIn() {
  if (auth.currentUser) return auth.currentUser.uid;
  signingIn ??= signInAnonymously(auth).finally(() => { signingIn = null; });
  return (await signingIn).user.uid;
}

export async function signInWithGoogle() {
  const { user } = await signInWithPopup(auth, new GoogleAuthProvider());
  return { name: user.displayName, photo: user.photoURL };
}

export function getProfile() {
  const u = auth.currentUser;
  return u && !u.isAnonymous ? { name: u.displayName, photo: u.photoURL } : null;
}

export const SLOT_ORDER = Object.freeze(["p1", "p2"]);
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const other = slot => slot === "p1" ? "p2" : "p1";

function normalizeCode(raw) {
  const code = String(raw ?? "").trim().toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{5}$/.test(code)) throw new Error("Código de sala no válido.");
  return code;
}

function checkSlot(slot) {
  if (!SLOT_ORDER.includes(slot)) throw new Error("Asiento no válido.");
}

function roomRef(code) {
  return ref(db, `rooms/${normalizeCode(code)}`);
}

function player(uid, slot, nickname) {
  const name = getProfile()?.name?.trim().slice(0, 64) || `Jugador ${slot.slice(1)}`;
  const clean = sanitizeName(nickname);
  return { uid, name, ...(clean ? { nickname: clean } : {}), presence: { disconnectedAt: serverTimestamp() } };
}

// A compact permutation is straightforward to validate in RTDB rules.
function freshGame(round, seq, scores) {
  return {
    round, seq, scores, turn: round % 2 ? "p1" : "p2",
    rackOrder: generateRackOrder().map(n => n.toString(16)).join(""),
  };
}

function decodeRack(game) {
  return Array.from(game.rackOrder, n => parseInt(n, 16));
}

const settingsByRoom = new Map();
let serverOffset = 0;

export function serverNow() {
  return Date.now() + serverOffset;
}

function roomView({ game, players, settings }) {
  const seats = {};
  for (const [slot, { uid, name, nickname, reaction, presence, heartbeat, joinedAt }] of Object.entries(players)) {
    seats[slot] = { uid, name, online: !!presence.connections };
    if (nickname) seats[slot].nickname = nickname;
    if (reaction) seats[slot].reaction = reaction;
    if (heartbeat) seats[slot].heartbeat = heartbeat;
    if (presence.pause) seats[slot].pause = presence.pause;
    if (joinedAt) seats[slot].joinedAt = joinedAt;
    else if (slot === "p2") seats[slot].joinedAt = presence.disconnectedAt;
    if (!presence.connections) seats[slot].disconnectedAt = presence.disconnectedAt;
  }
  return {
    ...game, settings: settings ?? {}, rackOrder: decodeRack(game), groups: game.groups ?? {},
    players: seats, status: seats.p2 ? "playing" : "waiting",
  };
}

// A seat outlives the lobby listener. Each connection gets its own key so
// a delayed disconnect from a previous tab can't evict the new one.
const sessions = new Map();

function stopPresence(code) {
  const session = sessions.get(code);
  sessions.delete(code);
  session?.stop();
}

async function startPresence(code, slot, uid) {
  const current = sessions.get(code);
  if (current?.uid === uid && current.slot === slot) return current.ready;
  stopPresence(code);
  const presence = child(roomRef(code), `players/${slot}/presence`);
  const session = { slot, uid, errors: new Set() };
  sessions.set(code, session);
  session.ready = new Promise((resolve, reject) => {
    let generation = 0;
    const unsub = onValue(connected, async snap => {
      const attempt = ++generation;
      if (!snap.val()) return;
      const key = push(child(presence, "connections")).key;
      try {
        // Queue removal before announcing this connection, including on reload.
        await onDisconnect(presence).update({
          [`connections/${key}`]: null, disconnectedAt: serverTimestamp(),
        });
        if (attempt !== generation) return;
        const connection = child(presence, "connections/" + key);
        let resumedPause = false;
        if (settingsByRoom.get(normalizeCode(code))?.turnSeconds) {
          const room = (await get(roomRef(code))).val();
          const own = room?.players?.[slot]?.presence;
          if (attempt !== generation) return;
          const initialGuest = slot === "p2" && own && room?.players?.p2?.joinedAt != null &&
            own.disconnectedAt <= room.players.p2.joinedAt && !own.pause;
          if (room?.players?.p2 && own && !own.connections && !room.game?.gameOver && !initialGuest) {
            resumedPause = true;
            await update(presence, {
              ["connections/" + key]: true,
              pause: { from: own.disconnectedAt, at: serverTimestamp() },
            });
          }
        }
        if (!resumedPause) await set(connection, true);
        if (attempt === generation) {
          session.connection = key;
          if (resumedPause) {
            try { await resumeTurnTimers(code, slot); }
            catch (error) { console.warn(error); }
          }
          resolve();
        }
        // A write sent before a drop can be acknowledged/replayed after
        // reconnect, when its original onDisconnect has already fired.
        else await remove(connection);
      } catch (error) {
        if (attempt !== generation) return;
        reject(error);
        stopPresence(code);
        session.errors.forEach(report => report(error));
      }
    }, reject);
    session.stop = () => {
      generation++;
      unsub();
      reject(new Error("La sesión ha terminado."));
    };
  });
  try {
    await session.ready;
  } catch (error) {
    if (sessions.get(code) === session) stopPresence(code);
    throw error;
  }
}

const ROOM_HISTORY = "billar-room-history";
const ABANDON_MS = 15 * 60 * 1000;

function rememberRoom(code) {
  try {
    const list = JSON.parse(localStorage.getItem(ROOM_HISTORY) || "[]").filter(item => item?.code !== code);
    list.unshift({ code });
    localStorage.setItem(ROOM_HISTORY, JSON.stringify(list.slice(0, 8)));
  } catch { /* Storage may be disabled. */ }
}

function abandoned(room, cutoff) {
  if (!room?.players) return false;
  return Object.values(room.players).every(player => {
    const presence = player.presence;
    return !presence?.connections && (presence?.disconnectedAt ?? room.createdAt) <= cutoff;
  });
}

// Only rooms this browser created or joined. At most three reads per create/join.
async function sweepAbandoned(except) {
  let list;
  try { list = JSON.parse(localStorage.getItem(ROOM_HISTORY) || "[]"); } catch { return; }
  if (!Array.isArray(list)) return;
  const cutoff = Date.now() - ABANDON_MS;
  let checked = 0;
  const keep = [];
  for (const item of list) {
    if (!item?.code || item.code === except || checked >= 3) {
      if (item?.code) keep.push(item);
      continue;
    }
    checked++;
    try {
      const room = (await get(roomRef(item.code))).val();
      if (!room) continue;
      if (!abandoned(room, cutoff)) { keep.push(item); continue; }
      const result = await runTransaction(roomRef(item.code), current => {
        if (current == null) return null;
        return abandoned(current, cutoff) ? null : undefined;
      }, { applyLocally: false });
      if (!result.committed && result.snapshot?.val()) keep.push(item);
    } catch {
      keep.push(item);
    }
  }
  try { localStorage.setItem(ROOM_HISTORY, JSON.stringify(keep.slice(0, 8))); } catch {}
}

export async function createRoom(nickname = "", options = {}) {
  const uid = await ensureSignedIn();
  const p1 = player(uid, "p1", nickname);
  const settings = {};
  if (options.turnSeconds === 30 || options.turnSeconds === 60) settings.turnSeconds = options.turnSeconds;
  if (options.bestOf === 3 || options.bestOf === 5) settings.bestOf = options.bestOf;
  const game = freshGame(1, 0, { p1: 0, p2: 0 });
  if (settings.bestOf) game.series = { p1: 0, p2: 0 };
  for (let attempt = 0; ; attempt++) {
    const code = Array.from(crypto.getRandomValues(new Uint8Array(5)), n => alphabet[n % 32]).join("");
    try {
      // The create-only rule is the atomic collision check.
      await set(roomRef(code), {
        createdAt: serverTimestamp(), players: { p1 }, game,
        ...(Object.keys(settings).length ? { settings } : {}),
      });
    } catch (error) {
      if (error.code !== "PERMISSION_DENIED" || attempt >= 2) throw error;
      continue;
    }
    settingsByRoom.set(code, settings);
    await startPresence(code, "p1", uid);
    rememberRoom(code);
    sweepAbandoned(code).catch(() => {});
    return { code, playerId: "p1", rackOrder: decodeRack(game), name: p1.name };
  }
}

async function readRoom(code) {
  const room = (await get(roomRef(code))).val();
  if (!room?.game) {
    const error = new Error("Esa sala no existe o ha caducado.");
    error.code = "billar/seat-gone";
    throw error;
  }
  return room;
}

export async function joinRoom(raw, nickname = "") {
  const code = normalizeCode(raw);
  const uid = await ensureSignedIn();
  const p2 = player(uid, "p2", nickname);
  // The conditional seat insert *is* the lock/status; no read/write gap.
  try {
    await set(child(roomRef(code), "players/p2"), p2);
  } catch (error) {
    if (error.code !== "PERMISSION_DENIED") throw error;
    let room;
    try {
      room = (await get(roomRef(code))).val();
    } catch (readError) {
      // Only members can read an existing room.
      if (readError.code === "PERMISSION_DENIED" || /permission.?denied/i.test(readError.message || "")) {
        throw new Error("La sala está llena.");
      }
      throw readError;
    }
    if (!room?.game) throw new Error("Esa sala no existe o ha caducado.");
    if (Object.values(room.players || {}).some(p => p.uid === uid)) {
      throw new Error("Ya estás en esta sala. Vuelve a la pestaña donde la abriste.");
    }
    throw new Error("La sala está llena.");
  }
  const { game, settings = {} } = await readRoom(code);
  settingsByRoom.set(code, settings);
  if (settings.turnSeconds) await set(child(roomRef(code), "players/p2/joinedAt"), serverTimestamp());
  await startPresence(code, "p2", uid);
  rememberRoom(code);
  sweepAbandoned(code).catch(() => {});
  return { code, playerId: "p2", rackOrder: decodeRack(game), name: p2.name };
}

export async function rejoinRoom(raw, playerId, _name) {
  const code = normalizeCode(raw);
  checkSlot(playerId);
  const uid = await ensureSignedIn();
  const { players, game, settings = {} } = await readRoom(code);
  const seat = players[playerId];
  if (seat?.uid !== uid) {
    const error = new Error("Este asiento pertenece a otro jugador.");
    error.code = "billar/seat-gone";
    throw error;
  }
  settingsByRoom.set(code, settings);
  await startPresence(code, playerId, uid);
  return {
    code, playerId, name: seat.name, rackOrder: decodeRack(game),
    status: players.p2 ? "playing" : "waiting",
  };
}

export function listenRoom(raw, { onRoom, onError, onConnected }) {
  const code = normalizeCode(raw);
  const session = sessions.get(code);
  const report = error => onError?.(error);
  session?.errors.add(report);
  const offConnection = onValue(connected, snap => onConnected?.(snap.val() === true), report);
  const offClock = onValue(ref(db, ".info/serverTimeOffset"), snap => {
    serverOffset = Number(snap.val()) || 0;
  });
  const offRoom = onValue(roomRef(code), snap => {
    // Local onDisconnect events can also fire after the room was removed.
    if (!snap.hasChild("game")) {
      stopPresence(code);
      onRoom(null);
    } else {
      const value = snap.val();
      settingsByRoom.set(normalizeCode(code), value.settings ?? {});
      onRoom(roomView(value));
    }
  }, report);
  return () => {
    offRoom();
    offConnection();
    offClock();
    session?.errors.delete(report);
  };
}

// Undo only this client's cancelled join or rejoin. Never delete the room.
export async function cancelEntry(raw, playerId, claimed = false) {
  const code = normalizeCode(raw);
  checkSlot(playerId);
  const uid = await ensureSignedIn();
  const current = sessions.get(code);
  const own = current?.uid === uid && current.slot === playerId ? current : null;
  if (own) stopPresence(code);
  const room = (await get(roomRef(code))).val();
  if (!room || room.players?.[playerId]?.uid !== uid) return;

  if (claimed && playerId === "p2" && room.game?.seq === 0) {
    try {
      const seat = child(roomRef(code), "players/p2");
      const result = await runTransaction(seat, value => {
        if (value === null) return null;
        return value.uid === uid ? null : undefined;
      }, { applyLocally: false });
      if (result.committed) return;
    } catch (error) {
      // The host may already have played, or the previous rules are still active.
      if (error.code !== "PERMISSION_DENIED" && !/permission.?denied/i.test(error.message || "")) throw error;
    }
  }
  if (own?.connection) {
    await update(child(roomRef(code), "players/" + playerId + "/presence"), {
      ["connections/" + own.connection]: null,
      disconnectedAt: serverTimestamp(),
    });
  }
}

export async function leaveRoom(raw, playerId) {
  const code = normalizeCode(raw);
  checkSlot(playerId);
  const uid = await ensureSignedIn();
  const room = (await get(roomRef(code))).val();
  if (room && room.players?.[playerId]?.uid !== uid) throw new Error("No es tu asiento.");
  if (room) await remove(roomRef(code));
  stopPresence(code);
}

// Only transact on the game: presence changes never invalidate a shot. Don't
// render optimistic results or retry a stale correction against a later shot.
// A competing rematch vote is safe to re-evaluate within the same round.
function seriesDone(game, settings) {
  return !settings.bestOf || game.gameOver?.reason === "Desconexión del rival" ||
    (game.series?.p1 ?? 0) >= Math.ceil(settings.bestOf / 2) ||
    (game.series?.p2 ?? 0) >= Math.ceil(settings.bestOf / 2);
}

export function pendingPause(game, players, start = game.turnAt) {
  if (start == null || !game || game.gameOver) return null;
  for (const slot of ["p1", "p2"]) {
    const pause = players?.[slot]?.pause ?? players?.[slot]?.presence?.pause;
    if (pause && game.resumed?.[slot] !== pause.at && pause.at > start) {
      return { slot, ...pause };
    }
  }
  return null;
}

async function changeGame(code, slot, change, vote = false, expected = null) {
  checkSlot(slot);
  const session = sessions.get(normalizeCode(code));
  if (session?.slot !== slot || auth.currentUser?.uid !== session.uid) {
    throw new Error("Vuelve a entrar en la sala.");
  }
  const gameRef = child(roomRef(code), "game");
  const initial = (await get(gameRef)).val();
  if (!initial) throw new Error("La sala ha terminado.");
  const result = await runTransaction(gameRef, current => {
    // An initial callback can receive null when the SDK cache is empty.
    const game = current ?? initial;
    if (game.round !== initial.round || (!vote && game.seq !== initial.seq)) return;
    if (expected && (game.round !== expected.round || game.seq !== expected.seq)) return;
    const result = change(game, game.seq + 1);
    if (!result) return result;
    if (game.resumed && !result.resumed) result.resumed = { ...game.resumed };
    const settings = settingsByRoom.get(normalizeCode(code)) ?? {};
    if (settings.bestOf && !game.gameOver && result.gameOver) {
      const winner = result.gameOver.winner;
      result.series = { ...game.series, [winner]: game.series[winner] + 1 };
    }
    if (settings.turnSeconds) {
      const expiry = !game.shot && result.foul?.reason === "Tiempo agotado" &&
        result.foul.ts === result.seq && result.turn !== game.turn;
      if (result.round !== game.round || (game.shot && !result.shot) || expiry) {
        result.turnAt = serverTimestamp();
      } else if (result.resumed && (result.resumed.p1 !== game.resumed?.p1 ||
          result.resumed.p2 !== game.resumed?.p2)) {
        // Reconnection adds back the time during which play was paused.
      } else if (game.turnAt != null) {
        result.turnAt = game.turnAt;
      }
    }
    return result;
  }, { applyLocally: false });
  if (!result.committed && !vote) {
    const error = new Error("La jugada ya no es válida.");
    if (result.snapshot?.val() || (expected && (initial.round !== expected.round || initial.seq !== expected.seq))) error.code = "billar/stale-move";
    throw error;
  }
}

export function sendReaction(code, playerId, emote) {
  checkSlot(playerId);
  if (!EMOTES.some(e => e.id === emote)) return Promise.reject(new Error("Reacción no válida."));
  if (!auth.currentUser) return Promise.reject(new Error("Vuelve a entrar en la sala."));
  return set(child(roomRef(code), "players/" + playerId + "/reaction"), { emote, ts: serverTimestamp() });
}

export function sendShot(code, playerId, vx, vy) {
  return changeGame(code, playerId, (game, seq) => {
    if (game.turn !== playerId || game.shot || game.gameOver || game.correction?.ballInHand) return;
    return { ...game, seq, shot: { by: playerId, vx, vy, ts: seq } };
  });
}

function finished(game, seq, winner, reason) {
  checkSlot(winner);
  return {
    ...game, seq, shot: null, foul: null,
    gameOver: { winner, reason: reason ?? "", ts: seq },
    scores: { ...game.scores, [winner]: game.scores[winner] + 1 },
  };
}

export function sendCorrection(code, playerId, balls, nextTurn, extra = {}) {
  checkSlot(nextTurn);
  return changeGame(code, playerId, (game, seq) => {
    if (game.turn !== playerId || game.gameOver || (!game.shot && !game.correction?.ballInHand)) return;
    const result = {
      ...game, seq, shot: null, turn: nextTurn, groups: extra.groups ?? game.groups ?? null,
      correction: { balls, by: playerId, ballInHand: extra.ballInHand ?? false, ts: seq },
      foul: extra.foul ? { by: playerId, reason: extra.foul.reason, ts: seq } : null,
    };
    if (!extra.gameOver) return result;
    const { winner, reason } = extra.gameOver;
    // Derive the point from committed scores, never a caller-supplied total.
    const end = finished(result, seq, winner, reason);
    if ((extra.scoreSlot != null && extra.scoreSlot !== winner) ||
        (extra.scoreValue != null && extra.scoreValue !== end.scores[winner])) return;
    return end;
  });
}

export async function resumeTurnTimers(raw, playerId) {
  const code = normalizeCode(raw);
  if (!settingsByRoom.get(code)?.turnSeconds) return;
  for (let i = 0; i < 2; i++) {
    const room = await readRoom(code);
    const game = room.game;
    if (!game || game.gameOver) return;
    const start = game.turnAt ?? room.players.p2?.joinedAt ?? room.players.p2?.presence?.disconnectedAt;
    const pause = pendingPause(game, room.players, start);
    if (!pause) return;
    // The moving balls will settle into a new turn after this pause.
    if (game.shot) return;
    try {
      await changeGame(code, playerId, (current, seq) => ({
        ...current, seq,
        turnAt: start + Math.max(0, pause.at - Math.max(start, pause.from)),
        resumed: { ...current.resumed, [pause.slot]: pause.at },
      }), false, { round: game.round, seq: game.seq });
    } catch (error) {
      if (error?.code !== "billar/stale-move" && !/permission.?denied/i.test(String(error?.code) + " " + String(error?.message))) throw error;
      // Another client may have applied the pause first.
      if (i === 1) throw error;
    }
  }
}

export function claimTurnTimeout(code, playerId, expected) {
  return changeGame(code, playerId, (game, seq) => {
    const settings = settingsByRoom.get(normalizeCode(code)) ?? {};
    if (!settings.turnSeconds || game.shot || game.gameOver) return;
    const fresh = game.correction?.balls ??
      createRack(decodeRack(game)).balls.map(({ x, y, potted }) => ({ x, y, potted }));
    return {
      ...game, seq, turn: other(game.turn),
      correction: { balls: fresh, by: game.turn, ballInHand: true, ts: seq },
      foul: { by: game.turn, reason: "Tiempo agotado", ts: seq },
    };
  }, false, expected);
}

export function advanceSeries(code, playerId, expected) {
  return changeGame(code, playerId, (game, seq) => {
    const settings = settingsByRoom.get(normalizeCode(code)) ?? {};
    if (!game.gameOver || seriesDone(game, settings)) return;
    return { ...freshGame(game.round + 1, seq, game.scores), series: { ...game.series } };
  }, false, expected);
}

export async function sendHeartbeat(code, playerId, previousMs = null) {
  checkSlot(playerId);
  const room = normalizeCode(code);
  const session = sessions.get(room);
  if (session?.slot !== playerId || auth.currentUser?.uid !== session.uid) {
    throw new Error("Vuelve a entrar en la sala.");
  }
  const heartbeat = child(roomRef(room), "players/" + playerId + "/heartbeat");
  const started = performance.now();
  await set(heartbeat, previousMs == null ? { ts: serverTimestamp() } :
    { ts: serverTimestamp(), ms: previousMs });
  const ms = Math.max(0, Math.min(60000, Math.round(performance.now() - started)));
  if (previousMs == null && sessions.get(room) === session) {
    // Publish the first measurement without waiting another interval.
    await set(child(heartbeat, "ms"), ms);
  }
  return ms;
}

export function claimTimeout(code, playerId) {
  return changeGame(code, playerId, (game, seq) => {
    if (!game.gameOver) return finished(game, seq, playerId, "Desconexión del rival");
  });
}

export function requestRematch(code, playerId) {
  return changeGame(code, playerId, (game, seq) => {
    if (!game.gameOver || game.rematch?.[playerId]) return;
    const settings = settingsByRoom.get(normalizeCode(code)) ?? {};
    if (!seriesDone(game, settings)) return;
    if (game.rematch?.[other(playerId)]) {
      const fresh = freshGame(game.round + 1, seq, game.scores);
      if (settings.bestOf) fresh.series = { p1: 0, p2: 0 };
      return fresh;
    }
    return { ...game, seq, rematch: { [playerId]: true } };
  }, true);
}

export async function submitScore(name, timeMs) {
  const time = Math.round(timeMs);
  if (!Number.isFinite(timeMs) || time < 1000 || time > 86400000) {
    throw new Error("Tiempo no válido.");
  }
  const clean = String(name ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 24).trim();
  await ensureSignedIn();
  await set(push(ref(db, "leaderboard")), {
    name: clean || "Jugador", timeMs: time, createdAt: serverTimestamp(),
  });
}

export async function listenLeaderboard(callback, max = 10, onError) {
  await ensureSignedIn();
  const count = Number.isInteger(max) ? Math.max(1, Math.min(max, 100)) : 10;
  const q = query(ref(db, "leaderboard"), orderByChild("timeMs"), limitToFirst(count));
  return onValue(q, snap => {
    const rows = [];
    snap.forEach(row => { rows.push({ id: row.key, ...row.val() }); });
    callback(rows);
  }, error => onError?.(error));
}
