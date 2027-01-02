import { drawTable } from "./table.js";
import { startTableEffects, flarePocket, initEffectsToggle, startSoulPool, sparkImpact, cueFlash, cueTrail, foulFlash, winBurst, breakShake } from "./visuals.js";
import { STEP_SECONDS } from "./physics.js";
import { Game, validPlacement, cpuShot, opponent, targetGroup } from "./game.js";
import { createInput, drawAim, MAX_SHOT_SPEED } from "./input.js";
import { playStrike, playBallHit, playCushionHit, playPot, playFoul, playTurn, playWin, playLose, playUi, playAlert, playTimerWarning, setCharge, initSfxToggle, startMusic, toggleMusic, isMusicMuted, setMusicMode } from "./sound.js";
import { initLeaderboard, completeSolo, formatTime } from "./leaderboard.js";
import { initOnline } from "./online.js";

const el = id => document.getElementById(id);
const show = (id, visible) => el(id).classList.toggle("hidden", !visible);
const canvas = el("table");
const ctx = canvas.getContext("2d");
const modes = { solo: "Contrarreloj", duel: "Dos jugadores", cpu: "Contra la CPU" };
const groupNames = { solid: "Lisas", stripe: "Rayadas", eight: "Bola 8" };
let game, undo, ghost;
let startedAt, pausedAt, finishedAt;
let cpuTimer, faceTimer;
let frame, previous, elapsed;
let shotPower = 0;
let shooter = null;
let lastEight = null;
let currentScreen = "titleScreen";

function screen(id) {
  currentScreen = id;
  for (const name of ["modeSelect", "titleScreen", "mpLobby", "mpWaiting", "gameStage", "rulesScreen"]) {
    show(name, name === id);
  }
  document.body.classList.toggle("playing", id === "gameStage");
  setMusicMode(id === "gameStage" ? game?.mode : null);
}

function isCPU() {
  return game?.mode === "cpu" && game.turn === "p2";
}

function canAct() {
  return game && !game.gameOver && !game.shot && pausedAt == null && !isCPU() &&
    (game.mode !== "online" || online.canAct());
}

function canShoot() {
  return canAct() && !game.ballInHand && !game.cue.potted;
}

function newGame(mode, order) {
  clearTimeout(cpuTimer);
  clearTimeout(faceTimer);
  game = new Game(mode, order);
  startedAt = performance.now();
  lastEight = null;
  shotPower = 0;
  pausedAt = finishedAt = undo = ghost = null;
  input.reset();
  el("statusFace").dataset.state = "idle";
  show("localActions", mode !== "online");
  show("leaveRoomBtn", mode === "online");
  show("reactions", mode === "online");
  show("completionOverlay", false);
  show("onlineEndOverlay", false);
  screen("gameStage");
  refresh();
}

function leaveGame() {
  clearTimeout(cpuTimer);
  clearTimeout(faceTimer);
  show("onlineEndOverlay", false);
  show("completionOverlay", false);
  game = undo = ghost = null;
  input.reset();
  screen("modeSelect");
}

function player(slot) {
  if (game.mode === "online") return online.name(slot);
  if (game.mode === "cpu") return slot === "p2" ? "CPU" : "Tú";
  return slot === "p1" ? "Jugador 1" : "Jugador 2";
}

function updateTimer() {
  if (!game) return;
  const value = formatTime((finishedAt ?? pausedAt ?? performance.now()) - startedAt);
  if (el("matchTimer").textContent !== value) el("matchTimer").textContent = value;
}

function updateStatus() {
  if (!game) return;
  const { turn, mode, gameOver, foul, ballInHand } = game;
  const remote = mode === "online";
  const solo = mode === "solo";
  const me = remote ? online.seat() : "p1";
  const myTurn = mode === "duel" || me === turn;
  const group = mode === "duel" ? targetGroup(game) : game.groups[me];
  el("modeLabel").textContent = modes[mode] ?? `Sala · ${online.code()}`;
  el("statusFace").classList.toggle("player-p2", (mode === "duel" ? turn : me) === "p2");
  el("turnIndicator").textContent = gameOver ? "Partida terminada" : solo ? "Individual" :
    mode === "duel" ? player(turn) : myTurn ? "Tu turno" : `Turno de ${player(turn)}`;
  el("groupLine").textContent = solo ? "" : group ? (mode === "duel" ? "" : "Tú: ") + groupNames[group] : "Mesa abierta";
  el("scoreLine").textContent = remote ? online.score() : "";
  const rivalConnection = remote ? online.rivalConnection() : null;
  if (rivalConnection) {
    const dot = document.createElement("span");
    dot.className = "connection-dot";
    dot.dataset.state = rivalConnection.state;
    dot.tabIndex = 0;
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", rivalConnection.text);
    dot.title = rivalConnection.text;
    el("scoreLine").append(dot);
    if (rivalConnection.state === "offline") el("scoreLine").append(" desconectado");
  }
  const series = remote ? online.series() : null;
  show("seriesLine", Boolean(series));
  if (series) el("seriesLine").textContent = series.text;
  const timer = remote ? online.turnTimer() : null;
  show("turnTimer", Boolean(timer));
  if (timer) {
    const who = timer.turn === me ? "Tú" : player(timer.turn);
    el("turnTimer").textContent = timer.moving ? "Tiempo en pausa · bolas en movimiento" :
      who + " · " + timer.seconds + " s";
    el("turnTimer").classList.toggle("warning", !timer.paused && timer.seconds <= 10);
  }
  if (remote && !gameOver && online.nickname(turn)) {
    el("turnIndicator").textContent = online.nickname(turn) + (myTurn ? " · tu turno" : " · su turno");
  }
  if (remote && group) el("groupLine").textContent = (online.nickname(me) || "Tú") + ": " + groupNames[group];
  const connection = remote && online.status();
  const touch = !el("touchControls").classList.contains("hidden");
  const hint = el("gameHint");
  hint.classList.toggle("notice", Boolean(connection || ballInHand));
  hint.textContent = connection || (gameOver ? "Fin de la partida" :
    ballInHand ? `${foul?.reason || "Blanca embocada"} · ${myTurn ? "Coloca la blanca en la mesa" : `${player(turn)} coloca la blanca`}` :
    game.shot ? "Tiro en curso…" :
    isCPU() ? "La CPU está apuntando…" :
    !myTurn ? "Esperando el tiro de tu rival…" :
    touch ? "Toca para apuntar, ajusta la potencia y pulsa Tirar." :
    "Mueve el ratón para apuntar, mantén pulsado para cargar y suelta para tirar. Clic derecho o Esc cancela.");
  el("undoBtn").disabled = !undo || Boolean(game.shot || game.gameOver);
  el("pauseBtn").disabled = Boolean(game.gameOver);
}

function updateTray() {
  el("ballsLeft").textContent = game.remaining;
  const tray = el("pottedTray");
  tray.replaceChildren();
  for (const ball of game.balls) {
    if (!ball.potted || ball.isCue) continue;
    const chip = document.createElement("span");
    chip.className = "potted-ball";
    chip.style.backgroundColor = ball.color;
    chip.textContent = ball.number;
    tray.append(chip);
  }
}

function refresh() {
  updateTimer();
  updateStatus();
  updateTray();
  invalidate();
}

// Placement consumes its own pointer event, never the start of another shot.
function moveGhost(event) {
  if (!game?.ballInHand || !canAct()) return;
  const rect = canvas.getBoundingClientRect();
  const x = (event.clientX - rect.left) * canvas.width / rect.width;
  const y = (event.clientY - rect.top) * canvas.height / rect.height;
  ghost = { x, y, valid: validPlacement(x, y, game) };
  invalidate();
}
canvas.addEventListener("pointermove", moveGhost);
canvas.addEventListener("pointerdown", event => {
  if (!game?.ballInHand || !canAct() || !event.isPrimary || event.button !== 0) return;
  event.stopImmediatePropagation();
  moveGhost(event);
  if (!game.place(ghost.x, ghost.y)) return;
  ghost = null;
  input.reset();
  if (game.mode === "online") online.place(game.positions());
  refresh();
});

function strike(vx, vy) {
  input.reset();
  game.strike(vx, vy);
  const power = Math.min(1, Math.hypot(vx, vy) / MAX_SHOT_SPEED);
  shotPower = power;
  shooter = game.turn;
  setCharge(null);
  playStrike(power);
  cueFlash(game.cue.x, game.cue.y, power);
  if (power >= 0.9) breakShake();
  elapsed = 0;
  previous = performance.now();
  updateStatus();
  invalidate();
}

const input = createInput(canvas, () => game?.cue, canShoot, (vx, vy) => {
  if (!canShoot()) return;
  if (game.mode === "online") {
    // Both clients start from the same room event, including on reload.
    online.shoot(vx, vy);
    return;
  }
  const { turn, groups } = game;
  undo = { turn, groups, positions: game.positions(), rotations: game.balls.map(b => b.rotation) };
  strike(vx, vy);
}, invalidate);

new MutationObserver(updateStatus).observe(el("touchControls"), { attributes: true, attributeFilter: ["class"] });

function scheduleCPU() {
  clearTimeout(cpuTimer);
  if (!isCPU() || game.gameOver || game.shot || pausedAt != null) return;
  cpuTimer = setTimeout(() => {
    const { vx, vy } = cpuShot(game, MAX_SHOT_SPEED);
    strike(vx, vy);
  }, 850);
}

function complete() {
  if (finishedAt != null) return;
  finishedAt = performance.now();
  const outcome = game.gameOver;
  const victor = game.mode === "duel" || outcome.winner === (game.mode === "online" ? online.seat() : "p1");
  if (victor) playWin(); else playLose();
  if (victor && (game.mode === "solo" || outcome.reason === "Bola 8 legal") && lastEight) winBurst(lastEight.x, lastEight.y);
  input.reset();
  const { mode, gameOver: { winner, reason } } = game;
  const won = mode === "duel" || winner === (mode === "online" ? online.seat() : "p1");
  clearTimeout(faceTimer);
  el("statusFace").dataset.state = won ? "victory" : "defeat";
  if (mode === "solo") {
    completeSolo(finishedAt - startedAt, online.profile()?.name);
  } else {
    el("onlineEndTitle").textContent = mode === "duel" ? `¡Gana ${player(winner)}!` : won ? "¡Has ganado!" : "Has perdido";
    const named = mode === "online" && online.nickname(winner);
    if (named) el("onlineEndTitle").textContent = "¡Gana " + named + "!";
    const players = mode === "online" && (online.nickname("p1") || online.nickname("p2"));
    const me = mode === "online" ? online.seat() : null;
    el("onlineEndPlayers").textContent = players ?
      (online.nickname(me) || "Tú") + " vs " + (online.nickname(opponent(me)) || "Rival") : "";
    show("onlineEndPlayers", Boolean(players));
    el("onlineEndReason").textContent = reason || "Bola 8";
    const series = mode === "online" ? online.series() : null;
    show("onlineEndSeries", Boolean(series));
    show("rematchBtn", !series?.continues);
    if (series) {
      const name = winner === me ? "Tú" : (online.nickname(winner) || online.name(winner) || "Rival");
      const result = series.continues ?
        (winner === me ? "Has ganado esta partida" : name + " gana esta partida") :
        (winner === me ? "¡Has ganado la serie!" : name === "Rival" || name === "Tú" ?
          "Tu rival gana la serie" : name + " gana la serie");
      el("onlineEndSeries").textContent = series.text + " · " + result;
    }
    el("rematchBtn").disabled = false;
    el("rematchStatus").textContent = "";
    show("onlineEndOverlay", true);
  }
}

function settle(shot) {
  ghost = null;
  if (!game.gameOver) {
    if (game.foul) { playFoul(); foulFlash(); if (game.ballInHand) playTurn(true); }
    else if (game.mode !== "solo" && (game.ballInHand || game.turn !== shooter)) playTurn(game.ballInHand);
  }
  clearTimeout(faceTimer);
  el("statusFace").dataset.state = shot.pots.length && !game.foul ? "happy" : "hurt";
  faceTimer = setTimeout(() => { el("statusFace").dataset.state = "idle"; }, 1200);
  if (game.mode === "online") online.settle(game);
  else if (game.gameOver) complete();
  else scheduleCPU();
  refresh();
}

function onPot(ball) {
  if (ball.number === 8) lastEight = { x: ball.x, y: ball.y };
  flarePocket(ball.x, ball.y);
  if (!ball.isCue) playPot();
  updateTray();
}

function onCollision(kind, speed, a, b) {
  if (speed > 25) (kind === "ball" ? playBallHit : playCushionHit)(speed);
  if (!a) return;
  if (kind === "ball" && b) sparkImpact((a.x + b.x) / 2, (a.y + b.y) / 2, speed);
  else if (kind === "cushion") sparkImpact(a.x, a.y, speed);
}

// A frame is scheduled only for movement or a visual change. The HUD clock
// and disconnect countdown run independently without painting the canvas.
function invalidate() {
  if (!frame) frame = requestAnimationFrame(render);
}
function render(now) {
  frame = null;
  if (!game || pausedAt != null) return;
  if (game.shot) {
    elapsed += Math.min(0.25, Math.max(0, now - previous) / 1000);
    previous = now;
    while (game.shot && elapsed >= STEP_SECONDS) {
      elapsed -= STEP_SECONDS;
      const shot = game.tick(onPot, onCollision);
      if (shot) settle(shot);
    }
    if (game.shot) invalidate();
  }
  drawTable(ctx);
  for (const ball of game.balls) ball.draw(ctx);
  input.aimMouse();
  setCharge(input.charging ? input.power : null);
  if (game.shot && !game.cue.potted) cueTrail(game.cue.x, game.cue.y, Math.hypot(game.cue.vx, game.cue.vy), shotPower);
  if (canShoot()) drawAim(ctx, game.cue, input, game.turn === "p2" ? "#4DD0FF" : "#caa06a", game.balls);
  if (ghost && game.ballInHand && canAct()) {
    ctx.beginPath();
    ctx.arc(ghost.x, ghost.y, game.cue.r, 0, Math.PI * 2);
    ctx.fillStyle = ghost.valid ? "#f5f0e6cc" : "#ff4054cc";
    ctx.fill();
  }
  el("powerFill").style.width = `${Math.round(input.power * 100)}%`;
  const face = el("statusFace");
  if (input.dragging) face.dataset.state = "aiming";
  else if (face.dataset.state === "aiming") face.dataset.state = "idle";
}

function pause() {
  if (!game || game.mode === "online" || finishedAt != null || pausedAt != null) return;
  pausedAt = performance.now();
  clearTimeout(cpuTimer);
  input.reset();
}
function resume() {
  if (!game || pausedAt == null) return;
  previous = performance.now();
  startedAt += previous - pausedAt;
  pausedAt = null;
  scheduleCPU();
  invalidate();
}

function confirmAction(reset) {
  pause();
  const dialog = el("confirmDialog");
  el("confirmTitle").textContent = reset ? "¿Reiniciar mesa?" : "¿Salir de la partida?";
  el("confirmMessage").textContent = game.mode === "online" ? "Abandonarás la sala." : "Se perderá la partida actual.";
  el("confirmBtn").textContent = reset ? "Reiniciar mesa" : "Salir al menú";
  dialog.returnValue = "";
  dialog.onclose = () => {
    if (dialog.returnValue !== "yes") return resume();
    if (reset) newGame(game.mode);
    else if (game.mode === "online") online.leave();
    else leaveGame();
  };
  dialog.showModal();
}
el("pauseBtn").onclick = () => {
  pause();
  el("pauseDialog").showModal();
};
el("resumeBtn").onclick = () => el("pauseDialog").close("resume");
el("pauseMenuBtn").onclick = () => el("pauseDialog").close("menu");
el("pauseDialog").onclose = () => {
  if (el("pauseDialog").returnValue === "menu") confirmAction(false);
  else resume();
  el("pauseDialog").returnValue = "";
};
el("resetBtn").onclick = () => confirmAction(true);
el("menuBtn").onclick = () => game.gameOver ? leaveGame() : confirmAction(false);
el("leaveRoomBtn").onclick = () => confirmAction(false);
el("undoBtn").onclick = () => {
  if (!undo || game.shot || game.gameOver || game.mode === "online") return;
  clearTimeout(cpuTimer);
  clearTimeout(faceTimer);
  input.reset();
  game.restore(undo.positions);
  game.balls.forEach((ball, i) => ball.rotation = undo.rotations[i]);
  Object.assign(game, { turn: undo.turn, groups: undo.groups, ballInHand: false, foul: null });
  undo = ghost = null;
  el("statusFace").dataset.state = "idle";
  refresh();
};

el("btnTitleContinue").onclick = () => {
  startMusic();
  screen("modeSelect");
};
el("btnLocal").onclick = () => newGame("solo");
el("btnDuel").onclick = () => newGame("duel");
el("btnCPU").onclick = () => newGame("cpu");
el("btnRules").onclick = () => screen("rulesScreen");
el("btnRulesBack").onclick = () => screen("modeSelect");
el("rematchBtn").onclick = () => game.mode === "online" ? online.rematch() : newGame(game.mode);
el("btnOnlineEndClose").onclick = () => game.mode === "online" ? online.leave() : leaveGame();

const online = initOnline({
  screen, leaveGame, strike, updateStatus, alert: playAlert, timerWarning: playTimerWarning,
  atTitle: () => currentScreen === "titleScreen",
  start: order => newGame("online", order),
  sync(room) {
    input.reset();
    ghost = null;
    if (room.correction) game.restore(room.correction.balls);
    else game.restore(new Game("online", room.rackOrder).positions());
    Object.assign(game, {
      turn: room.turn, groups: room.groups || {}, foul: room.foul,
      ballInHand: Boolean(room.correction?.ballInHand), gameOver: room.gameOver
    });
    if (game.gameOver) complete();
    refresh();
  },
  connectionChanged() {
    input.reset();
    updateStatus();
    invalidate();
  }
});

setInterval(() => {
  updateTimer();
  online.checkTimeout();
}, 500);
el("btnMusicToggle").setAttribute("aria-pressed", String(!isMusicMuted()));
el("btnMusicToggle").onclick = () => el("btnMusicToggle").setAttribute("aria-pressed", String(toggleMusic()));
initEffectsToggle(el("btnEffectsToggle"));
initSfxToggle(el("btnSfxToggle"));
document.addEventListener("click", (event) => {
  if (event.target.closest("button")) playUi();
}, true);
el("btnEffectsToggle").addEventListener("click", invalidate);
startSoulPool(el("soulPool"));
startTableEffects(canvas, () => Boolean(game));
initLeaderboard();
