const el = id => document.getElementById(id);
const BEST_KEY = "billar-solo-best-ms";
let best = Infinity;
let attempt = 0;
let unsubscribe;
let timer;
let completion = 0;

export function formatTime(ms) {
  const total = Math.floor(ms / 1000);
  return [Math.floor(total / 60), total % 60].map(n => String(n).padStart(2, "0")).join(":");
}

function renderBest() {
  el("personalBest").textContent = Number.isFinite(best) ? formatTime(best) : "—";
}

function message(text) {
  const item = document.createElement("li");
  item.className = "leaderboard-empty";
  item.textContent = text;
  el("leaderboardList").replaceChildren(item);
}

function render(rows) {
  if (!rows.length) return message("Todavía no hay tiempos. ¡Sé el primero!");
  const list = el("leaderboardList");
  list.replaceChildren();
  rows.forEach(({ name, timeMs }, i) => {
    const row = document.createElement("li");
    for (const [key, value] of [["rank", i + 1], ["name", name], ["time", formatTime(timeMs)]]) {
      const span = document.createElement("span");
      span.className = `lb-${key}`;
      span.textContent = value;
      row.append(span);
    }
    list.append(row);
  });
}

async function load() {
  const id = ++attempt;
  clearTimeout(timer);
  unsubscribe?.();
  unsubscribe = null;
  const retry = el("btnLeaderboardRetry");
  retry.classList.add("hidden");
  message("Cargando…");
  function failed() {
    if (id !== attempt) return;
    clearTimeout(timer);
    message("No se pudo cargar el ranking.");
    retry.classList.remove("hidden");
  }
  timer = setTimeout(failed, 10000);
  try {
    const net = await import("./network.js");
    const stop = await net.listenLeaderboard(rows => {
      if (id !== attempt) return;
      clearTimeout(timer);
      retry.classList.add("hidden");
      render(rows);
    }, 10, failed);
    if (id === attempt) unsubscribe = stop;
    else stop();
  } catch {
    failed();
  }
}

export function initLeaderboard() {
  try {
    const saved = Number(localStorage.getItem(BEST_KEY));
    if (saved > 0) best = saved;
  } catch { /* Private browsing: keep a session best. */ }
  renderBest();
  el("btnLeaderboardRetry").onclick = load;
  el("btnSkipScore").onclick = () => el("completionOverlay").classList.add("hidden");
  load();
}

export function completeSolo(ms, name) {
  const id = ++completion;
  const time = Math.round(ms);
  const record = time < best;
  if (record) {
    best = time;
    try { localStorage.setItem(BEST_KEY, String(best)); } catch { /* Session only. */ }
    renderBest();
  }
  const submit = el("btnSubmitScore");
  const status = el("completionStatus");
  el("completionTime").textContent = formatTime(time);
  el("completionName").value = name || "";
  status.textContent = record ? "¡Nuevo récord personal!" : "";
  el("btnSkipScore").textContent = "Seguir sin guardar";
  el("completionOverlay").classList.remove("hidden");
  submit.disabled = false;
  submit.onclick = async () => {
    const player = el("completionName").value;
    submit.disabled = true;
    status.textContent = "Guardando…";
    try {
      const net = await import("./network.js");
      await net.submitScore(player, time);
      if (id !== completion) return;
      status.textContent = "¡Guardado en el ranking!";
      el("btnSkipScore").textContent = "Cerrar";
      load();
    } catch {
      if (id !== completion) return;
      status.textContent = "No se pudo guardar. Inténtalo de nuevo.";
      submit.disabled = false;
    }
  };
}
