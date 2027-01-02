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
      connections: {
        ".validate": "newData.hasChildren()",
        "$connection": { ".validate": all(pushKey("$connection"), "newData.val() == true") },
      },
      ...known,
    },
    ...known,
  };
  if (me === "p2") {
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
const timeout = all(
  absent("shot", "foul"), unaltered, `${next("gameOver/reason")} == 'Desconexión del rival'`,
  eitherSeat((me, opponent) => all(actor(me), `${next("gameOver/winner")} == '${me}'`,
    `!${online(opponent)}`, `${seat(opponent, "presence/disconnectedAt")}.val() + 60000 <= now`)),
);
const play = all(`!${was("gameOver")}`, absent("rematch"), same("round"),
  any(all(myTurn, any(startShot, correct)), timeout));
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
const point = slot => all(`!${was("gameOver")}`, `${next("gameOver/winner")} == '${slot}'`);
const scores = slots.map(slot => any(
  all(point(slot), `${next(`scores/${slot}`)} == ${old(`scores/${slot}`)} + 1`),
  all(`!${point(slot)}`, same(`scores/${slot}`)),
));
const create = all("!data.exists()", noEvents, `${next("round")} == 1`, `${next("turn")} == 'p1'`,
  `${next("seq")} == 0`, `${next("scores/p1")} == 0`, `${next("scores/p2")} == 0`);
const advance = all("data.exists()", `${next("seq")} == ${old("seq")} + 1`, ...scores,
  any(play, all(was("gameOver"), any(firstVote, rematch))));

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
      any(same("x", "y", "potted"), "data.parent().parent().parent().child('shot').exists() && !newData.parent().parent().parent().child('shot').exists() && newData.parent().parent().child('ts').val() != data.parent().parent().child('ts').val()",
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
  ...known,
};

const member = eitherSeat(me => `${old(`players/${me}/uid`)} == auth.uid`);
const rooms = {
  "$code": {
    ".read": all("auth != null", any("!data.exists()", member)),
    ".write": all("auth != null", "$code.matches(/^[A-HJ-NP-Z2-9]{5}$/)", any(
      all("!data.exists()", `${next("players/p1/uid")} == auth.uid`, absent("players/p2")),
      all(member, "!newData.exists()"))),
    ".validate": all(required("createdAt", "players", "game"), has("players/p1")),
    createdAt: { ".validate": "newData.val() == now" },
    players: { p1: player("p1", "p2"), p2: player("p2", "p1"), ...known },
    game,
    ...known,
  },
};

const rules = { ".read": false, ".write": false, rooms, leaderboard };
writeFileSync(join(__dirname, "../database.rules.json"), JSON.stringify({ rules }, null, 2).replaceAll("\x7f", "\\u007f") + "\n");
