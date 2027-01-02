// ============================================================
// SOUND EFFECTS — synthesized live with the Web Audio API.
// No audio files to host/license: every sound below is a short
// burst of filtered noise and/or an oscillator, shaped with a
// fast decay envelope. Volume/pitch scale with impact speed so
// soft touches stay quiet and hard hits punch through.
//
// Browsers block audio until a user gesture — getCtx() lazily
// creates/resumes the context, so just calling any play*()
// function from a click/pointer handler is enough.
//
// Throttling: at most MAX_VOICES sounds overlap, and collision
// sounds are limited per animation frame, keeping the loudest.
// ============================================================

let ctx = null;
function getCtx() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

const SFX_KEY = "billar-sfx";
const MAX_VOICES = 8;
const MAX_HITS_PER_FRAME = 3;
let sfxMuted = false;
try { sfxMuted = localStorage.getItem(SFX_KEY) === "off"; } catch {}
let sfxGain = null;
const voices = []; // end times of playing sounds
const pendingHits = [];
let hitFlush = 0;
const sfxCounts = {};

/** Pure limiter, exported for tests. */
export function createVoiceLimiter(maxVoices = MAX_VOICES, maxHits = MAX_HITS_PER_FRAME) {
  let ends = [];
  return {
    claim(now, duration) {
      ends = ends.filter(end => end > now);
      if (ends.length >= maxVoices) return false;
      ends.push(now + duration);
      return true;
    },
    pickHits(hits) {
      return hits.slice().sort((a, b) => b.speed - a.speed).slice(0, maxHits);
    },
    active(now) {
      ends = ends.filter(end => end > now);
      return ends.length;
    },
  };
}

function claimVoice(duration) {
  const now = ctx.currentTime;
  for (let i = voices.length - 1; i >= 0; i--) if (voices[i] <= now) voices.splice(i, 1);
  if (voices.length >= MAX_VOICES) return false;
  voices.push(now + duration);
  return true;
}

function sfxOut() {
  const c = getCtx();
  if (!sfxGain) {
    sfxGain = c.createGain();
    sfxGain.gain.value = sfxMuted ? 0 : 0.9;
    sfxGain.connect(c.destination);
  }
  return sfxGain;
}

function count(name) {
  sfxCounts[name] = (sfxCounts[name] || 0) + 1;
}

function noiseSource(c, duration) {
  const src = c.createBufferSource();
  src.buffer = getNoise(c);
  src.loop = true;
  src.loopEnd = 1;
  return src;
}

function envGain(c, t, peak, duration, attack = 0.002) {
  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
  return gain;
}

/** Filtered noise burst. */
function noiseHit(c, t, { freq, q = 2, type = "bandpass", duration, volume, endFreq }) {
  const src = noiseSource(c, duration);
  const filter = c.createBiquadFilter();
  filter.type = type;
  filter.frequency.setValueAtTime(freq, t);
  if (endFreq) filter.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
  filter.Q.value = q;
  const gain = envGain(c, t, volume, duration);
  src.connect(filter).connect(gain).connect(sfxOut());
  src.start(t);
  src.stop(t + duration + 0.02);
}

/** Oscillator with optional pitch drop. */
function tone(c, t, { freq, endFreq, type = "sine", duration, volume, attack = 0.003, detune = 0 }) {
  const osc = c.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
  if (detune) osc.detune.setValueAtTime(detune, t);
  const gain = envGain(c, t, volume, duration, attack);
  osc.connect(gain).connect(sfxOut());
  osc.start(t);
  osc.stop(t + duration + 0.02);
}

function ready(name, duration) {
  if (sfxMuted) return null;
  const c = getCtx();
  if (!claimVoice(duration)) return null;
  count(name);
  return c;
}

/** Cue tip striking the cue ball. power: 0..1. */
export function playStrike(power = 1) {
  const c = ready("strike", 0.12);
  if (!c) return;
  const t = c.currentTime;
  noiseHit(c, t, { freq: 1500 + power * 900, q: 2.2, duration: 0.035, volume: 0.2 + power * 0.3 });
  tone(c, t, { freq: 130 + power * 30, endFreq: 70, duration: 0.07 + power * 0.04, volume: 0.12 + power * 0.22 });
}

function playHit(kind, speed) {
  const t0 = Math.min(1, speed / 700);
  if (t0 < 0.04) return;
  if (kind === "ball") {
    const c = ready("ball", 0.05);
    if (!c) return;
    const t = c.currentTime;
    noiseHit(c, t, { freq: 2800 + t0 * 1200, q: 4.5, duration: 0.028, volume: 0.1 + t0 * 0.4 });
    if (t0 > 0.5) tone(c, t, { freq: 1900, endFreq: 1500, duration: 0.03, volume: 0.05 * t0 });
  } else {
    const c = ready("cushion", 0.09);
    if (!c) return;
    const t = c.currentTime;
    noiseHit(c, t, { freq: 700, q: 1.2, type: "lowpass", duration: 0.05, volume: 0.08 + t0 * 0.22 });
    tone(c, t, { freq: 95, endFreq: 55, duration: 0.08, volume: 0.06 + t0 * 0.14 });
  }
}

/** Queue a collision; the loudest few of this frame are played together. */
export function queueHit(kind, speed) {
  if (sfxMuted) return;
  pendingHits.push({ kind, speed });
  if (!hitFlush) hitFlush = requestAnimationFrame(flushHits);
}

function flushHits() {
  hitFlush = 0;
  const hits = pendingHits.splice(0);
  hits.sort((a, b) => b.speed - a.speed);
  for (const hit of hits.slice(0, MAX_HITS_PER_FRAME)) playHit(hit.kind, hit.speed);
}

export function playBallHit(speed = 300) { queueHit("ball", speed); }
export function playCushionHit(speed = 200) { queueHit("cushion", speed); }

/** A ball drops into a pocket: low rumble plus a short metallic knock. */
export function playPot() {
  const c = ready("pot", 0.45);
  if (!c) return;
  const t = c.currentTime;
  tone(c, t, { freq: 150, endFreq: 48, duration: 0.32, volume: 0.34 });
  noiseHit(c, t, { freq: 420, q: 1, type: "lowpass", duration: 0.22, volume: 0.2, endFreq: 120 });
  tone(c, t + 0.06, { freq: 520, endFreq: 330, type: "triangle", duration: 0.16, volume: 0.08 });
}

/** Foul: a short dissonant sting. */
export function playFoul() {
  const c = ready("foul", 0.6);
  if (!c) return;
  const t = c.currentTime;
  tone(c, t, { freq: 233, type: "sawtooth", duration: 0.5, volume: 0.12, attack: 0.01 });
  tone(c, t, { freq: 247, type: "sawtooth", duration: 0.5, volume: 0.12, attack: 0.01 });
  tone(c, t, { freq: 70, endFreq: 45, duration: 0.45, volume: 0.2 });
}

/** Turn change, or ball in hand for the next player. */
export function playTurn(ballInHand = false) {
  const c = ready(ballInHand ? "ballInHand" : "turn", 0.35);
  if (!c) return;
  const t = c.currentTime;
  tone(c, t, { freq: ballInHand ? 392 : 330, type: "triangle", duration: 0.14, volume: 0.1 });
  tone(c, t + 0.1, { freq: ballInHand ? 523 : 440, type: "triangle", duration: 0.18, volume: 0.09 });
}

function chord(c, t, notes, type, step, duration, volume) {
  notes.forEach((freq, i) => tone(c, t + i * step, { freq, type, duration, volume, attack: 0.01 }));
}

export function playWin() {
  const c = ready("win", 1.6);
  if (!c) return;
  const t = c.currentTime;
  chord(c, t, [82.41, 123.47, 164.81, 246.94], "sawtooth", 0.11, 0.9, 0.09);
  tone(c, t, { freq: 60, endFreq: 40, duration: 1.2, volume: 0.3 });
}

export function playLose() {
  const c = ready("lose", 1.6);
  if (!c) return;
  const t = c.currentTime;
  chord(c, t, [110, 103.83, 82.41], "triangle", 0.22, 0.8, 0.14);
  tone(c, t, { freq: 55, endFreq: 32, duration: 1.3, volume: 0.26 });
}

export function playAlert() {
  const c = ready("alert", 0.35);
  if (!c) return;
  const t = c.currentTime;
  tone(c, t, { freq: 392, type: "triangle", duration: 0.14, volume: 0.1 });
  tone(c, t + 0.11, { freq: 587.33, type: "triangle", duration: 0.2, volume: 0.1 });
}

export function playTimerWarning() {
  const c = ready("timerWarning", 0.08);
  if (!c) return;
  tone(c, c.currentTime, { freq: 660, type: "sine", duration: 0.07, volume: 0.035 });
}

export function playUi() {
  const c = ready("ui", 0.05);
  if (!c) return;
  noiseHit(c, c.currentTime, { freq: 2400, q: 3, duration: 0.025, volume: 0.08 });
}

// One sustained voice while the mouse button charges the shot.
let charge = null;
export function setCharge(power) {
  if (power == null || sfxMuted) {
    if (charge) {
      const { osc, gain, c } = charge;
      charge = null;
      gain.gain.cancelScheduledValues(c.currentTime);
      gain.gain.setTargetAtTime(0.0001, c.currentTime, 0.03);
      osc.stop(c.currentTime + 0.15);
    }
    return;
  }
  const c = getCtx();
  if (!charge) {
    if (!claimVoice(0.2)) return;
    const osc = c.createOscillator();
    osc.type = "sawtooth";
    const filter = c.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 900;
    const gain = c.createGain();
    gain.gain.setValueAtTime(0.0001, c.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.035, c.currentTime + 0.05);
    osc.connect(filter).connect(gain).connect(sfxOut());
    osc.start();
    charge = { osc, gain, c };
    count("charge");
  }
  charge.osc.frequency.setTargetAtTime(55 + power * 110, c.currentTime, 0.04);
  charge.gain.gain.setTargetAtTime(0.025 + power * 0.03, c.currentTime, 0.05);
}

function syncSfxButton() {
  const btn = document.getElementById("btnSfxToggle");
  if (!btn) return;
  btn.textContent = sfxMuted ? "Sonido: off" : "Sonido: on";
  btn.setAttribute("aria-pressed", String(!sfxMuted));
}

export function initSfxToggle(button) {
  syncSfxButton();
  button?.addEventListener("click", () => {
    sfxMuted = !sfxMuted;
    try { localStorage.setItem(SFX_KEY, sfxMuted ? "off" : "on"); } catch {}
    if (sfxGain) sfxGain.gain.setTargetAtTime(sfxMuted ? 0 : 0.9, ctx.currentTime, 0.02);
    if (sfxMuted) setCharge(null);
    syncSfxButton();
  });
}

export function sfxStats() {
  return { counts: { ...sfxCounts }, active: ctx ? voices.filter(end => end > ctx.currentTime).length : 0, muted: sfxMuted };
}

// ============================================================
// BACKGROUND MUSIC — slow, melodic D-minor underscore.
// No distortion; each player uses a fixed set of reused voices.
// ============================================================
const MUSIC_KEY = "billar-music";
const BPM = 80;
const STEP = 60 / BPM / 2; // eighth note
const LOOKAHEAD = 0.25;
const TICK_MS = 80;

let musicGain = null;
let musicPlaying = false;
let musicTimer = null;
let musicVolumeTarget = 0.62;
let noiseBuffer = null;
let liveMusic = null;
let musicMuted = false;
try { musicMuted = localStorage.getItem(MUSIC_KEY) === "off"; } catch { musicMuted = false; }

const CHORDS = {
  Dm: [38, [50, 53, 57]],
  Bb: [46, [50, 53, 58]],
  Gm: [43, [50, 55, 58]],
  A:  [45, [49, 52, 57]],
  F:  [41, [48, 53, 57]],
  C:  [36, [48, 52, 55]],
  Eb: [39, [51, 55, 58]],
  Am: [45, [48, 52, 57]],
  Em: [40, [50, 52, 55]],
};

const PHRASES = {
  A: {
    chords: "Dm Bb Gm A Dm Bb Gm Dm",
    melody: [
      "D4:2 F4:1 A4:3 G4:2",
      "F4:3 D4:1 F4:2 Bb4:2",
      "Bb4:3 A4:1 G4:2 D4:2",
      "E4:3 F4:1 E4:2 C#4:2",
      "D4:2 F4:1 A4:3 D5:2",
      "C5:3 Bb4:1 A4:2 F4:2",
      "G4:2 Bb4:1 A4:1 G4:2 F4:2",
      "E4:2 F4:1 E4:1 D4:4",
    ],
  },
  A2: {
    chords: "Dm Bb Gm A Dm Bb Eb A",
    melody: [
      "D4:2 F4:1 A4:3 G4:2",
      "F4:2 D4:2 -:1 F4:1 G4:1 Bb4:1",
      "D5:3 Bb4:1 A4:2 G4:2",
      "A4:4 -:1 E4:1 G4:1 E4:1",
      "D4:2 F4:1 A4:2 D5:1 E5:1 D5:1",
      "D5:2 C5:1 Bb4:3 F4:2",
      "G4:2 Bb4:2 Eb5:2 D5:1 Bb4:1",
      "A4:4 C#5:2 A4:2",
    ],
  },
  B: {
    chords: "Bb F Gm A Dm Bb Eb A",
    melody: [
      "D5:3 C5:1 Bb4:2 F4:2",
      "A4:3 G4:1 F4:2 C5:2",
      "Bb4:2 A4:2 G4:3 D4:1",
      "E4:2 A4:2 C#5:3 -:1",
      "D5:2 C5:1 A4:1 F4:2 A4:2",
      "Bb4:3 D5:1 C5:2 Bb4:2",
      "Bb4:2 G4:2 Eb4:3 G4:1",
      "A4:6 -:2",
    ],
  },
  C: {
    chords: "Gm Dm Eb Bb C F Am A",
    melody: [
      "G4:2 Bb4:2 D5:4",
      "C5:1 A4:3 F4:2 D4:2",
      "Eb4:2 G4:1 Bb4:3 G4:2",
      "F4:5 -:1 D4:2",
      "E4:2 G4:2 C5:3 B4:1",
      "A4:4 G4:1 F4:1 C4:2",
      "A4:2 C5:2 B4:1 A4:1 E4:2",
      "E4:2 A4:1 C#5:1 E5:3 -:1",
    ],
  },
  D: {
    chords: "Dm F C Bb Gm Eb A Dm",
    melody: [
      "F5:3 E5:1 D5:2 A4:2",
      "C5:3 A4:1 F4:2 A4:2",
      "G4:2 C5:1 E5:3 D5:1 C5:1",
      "D5:4 Bb4:2 -:2",
      "D5:2 Bb4:1 G4:3 A4:1 Bb4:1",
      "G4:3 Bb4:1 Eb5:2 D5:2",
      "C#5:3 A4:1 E4:2 A4:2",
      "D5:6 -:2",
    ],
  },
  E: {
    chords: "Bb Am Gm Dm Eb Bb A A",
    melody: [
      "F4:4 D4:2 Bb3:2",
      "C4:2 E4:2 A4:4",
      "Bb4:3 A4:1 G4:4",
      "F4:2 E4:2 D4:4",
      "-:2 Eb4:2 G4:2 Bb4:2",
      "A4:2 F4:2 D4:4",
      "E4:3 C#4:1 E4:2 A4:2",
      "G4:2 E4:2 C#4:4",
    ],
  },
};

// Ending variations replace the last two bars of a repeated phrase.
const ENDINGS = {
  Dm: {
    chords: ["Gm", "Dm"],
    melody: ["Bb4:2 A4:1 G4:1 D4:2 F4:2", "E4:1 D4:7"],
  },
  A: {
    chords: ["Bb", "A"],
    melody: ["D4:2 F4:2 Bb4:2 A4:2", "G4:1 E4:3 C#4:2 A3:2"],
  },
  F: {
    chords: ["Gm", "F"],
    melody: ["D4:2 G4:2 Bb4:3 A4:1", "A4:2 G4:1 F4:5"],
  },
};

// name, bars, phrase, layers, arpeggio pattern
const SECTIONS = [
  { name: "intro", bars: 2, phrase: "A", lead: false, arp: "sparse", bass: false },
  { name: "theme", bars: 8, phrase: "A", lead: true, arp: "rise", bass: true },
  { name: "theme variation", bars: 8, phrase: "A2", lead: true, arp: "wave", bass: true, pulse: true },
  { name: "interlude", bars: 4, phrase: "E", lead: false, arp: "sparse", bass: true, offset: 0 },
  { name: "lament", bars: 8, phrase: "B", lead: true, arp: "fall", bass: true, pulse: true },
  { name: "bridge", bars: 8, phrase: "C", lead: true, arp: "sparse", bass: true },
  { name: "refrain", bars: 8, phrase: "D", lead: true, arp: "rise", bass: true, pulse: true },
  { name: "shadows", bars: 8, phrase: "E", lead: true, arp: "wave", bass: true },
  { name: "interlude II", bars: 4, phrase: "B", lead: false, arp: "fall", bass: false },
  { name: "refrain variation", bars: 8, phrase: "D", lead: true, arp: "wave", bass: true, pulse: true, vary: true, ending: "A" },
  { name: "lament II", bars: 8, phrase: "B", lead: true, arp: "rise", bass: true, vary: true, ending: "Dm" },
  { name: "bridge II", bars: 8, phrase: "C", lead: true, arp: "fall", bass: true, pulse: true, vary: true, ending: "F" },
  { name: "return", bars: 8, phrase: "A", lead: true, arp: "sparse", bass: true, vary: true },
  { name: "coda", bars: 4, phrase: "E", lead: true, arp: "sparse", bass: true, offset: 4 },
];

const ARPS = {
  sparse: [0, -1, -1, 2, -1, -1, 1, -1],
  rise:   [0, -1, 1, -1, 2, -1, 3, 1],
  wave:   [1, -1, 2, 3, -1, 2, -1, 0],
  fall:   [3, -1, 2, -1, 1, 2, -1, -1],
};

const SEMITONES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function midiOf(name) {
  const [, letter, accidental, octave] = /^([A-G])([#b]?)(\d)$/.exec(name);
  return 12 * (Number(octave) + 1) + SEMITONES[letter] + (accidental === "#" ? 1 : accidental === "b" ? -1 : 0);
}
const pitch = midi => 440 * 2 ** ((midi - 69) / 12);

function parseBar(text) {
  const notes = new Map();
  let pos = 0;
  for (const token of text.trim().split(/\s+/)) {
    const [name, length] = token.split(":");
    const len = Number(length);
    if (name !== "-") notes.set(pos, { midi: midiOf(name), len });
    pos += len;
  }
  if (pos !== 8) throw new Error("Invalid music bar: " + text);
  return notes;
}
for (const phrase of Object.values(PHRASES)) {
  phrase.chords = phrase.chords.split(" ");
  phrase.melody = phrase.melody.map(parseBar);
}
for (const ending of Object.values(ENDINGS)) ending.melody = ending.melody.map(parseBar);

function sectionBars(section, variation = 0) {
  const phrase = PHRASES[section.phrase];
  return Array.from({ length: section.bars }, (_, i) => {
    const index = (i + (section.offset || 0)) % phrase.chords.length;
    let chord = phrase.chords[index];
    let melody = phrase.melody[index];
    if (section.ending && i >= section.bars - 2) {
      const ending = ENDINGS[section.ending];
      const j = i - (section.bars - 2);
      chord = ending.chords[j];
      melody = ending.melody[j];
    } else if ((section.vary || variation) && section.lead && i % 2 === 1) {
      // Turn a long note in an inner bar into a gentle neighboring-note ornament.
      const changed = new Map(melody);
      for (const [pos, note] of melody) {
        if (note.len >= 3) {
          const tones = CHORDS[chord][1].map(n => n % 12);
          const candidates = [note.midi - 2, note.midi - 1, note.midi + 2, note.midi + 1];
          const target = candidates.find(n => tones.includes((n + 120) % 12));
          if (target != null) {
            changed.set(pos, { midi: note.midi, len: note.len - 1 });
            changed.set(pos + note.len - 1, { midi: target, len: 1 });
            break;
          }
        }
      }
      melody = changed;
    }
    return { chord, melody };
  });
}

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

function createMusicPlayer(c, dest, start) {
  const nodes = [];
  const keep = node => { nodes.push(node); return node; };
  const out = keep(c.createGain());
  out.connect(dest);

  const filter = (frequency, target) => {
    const f = keep(c.createBiquadFilter());
    f.type = "lowpass";
    f.frequency.value = frequency;
    f.Q.value = 0.5;
    f.connect(target);
    return f;
  };
  const pan = value => {
    if (!c.createStereoPanner) return out;
    const p = keep(c.createStereoPanner());
    p.pan.value = value;
    p.connect(out);
    return p;
  };

  const delay = keep(c.createDelay(2));
  delay.delayTime.value = STEP * 3;
  const feedback = keep(c.createGain());
  feedback.gain.value = 0.3;
  const echoFilter = filter(1300, out);
  const echoOut = keep(c.createGain());
  echoOut.gain.value = 0.22;
  echoFilter.disconnect();
  echoFilter.connect(echoOut);
  echoOut.connect(out);
  delay.connect(echoFilter);
  echoFilter.connect(feedback);
  feedback.connect(delay);

  const padBus = filter(850, out);
  const leadBus = filter(1900, pan(0.1));
  const arpBus = filter(1600, pan(-0.22));
  const bassBus = filter(420, out);
  leadBus.connect(delay);
  const arpSend = keep(c.createGain());
  arpSend.gain.value = 0.55;
  arpBus.connect(arpSend);
  arpSend.connect(delay);

  const leadWave = c.createPeriodicWave(
    new Float32Array([0, 0, 0, 0, 0]),
    new Float32Array([0, 1, 0.28, 0.12, 0.04]),
  );

  const sources = [];
  function voice(type, bus) {
    const osc = keep(c.createOscillator());
    if (type === "lead") osc.setPeriodicWave(leadWave);
    else osc.type = type;
    const gain = keep(c.createGain());
    gain.gain.value = 0;
    osc.connect(gain).connect(bus);
    osc.start(start);
    sources.push(osc);
    return { osc, gain };
  }

  const pads = [0, 1].map(() => [0, 1, 2].map(i => {
    const v = voice(i === 1 ? "sine" : "triangle", padBus);
    v.osc.detune.value = (i - 1) * 4;
    return v;
  }));
  const bass = voice("triangle", bassBus);
  const arps = [voice("triangle", arpBus), voice("triangle", arpBus)];
  const leads = [voice("lead", leadBus), voice("lead", leadBus)];
  const pulse = voice("sine", out);
  let arpIndex = 0, leadIndex = 0, barIndex = 0;

  function note(v, midi, t, duration, volume, attack, decay = false) {
    const g = v.gain.gain;
    v.osc.frequency.setValueAtTime(pitch(midi), t);
    g.setValueAtTime(0, t);
    g.linearRampToValueAtTime(volume, t + attack);
    if (decay) {
      g.exponentialRampToValueAtTime(0.0001, t + duration - 0.01);
      g.linearRampToValueAtTime(0, t + duration);
    } else {
      const holdUntil = t + Math.max(attack, duration - Math.min(0.8, duration * 0.35));
      g.setValueAtTime(volume, holdUntil);
      g.linearRampToValueAtTime(0, t + duration);
    }
  }

  let sectionIndex = 0;
  let cycle = 0;
  let order = SECTIONS;
  let section = order[0];
  let bars = sectionBars(section);
  let bar = 0;
  let step = 0;
  let time = start;

  function nextSection() {
    sectionIndex++;
    bar = 0;
    if (sectionIndex >= order.length) {
      cycle++;
      sectionIndex = 0;
      // Later cycles reorder complete phrases and change their accompaniment.
      const pool = SECTIONS.filter(s => s.bars === 8);
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      const patterns = ["rise", "wave", "fall", "sparse"];
      order = [];
      pool.forEach((s, i) => {
        order.push({
          ...s, vary: (i + cycle) % 2 === 0,
          arp: patterns[(i + cycle) % patterns.length],
          pulse: (i + cycle) % 3 === 0,
        });
        if (i % 4 === 3) order.push(SECTIONS[(i / 4 | 0) % 2 ? 8 : 3]);
      });
    }
    section = order[sectionIndex];
    bars = sectionBars(section, cycle);
  }

  function schedule() {
    const current = bars[bar];
    const [root, chord] = CHORDS[current.chord];
    const t = time;
    const mark = step === 0 && bar === 0 ? { name: section.name, t: +t.toFixed(3) } : null;

    if (step === 0) {
      const group = pads[barIndex++ % 2];
      chord.forEach((n, i) => note(group[i], n, t, STEP * 8 + 0.65, 0.065, 0.75));
      if (section.bass) note(bass, root, t, STEP * (bar % 2 ? 5 : 4.5), 0.19, 0.025, true);
      if (section.pulse && bar % 2 === 0) note(pulse, 38, t, 0.28, 0.10, 0.018, true);
    }
    if (step === 5 && section.bass && bar % 2 === 0 && section.pulse) {
      note(bass, root + 7, t, STEP * 2.7, 0.12, 0.03, true);
    }

    const pattern = ARPS[section.arp];
    const a = pattern[step];
    if (a >= 0) {
      const n = a === 3 ? chord[0] + 24 : chord[a] + 12;
      note(arps[arpIndex++ % 2], n, t, step % 2 ? STEP * 1.8 : STEP * 1.9,
        section.lead ? 0.055 : 0.078, 0.012, true);
    }

    const lead = section.lead && current.melody.get(step);
    if (lead) {
      const duration = Math.min(lead.len * STEP + 0.12, 8);
      note(leads[leadIndex++ % 2], lead.midi, t, duration,
        section.name === "refrain" ? 0.145 : 0.13, 0.07);
    }

    time += STEP;
    step++;
    if (step === 8) {
      step = 0;
      bar++;
      if (bar >= bars.length) nextSection();
    }
    return mark;
  }

  return {
    get time() { return time; },
    set time(value) { time = value; },
    schedule,
    out,
    stop(fade = 0.35) {
      const now = c.currentTime;
      out.gain.cancelScheduledValues(now);
      out.gain.setValueAtTime(out.gain.value, now);
      out.gain.linearRampToValueAtTime(0, now + fade);
      for (const source of sources) source.stop(now + fade + 0.05);
      const cleanup = () => {
        for (const n of nodes) n.disconnect();
      };
      sources[0].onended = cleanup;
      setTimeout(cleanup, (fade + 0.1) * 1000);
    },
  };
}

// Contrarreloj: the original E-phrygian industrial riff, played more gently.
const INDUSTRIAL_BPM = 118;
const INDUSTRIAL_STEP = 60 / INDUSTRIAL_BPM / 4; // 16th note

// E phrygian-ish, low tuned. Frequencies for guitar roots.
const N = {
  E1: 41.20, F1: 43.65, G1: 49.00, A1: 55.00, Bb1: 58.27, B1: 61.74, C2: 65.41, D2: 73.42,
  E2: 82.41, F2: 87.31, G2: 98.00, A2: 110.00, Bb2: 116.54, B2: 123.47, C3: 130.81, D3: 146.83, E3: 164.81,
};

// Each section is a number of 16th-note steps and a pattern id.
const INDUSTRIAL_SECTIONS = [
  { name: "intro", steps: 64, kind: "intro" },
  { name: "verse", steps: 128, kind: "verse" },
  { name: "verse2", steps: 128, kind: "verse2" },
  { name: "breakdown", steps: 64, kind: "breakdown" },
  { name: "build", steps: 64, kind: "build" },
  { name: "drive", steps: 128, kind: "drive" },
];

let distortionCurve = null;
function getCurve() {
  if (!distortionCurve) {
    const n = 2048;
    distortionCurve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      distortionCurve[i] = Math.tanh(x * 1.5) / Math.tanh(1.5);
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
  shaper.curve = getCurve();
  shaper.oversample = "none";

  const filter = c.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(accent ? 950 : 620, t);
  filter.frequency.exponentialRampToValueAtTime(accent ? 430 : 250, t + dur);
  filter.Q.value = 0.7;

  const gain = c.createGain();
  env(gain, t, volume, 0.018, dur * 0.35, dur * 0.6);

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
    osc.type = "triangle";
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
  osc.frequency.setValueAtTime(112, t);
  osc.frequency.exponentialRampToValueAtTime(38, t + 0.12);
  const gain = c.createGain();
  env(gain, t, volume, 0.012, 0.02, 0.18);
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

function scheduleIndustrialStep(c, dest, kind, local, sectionLen, t, fillKind) {
  const pos = local % 16;
  const bar = Math.floor(local / 16);
  const nearEnd = local >= sectionLen - 16;
  const fill = nearEnd ? fillKind : 0;

  if (local % 32 === 0) {
    const dur = INDUSTRIAL_STEP * Math.min(32, sectionLen - local);
    const vol = kind === "intro" ? 0.045 : kind === "breakdown" ? 0.05 : 0.036;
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
    const soft = kind === "build" || kind === "drive";
    if (note && !(kind !== "intro" && pos % 2 === 1 && riff[pos - 1] === note)) {
      const accent = pos % 4 === 0;
      const vol = kind === "breakdown" ? 0.13 : soft ? 0.12 : 0.14;
      const following = pos % 2 === 0 && riff[pos + 1] === note;
      const dur = kind === "breakdown" ? INDUSTRIAL_STEP * 2.4 : INDUSTRIAL_STEP * (following ? 1.8 : 1.15);
      chug(c, dest, note, t, dur, vol, accent);
    }
  }

  // drums
  if (kind === "intro") {
    if (pos === 0 || pos === 8) kick(c, dest, t, 0.12);
    if (pos % 4 === 2) hat(c, dest, t, 0.015, false);
  } else if (kind === "breakdown") {
    if (pos === 0) kick(c, dest, t, 0.15);
    if (pos === 8) snare(c, dest, t, 0.09);
    if (pos % 8 === 4) hat(c, dest, t, 0.016, false);
  } else {
    const driving = kind === "drive" || kind === "build";
    if (pos === 0 || pos === 8 || (pos === 10 && !driving)) kick(c, dest, t, 0.14);
    if (pos === 12 || (!driving && pos === 4)) snare(c, dest, t, driving ? 0.09 : 0.11);
    if (pos % 4 === 2) hat(c, dest, t, driving ? 0.02 : 0.018, false);
  }

  if (fill === 1 && nearEnd) {
    if (pos >= 12) tom(c, dest, t, 160 - (pos - 12) * 18, 0.07);
    if (pos === 15) snare(c, dest, t, 0.09);
  } else if (fill === 2 && nearEnd) {
    if (pos >= 8 && pos % 4 === 0) snare(c, dest, t, 0.06 + (pos - 8) * 0.005);
    if (pos === 15) kick(c, dest, t, 0.14);
  } else if (fill === 3 && nearEnd) {
    if (pos === 10 || pos === 13) tom(c, dest, t, 140, 0.08);
    if (pos === 12 || pos === 15) tom(c, dest, t, 100, 0.08);
  }
}


function createIndustrialPlayer(c, dest, start) {
  const out = c.createGain();
  out.gain.value = 1.1;
  out.connect(dest);
  const groups = new Set();
  let group = null;

  const context = { sampleRate: c.sampleRate, createBuffer: (...args) => c.createBuffer(...args) };
  for (const name of ["createOscillator", "createBufferSource", "createWaveShaper", "createBiquadFilter", "createGain"]) {
    context[name] = () => {
      const node = c[name]();
      const g = group;
      g.nodes.push(node);
      if (name === "createOscillator" || name === "createBufferSource") {
        g.sources.add(node);
        const stopSource = node.stop.bind(node);
        node.stop = when => {
          g.ends.set(node, when);
          stopSource(when);
        };
        node.onended = () => {
          g.sources.delete(node);
          if (g.sources.size === 0) {
            for (const n of g.nodes) n.disconnect();
            groups.delete(g);
          }
        };
      }
      return node;
    };
  }

  let time = start;
  let sectionIndex = 0;
  let local = 0;
  let fill = 0;

  return {
    out,
    get time() { return time; },
    set time(value) { time = value; },
    schedule() {
      const section = INDUSTRIAL_SECTIONS[sectionIndex];
      const mark = local === 0 ? { name: section.name, t: +time.toFixed(3) } : null;
      group = { nodes: [], sources: new Set(), ends: new Map() };
      scheduleIndustrialStep(context, out, section.kind, local, section.steps, time, fill);
      if (group.sources.size) groups.add(group);
      time += INDUSTRIAL_STEP;
      local++;
      if (local >= section.steps) {
        local = 0;
        sectionIndex = (sectionIndex + 1) % INDUSTRIAL_SECTIONS.length;
        fill = 1 + Math.floor(Math.random() * 3);
      }
      return mark;
    },
    stop(fade = 0.35) {
      const now = c.currentTime;
      out.gain.cancelScheduledValues(now);
      out.gain.setValueAtTime(out.gain.value, now);
      out.gain.linearRampToValueAtTime(0, now + fade);
      const end = now + fade + 0.03;
      for (const g of groups) {
        for (const source of g.sources) {
          if ((g.ends.get(source) ?? Infinity) > end) {
            try { source.stop(end); } catch {}
          }
        }
      }
      if (groups.size === 0) out.disconnect();
      else setTimeout(() => {
        for (const g of groups) {
          for (const source of g.sources) source.onended = null;
          for (const n of g.nodes) n.disconnect();
        }
        groups.clear();
        out.disconnect();
      }, (fade + 0.08) * 1000);
    },
  };
}
let musicTrack = "melodic";

function selectedMusicPlayer(c, dest, start, track = musicTrack) {
  return track === "industrial" ? createIndustrialPlayer(c, dest, start) : createMusicPlayer(c, dest, start);
}

function schedulerTick() {
  if (!musicPlaying) return;
  const c = getCtx();
  // After a stalled background tab, skip ahead instead of playing a burst.
  if (liveMusic.time < c.currentTime - 0.1) {
    liveMusic.time = c.currentTime + 0.04;
  }
  while (liveMusic.time < c.currentTime + LOOKAHEAD) liveMusic.schedule();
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
  liveMusic = selectedMusicPlayer(c, gain, c.currentTime + 0.06);
  gain.gain.cancelScheduledValues(c.currentTime);
  gain.gain.setValueAtTime(gain.gain.value, c.currentTime);
  gain.gain.linearRampToValueAtTime(musicVolumeTarget, c.currentTime + 1.2);
  schedulerTick();
  syncMusicButton();
}

export function setMusicMode(mode) {
  const track = mode === "solo" ? "industrial" : "melodic";
  if (track === musicTrack) return;
  musicTrack = track;
  if (!musicPlaying) return;
  const c = getCtx();
  const previous = liveMusic;
  liveMusic = selectedMusicPlayer(c, getMusicGain(), c.currentTime + 0.03);
  const now = c.currentTime;
  const fade = liveMusic.out.gain;
  const volume = fade.value;
  fade.setValueAtTime(0, now);
  fade.linearRampToValueAtTime(volume, now + 0.6);
  previous.stop(0.6);
}

export function stopMusic() {
  musicPlaying = false;
  if (musicTimer) clearTimeout(musicTimer);
  musicTimer = null;
  if (liveMusic) {
    liveMusic.stop();
    liveMusic = null;
  }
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
export async function renderMusicSample(seconds = 75, sampleRate = 44100, track = "melodic") {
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

  const player = selectedMusicPlayer(off, gain, 0.02, track);
  const marks = [];
  while (player.time < seconds) {
    const mark = player.schedule();
    if (mark) marks.push(mark);
  }
  const rendered = await off.startRendering();
  return { buffer: rendered, marks, step: track === "industrial" ? INDUSTRIAL_STEP : STEP };
}
