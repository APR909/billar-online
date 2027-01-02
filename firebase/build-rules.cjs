// Source for database.rules.json. RTDB rules have no user-defined functions;
// expand the shared predicates here rather than hand-maintain long strings.
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const all = (...terms) => `(${terms.join(" && ")})`;
const any = (...terms) => `(${terms.join(" || ")})`;
const required = (...keys) => `newData.hasChildren(${JSON.stringify(keys)})`;
const old = key => `data.child('${key}').val()`;
const next = key => `newData.child('${key}').val()`;
const was = key => `data.child('${key}').exists()`;
const has = key => `newData.child('${key}').exists()`;
const same = (...keys) => all(...keys.map(key => `${old(key)} == ${next(key)}`));
const absent = (...keys) => all(...keys.map(key => `!${has(key)}`));
const slots = ["p1", "p2"];
const eitherSeat = predicate => any(...slots.map((me, i) => predicate(me, slots[1 - i])));
const validSlot = key => any(...slots.map(slot => `${next(key)} == '${slot}'`));
const known = { "$other": { ".validate": false } };
const fields = (...keys) => ({ ...Object.fromEntries(keys.map(k => [k, {}])), ...known });
const cleanName = max => `newData.isString() && newData.val().length <= ${max} && newData.val().matches(/^[^\x00-\x20\x7f]([^\x00-\x1f\x7f]*[^\x00-\x20\x7f])?$/)`;
const pushKey = key => `${key}.matches(/^[-_a-zA-Z0-9]{20}$/)`;

const leaderboard = {
  ".indexOn": ["timeMs"],
  ".read": "auth != null && query.orderByChild == 'timeMs' && query.limitToFirst != null && query.limitToFirst <= 100",
  "$id": {
    ".write": all("auth != null", pushKey("$id"), "!data.exists()", "newData.exists()"),
    ".validate": required("timeMs", "name", "createdAt"),
    name: { ".validate": cleanName(24) },
    timeMs: { ".validate": "newData.isNumber() && newData.val() % 1 == 0 && newData.val() >= 1000 && newData.val() <= 86400000" },
    createdAt: { ".validate": "newData.val() == now" },
    ...known,
  },
};

// Only owners can manage their own presence. A newly reserved seat starts
// offline so killing a tab before registering onDisconnect is safe too.
function player(me, other) {
  const room = "data.parent().parent().parent()";
  const result = {
    ".validate": all(required("uid", "name", "presence"),
      any("data.exists()", all(`${next("uid")} == auth.uid`, absent("presence/connections")))),
    uid: {},
    name: { ".validate": cleanName(64) },
    nickname: {
      ".write": all("auth != null", "data.parent().child('uid').val() == auth.uid", "newData.exists()"),
      ".validate": all(cleanName(16), "!newData.val().contains('<')", "!newData.val().contains('>')"),
    },
    reaction: {
      // Deleting would reset the rate limit, so only whole-room deletion removes it.
      ".write": all("auth != null", "data.parent().child('uid').val() == auth.uid", "newData.exists()"),
      ".validate": all(required("emote", "ts"),
        any("!data.exists()", "now - " + old("ts") + " >= 2000")),
      emote: {
        ".validate": all("newData.isString()",
          any(...["fire", "skull", "laugh", "clap", "devil"].map(e => "newData.val() == '" + e + "'"))),
      },
      ts: { ".validate": "newData.isNumber() && newData.val() == now" },
      ...known,
    },
    heartbeat: {
      // Deleting would reset the rate limit; only whole-room deletion removes it.
      ".write": all("auth != null", "data.parent().child('uid').val() == auth.uid", "newData.exists()"),
      ".validate": all(required("ts"),
        any("!data.exists()", "now - " + old("ts") + " >= 10000",
          // Publish the first measured round trip once.
          all(same("ts"), "!" + was("ms"), has("ms")))),
      ts: {
        ".validate": all("newData.isNumber()",
          any("newData.val() == now", all("data.exists()", "newData.val() == data.val()"))),
      },
      ms: {
        ".validate": all("newData.isNumber()", "newData.val() % 1 == 0", "newData.val() >= 0", "newData.val() <= 60000"),
      },
      ...known,
    },
    presence: {
      ".write": all("auth != null", "data.parent().child('uid').val() == auth.uid", "newData.exists()",
        any(was("connections"), `${old("disconnectedAt")} + 60000 > now`,
          `!${room}.child('players/${other}/presence/connections').exists()`,
          `${room}.child('game/gameOver').exists()`)),
      // onDisconnect validates each queued path independently, including
      // a no-op removal on a connection key not yet announced.
      ".validate": all(required("disconnectedAt"),
        any(`${next("disconnectedAt")} == now`, same("disconnectedAt"))),
      disconnectedAt: {},
      pause: {
        ".validate": all(required("from", "at"), any(
          all("data.exists()", same("from", "at")),
          all("!data.parent().child('connections').exists()",
            next("from") + " == data.parent().child('disconnectedAt').val()",
            next("at") + " == now",
            "data.parent().parent().parent().parent().child('settings/turnSeconds').exists()"))),
        from: { ".validate": "newData.isNumber()" },
        at: { ".validate": "newData.isNumber()" },
        ...known,
      },
      connections: {
        ".validate": "newData.hasChildren()",
        "$connection": { ".validate": all(pushKey("$connection"), "newData.val() == true") },
      },
      ...known,
    },
    ...known,
  };
  if (me === "p2") {
    result.joinedAt = {
      ".write": all("auth != null", "!data.exists()", "newData.exists()",
        "data.parent().child('uid').val() == auth.uid",
        "data.parent().parent().parent().child('settings/turnSeconds').exists()"),
      ".validate": all("newData.isNumber()", "newData.val() == now"),
    };
    result[".write"] = all("auth != null", "!data.exists()", "newData.exists()",
      "data.parent().child('p1/uid').exists()", "data.parent().child('p1/uid').val() != auth.uid",
      `${next("uid")} == auth.uid`);
    // A cancelled join may release its own seat before the first move.
    result[".write"] = any(result[".write"], all("auth != null", "data.exists()", "!newData.exists()",
      "data.child('uid').val() == auth.uid", "data.parent().parent().child('game/seq').val() == 0"));
  }
  return result;
}

const seat = (slot, key) => `data.parent().child('players/${slot}/${key}')`;
const actor = slot => `${seat(slot, "uid")}.val() == auth.uid`;
const online = slot => `${seat(slot, "presence/connections")}.exists()`;
const myTurn = eitherSeat(me => all(actor(me), `${old("turn")} == '${me}'`));
const noEvents = absent("shot", "correction", "foul", "groups", "gameOver", "rematch");
const unaltered = same("turn", "groups/p1", "correction/ts");
const startShot = all(
  `!${was("shot")}`, `${old("correction/ballInHand")} != true`,
  online("p1"), online("p2"), has("shot"), unaltered, absent("foul", "gameOver"),
);
const settle = all(
  was("shot"), any(`!${was("groups")}`, same("groups/p1")),
  any(
    all(has("gameOver"), absent("foul"), `${next("correction/ballInHand")} == false`),
    all(`!${has("gameOver")}`, `${next("correction/ballInHand")} == ${has("foul")}`,
      any(`!${has("foul")}`, `${next("turn")} != ${old("turn")}`)),
  ),
);
const placeCue = all(
  `${old("correction/ballInHand")} == true`, `${next("correction/ballInHand")} == false`,
  same("turn", "groups/p1"), absent("gameOver", "foul"),
);
const correct = all(absent("shot"), `${next("correction/ts")} == ${next("seq")}`,
  `${next("correction/by")} == ${old("turn")}`, any(settle, placeCue));
const point = slot => all(`!${was("gameOver")}`, `${next("gameOver/winner")} == '${slot}'`);
const roomSetting = key => "data.parent().child('settings/" + key + "')";
const createSetting = key => "newData.parent().child('settings/" + key + "').exists()";
const timed = roomSetting("turnSeconds") + ".exists()";
const isSeries = roomSetting("bestOf") + ".exists()";
const turnLimit = "(" + roomSetting("turnSeconds") + ".val() * 1000)";
const expiredSince = start => "(" + start + " + " + turnLimit + " <= now)";
const startCases = [
  [was("turnAt"), old("turnAt")],
  [all("!" + was("turnAt"), "data.parent().child('players/p2/joinedAt').exists()"),
    "data.parent().child('players/p2/joinedAt').val()"],
  [all("!" + was("turnAt"), "!data.parent().child('players/p2/joinedAt').exists()"),
    "data.parent().child('players/p2/presence/disconnectedAt').val()"],
];
const pauseAt = slot => seat(slot, "presence/pause/at") + ".val()";
const pauseFrom = slot => seat(slot, "presence/pause/from") + ".val()";
const pendingPause = (slot, start) => all(
  timed, seat(slot, "presence/pause") + ".exists()",
  pauseAt(slot) + " != " + old("resumed/" + slot),
  pauseAt(slot) + " > " + start,
);
const baseExpired = all(timed, any(...startCases.map(([cond, start]) => all(cond, expiredSince(start)))));
const pendingPauses = any(...startCases.flatMap(([cond, start]) =>
  slots.map(slot => all(cond, pendingPause(slot, start)))));
const turnExpired = all(baseExpired, "!" + pendingPauses);
const resumeTurn = all(timed, "!" + was("gameOver"), absent("gameOver", "shot", "rematch"), "!" + was("shot"),
  same("round", "turn", "rackOrder", "groups/p1", "groups/p2", "series/p1", "series/p2",
    "correction/ts", "correction/by", "correction/ballInHand", "foul/ts", "foul/by", "foul/reason"),
  any(...slots.flatMap(slot => startCases.map(([cond, start]) => all(
    cond, pendingPause(slot, start),
    next("resumed/" + slot) + " == " + pauseAt(slot),
    same("resumed/" + (slot === "p1" ? "p2" : "p1")),
    any(
      all(pauseFrom(slot) + " >= " + start,
        next("turnAt") + " == (" + start + " + " + pauseAt(slot) + " - " + pauseFrom(slot) + ")"),
      all(pauseFrom(slot) + " < " + start, next("turnAt") + " == " + pauseAt(slot))),
  )))),
);
const turnTimeout = all(
  turnExpired, "!" + was("shot"), online("p1"), online("p2"),
  absent("shot", "gameOver", "rematch"), same("round", "groups/p1"),
  next("turn") + " != " + old("turn"),
  required("correction", "foul"),
  next("correction/ts") + " == " + next("seq"),
  next("correction/by") + " == " + old("turn"),
  next("correction/ballInHand") + " == true",
  next("foul/by") + " == " + old("turn"),
  next("foul/reason") + " == 'Tiempo agotado'",
  next("foul/ts") + " == " + next("seq"),
);

const seriesFinished = (value) => any(
  all(roomSetting("bestOf") + ".val() == 3", any(value("series/p1") + " == 2", value("series/p2") + " == 2")),
  all(roomSetting("bestOf") + ".val() == 5", any(value("series/p1") + " == 3", value("series/p2") + " == 3")),
);
const oldSeriesDone = any(seriesFinished(old), old("gameOver/reason") + " == 'Desconexión del rival'");
const nextSeriesGame = all(isSeries, "!" + oldSeriesDone, noEvents,
  next("round") + " == " + old("round") + " + 1",
  any(all(next("round") + " % 2 == 1", next("turn") + " == 'p1'"),
    all(next("round") + " % 2 == 0", next("turn") + " == 'p2'")));

const existingSeriesRule = any(
  all("!" + isSeries, absent("series")),
  all(isSeries, required("series"), any(
    all("!data.exists()", next("series/p1") + " == 0", next("series/p2") + " == 0"),
    all("data.exists()", any(
      all(was("gameOver"), next("round") + " != " + old("round"), any(
        all(oldSeriesDone, next("series/p1") + " == 0", next("series/p2") + " == 0"),
        all("!" + oldSeriesDone, same("series/p1", "series/p2")))),
      all("!" + was("gameOver"), any(
        ...slots.map(slot => all(point(slot),
          next("series/" + slot) + " == " + old("series/" + slot) + " + 1",
          same("series/" + (slot === "p1" ? "p2" : "p1")))))),
      all(same("series/p1", "series/p2"),
        any(was("gameOver"), absent("gameOver")),
        any("!" + was("gameOver"), next("round") + " == " + old("round"))),
    )),
  )),
);

const existingTimerRule = any(
  all("!" + timed, absent("turnAt")),
  all(timed, any(
    all("!data.exists()", absent("turnAt")),
    all("data.exists()", any(
      all(next("round") + " != " + old("round"), next("turnAt") + " == now"),
      all(next("round") + " == " + old("round"), any(
        all(was("shot"), absent("shot"), next("turnAt") + " == now"),
        all(turnTimeout, next("turnAt") + " == now"),
        resumeTurn,
        all("!" + was("shot"), same("turnAt"),
          // Only cue placement preserves the current turn's clock.
          any(all(has("correction"), next("correction/ballInHand") + " == false",
            old("correction/ballInHand") + " == true", same("turn")),
            all(has("shot"), "!" + was("shot")),
            all(has("gameOver")),
            all(has("rematch")))),
        // A disconnect forfeit can also happen while balls are moving.
        all(has("gameOver"), next("gameOver/reason") + " == 'Desconexión del rival'", same("turnAt")),
      )),
    )),
  )),
);

const timeout = all(
  absent("shot", "foul"), unaltered, `${next("gameOver/reason")} == 'Desconexión del rival'`,
  eitherSeat((me, opponent) => all(actor(me), `${next("gameOver/winner")} == '${me}'`,
    `!${online(opponent)}`, `${seat(opponent, "presence/disconnectedAt")}.val() + 60000 <= now`)),
);
const withinTime = any("!" + timed, "!" + baseExpired);
const play = all(`!${was("gameOver")}`, absent("rematch"), same("round"),
  any(all(myTurn, any(
    all(withinTime, any(startShot, all(correct, placeCue))),
    all(correct, settle))), timeout, turnTimeout, resumeTurn));
const firstVote = all(
  `!${was("rematch")}`, unaltered, same("round", "gameOver/ts", "gameOver/winner", "gameOver/reason"),
  absent("shot", "foul"),
  eitherSeat((me, opponent) => all(actor(me), `${next(`rematch/${me}`)} == true`, absent(`rematch/${opponent}`))),
);
// The second vote and new rack are one atomic transition.
const rematch = all(
  noEvents, `${next("round")} == ${old("round")} + 1`,
  any(all(`${next("round")} % 2 == 1`, `${next("turn")} == 'p1'`),
    all(`${next("round")} % 2 == 0`, `${next("turn")} == 'p2'`)),
  eitherSeat((me, opponent) => all(actor(me), was(`rematch/${opponent}`))),
);
const scores = slots.map(slot => any(
  all(point(slot), `${next(`scores/${slot}`)} == ${old(`scores/${slot}`)} + 1`),
  all(`!${point(slot)}`, same(`scores/${slot}`)),
));
const create = all("!data.exists()", noEvents, absent("resumed"), `${next("round")} == 1`, `${next("turn")} == 'p1'`,
  `${next("seq")} == 0`, `${next("scores/p1")} == 0`, `${next("scores/p2")} == 0`);
const endTransition = any(
  all(any("!" + isSeries, oldSeriesDone), any(firstVote, rematch)),
  nextSeriesGame);
const seriesRule = any(
  all("!data.exists()", any(
    all(createSetting("bestOf"), required("series"), next("series/p1") + " == 0", next("series/p2") + " == 0"),
    all("!" + createSetting("bestOf"), absent("series")))),
  all("data.exists()", existingSeriesRule));
const timerRule = any(
  all("!data.exists()", absent("turnAt")),
  all("data.exists()", existingTimerRule));

const resumeMarkers = any("!data.exists()", same("resumed/p1", "resumed/p2"), resumeTurn);
const advance = all("data.exists()", resumeMarkers, `${next("seq")} == ${old("seq")} + 1`, ...scores,
  any(play, all(was("gameOver"), endTransition)), seriesRule, timerRule);

const canonicalRack = "CANONICAL_INITIAL_RACK";

const rack = "12345679abcdef";
const balls = {
  ".validate": required(...Array.from({ length: 16 }, (_, i) => String(i))),
  "$index": {
    ".validate": all(
      "$index.matches(/^([0-9]|1[0-5])$/)", required("x", "y", "potted"),
      "newData.child('x').isNumber()", `${next("x")} >= 0`, `${next("x")} <= 1392`,
      "newData.child('y').isNumber()", `${next("y")} >= 0`, `${next("y")} <= 696`,
      "newData.child('potted').isBoolean()",
      // Freeze the previous correction during shots/votes/timeouts. When
      // placing a cue, only the cue (last rack index) can move.
      any(same("x", "y", "potted"),
        // The first turn can expire before any correction exists.
        all("!data.exists()", "!" + "data.parent().parent().exists()",
          "newData.parent().parent().parent().child('foul/reason').val() == 'Tiempo agotado'", canonicalRack),
        "data.parent().parent().parent().child('shot').exists() && !newData.parent().parent().parent().child('shot').exists() && newData.parent().parent().child('ts').val() != data.parent().parent().child('ts').val()",
        all("$index == '15'", "data.parent().parent().child('ballInHand').val() == true",
          "newData.parent().parent().child('ballInHand').val() == false", `${next("potted")} == false`)),
    ),
    ...fields("x", "y", "potted"),
  },
};
const game = {
  ".write": all("auth != null", "data.exists()", "newData.exists()", `${seat("p2", "uid")}.exists()`,
    eitherSeat(me => all(actor(me), online(me)))),
  ".validate": all(required("turn", "scores", "round", "seq", "rackOrder"), validSlot("turn"), any(create, advance)),
  turn: {}, round: {}, seq: {},
  scores: fields("p1", "p2"),
  rackOrder: {
    ".validate": all("newData.isString()", "newData.val().length == 14",
      ...Array.from(rack, n => `newData.val().contains('${n}')`),
      any("!data.exists()", "newData.val() == data.val()", "newData.parent().child('round').val() != data.parent().child('round').val()")),
  },
  shot: {
    ".validate": all(required("by", "vx", "vy", "ts"),
      `${next("by")} == data.parent().child('turn').val()`, `${next("ts")} == newData.parent().child('seq').val()`,
      "newData.child('vx').isNumber()", "newData.child('vy').isNumber()",
      // MAX_SHOT_SPEED in input.js, plus a small rounding allowance.
      `${next("vx")} * ${next("vx")} + ${next("vy")} * ${next("vy")} <= ${1100 ** 2 + 1}`,
      any(`${next("vx")} != 0`, `${next("vy")} != 0`)),
    ...fields("by", "vx", "vy", "ts"),
  },
  groups: {
    ".validate": any(all(`${next("p1")} == 'solid'`, `${next("p2")} == 'stripe'`),
      all(`${next("p1")} == 'stripe'`, `${next("p2")} == 'solid'`)),
    ...fields("p1", "p2"),
  },
  correction: {
    ".validate": all(required("by", "balls", "ballInHand", "ts"), "newData.child('ballInHand').isBoolean()",
      any(`${next("ts")} != ${old("ts")}`, same("by", "ballInHand"))),
    ...fields("by", "ballInHand", "ts"), balls,
  },
  foul: {
    ".validate": all(required("by", "reason", "ts"), `${next("by")} == data.parent().child('turn').val()`,
      `${next("ts")} == newData.parent().child('seq').val()`),
    ...fields("by", "ts"),
    reason: { ".validate": "newData.isString() && newData.val().length <= 160" },
  },
  gameOver: {
    ".validate": all(required("winner", "reason", "ts"), validSlot("winner"),
      any("data.exists()", `${next("ts")} == newData.parent().child('seq').val()`)),
    ...fields("winner", "ts"),
    reason: { ".validate": "newData.isString() && newData.val().length <= 160" },
  },
  rematch: fields("p1", "p2"),
  turnAt: { ".validate": "newData.isNumber()" },
  resumed: {
    ".validate": "newData.parent().parent().child('settings/turnSeconds').exists()",
    p1: { ".validate": "newData.isNumber()" },
    p2: { ".validate": "newData.isNumber()" },
    ...known,
  },
  series: {
    ".validate": required("p1", "p2"),
    p1: { ".validate": all("newData.isNumber()", "newData.val() % 1 == 0", "newData.val() >= 0", "newData.val() <= 3") },
    p2: { ".validate": all("newData.isNumber()", "newData.val() % 1 == 0", "newData.val() >= 0", "newData.val() <= 3") },
    ...known,
  },
  ...known,
};

const member = eitherSeat(me => `${old(`players/${me}/uid`)} == auth.uid`);
const rooms = {
  "$code": {
    ".read": all("auth != null", any("!data.exists()", member)),
    ".write": all("auth != null", "$code.matches(/^[A-HJ-NP-Z2-9]{5}$/)", any(
      all("!data.exists()", `${next("players/p1/uid")} == auth.uid`, absent("players/p2")),
      all(member, "!newData.exists()"))),
    ".validate": all(required("createdAt", "players", "game"), has("players/p1"),
      any("data.exists()", any(
        all(has("settings/bestOf"), required("game/series"),
          next("game/series/p1") + " == 0", next("game/series/p2") + " == 0"),
        all(absent("settings/bestOf"), absent("game/series"))))),
    createdAt: { ".validate": "newData.val() == now" },
    // No child write grant: the host sets these only when creating the room.
    settings: {
      ".validate": any(has("turnSeconds"), has("bestOf")),
      turnSeconds: { ".validate": all("newData.isNumber()", any("newData.val() == 30", "newData.val() == 60")) },
      bestOf: { ".validate": all("newData.isNumber()", any("newData.val() == 3", "newData.val() == 5")) },
      ...known,
    },
    players: { p1: player("p1", "p2"), p2: player("p2", "p1"), ...known },
    game,
    ...known,
  },
};

const rules = { ".read": false, ".write": false, rooms, leaderboard };
import("../js/rack.js").then(({ createRack }) => {
  const exact = all(next("potted") + " == false", any(...createRack().balls.map((ball, i) =>
    all("$index == '" + i + "'", next("x") + " == " + ball.x, next("y") + " == " + ball.y))));
  const validation = balls["$index"];
  validation[".validate"] = validation[".validate"].replace(canonicalRack, exact);
  writeFileSync(join(__dirname, "../database.rules.json"), JSON.stringify({ rules }, null, 2).replaceAll("\x7f", "\\u007f") + "\n");
});
