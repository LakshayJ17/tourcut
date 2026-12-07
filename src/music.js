// Original background music, synthesized from scratch (no samples, no licenses).
// Each mood is a small "band": drums, bass, keys and pads playing on a beat grid
// that is aligned to the video's cuts, so the drums drop in on the first cut and
// the track lands on a final hit when the end card appears.
// Users can also drop their own tracks into ./music and pick them in the UI.
import fs from "node:fs/promises";
import path from "node:path";

const SR = 44100;

// Drum patterns: 16 steps per bar. X = accent, x = normal, o = ghost.
export const MOODS = {
  warm: {
    label: "Warm & modern", desc: "Electric piano, soft beat", bpm: 94, barsPerChord: 1,
    chords: [[53, 57, 60, 64], [57, 60, 64, 67], [48, 55, 59, 64], [55, 59, 62, 64]],
    keys: "ep", arp: 8, pad: 0.7, bass: "half",
    drums: { kick: "x.....x...x.....", rim: "....x.......x...", shaker: "o.x.o.x.o.x.o.x." },
  },
  uplifting: {
    label: "Bright & upbeat", desc: "Piano, claps, four on the floor", bpm: 118, barsPerChord: 1,
    chords: [[48, 55, 60, 64], [47, 55, 59, 62], [45, 57, 60, 64], [41, 57, 60, 65]],
    keys: "stabs", stabs: "x..x..x...x.x...", pad: 0.6, bass: "eighths",
    drums: { kick: "x...x...x...x...", clap: "....x.......x...", ohat: "..x...x...x...x.", shaker: "oxoxoxoxoxoxoxox" },
    crash: true,
  },
  groove: {
    label: "Funky groove", desc: "Syncopated bass, offbeat keys", bpm: 104, barsPerChord: 1,
    chords: [[52, 55, 59, 62, 66], [45, 55, 61, 66], [50, 54, 57, 61, 64], [47, 54, 57, 62]],
    keys: "stabs", stabs: "..x...x..x...x..", pad: 0.35, bass: "funk",
    drums: { kick: "x..x..x...x..x..", snare: "....X.......X..o", clap: "....x.......x...", hat: "xoxoxoxoxoxoxoxo" },
    crash: true,
  },
  lofi: {
    label: "Lo-fi chill", desc: "Dusty drums, mellow keys", bpm: 80, barsPerChord: 1, swing: 0.55, lofi: true,
    chords: [[50, 53, 57, 60, 64], [43, 53, 57, 59, 64], [48, 52, 55, 59, 62], [45, 55, 58, 61, 64]],
    keys: "ep", tremolo: true, pad: 0.3, bass: "lofi",
    drums: { kick: "x......x..x.....", snare: "....x.......x...", hat: "x.x.x.xox.x.x.xo" },
  },
  tech: {
    label: "Tech pulse", desc: "Driving synths, punchy kick", bpm: 124, barsPerChord: 2, pump: true,
    chords: [[45, 52, 57, 60], [41, 48, 57, 60], [48, 55, 60, 64], [43, 50, 55, 62]],
    keys: "none", arp: 16, pad: 0.8, bass: "pulse",
    drums: { kick: "x...x...x...x...", clap: "....x.......x...", hat: "oxoxoxoxoxoxoxox", ohat: "..x...x...x...x." },
    crash: true,
  },
  cinematic: {
    label: "Cinematic", desc: "Big drums, pulsing strings", bpm: 84, barsPerChord: 2,
    chords: [[45, 52, 57, 60], [41, 48, 57, 60], [48, 55, 60, 64], [43, 50, 55, 59]],
    keys: "pulse", pad: 1, bass: "sub",
    drums: { tom: "x.......x..x....", kick: "x...............", shaker: "....o.......o..." },
    crash: true,
  },
  piano: {
    label: "Soft piano", desc: "Gentle, minimal, no drums", bpm: 72, barsPerChord: 1,
    chords: [[48, 55, 62, 64], [52, 55, 59, 62], [45, 55, 60, 64], [41, 57, 60, 64]],
    keys: "piano", pad: 0.45, bass: "none", drums: {},
  },
};

export async function listUserTracks(dir) {
  try {
    return (await fs.readdir(dir)).filter((f) => /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(f));
  } catch {
    return [];
  }
}

export const beatOf = (moodKey) => 60 / (MOODS[moodKey] || MOODS.warm).bpm;

// marks: { drop: first cut (drums enter), outro: end card start (final hit) }
export async function generateMusic(file, seconds, moodKey = "warm", marks = {}) {
  const M = MOODS[moodKey] || MOODS.warm;
  let seed = 9187;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const n = Math.ceil((seconds + 0.5) * SR);
  const dry = [new Float32Array(n), new Float32Array(n)]; // drums + bass (no reverb)
  const wet = [new Float32Array(n), new Float32Array(n)]; // keys + pads (reverb)
  const beat = 60 / M.bpm, step = beat / 4, bar = beat * 4;
  const drop = marks.drop ?? 0;
  const outro = marks.outro ?? seconds;
  const hasDrums = Object.keys(M.drums).length > 0;

  const add = (bus, buf, t, gain = 1, pan = 0.5) => {
    const s0 = Math.round(t * SR);
    const gl = Math.cos((pan * Math.PI) / 2) * gain, gr = Math.sin((pan * Math.PI) / 2) * gain;
    for (let i = 0; i < buf.length; i++) {
      const s = s0 + i;
      if (s < 0) continue;
      if (s >= n) break;
      bus[0][s] += buf[i] * gl;
      bus[1][s] += buf[i] * gr;
    }
  };
  const chordAt = (t) => {
    const b = Math.floor((t - drop) / bar + 1e-6);
    const idx = Math.floor(b / M.barsPerChord);
    return M.chords[((idx % M.chords.length) + M.chords.length) % M.chords.length];
  };
  const stepTime = (k) => drop + k * step + (M.swing && k % 2 ? step * M.swing * 0.33 : 0);
  const firstStep = Math.floor(-drop / step);
  const lastStep = Math.ceil((seconds - drop) / step);
  const velOf = (c) => (c === "X" ? 1.15 : c === "x" ? 0.85 : c === "o" ? 0.4 : 0);

  // ---------- drums + bass (only between the drop and the end card) ----------
  if (hasDrums || M.bass !== "none") {
    for (let k = Math.max(0, firstStep); k < lastStep; k++) {
      const t = stepTime(k);
      if (t >= outro - 0.01) break;
      const st = ((k % 16) + 16) % 16;
      const barNo = Math.floor(k / 16);
      const full = barNo >= 2; // first two bars are lighter
      const h = (r) => 1 + (rnd() - 0.5) * r; // humanize velocity
      const d = M.drums;
      // Fill into the end card: 16th snares in the last beat.
      const beforeOutro = outro - t;
      const fill = hasDrums && beforeOutro <= beat + 1e-3 && beforeOutro > 0;
      if (fill) {
        add(dry, snare(), t, 0.25 + 0.35 * (1 - beforeOutro / beat), 0.5);
        continue;
      }
      if (d.kick && velOf(d.kick[st])) add(dry, kick(), t, 0.9 * velOf(d.kick[st]) * h(0.1));
      if (d.snare && velOf(d.snare[st])) add(dry, snare(), t, 0.5 * velOf(d.snare[st]) * h(0.15), 0.52);
      if (d.clap && velOf(d.clap[st])) add(dry, clap(), t, 0.45 * velOf(d.clap[st]) * h(0.15), 0.48);
      if (d.rim && velOf(d.rim[st])) add(dry, rim(), t, 0.3 * velOf(d.rim[st]) * h(0.2), 0.58);
      if (d.hat && velOf(d.hat[st])) add(dry, hat(false), t, 0.16 * velOf(d.hat[st]) * h(0.3), 0.62);
      if (d.ohat && full && velOf(d.ohat[st])) add(dry, hat(true), t, 0.12 * velOf(d.ohat[st]) * h(0.2), 0.4);
      if (d.shaker && full && velOf(d.shaker[st])) add(dry, shaker(), t, 0.11 * velOf(d.shaker[st]) * h(0.3), 0.35);
      if (d.tom && velOf(d.tom[st])) add(dry, tom(), t, 0.9 * velOf(d.tom[st]) * h(0.1), 0.5);

      // Bass
      const ch = chordAt(t);
      const root = ch[0] - 12 + (ch[0] - 12 < 36 ? 12 : 0);
      switch (M.bass) {
        case "half": if (st === 0 || st === 8) add(dry, bassNote(root, beat * 1.9), t, 0.5); break;
        case "eighths": if (st % 2 === 0) add(dry, bassNote(root + (st % 4 === 2 ? 12 : 0), step * 1.7), t, 0.42); break;
        case "lofi": if (st === 0 || st === 6 || st === 10) add(dry, bassNote(root, beat * 1.2, true), t, 0.55); break;
        case "pulse": add(dry, bassNote(root, step * 0.8), t, st % 4 === 0 ? 0.3 : 0.38); break;
        case "sub": if (st === 0 && barNo % M.barsPerChord === 0) add(dry, bassNote(root - 12, bar * M.barsPerChord * 0.98, true), t, 0.6); break;
        case "funk": {
          const pat = { 0: 0, 3: 0, 6: 12, 10: 7, 11: 0, 13: 10, 14: 12 };
          if (st in pat) add(dry, bassNote(root + pat[st], step * (st === 0 ? 2.5 : 1.4)), t, 0.5);
          break;
        }
      }
    }
    if (M.crash && drop > 0.1) add(dry, crash(), drop, 0.32, 0.5);
  }

  // ---------- keys ----------
  const lastBar = Math.ceil((seconds - drop) / bar);
  for (let b = Math.floor(-drop / bar) - 1; b < lastBar; b++) {
    const t0 = drop + b * bar;
    if (t0 >= outro - 0.01) break;
    const ch = chordAt(t0 + 0.01);
    const pre = t0 < drop; // softer before the drop
    const g = pre ? 0.7 : 1;
    switch (M.keys) {
      case "ep":
        for (const [i, m] of ch.entries()) {
          add(wet, epiano(m, bar * 0.98, M.tremolo), t0 + i * 0.012, 0.12 * g, 0.3 + i * 0.1);
          if (!pre) add(wet, epiano(m, beat * 1.8, M.tremolo), t0 + beat * 2.5 + i * 0.01, 0.06 * g, 0.3 + i * 0.1);
        }
        break;
      case "stabs":
        for (let st = 0; st < 16; st++) {
          if (M.stabs[st] !== "x") continue;
          const t = t0 + st * step;
          if (t < 0 || t >= outro - 0.01) continue;
          for (const [i, m] of ch.entries()) add(wet, moodKey === "groove" ? epiano(m + 12, step * 1.6, false) : piano(m + 12, step * 2.2), t + i * 0.004, (pre ? 0.05 : 0.08), 0.3 + i * 0.12);
        }
        break;
      case "pulse": // low string ostinato
        for (let st = 0; st < 16; st += 2) {
          const t = t0 + st * step;
          if (t < 0 || t >= outro - 0.01) continue;
          const m = ch[0] + (st % 8 === 4 ? 7 : 0);
          add(wet, stringPulse(m, step * 1.8), t, pre ? 0.05 : 0.1, 0.45);
          add(wet, stringPulse(m + 12, step * 1.8), t, pre ? 0.025 : 0.05, 0.6);
        }
        break;
      case "piano": {
        const order = [0, 2, 1, 3, 2, 1, 3, 2];
        for (let i = 0; i < 8; i++) {
          const t = t0 + i * (beat / 2);
          if (t < 0 || t >= outro - 0.01) continue;
          const m = ch[order[i] % ch.length] + 12;
          add(wet, piano(m, beat * 3), t + (rnd() - 0.5) * 0.015, 0.09 * (i % 4 === 0 ? 1.1 : 0.85), 0.35 + (order[i] / 4) * 0.3);
        }
        add(wet, piano(ch[0] - 12, bar), t0, 0.08, 0.4);
        break;
      }
    }
    // Arpeggiated plucks.
    if (M.arp) {
      const per = M.arp === 16 ? 16 : 8;
      const pattern = [0, 2, 1, 3, 2, 1, 3, 1];
      for (let i = 0; i < per; i++) {
        const t = t0 + (i * bar) / per;
        if (t < 0 || t >= outro - 0.01) continue;
        if (pre && M.arp === 16 && i % 2) continue;
        const m = ch[pattern[i % 8] % ch.length] + 12;
        add(wet, pluck(m), t + (rnd() - 0.5) * 0.01, (M.arp === 16 ? 0.05 : 0.07) * (i % 4 === 0 ? 1.15 : 0.9), 0.25 + rnd() * 0.5);
      }
    }
  }

  // ---------- pads (whole length, tonic chord rings out over the end card) ----------
  if (M.pad) {
    let c = Math.floor(-drop / (bar * M.barsPerChord)) - 1;
    for (;; c++) {
      const t0 = drop + c * bar * M.barsPerChord;
      if (t0 >= outro - 0.01) break;
      const t1 = Math.min(outro, t0 + bar * M.barsPerChord);
      const ch = chordAt(t0 + 0.01);
      addPad(wet, ch, Math.max(0, t0), t1 + 0.4, 0.016 * M.pad * (t0 < drop ? 1.8 : 1), n);
    }
  }

  // ---------- ending: one hit on the end card, tonic rings out ----------
  if (outro < seconds) {
    const tonic = M.chords[0];
    if (hasDrums) {
      add(dry, kick(), outro, 1.0);
      if (M.crash || M.drums.clap) add(dry, crash(), outro, 0.28);
    }
    for (const [i, m] of tonic.entries()) {
      if (M.keys === "piano" || M.keys === "stabs" || M.keys === "pulse") add(wet, piano(m + 12, 4), outro + i * 0.01, 0.1, 0.3 + i * 0.12);
      else add(wet, epiano(m, 4, false), outro + i * 0.01, 0.12, 0.3 + i * 0.12);
    }
    if (M.bass !== "none") add(dry, bassNote(tonic[0] - 12, 2.5, true), outro, 0.5);
    addPad(wet, tonic, outro, seconds + 0.5, 0.016 * Math.max(0.5, M.pad || 0.5), n);
  }

  // ---------- bus processing ----------
  if (M.pump) {
    // Sidechain-style pumping on the melodic bus, locked to the kick.
    for (let s = 0; s < n; s++) {
      const t = s / SR;
      if (t < drop || t >= outro) continue;
      const ph = (((t - drop) % beat) + beat) % beat;
      const g = 0.35 + 0.65 * Math.min(1, ph / (beat * 0.55));
      wet[0][s] *= g;
      wet[1][s] *= g;
    }
  }
  const verb = reverb(wet, M.lofi ? 0.32 : 0.24);
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let s = 0; s < n; s++) {
    L[s] = dry[0][s] + wet[0][s] + verb[0][s];
    R[s] = dry[1][s] + wet[1][s] + verb[1][s];
  }
  if (M.lofi) {
    // Warm it up: gentle low-pass + vinyl crackle.
    lowpass(L, 3200);
    lowpass(R, 3200);
    for (let s = 0; s < n; s++) {
      if (rnd() < 0.00025) {
        const a = (rnd() - 0.5) * 0.12;
        L[s] += a;
        R[s] += a * 0.8;
      }
      const hiss = (rnd() - 0.5) * 0.004;
      L[s] += hiss;
      R[s] += hiss;
    }
  }

  // Let the end card ring out naturally instead of holding a flat chord.
  if (outro < seconds) {
    for (let s = Math.floor((outro + 0.3) * SR); s < n; s++) {
      const g = Math.exp(-(s / SR - outro - 0.3) * 0.9);
      L[s] *= g;
      R[s] *= g;
    }
  }
  // Normalize to a consistent background level, then fade in/out.
  let sum = 0;
  for (let s = 0; s < n; s++) sum += L[s] * L[s] + R[s] * R[s];
  const rms = Math.sqrt(sum / (2 * n)) || 1;
  const gain = 0.032 / rms; // about -30 LUFS: a bed under the voice, not on top of it
  const fadeIn = 0.8 * SR, fadeOut = 1.2 * SR;
  const buf = Buffer.alloc(44 + n * 4);
  writeHeader(buf, n, 2);
  for (let s = 0; s < n; s++) {
    const g = gain * Math.min(1, s / fadeIn) * Math.min(1, (n - s) / fadeOut);
    buf.writeInt16LE(Math.round(Math.tanh(L[s] * g) * 30000), 44 + s * 4);
    buf.writeInt16LE(Math.round(Math.tanh(R[s] * g) * 30000), 46 + s * 4);
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, buf);
  return file;
}

// ---------- instruments (mono buffers) ----------
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
let nseed = 4242;
const noise = () => ((nseed = (nseed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const buf = (sec) => new Float32Array(Math.max(1, Math.round(sec * SR)));
const cache = new Map();
const memo = (key, fn) => (cache.has(key) ? cache.get(key) : (cache.set(key, fn()), cache.get(key)));

function kick() {
  return memo("kick", () => {
    const b = buf(0.5);
    let ph = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const f = 46 + 120 * Math.exp(-t * 30);
      ph += (2 * Math.PI * f) / SR;
      b[i] = Math.tanh(1.6 * Math.sin(ph) * Math.exp(-t * 7)) + noise() * Math.exp(-t * 500) * 0.25;
    }
    return b;
  });
}
function snare() {
  return memo("snare", () => {
    const b = buf(0.3);
    let prev = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const nz = noise();
      const hp = nz - prev;
      prev = nz;
      b[i] = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t * 25) * 0.6 + hp * Math.exp(-t * 15) * 0.55;
    }
    return b;
  });
}
function clap() {
  return memo("clap", () => {
    const raw = buf(0.35);
    for (let i = 0; i < raw.length; i++) {
      const t = i / SR;
      let env = Math.exp(-Math.max(0, t - 0.022) * 13) * (t > 0.022 ? 1 : 0);
      for (const o of [0, 0.011, 0.022]) if (t >= o) env = Math.max(env, Math.exp(-(t - o) * 250));
      raw[i] = noise() * env;
    }
    return svf(raw, 1300, 0.9, "bp");
  });
}
function hat(open) {
  return memo("hat" + open, () => {
    const b = buf(open ? 0.35 : 0.06);
    let p1 = 0, p2 = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const nz = noise();
      const h1 = nz - p1;
      p1 = nz;
      const h2 = h1 - p2;
      p2 = h1;
      b[i] = h2 * 0.5 * Math.exp(-t * (open ? 9 : 70));
    }
    return b;
  });
}
function shaker() {
  return memo("shaker", () => {
    const b = buf(0.09);
    let p = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const nz = noise();
      b[i] = (nz - p) * Math.min(1, t / 0.015) * Math.exp(-t * 35);
      p = nz;
    }
    return b;
  });
}
function rim() {
  return memo("rim", () => {
    const b = buf(0.08);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      b[i] = Math.sin(2 * Math.PI * 1700 * t) * Math.exp(-t * 80) * 0.7 + noise() * Math.exp(-t * 300) * 0.4;
    }
    return b;
  });
}
function tom() {
  return memo("tom", () => {
    const b = buf(1.4);
    let ph = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      ph += (2 * Math.PI * (52 + 40 * Math.exp(-t * 12))) / SR;
      b[i] = Math.tanh(1.3 * Math.sin(ph) * Math.exp(-t * 3)) * 0.9 + noise() * Math.exp(-t * 40) * 0.2;
    }
    return svf(b, 900, 1, "lp");
  });
}
function crash() {
  return memo("crash", () => {
    const b = buf(2.4);
    let p = 0;
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const nz = noise();
      b[i] = (nz - p) * 0.5 * Math.exp(-t * 2) * Math.min(1, t / 0.003);
      p = nz;
    }
    return b;
  });
}
function bassNote(m, dur, soft = false) {
  return memo(`bass${m}:${dur.toFixed(3)}:${soft}`, () => {
    const b = buf(dur + 0.05);
    const f = mtof(m);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const env = Math.min(1, t / 0.006) * Math.min(1, Math.max(0, (dur - t) / 0.04)) * (soft ? 1 : Math.exp(-t * 1.5));
      const x = Math.sin(2 * Math.PI * f * t) + (soft ? 0.1 : 0.3) * Math.sin(4 * Math.PI * f * t);
      b[i] = Math.tanh(x * 1.3) * env;
    }
    return b;
  });
}
function epiano(m, dur, tremolo) {
  return memo(`ep${m}:${dur.toFixed(3)}:${tremolo}`, () => {
    const b = buf(dur + 0.3);
    const f = mtof(m);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      const I = 1.4 * Math.exp(-t * 4);
      const env = Math.min(1, t / 0.004) * Math.exp(-t * 0.9) * Math.min(1, Math.max(0, (dur + 0.3 - t) / 0.3));
      const trem = tremolo ? 1 - 0.25 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4.5 * t)) : 1;
      b[i] = Math.sin(2 * Math.PI * f * t + I * Math.sin(2 * Math.PI * f * t)) * env * trem + 0.15 * Math.sin(2 * Math.PI * 7 * f * t) * Math.exp(-t * 20);
    }
    return b;
  });
}
function piano(m, dur) {
  return memo(`pn${m}:${dur.toFixed(3)}`, () => {
    const b = buf(dur + 0.4);
    const f = mtof(m);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      let v = 0;
      for (let k = 1; k <= 6; k++) v += (Math.sin(2 * Math.PI * f * k * Math.sqrt(1 + 0.0003 * k * k) * t) / Math.pow(k, 1.4)) * Math.exp(-t * (0.7 + 0.7 * k));
      const env = Math.min(1, t / 0.003) * Math.min(1, Math.max(0, (dur + 0.4 - t) / 0.4));
      b[i] = v * env * 0.8;
    }
    return svf(b, 3500, 1.2, "lp");
  });
}
function pluck(m) {
  return memo(`pl${m}`, () => {
    const b = buf(1.4);
    const f = mtof(m);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      b[i] = (Math.sin(2 * Math.PI * f * t) + 0.25 * Math.sin(4 * Math.PI * f * t)) * Math.exp(-t * 3.4) * Math.min(1, t / 0.004);
    }
    return b;
  });
}
function stringPulse(m, dur) {
  return memo(`sp${m}:${dur.toFixed(3)}`, () => {
    const b = buf(dur + 0.1);
    const f = mtof(m);
    for (let i = 0; i < b.length; i++) {
      const t = i / SR;
      let v = 0;
      for (let k = 1; k <= 8; k++) v += Math.sin(2 * Math.PI * f * k * t + k) / k;
      b[i] = v * Math.min(1, t / 0.02) * Math.min(1, Math.max(0, (dur - t) / 0.06)) * 0.5;
    }
    return svf(b, 1800, 1, "lp");
  });
}
function addPad(bus, chord, t0, t1, gain, n) {
  const TABLE = 4096;
  const wt = memo("padwt", () => {
    const w = new Float32Array(TABLE);
    for (let i = 0; i < TABLE; i++) {
      let v = 0;
      for (let h = 1; h <= 5; h++) v += Math.sin((2 * Math.PI * h * i) / TABLE) / (h * h * 0.7 + 0.3);
      w[i] = v * 0.5;
    }
    return w;
  });
  const xf = Math.min(1.2, (t1 - t0) * 0.4);
  const s0 = Math.max(0, Math.floor(t0 * SR)), s1 = Math.min(n, Math.floor(t1 * SR));
  for (const note of chord) {
    for (const [k, cents] of [-7, 0, 7].entries()) {
      const f = mtof(note) * Math.pow(2, cents / 1200);
      const inc = (f * TABLE) / SR;
      const pan = [0.2, 0.5, 0.8][k];
      const gl = Math.cos((pan * Math.PI) / 2) * gain, gr = Math.sin((pan * Math.PI) / 2) * gain;
      let ph = (note * 977 + k * 331) % TABLE;
      for (let s = s0; s < s1; s++) {
        const t = s / SR;
        const env = Math.min(1, (t - t0) / xf) * Math.min(1, (t1 - t) / xf);
        const v = wt[Math.floor(ph) & (TABLE - 1)] * env;
        ph += inc;
        bus[0][s] += v * gl;
        bus[1][s] += v * gr;
      }
    }
  }
}

// ---------- DSP helpers ----------
function svf(x, fc, damp, mode) {
  const f = 2 * Math.sin((Math.PI * fc) / SR);
  let low = 0, band = 0;
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const high = x[i] - low - damp * band;
    band += f * high;
    low += f * band;
    out[i] = mode === "lp" ? low : mode === "hp" ? high : band;
  }
  return out;
}
function lowpass(x, fc) {
  const a = Math.exp((-2 * Math.PI * fc) / SR);
  let y = 0;
  for (let i = 0; i < x.length; i++) x[i] = y = (1 - a) * x[i] + a * y;
}
// Small Schroeder reverb (4 combs + 2 allpasses per channel).
function reverb([L, R], mix) {
  const out = [];
  for (const [c, x] of [L, R].entries()) {
    const combs = [1116, 1188, 1277, 1356].map((d) => d + c * 23);
    const y = new Float32Array(x.length);
    for (const d of combs) {
      const line = new Float32Array(d);
      let idx = 0, lp = 0;
      for (let i = 0; i < x.length; i++) {
        const o = line[idx];
        lp = o * 0.7 + lp * 0.3;
        line[idx] = x[i] + lp * 0.8;
        idx = (idx + 1) % d;
        y[i] += o * 0.25;
      }
    }
    for (const d of [556 + c * 23, 441 + c * 23]) {
      const line = new Float32Array(d);
      let idx = 0;
      for (let i = 0; i < y.length; i++) {
        const b = line[idx];
        const v = y[i] + b * 0.5;
        line[idx] = v;
        y[i] = b - v * 0.5;
        idx = (idx + 1) % d;
      }
    }
    for (let i = 0; i < y.length; i++) y[i] *= mix;
    out.push(y);
  }
  return out;
}

export function writeHeader(buf, frames, ch, sr = SR) {
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + frames * ch * 2, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * ch * 2, 28);
  buf.writeUInt16LE(ch * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(frames * ch * 2, 40);
}
