import { opponent } from "./game.js";
import { NAME_KEY, EMOTES, REACTION_MS, filterName, sanitizeName, inviteLink, parseInvite } from "./social.js";

const SEAT_KEY = "billar-seat";
const el = id => document.getElementById(id);
const DISCONNECT_MS = 60000;
const HEARTBEAT_MS = 10000;

function seriesContinues(room) {
  const bestOf = room?.settings?.bestOf;
  if (!bestOf || !room.gameOver || room.gameOver.reason === "Desconexión del rival") return false;
  const target = Math.ceil(bestOf / 2);
  return (room.series?.p1 ?? 0) < target && (room.series?.p2 ?? 0) < target;
}

function saveSeat(seat) {
  try {
    if (seat) sessionStorage.setItem(SEAT_KEY, JSON.stringify(seat));
    else sessionStorage.removeItem(SEAT_KEY);
  } catch { /* Session storage may be disabled. */ }
}


// One active tab per seat. A later tab stays view-only until the active tab closes.
function claimTab(active) {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request) return () => {};
  const name = "billar-seat:" + active.code + ":" + active.playerId;
  let stopped = false;
  let release;
  const hold = () => new Promise(resolve => { release = resolve; });
  const setSpectator = value => {
    if (stopped || active.spectator === value) return;
    active.spectator = value;
    active.onTabChange?.();
  };
  locks.request(name, { ifAvailable: true }, async lock => {
    if (stopped) return;
    if (lock) {
      setSpectator(false);
      await hold();
      return;
    }
    setSpectator(true);
    await locks.request(name, async () => {
      if (stopped) return;
      setSpectator(false);
      await hold();
    });
  }).catch(() => {});
  return () => {
    stopped = true;
    release?.();
  };
}

export function initOnline(ui) {
  let net, session;
  let attempt = 0;
  const lobby = el("lobbyStatus");

  function busy(value) {
    for (const id of ["btnCreateRoom", "btnJoinRoom", "btnGoogleSignIn"]) el(id).disabled = value;
    for (const id of ["turnTimerSelect", "seriesSelect"]) {
      const select = el(id);
      if (select) select.disabled = value;
    }
  }

  function showProfile() {
    const profile = net.getProfile();
    el("googleProfile").classList.toggle("hidden", !profile);
    el("btnGoogleSignIn").classList.toggle("hidden", Boolean(profile));
    if (!profile) return;
    el("googleName").textContent = profile.name;
    el("googleAvatar").hidden = !profile.photo;
    if (profile.photo) el("googleAvatar").src = profile.photo;
  }

  const baseTitle = document.title;
  let alertTitle = false;
  function restoreTitle() {
    if (alertTitle) {
      document.title = baseTitle;
      alertTitle = false;
    }
  }

  function detach() {
    const active = session;
    session = null;
    active?.releaseTab?.();
    active?.stop?.();
    clearTimeout(active?.reactionTimer);
    clearTimeout(active?.heartbeatTimer);
    clearTimeout(active?.seriesTimer);
    restoreTitle();
    document.querySelector?.(".table-wrap")?.querySelectorAll(".floating-emote").forEach(n => n.remove());
    if (el("confirmDialog").open) el("confirmDialog").close("cancel");
    ui.leaveGame();
    return active;
  }

  function leave() {
    const spectator = session?.spectator;
    const active = detach();
    if (spectator) return;
    saveSeat(null);
    if (active) net.leaveRoom(active.code, active.playerId).catch(console.error);
  }

  function fail(active, error) {
    if (active !== session) return;
    console.warn(error);
    detach();
    ui.screen("mpLobby");
    el("joinCodeInput").value = active.code;
    lobby.textContent = "Se perdió la sala. Vuelve a unirte con tu código.";
    lobby.classList.add("error");
    busy(false);
  }

  function rival(active) {
    return active.room?.players?.[opponent(active.playerId)];
  }

  function remaining(active) {
    const since = rival(active)?.disconnectedAt ?? active.offlineSince;
    return Math.max(0, Math.ceil((since + DISCONNECT_MS - Date.now()) / 1000));
  }

  const TAB_NOTICE = "Esta partida ya está abierta en otra pestaña";

  function status() {
    if (!session) return "";
    if (session.spectator) return TAB_NOTICE;
    if (session.room?.gameOver) return "";
    if (!session.connected) return "Reconectando…";
    if (session.offlineSince) return `Rival desconectado · ${remaining(session)} s para volver`;
    return "";
  }

  function now() {
    return net?.serverNow ? net.serverNow() : Date.now();
  }

  function turnInfo(active = session) {
    const room = active?.room;
    const limit = room?.settings?.turnSeconds;
    if (!limit || room.status !== "playing" || room.gameOver) return null;
    let start = room.turnAt ?? room.players.p2?.joinedAt;
    if (start == null) return null;
    let pending = false;
    if (!room.shot) {
      for (const slot of ["p1", "p2"]) {
        const pause = room.players[slot]?.pause;
        if (pause && room.resumed?.[slot] !== pause.at && pause.at > start) {
          start += Math.max(0, pause.at - Math.max(start, pause.from));
          pending = true;
        }
      }
    }
    let time = now();
    let paused = Boolean(room.shot) || !active.connected;
    for (const p of Object.values(room.players)) {
      if (!p.online) {
        paused = true;
        if (p.disconnectedAt != null) time = Math.min(time, p.disconnectedAt);
      }
    }
    const ms = Math.max(0, start + limit * 1000 - time);
    return { ms, seconds: Math.ceil(ms / 1000), paused: paused || pending, moving: Boolean(room.shot), turn: room.turn, limit };
  }

  function scheduleHeartbeat(active, delay) {
    if (session !== active || active.heartbeatTimer || active.heartbeatBusy || active.heartbeatStopped || !net.sendHeartbeat) return;
    active.heartbeatTimer = setTimeout(async () => {
      active.heartbeatTimer = null;
      if (session !== active) return;
      active.heartbeatBusy = true;
      let next = HEARTBEAT_MS;
      try {
        if (!active.spectator && active.connected && active.room?.status === "playing" && !document.hidden) {
          const mine = active.room.players[active.playerId]?.heartbeat;
          const wait = mine ? mine.ts + HEARTBEAT_MS - now() : 0;
          if (wait > 0) {
            next = wait + 200;
          } else {
            active.latency = await net.sendHeartbeat(active.code, active.playerId,
              active.latency ?? mine?.ms ?? null);
            active.heartbeatFailures = 0;
          }
        }
      } catch (error) {
        if (!active.heartbeatFailures) console.warn(error);
        // Keep trying less often; a denial can be a transient rate limit or older rules.
        active.heartbeatFailures = (active.heartbeatFailures || 0) + 1;
        next = Math.min(60000, HEARTBEAT_MS * (2 ** Math.min(active.heartbeatFailures, 3)));
      }
      active.heartbeatBusy = false;
      if (session === active) scheduleHeartbeat(active, next);
    }, delay);
  }

  function scheduleSeries(active) {
    const room = active.room;
    if (active.spectator || !seriesContinues(room) || !active.connected ||
        !room.players.p1?.online || !room.players.p2?.online) return;
    const key = room.round + ":" + room.seq;
    if (active.seriesKey === key) return;
    active.seriesKey = key;
    clearTimeout(active.seriesTimer);
    const expected = { round: room.round, seq: room.seq };
    // The host advances first; the other player provides a fallback.
    active.seriesTimer = setTimeout(async () => {
      active.seriesTimer = null;
      if (session !== active) return;
      try {
        await net.advanceSeries(active.code, active.playerId, expected);
      } catch (error) {
        if (error?.code !== "billar/stale-move") {
          console.warn(error);
          active.seriesTimer = setTimeout(() => {
            active.seriesTimer = null;
            if (session === active) {
              active.seriesKey = null;
              scheduleSeries(active);
            }
          }, 3000);
        }
      }
    }, active.playerId === "p1" ? 1500 : 3000);
  }

  function checkTurn(active) {
    const current = active.room;
    if (current && !active.spectator && active.connected && current.settings?.turnSeconds &&
        !current.gameOver && !current.shot && current.players[active.playerId]?.online &&
        !active.resumeBusy && (!active.resumeRetryAt || Date.now() >= active.resumeRetryAt)) {
      const start = current.turnAt ?? current.players.p2?.joinedAt;
      if (start != null && net.pendingPause?.(current, current.players, start)) {
        active.resumeBusy = true;
        net.resumeTurnTimers(active.code, active.playerId)
          .catch(error => { console.warn(error); active.resumeRetryAt = Date.now() + 3000; })
          .finally(() => { active.resumeBusy = false; });
      }
    }
    const info = turnInfo(active);
    if (!info) {
      active.lastTurnDisplay = null;
      return;
    }
    const room = active.room;
    const key = room.round + ":" + room.seq;
    const display = key + ":" + info.seconds + ":" + info.paused;
    if (active.lastTurnDisplay !== display) {
      active.lastTurnDisplay = display;
      ui.updateStatus();
      if (!info.paused && !active.spectator && info.seconds <= 10 && info.seconds > 0) {
        const warning = key + ":" + info.seconds;
        if (active.lastWarning !== warning) {
          active.lastWarning = warning;
          ui.timerWarning?.();
        }
      }
    }
    if (info.paused || info.ms > 0 || active.spectator || active.turnClaim) return;
    // Let the opponent claim first to avoid two simultaneous transactions.
    const own = room.turn === active.playerId;
    const start = room.turnAt ?? room.players.p2?.joinedAt;
    const overdue = now() - (start + room.settings.turnSeconds * 1000);
    if (own && overdue < 1000) return;
    if (active.turnClaimKey === key) return;
    active.turnClaim = true;
    active.turnClaimKey = key;
    net.claimTurnTimeout(active.code, active.playerId, { round: room.round, seq: room.seq })
      .catch(error => {
        // A shot or the other client may already have resolved this turn.
        if (error?.code !== "billar/stale-move" && session === active) {
          console.warn(error);
          setTimeout(() => {
            if (session === active && active.turnClaimKey === key) active.turnClaimKey = null;
          }, 3000);
        }
      })
      .finally(() => { active.turnClaim = false; });
  }

  function rematchStatus(active) {
    if (!active.room?.gameOver) return;
    if (seriesContinues(active.room)) {
      el("rematchBtn").classList.add("hidden");
      el("rematchStatus").textContent = status() || "Preparando la siguiente partida…";
      return;
    }
    el("rematchBtn").classList.remove("hidden");
    const votes = active.room.rematch || {};
    const voted = votes[active.playerId];
    el("rematchBtn").disabled = Boolean(voted || status() || active.spectator);
    el("rematchStatus").textContent = status() || (voted ? "Esperando a tu rival…" :
      votes[opponent(active.playerId)] ? "Tu rival quiere la revancha." : "");
  }

  function handleRoom(active, room) {
    if (active !== session) return;
    if (!room) {
      saveSeat(null);
      fail(active, new Error("Sala cerrada"));
      lobby.textContent = "La sala se ha cerrado.";
      return;
    }
    const last = active.room;
    active.room = room;
    if (last) {
      const previousRival = last.players?.[opponent(active.playerId)];
      const currentRival = rival(active);
      const rivalArrived = currentRival?.online && !previousRival?.online;
      // The initial join is announced by "Rival conectado"; later rounds announce the turn.
      const started = last.status === "playing" && last.round !== room.round;
      const myTurnNow = room.status === "playing" && !room.gameOver && room.turn === active.playerId &&
        (started || (last.status === "playing" && last.turn !== room.turn));
      if (document.hidden && !active.spectator && (rivalArrived || myTurnNow)) {
        document.title = (rivalArrived ? "Rival conectado" : "¡Te toca!") + " · " + baseTitle;
        alertTitle = true;
        ui.alert?.();
      }
      for (const slot of ["p1", "p2"]) {
        // Local writes first arrive with an estimated timestamp and may be rejected.
        // Show our own reactions only after sendReaction confirms the commit.
        if (slot === active.playerId && !active.spectator) continue;
        const reaction = room.players?.[slot]?.reaction;
        const previous = last.players?.[slot]?.reaction;
        if (reaction && reaction.ts !== previous?.ts) floatEmote(slot, reaction.emote);
      }
    }
    if (room.status === "waiting") {
      el("roomCodeBig").textContent = active.code;
      ui.screen("mpWaiting");
      return;
    }
    const newRound = last?.status !== "playing" || last.round !== room.round;
    const offline = rival(active)?.online === false;
    active.offlineSince = offline ? active.offlineSince || Date.now() : null;
    if (newRound) ui.start(room.rackOrder);

    // A shot lives alongside its *starting* snapshot until the shooter
    // commits a correction. Presence or server timestamp echoes must never
    // restart a running simulation.
    const startShot = room.shot && (newRound || last.shot?.ts !== room.shot.ts);
    const changed = newRound || last.correction?.ts !== room.correction?.ts ||
      last.gameOver?.ts !== room.gameOver?.ts;
    if (changed || startShot) {
      ui.sync(room);
      if (startShot && !room.gameOver) ui.strike(room.shot.vx, room.shot.vy);
    } else if (last?.players?.[opponent(active.playerId)]?.online !== rival(active)?.online) {
      ui.connectionChanged();
    }
    rematchStatus(active);
    if (room.players.p1?.online && room.players.p2?.online) scheduleHeartbeat(active, 500);
    scheduleSeries(active);
    checkTurn(active);
    ui.updateStatus();
  }

  function floatEmote(slot, emote) {
    const item = EMOTES.find(e => e.id === emote);
    const wrap = document.querySelector?.(".table-wrap");
    if (!item || !wrap) return;
    const node = document.createElement("div");
    node.className = "floating-emote";
    node.dataset.slot = slot;
    node.textContent = item.emoji;
    const label = session?.room?.players?.[slot]?.nickname;
    if (label) {
      const caption = document.createElement("span");
      caption.textContent = label;
      node.append(caption);
    }
    wrap.querySelectorAll('.floating-emote[data-slot="' + slot + '"]').forEach(n => n.remove());
    wrap.append(node);
    setTimeout(() => node.remove(), 2000);
  }

  function attach({ code, playerId }) {
    saveSeat({ code, playerId });
    el("roomCodeBig").textContent = code;
    el("inviteStatus").textContent = "";
    el("reactionStatus").textContent = "";
    setReactionButtons(false);
    el("waitingStatus").textContent = "Conectando a la sala…";
    ui.screen("mpWaiting");
    const active = { code, playerId, connected: true, pending: 0, spectator: false };
    session = active;
    active.releaseTab = claimTab(active);
    active.onTabChange = () => {
      if (session !== active) return;
      if (active.spectator && active.room?.status === "waiting") el("waitingStatus").textContent = TAB_NOTICE;
      ui.updateStatus();
      rematchStatus(active);
    };
    active.stop = net.listenRoom(code, {
      onRoom: room => handleRoom(active, room),
      onError: error => fail(active, error),
      onConnected(connected) {
        if (session !== active) return;
        active.connected = connected;
        el("waitingStatus").textContent = connected ? "Esperando a que se una el otro jugador…" : "Reconectando…";
        ui.connectionChanged();
        rematchStatus(active);
      }
    });
  }

  const nameInput = el("playerNameInput");
  try { nameInput.value = sanitizeName(globalThis.localStorage?.getItem(NAME_KEY)); } catch {}
  function rememberName(final = false) {
    const filtered = filterName(nameInput.value);
    const clean = final ? sanitizeName(nameInput.value) : filtered;
    if (nameInput.value !== clean) nameInput.value = clean;
    const saved = sanitizeName(clean);
    try {
      if (saved) globalThis.localStorage.setItem(NAME_KEY, saved);
      else globalThis.localStorage.removeItem(NAME_KEY);
    } catch { /* Local storage may be disabled. */ }
    return saved;
  }
  nameInput.oninput = () => rememberName(false);

  let entering = Promise.resolve();

  async function enter(create) {
    const id = ++attempt;
    const code = el("joinCodeInput").value.trim().toUpperCase();
    const nickname = rememberName(true);
    lobby.textContent = create ? "Creando sala…" : "Uniéndose…";
    lobby.classList.remove("error");
    busy(true);
    // Finish undoing a cancelled attempt before starting another one.
    const previous = entering;
    let finish;
    entering = new Promise(resolve => { finish = resolve; });
    try {
      await previous;
      if (id !== attempt) return;
      net = await import("./network.js");
      if (id !== attempt) return;
      let saved;
      try { saved = JSON.parse(sessionStorage.getItem(SEAT_KEY)); } catch {}
      const rejoining = !create && saved?.code === code;
      const options = create ? {
        turnSeconds: Number(el("turnTimerSelect")?.value || 0),
        bestOf: Number(el("seriesSelect")?.value || 1),
      } : null;
      const custom = options && (options.turnSeconds || options.bestOf !== 1);
      const seat = create ? (custom ? await net.createRoom(nickname, options) : await net.createRoom(nickname)) : rejoining ?
        await net.rejoinRoom(code, saved.playerId) : await net.joinRoom(code, nickname);
      if (id !== attempt) {
        if (create) await net.leaveRoom(seat.code, seat.playerId);
        else await net.cancelEntry(seat.code, seat.playerId, !rejoining);
        return;
      }
      attach(seat);
    } catch (error) {
      if (id !== attempt) return;
      lobby.classList.add("error");
      lobby.textContent = error.message || "No se pudo conectar a la sala.";
    } finally {
      previous.then(finish);
      if (id === attempt) busy(false);
    }
  }

  async function restore(fallback = false) {
    let seat;
    try { seat = JSON.parse(sessionStorage.getItem(SEAT_KEY)); } catch {}
    if (!seat?.code || !["p1", "p2"].includes(seat.playerId)) return;
    const id = ++attempt;
    const message = el("rejoinStatus");
    const play = el("btnTitleContinue");
    play.disabled = true;
    // Do not block local play indefinitely if the database is unreachable.
    const unlock = setTimeout(() => { play.disabled = false; }, 8000);
    message.classList.remove("hidden");
    message.textContent = `Reconectando a ${seat.code}…`;
    try {
      net = await import("./network.js");
      if (!ui.atTitle() || id !== attempt) return;
      const joined = await net.rejoinRoom(seat.code, seat.playerId);
      if (ui.atTitle() && id === attempt) attach(joined);
    } catch (error) {
      if (fallback && id === attempt && ui.atTitle() &&
          (error?.code === "billar/seat-gone" || error?.code === "PERMISSION_DENIED" ||
           /permission.?denied/i.test(error?.message || ""))) {
        saveSeat(null);
        message.classList.add("hidden");
        message.textContent = "";
        return true;
      }
      message.textContent = "No se pudo recuperar la sala. Vuelve a intentarlo en Multijugador.";
      el("joinCodeInput").value = seat.code;
    } finally {
      clearTimeout(unlock);
      play.disabled = false;
    }
  }

  el("btnMultiplayer").onclick = async () => {
    const id = ++attempt;
    ui.screen("mpLobby");
    lobby.textContent = "Cargando…";
    lobby.classList.remove("error");
    busy(true);
    try {
      net = await import("./network.js");
      if (id !== attempt) return;
      showProfile();
      lobby.textContent = "";
      busy(false);
    } catch {
      lobby.textContent = "No se pudo conectar. Comprueba tu conexión.";
    }
  };
  el("btnGoogleSignIn").onclick = async () => {
    busy(true);
    try {
      await net.signInWithGoogle();
      showProfile();
      lobby.textContent = "";
    } catch {
      lobby.textContent = "No se pudo iniciar sesión con Google.";
    } finally {
      busy(false);
    }
  };
  el("btnBackToModeSelect").onclick = () => {
    attempt++;
    ui.screen("modeSelect");
  };
  el("btnCancelWaiting").onclick = () => {
    leave();
    ui.screen("mpLobby");
    lobby.textContent = "";
  };
  el("btnCreateRoom").onclick = () => enter(true);
  el("btnJoinRoom").onclick = () => enter(false);

  el("btnCopyInvite").onclick = async () => {
    if (!session) return;
    const link = inviteLink(session.code);
    try {
      if (globalThis.navigator?.clipboard?.writeText) await navigator.clipboard.writeText(link);
      else {
        const area = document.createElement("textarea");
        area.value = link;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.append(area);
        area.select();
        const copied = document.execCommand("copy");
        area.remove();
        if (!copied) throw new Error("copy failed");
      }
      el("inviteStatus").textContent = "Enlace copiado.";
    } catch {
      el("inviteStatus").textContent = "No se pudo copiar. Copia este enlace: " + link;
    }
  };
  const canShare = typeof globalThis.navigator?.share === "function";
  el("btnShareInvite").classList.toggle("hidden", !canShare);
  el("btnShareInvite").onclick = async () => {
    if (!session || !canShare) return;
    try {
      await navigator.share({ title: "Infernal 8 Ball", text: "Únete a mi partida de billar", url: inviteLink(session.code) });
    } catch (error) {
      if (error?.name !== "AbortError") el("inviteStatus").textContent = "No se pudo compartir. Usa «Copiar enlace».";
    }
  };

  function setReactionButtons(disabled) {
    for (const item of EMOTES) el("emote-" + item.id).disabled = disabled;
  }
  for (const item of EMOTES) {
    el("emote-" + item.id).onclick = async () => {
      const active = session;
      if (!active || active.spectator || active.room?.status !== "playing") return;
      const now = Date.now();
      if (active.sendingReaction || (active.lastReaction && now - active.lastReaction < REACTION_MS)) return;
      active.sendingReaction = true;
      el("reactionStatus").textContent = "";
      setReactionButtons(true);
      clearTimeout(active.reactionTimer);
      try {
        await net.sendReaction(active.code, active.playerId, item.id);
        if (session === active) floatEmote(active.playerId, item.id);
      } catch (error) {
        console.warn(error);
        if (session === active) el("reactionStatus").textContent = "No se pudo enviar la reacción.";
      } finally {
        // The server measures the cooldown from the committed write.
        active.sendingReaction = false;
        active.lastReaction = Date.now();
        if (session === active) {
          active.reactionTimer = setTimeout(() => {
            if (session === active) setReactionButtons(false);
          }, REACTION_MS);
        }
      }
    };
  }

  if (typeof window !== "undefined") {
    window.addEventListener("focus", restoreTitle);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) restoreTitle();
    });
  }
  el("joinCodeInput").onkeydown = event => {
    if (event.key === "Enter") el("btnJoinRoom").click();
  };

  async function write(action, allowStale = false) {
    const active = session;
    active.pending++;
    try {
      await action(active.code, active.playerId);
    } catch (error) {
      // The room already advanced (for example, another tab of this seat wrote
      // first). Keep listening; the room listener provides the committed state.
      if (!(allowStale && error?.code === "billar/stale-move")) fail(active, error);
    } finally {
      active.pending--;
      if (session === active) ui.updateStatus();
    }
  }

  const invite = typeof location !== "undefined" ? parseInvite(location.search) : null;
  async function openInvite() {
    ui.screen("mpLobby");
    try {
      if (!invite.valid) {
        lobby.classList.add("error");
        lobby.textContent = "El enlace de invitación no tiene un código de sala válido.";
      } else {
        el("joinCodeInput").value = invite.code;
        // joinRoom signs in anonymously when there is no existing session.
        await enter(false);
      }
      if (!session && net) showProfile();
    } finally {
      const url = new URL(location.href);
      url.searchParams.delete("sala");
      history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    }
  }
  let savedSeat;
  try { savedSeat = JSON.parse(sessionStorage.getItem(SEAT_KEY)); } catch {}
  if (invite && savedSeat?.code && ["p1", "p2"].includes(savedSeat.playerId) &&
      savedSeat.code !== invite.code) {
    // Recover this tab's existing match instead of replacing it with another invite.
    const url = new URL(location.href);
    url.searchParams.delete("sala");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    const id = attempt + 1;
    restore(true).then(gone => {
      if (gone && id === attempt && ui.atTitle()) openInvite();
    });
  } else if (invite) openInvite();
  else restore();

  function nickname(slot) {
    return session?.room?.players?.[slot]?.nickname || "";
  }
  return {
    leave, status, nickname,
    turnTimer: () => turnInfo(),
    series() {
      const room = session?.room;
      if (!room?.settings?.bestOf) return null;
      const me = session.playerId;
      return {
        text: "Serie " + (room.series?.[me] ?? 0) + "-" + (room.series?.[opponent(me)] ?? 0),
        bestOf: room.settings.bestOf,
        continues: seriesContinues(room),
      };
    },
    rivalConnection() {
      const active = session;
      const p = active && rival(active);
      if (!p) return null;
      if (!active.connected || !p.online) return { state: "offline", text: "Desconectado" };
      const ms = p.heartbeat?.ms;
      if (ms == null) return { state: "unknown", text: "Midiendo latencia…" };
      return {
        state: ms < 150 ? "good" : ms < 400 ? "fair" : "poor",
        text: "Latencia aproximada: " + ms + " ms",
      };
    },
    profile: () => net?.getProfile(),
    name: slot => nickname(slot) || session.room.players[slot]?.name || "Rival",
    code: () => session.code,
    seat: () => session.playerId,
    score() {
      const scores = session.room.scores;
      const me = session.playerId, other = opponent(me);
      return (nickname(me) || "Tú") + " " + (scores?.[me] || 0) + " · " + (nickname(other) || "Rival") + " " + (scores?.[other] || 0);
    },
    canAct() {
      const timer = turnInfo(session);
      return session && !session.spectator && !session.pending && !status() && !session.room.shot &&
        !session.room.gameOver && session.room.turn === session.playerId &&
        (!timer || (timer.ms > 0 && !timer.paused));
    },
    shoot: (vx, vy) => write((code, id) => net.sendShot(code, id, vx, vy), true),
    place: positions => write(async (code, id) => {
      const active = session;
      try {
        await net.sendCorrection(code, id, positions, id, { ballInHand: false });
      } catch (error) {
        // Placement is applied locally first; restore the committed table.
        if (error?.code === "billar/stale-move" && active === session && active.room && !active.room.shot) {
          ui.sync(active.room);
        }
        throw error;
      }
    }, true),
    settle(game) {
      const { room, playerId } = session;
      if (session.spectator || room.shot?.by !== playerId || room.gameOver) return;
      const { turn, ballInHand, groups, foul, gameOver } = game;
      const extra = { ballInHand, groups, foul, gameOver };
      if (gameOver) {
        extra.scoreSlot = gameOver.winner;
        extra.scoreValue = (room.scores?.[gameOver.winner] || 0) + 1;
      }
      write((code, id) => net.sendCorrection(code, id, game.positions(), turn, extra), true);
    },
    rematch() {
      if (session?.spectator || seriesContinues(session?.room)) return;
      el("rematchBtn").disabled = true;
      write((code, id) => net.requestRematch(code, id));
    },
    checkTimeout() {
      const active = session;
      if (active?.room) {
        checkTurn(active);
        scheduleSeries(active);
      }
      if (!active?.offlineSince || !active.connected) return;
      if (active.lastCountdown === remaining(active)) return;
      active.lastCountdown = remaining(active);
      ui.updateStatus();
      if (active.room.gameOver) {
        rematchStatus(active);
        return;
      }
      if (remaining(active) > 0 || active.claiming) return;
      active.claiming = true;
      net.claimTimeout(active.code, active.playerId).catch(() => {
        // Account for clock skew and a simultaneous reconnect.
        setTimeout(() => {
          active.claiming = false;
          active.lastCountdown = null;
        }, 3000);
      });
    }
  };
}
