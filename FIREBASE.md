# Firebase multiplayer

## Browser contract (`js/network.js`)

Import the module before reading `getProfile()`; import waits for persisted Auth
state. `getProfile()` returns `{name, photo}` or `null` for guests. Room and
leaderboard calls share a retryable anonymous sign-in when needed. Use
`signInWithGoogle()` **before** reserving a seat: changing UID is not a rejoin.

- `createRoom()` and `joinRoom(code)` resolve to `{code, playerId, rackOrder,
  name}`. `rejoinRoom(code, playerId, name)` also includes `status`; the stored
  UID, not the supplied name, authorizes the seat. `leaveRoom(code, playerId)`
  deletes the whole room. Never call it for reloads or tab closes.
- `listenRoom(code, {onRoom, onError, onConnected})` returns a synchronous
  unsubscribe. Attach after creation/join/rejoin. `onRoom(null)` means the room
  was removed. `onConnected(boolean)` reports this client's RTDB connection,
  not the opponent's presence. Unsubscribe stops callbacks, not seat presence.
- `onRoom(room)` delivers the complete snapshot. `status` is `waiting` until
  `players.p2` exists, then `playing` even after a disconnect or win. Each of
  `players.p1` and `players.p2` has `{uid, name, online}` and, when offline,
  `disconnectedAt` (server epoch milliseconds). Other fields: `round` (starts
  at 1), `turn`, `rackOrder` (14 numbers), `groups` (`{}` or opposite `solid` /
  `stripe` values), `scores` (`{p1,p2}`), and the optional events below.
- `sendShot(code, playerId, vx, vy)` creates `shot: {by,vx,vy,ts}` only while
  pending. On reload apply the latest `correction` or initial rack **before**
  replaying that shot. Only the shooter sends its result.
- `sendCorrection(code, playerId, balls, nextTurn, extra = {})` clears the shot
  and replaces `correction: {by,balls,ballInHand,ts}`. Use 16 `{x,y,potted}`
  records in rack order (cue last). `extra` supports `groups`, `ballInHand`,
  `foul: {by,reason} | null`, `gameOver: {winner,reason} | null`, `scoreSlot`,
  and `scoreValue`. A foul hands the turn and ball in hand to the opponent.
  To place it, send another correction with just `{ballInHand:false}` and
  unchanged turn; move only the cue. The winner always gets exactly one point.
  Optional score arguments must agree. A null win reason becomes `""`.
- **Event `ts` is a monotonic per-room sequence, not wall time.** Deduplicate
  each event type separately. `foul: {by,reason,ts}` and
  `gameOver: {winner,reason,ts}` can share a correction's sequence.
- `claimTimeout(code, playerId)` awards the connected player a forfeit only
  after the opponent's last connection has been gone for 60 seconds. The UI
  should call it then and handle rejection if early, already ended, or raced
  by a reconnect. Rules use server time. After expiry a returning player must
  wait for the connected opponent's claim before rejoining.
- `requestRematch(code, playerId)` records `rematch: {p1:true}` or `{p2:true}`.
  The other player's vote atomically starts the next round: no transient
  two-true snapshot. Scores and seats persist, the break alternates, and the
  rack and all transient events reset. Game mutations return `Promise<void>`.
- `submitScore(name, timeMs)` appends a trimmed name and rounded milliseconds.
  `await listenLeaderboard(callback, max = 10, onError)` returns an unsubscribe;
  the callback gets ascending rows with `id`, `name`, `timeMs`, `createdAt`.

## Local verification

Use Node 22 and the **Realtime Database emulator** on `127.0.0.1:19007`.
From the repository root:

```sh
npm --prefix firebase ci
npm --prefix firebase run rules
firebase emulators:exec --only database --project demo-billar-network "npm --prefix firebase test"
```

Alternatively start the standalone Firebase Database emulator JAR (`java -jar
firebase-database-emulator-v4.11.2.jar --host 127.0.0.1 --port 19007`) and
run `npm --prefix firebase test`. The tests load local rules and clear only
the emulator's `demo-billar-network` namespace. Auth and module imports are
mocked; the actual browser module uses separate SDK clients. Expected denied
writes log `permission_denied`. The regular web page still uses its configured
Firebase project; **do not open it to run these local tests**.

## Release requirements

- Enable anonymous Auth and optionally Google Auth with the site's authorized
  domain. Use the default RTDB instance. Ship the client and
  `database.rules.json` together: the old four-seat rooms are incompatible.
  Edit `firebase/build-rules.cjs` and regenerate the JSON, not the reverse.
  Room reads require membership; the second seat is a create-only write.
  Rules require bounded score queries and append-only, server-timestamped
  scores (1–24 character names and integer times of 1,000–86,400,000 ms).
  They validate turn transitions, input limits, snapshot shape and score
  changes, **not** proof of elapsed solo time or simulated shot physics.
- Deploy the `billar` Functions codebase in `firebase.json` for unattended
  cleanup. The v2 scheduled function requires billing, Cloud Scheduler and
  Functions support; its region is `europe-west1`. Every 15 minutes it pages
  through rooms and transactionally rechecks candidates. Waiting, active and
  finished rooms are eligible only when all seats have been offline at least
  15 minutes. Legacy rooms without presence use their creation time. Cleanup
  is separate from the in-game 60-second forfeit and does not require a client
  to be connected. Serving the static site alone does not install rules or
  schedule cleanup.
