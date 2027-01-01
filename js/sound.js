// ============================================================
// SOUND EFFECTS — synthesized live with the Web Audio API.
// No audio files to host/license: every sound below is a short
// burst of filtered noise and/or a sine "thump", shaped with a
// fast decay envelope. Volume/pitch scale with impact speed so
// soft touches stay quiet and hard hits punch through.
//
// Browsers block audio until a user gesture — getCtx() lazily
// creates/resumes the context, so just calling any play*()
// function from a click/pointer handler is enough.
// ============================================================

let ctx = null;
function getCtx() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

/** Short filtered noise burst — the "click" of hard resin/plastic contact. */
function noiseClick({ freq = 2000, q = 3, duration = 0.04, volume = 0.4 } = {}) {
  const c = getCtx();
  const now = c.currentTime;
  const size = Math.max(1, Math.floor(c.sampleRate * duration));
  const buffer = c.createBuffer(1, size, c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < size; i++) data[i] = Math.random() * 2 - 1;

  const src = c.createBufferSource();
  src.buffer = buffer;

  const filter = c.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = freq;
  filter.Q.value = q;

  const gain = c.createGain();
  gain.gain.setValueAtTime(volume, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

  src.connect(filter).connect(gain).connect(c.destination);
  src.start(now);
  src.stop(now + duration);
}

/** Low sine "thump" for weight/body under a click. */
function thump({ freq = 150, duration = 0.08, volume = 0.3 } = {}) {
  const c = getCtx();
  const now = c.currentTime;
  const osc = c.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, now);
  osc.frequency.exponentialRampToValueAtTime(freq * 0.6, now + duration);

  const gain = c.createGain();
  gain.gain.setValueAtTime(volume, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

  osc.connect(gain).connect(c.destination);
  osc.start(now);
  osc.stop(now + duration);
}

/** Cue tip striking the cue ball. power: 0..1 (drag distance / max). */
export function playStrike(power = 1) {
  noiseClick({ freq: 1800, q: 2.2, duration: 0.035, volume: 0.22 + power * 0.28 });
  thump({ freq: 120, duration: 0.06, volume: 0.12 + power * 0.18 });
}

/** Ball-on-ball contact. impactSpeed roughly 0..900 px/s. */
export function playBallHit(impactSpeed = 300) {
  const t = Math.min(1, impactSpeed / 700);
  if (t < 0.04) return; // inaudible graze, skip
  noiseClick({ freq: 3000 + t * 800, q: 4, duration: 0.03, volume: 0.12 + t * 0.38 });
}

/** Ball bouncing off a cushion. */
export function playCushionHit(impactSpeed = 200) {
  const t = Math.min(1, impactSpeed / 700);
  if (t < 0.04) return;
  noiseClick({ freq: 850, q: 1.4, duration: 0.05, volume: 0.08 + t * 0.22 });
  thump({ freq: 90, duration: 0.07, volume: 0.06 + t * 0.12 });
}

/** A ball drops into a pocket — physical thud plus a small rewarding chime. */
export function playPot() {
  const c = getCtx();
  const now = c.currentTime;
  thump({ freq: 220, duration: 0.18, volume: 0.32 });

  [660, 880].forEach((freq, i) => {
    const osc = c.createOscillator();
    osc.type = "sine";
    const gain = c.createGain();
    const start = now + 0.05 + i * 0.07;
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.18, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.22);
    osc.connect(gain).connect(c.destination);
    osc.start(start);
    osc.stop(start + 0.25);
  });
}

// ============================================================
// BACKGROUND MUSIC — original industrial/metal underscore.
// Scheduled on the AudioContext clock with a lookahead timer so
// section lengths stay sample-accurate (no setTimeout drift).
// Sections: intro, verse, verse variation, breakdown, build, drive.
// End-of-phrase fills are chosen at random so repeats differ.
// ============================================================
const MUSIC_KEY = "billar-music";
const BPM = 138;
const STEP = 60 / BPM / 4; // 16th note
const LOOKAHEAD = 0.16;
const TICK_MS = 40;

let musicGain = null;
let musicPlaying = false;
let musicTimer = null;
let musicVolumeTarget = 0.62;
let noiseBuffer = null;
let distortionCurve = null;
let nextStepTime = 0;
let stepIndex = 0;
let sectionIndex = 0;
let sectionStep = 0;
let fillKind = 0;
let musicMuted = false;
try { musicMuted = localStorage.getItem(MUSIC_KEY) === "off"; } catch { musicMuted = false; }

// E phrygian-ish, low tuned. Frequencies for guitar roots.
const N = {
  E1: 41.20, F1: 43.65, G1: 49.00, A1: 55.00, Bb1: 58.27, B1: 61.74, C2: 65.41, D2: 73.42,
  E2: 82.41, F2: 87.31, G2: 98.00, A2: 110.00, Bb2: 116.54, B2: 123.47, C3: 130.81, D3: 146.83, E3: 164.81,
};

// Each section is a number of 16th-note steps and a pattern id.
const SECTIONS = [
  { name: "intro", steps: 64, kind: "intro" },
  { name: "verse", steps: 128, kind: "verse" },
  { name: "verse2", steps: 128, kind: "verse2" },
  { name: "breakdown", steps: 64, kind: "breakdown" },
  { name: "build", steps: 64, kind: "build" },
  { name: "drive", steps: 128, kind: "drive" },
];

function getMusicGain() {
  const c = getCtx();
  if (!musicGain) {
    musicGain = c.createGain();
    musicGain.gain.value = 0;
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -10;
    comp.knee.value = 8;
    comp.ratio.value = 6;
    comp.attack.value = 0.004;
    comp.release.value = 0.12;
    const dc = c.createBiquadFilter();
    dc.type = "highpass";
    dc.frequency.value = 28;
    dc.Q.value = 0.7;
    musicGain.connect(dc).connect(comp).connect(c.destination);
    musicGain._comp = comp;
  }
  return musicGain;
}

function getNoise(c) {
  if (!noiseBuffer || noiseBuffer.sampleRate !== c.sampleRate) {
    const size = Math.floor(c.sampleRate * 1.0);
    noiseBuffer = c.createBuffer(1, size, c.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < size; i++) data[i] = Math.random() * 2 - 1;
  }
  return noiseBuffer;
}

function getCurve() {
  if (!distortionCurve) {
    const n = 2048;
    distortionCurve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      distortionCurve[i] = Math.tanh(x * 3.4);
    }
  }
  return distortionCurve;
}

function env(gain, t, peak, attack, hold, release) {
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
  gain.gain.setValueAtTime(Math.max(0.0002, peak), t + attack + hold);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + attack + hold + release);
}

function chug(c, dest, freq, t, dur, volume, accent) {
  const osc = c.createOscillator();
  osc.type = "sawtooth";
  osc.frequency.setValueAtTime(freq, t);
  const osc2 = c.createOscillator();
  osc2.type = "square";
  osc2.frequency.setValueAtTime(freq * 0.5, t);
  osc2.detune.setValueAtTime(-7, t);

  const shaper = c.createWaveShaper();
  shaper.curve = getCurve().slice();
  shaper.oversample = "none";

  const filter = c.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(accent ? 1400 : 780, t);
  filter.frequency.exponentialRampToValueAtTime(accent ? 520 : 280, t + dur);
  filter.Q.value = 1.1;

  const gain = c.createGain();
  env(gain, t, volume, 0.006, dur * 0.35, dur * 0.6);

  osc.connect(shaper);
  osc2.connect(shaper);
  shaper.connect(filter).connect(gain).connect(dest);
  osc.start(t);
  osc2.start(t);
  osc.stop(t + dur + 0.05);
  osc2.stop(t + dur + 0.05);
}

function pad(c, dest, freqs, t, dur, volume) {
  freqs.forEach((freq, i) => {
    const osc = c.createOscillator();
    osc.type = i % 2 ? "sawtooth" : "triangle";
    osc.frequency.setValueAtTime(freq, t);
    osc.detune.setValueAtTime(i === 0 ? -6 : 5, t);
    const filter = c.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 420;
    const gain = c.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(volume, t + Math.min(0.8, dur * 0.3));
    gain.gain.setValueAtTime(volume, t + dur * 0.7);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(filter).connect(gain).connect(dest);
    osc.start(t);
    osc.stop(t + dur + 0.05);
  });
}

function kick(c, dest, t, volume) {
  const osc = c.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(148, t);
  osc.frequency.exponentialRampToValueAtTime(38, t + 0.12);
  const gain = c.createGain();
  env(gain, t, volume, 0.004, 0.02, 0.16);
  osc.connect(gain).connect(dest);
  osc.start(t);
  osc.stop(t + 0.22);
}

function snare(c, dest, t, volume) {
  const src = c.createBufferSource();
  src.buffer = getNoise(c);
  const filter = c.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = 1800;
  filter.Q.value = 0.8;
  const gain = c.createGain();
  env(gain, t, volume, 0.002, 0.02, 0.12);
  src.connect(filter).connect(gain).connect(dest);
  src.start(t);
  src.stop(t + 0.18);

  const osc = c.createOscillator();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(190, t);
  osc.frequency.exponentialRampToValueAtTime(120, t + 0.08);
  const g2 = c.createGain();
  env(g2, t, volume * 0.55, 0.002, 0.01, 0.08);
  osc.connect(g2).connect(dest);
  osc.start(t);
  osc.stop(t + 0.12);
}

function hat(c, dest, t, volume, open) {
  const src = c.createBufferSource();
  src.buffer = getNoise(c);
  const filter = c.createBiquadFilter();
  filter.type = "highpass";
  filter.frequency.value = 7000;
  const gain = c.createGain();
  const dur = open ? 0.16 : 0.035;
  env(gain, t, volume, 0.001, 0.005, dur);
  src.connect(filter).connect(gain).connect(dest);
  src.start(t);
  src.stop(t + dur + 0.03);
}

function tom(c, dest, t, freq, volume) {
  const osc = c.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, t);
  osc.frequency.exponentialRampToValueAtTime(freq * 0.6, t + 0.16);
  const gain = c.createGain();
  env(gain, t, volume, 0.003, 0.02, 0.14);
  osc.connect(gain).connect(dest);
  osc.start(t);
  osc.stop(t + 0.2);
}

const VERSE_RIFF = [N.E1, N.E1, N.E1, N.G1, N.E1, N.E1, N.F1, N.E1, N.E1, N.E1, N.Bb1, N.A1, N.E1, N.G1, N.F1, N.E1];
const VERSE2_RIFF = [N.E1, N.E1, N.Bb1, N.E1, N.D2, N.C2, N.Bb1, N.A1, N.E1, N.F1, N.E1, N.G1, N.E1, N.Bb1, N.B1, N.C2];
const DRIVE_RIFF = [N.E1, N.E1, N.E1, N.E1, N.F1, N.E1, N.G1, N.E1, N.Bb1, N.Bb1, N.A1, N.G1, N.F1, N.E1, N.D2, N.Bb1];
const BREAK_RIFF = [N.E1, 0, 0, 0, N.F1, 0, 0, 0, N.E1, 0, 0, N.Bb1, 0, 0, N.A1, 0];

function chordFor(kind, bar) {
  if (kind === "breakdown") return bar % 2 ? [N.F1 * 2, N.C2 * 2, N.G2] : [N.E1 * 2, N.B1 * 2, N.E2 * 2];
  if (kind === "intro") return [N.E1 * 2, N.Bb1 * 2, N.E2 * 2];
  if (kind === "build") return bar % 2 ? [N.F1 * 2, N.C2 * 2, N.F2] : [N.E1 * 2, N.G1 * 2, N.B1 * 2];
  if (kind === "drive") return [N.E2, N.B2, N.E3];
  return bar % 4 === 3 ? [N.F2, N.C3, N.F2 * 1.5] : [N.E2, N.B2, N.E3];
}

function scheduleStep(c, dest, kind, local, sectionLen) {
  const t = nextStepTime;
  const pos = local % 16;
  const bar = Math.floor(local / 16);
  const nearEnd = local >= sectionLen - 16;
  const fill = nearEnd ? fillKind : 0;

  if (local % 32 === 0) {
    const dur = STEP * Math.min(32, sectionLen - local);
    const vol = kind === "intro" ? 0.045 : kind === "breakdown" ? 0.05 : 0.028;
    pad(c, dest, chordFor(kind, bar), t, dur, vol);
  }

  let riff = VERSE_RIFF;
  if (kind === "verse2") riff = VERSE2_RIFF;
  if (kind === "drive") riff = DRIVE_RIFF;
  if (kind === "breakdown") riff = BREAK_RIFF;
  if (kind === "build") riff = VERSE2_RIFF;
  if (kind === "intro") riff = pos % 4 === 0 ? BREAK_RIFF : null;

  if (riff) {
    const note = kind === "intro" ? (pos % 8 === 0 ? N.E1 : 0) : riff[pos];
    if (note) {
      const accent = pos % 4 === 0;
      const vol = kind === "breakdown" ? 0.16 : kind === "drive" ? 0.2 : 0.17;
      const dur = kind === "breakdown" ? STEP * 2.4 : STEP * 0.92;
      chug(c, dest, note, t, dur, vol, accent);
    }
  }

  // drums
  if (kind === "intro") {
    if (pos === 0 || pos === 8) kick(c, dest, t, 0.22);
    if (pos % 4 === 2) hat(c, dest, t, 0.025, false);
  } else if (kind === "breakdown") {
    if (pos === 0) kick(c, dest, t, 0.28);
    if (pos === 8) snare(c, dest, t, 0.16);
    if (pos % 8 === 4) hat(c, dest, t, 0.03, true);
  } else {
    const driving = kind === "drive" || kind === "build";
    if (pos === 0 || pos === 6 || pos === 8 || (driving && pos === 11) || pos === 14) kick(c, dest, t, 0.26);
    if (pos === 4 || pos === 12) snare(c, dest, t, 0.2);
    if (pos % 2 === 0) hat(c, dest, t, driving ? 0.045 : 0.032, pos === 14);
    if (kind === "verse2" && (pos === 3 || pos === 10)) hat(c, dest, t, 0.02, false);
  }

  if (fill === 1 && nearEnd) {
    if (pos >= 12) tom(c, dest, t, 160 - (pos - 12) * 18, 0.16);
    if (pos === 15) snare(c, dest, t, 0.22);
  } else if (fill === 2 && nearEnd) {
    if (pos >= 8 && pos % 2 === 0) snare(c, dest, t, 0.1 + (pos - 8) * 0.012);
    if (pos === 15) kick(c, dest, t, 0.3);
  } else if (fill === 3 && nearEnd) {
    if (pos === 10 || pos === 13) tom(c, dest, t, 140, 0.14);
    if (pos === 12 || pos === 15) tom(c, dest, t, 100, 0.16);
  }
}

function advanceStep() {
  const section = SECTIONS[sectionIndex];
  sectionStep++;
  stepIndex++;
  nextStepTime += STEP;
  if (sectionStep >= section.steps) {
    sectionStep = 0;
    sectionIndex = (sectionIndex + 1) % SECTIONS.length;
    fillKind = 1 + Math.floor(Math.random() * 3);
  }
}

function schedulerTick() {
  if (!musicPlaying) return;
  const c = getCtx();
  const dest = getMusicGain();
  while (nextStepTime < c.currentTime + LOOKAHEAD) {
    const section = SECTIONS[sectionIndex];
    scheduleStep(c, dest, section.kind, sectionStep, section.steps);
    advanceStep();
  }
  musicTimer = setTimeout(schedulerTick, TICK_MS);
}

function syncMusicButton() {
  const btn = document.getElementById("btnMusicToggle");
  if (btn) btn.setAttribute("aria-pressed", String(!musicMuted && musicPlaying));
}

export function startMusic() {
  if (musicMuted) {
    syncMusicButton();
    return;
  }
  const c = getCtx();
  const gain = getMusicGain();
  if (musicPlaying) return;
  musicPlaying = true;
  sectionIndex = 0;
  sectionStep = 0;
  stepIndex = 0;
  fillKind = 0;
  nextStepTime = c.currentTime + 0.06;
  gain.gain.cancelScheduledValues(c.currentTime);
  gain.gain.setValueAtTime(gain.gain.value, c.currentTime);
  gain.gain.linearRampToValueAtTime(musicVolumeTarget, c.currentTime + 1.2);
  schedulerTick();
  syncMusicButton();
}

export function stopMusic() {
  musicPlaying = false;
  if (musicTimer) clearTimeout(musicTimer);
  musicTimer = null;
  if (musicGain) {
    const c = getCtx();
    musicGain.gain.cancelScheduledValues(c.currentTime);
    musicGain.gain.setValueAtTime(musicGain.gain.value, c.currentTime);
    musicGain.gain.linearRampToValueAtTime(0, c.currentTime + 0.35);
  }
}

export function toggleMusic() {
  if (musicPlaying) {
    stopMusic();
    musicMuted = true;
  } else {
    musicMuted = false;
    startMusic();
  }
  try { localStorage.setItem(MUSIC_KEY, musicMuted ? "off" : "on"); } catch {}
  syncMusicButton();
  return musicPlaying;
}

export function isMusicPlaying() {
  return musicPlaying;
}

export function isMusicMuted() {
  return musicMuted;
}

/** Offline render used for verification. Not called by the game. */
export async function renderMusicSample(seconds = 75, sampleRate = 44100) {
  const off = new OfflineAudioContext(2, Math.ceil(seconds * sampleRate), sampleRate);
  const gain = off.createGain();
  gain.gain.value = musicVolumeTarget;
  const comp = off.createDynamicsCompressor();
  comp.threshold.value = -10;
  comp.knee.value = 8;
  comp.ratio.value = 6;
  comp.attack.value = 0.004;
  comp.release.value = 0.12;
  const dc = off.createBiquadFilter();
  dc.type = "highpass";
  dc.frequency.value = 28;
  dc.Q.value = 0.7;
  gain.connect(dc).connect(comp).connect(off.destination);

  // local copies so offline rendering does not share live playback state
  const savedNoise = noiseBuffer;
  noiseBuffer = null;
  let t = 0.02;
  let sec = 0;
  let local = 0;
  let fill = 0;
  const marks = [];
  while (t < seconds) {
    const section = SECTIONS[sec];
    if (local === 0) marks.push({ name: section.name, t: +t.toFixed(3) });
    const savedNext = nextStepTime;
    nextStepTime = t;
    scheduleStep(off, gain, section.kind, local, section.steps);
    nextStepTime = savedNext;
    t += STEP;
    local++;
    if (local >= section.steps) {
      local = 0;
      sec = (sec + 1) % SECTIONS.length;
      fill = 1 + ((sec * 2) % 3);
      fillKind = fill;
    }
  }
  noiseBuffer = savedNoise;
  const rendered = await off.startRendering();
  return { buffer: rendered, marks, step: STEP };
}
