// Sound design: subtle effects synced to what happens on screen (whooshes on
// whip pans and zooms, soft clicks, card pops, a riser into the end card and an
// impact when the logo lands). All synthesized, no samples.
import fs from "node:fs/promises";
import { writeHeader } from "./music.js";

const SR = 44100;
const T = 0.6; // compositor transition length

// Work out when each visual event happens (mirrors compositor/index.html timings).
export function sfxEvents(scenes, style = "dynamic") {
  const dyn = style === "dynamic";
  const ev = [];
  scenes.forEach((s, i) => {
    const { start, dur: d } = s;
    if (i > 0) {
      if (s.transition === "whip") ev.push({ type: "whoosh", t: start - 0.08, len: 0.62, gain: 0.8 });
      else if (s.transition === "zoom") ev.push({ type: "zoom", t: start - 0.1, len: 0.75, gain: 0.7 });
      else if (s.transition === "slide" || s.transition === "lift") ev.push({ type: "swish", t: start, len: 0.5, gain: 0.45 });
      // "cut" and "fade" stay quiet: the music carries them.
    }
    if (s.leak) ev.push({ type: "shimmer", t: start + 0.05, len: 1.2, gain: 0.25 });
    switch (s.type) {
      case "intro":
        ev.push({ type: "impact", t: start + 0.18, gain: 0.55 });
        if (dyn) ev.push({ type: "shimmer", t: start + 0.2, len: 1.4, gain: 0.3 });
        break;
      case "browser":
        if (s.action && s.actionAt) {
          ev.push({ type: "click", t: start + d * s.actionAt, gain: 0.55 });
          // Soft key taps while the text is typed (85 ms a character).
          if (s.action.kind === "input") for (let k = 0; k < Math.min(40, (s.action.text || "").length); k++) ev.push({ type: "key", t: start + d * s.actionAt + 0.12 + k * 0.085, gain: 0.22 + 0.06 * ((k * 7) % 3) });
          break;
        }
        if (dyn && s.focal) ev.push({ type: "punch", t: start + d * 0.58, len: d * 0.22, gain: 0.55 });
        if (s.cursor) ev.push({ type: "click", t: start + d * (dyn && s.focal ? 0.8 : 0.86), gain: 0.5 });
        break;
      case "focus":
        ev.push({ type: "punch", t: start + d * 0.28, len: d * 0.34, gain: 0.45 });
        if (s.cursor) ev.push({ type: "click", t: start + d * 0.7, gain: 0.5 });
        break;
      case "montage":
        for (let k = 0; k < Math.min(4, (s.items || []).length || 3); k++) ev.push({ type: "pop", t: start + 0.3 + k * 0.14, gain: 0.35 + k * 0.03 });
        break;
      case "phone":
        ev.push({ type: "swish", t: start + 0.05, len: 0.7, gain: 0.4 });
        break;
      case "outro":
        ev.push({ type: "riser", t: start - 1.5, len: 1.5, gain: 0.45 });
        ev.push({ type: "impact", t: start, gain: 0.75 });
        ev.push({ type: "click", t: start + d * 0.62, gain: 0.55 });
        break;
    }
  });
  return ev.filter((e) => e.t >= 0);
}

export async function generateSfx(file, seconds, events) {
  const n = Math.ceil((seconds + 0.5) * SR);
  const L = new Float32Array(n), R = new Float32Array(n);
  let seed = 31337;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  const put = (i, v, pan = 0.5) => {
    if (i < 0 || i >= n) return;
    L[i] += v * Math.cos((pan * Math.PI) / 2);
    R[i] += v * Math.sin((pan * Math.PI) / 2);
  };
  // Filtered noise with a moving cutoff + pan: the basis of every whoosh.
  const sweep = (t0, len, gain, f0, f1, pan0, pan1, shape = (p) => Math.sin(Math.PI * p) ** 2) => {
    const s0 = Math.round(t0 * SR), m = Math.round(len * SR);
    let low = 0, band = 0;
    for (let i = 0; i < m; i++) {
      const p = i / m;
      const fc = f0 * Math.pow(f1 / f0, p);
      const f = 2 * Math.sin((Math.PI * Math.min(fc, SR / 6)) / SR);
      const high = rnd() - low - 0.6 * band;
      band += f * high;
      low += f * band;
      put(s0 + i, band * shape(p) * gain, pan0 + (pan1 - pan0) * p);
    }
  };
  for (const e of events) {
    const s0 = Math.round(e.t * SR);
    switch (e.type) {
      case "whoosh": // fast pan right→left with a pitch rise then fall
        sweep(e.t, e.len, e.gain * 0.9, 300, 2400, 0.85, 0.15, (p) => Math.pow(Math.sin(Math.PI * Math.pow(p, 0.8)), 3));
        break;
      case "zoom": // swell into the cut with a low body
        sweep(e.t, e.len, e.gain * 0.8, 200, 3200, 0.5, 0.5, (p) => Math.pow(p, 2) * (1 - Math.pow(p, 8)));
        for (let i = 0, m = Math.round(e.len * SR); i < m; i++) {
          const p = i / m;
          put(s0 + i, Math.sin(2 * Math.PI * (60 + 80 * p) * (i / SR)) * p * p * (1 - p ** 8) * e.gain * 0.25);
        }
        break;
      case "swish":
        sweep(e.t, e.len, e.gain * 0.6, 900, 3500, 0.4, 0.6);
        break;
      case "punch": // short rising push-in
        sweep(e.t, Math.min(0.7, Math.max(0.3, e.len)), e.gain * 0.55, 400, 2600, 0.5, 0.5, (p) => Math.sin(Math.PI * p) * Math.pow(p, 0.6));
        break;
      case "click": // mouse press + release
        for (const [off, g] of [[0, 1], [0.07, 0.55]]) {
          const b = s0 + Math.round(off * SR);
          for (let i = 0; i < 0.03 * SR; i++) {
            const tt = i / SR;
            put(b + i, (Math.sin(2 * Math.PI * 3200 * tt) * 0.6 + rnd() * 0.4) * Math.exp(-tt * 400) * e.gain * g * 0.5, 0.55);
          }
        }
        break;
      case "key": // a quiet keyboard tap
        for (let i = 0; i < 0.025 * SR; i++) {
          const tt = i / SR;
          put(s0 + i, (Math.sin(2 * Math.PI * 1800 * tt) * 0.4 + rnd() * 0.6) * Math.exp(-tt * 520) * e.gain * 0.5, 0.5);
        }
        break;
      case "pop": // soft bubbly pop for cards
        for (let i = 0; i < 0.09 * SR; i++) {
          const tt = i / SR;
          const f = 380 + 900 * Math.exp(-tt * 60);
          put(s0 + i, Math.sin(2 * Math.PI * f * tt) * Math.exp(-tt * 45) * e.gain * 0.5, 0.4 + Math.random() * 0.2);
        }
        break;
      case "impact": { // deep boom + noise thump
        let ph = 0;
        for (let i = 0; i < 1.6 * SR; i++) {
          const tt = i / SR;
          ph += (2 * Math.PI * (38 + 70 * Math.exp(-tt * 18))) / SR;
          put(s0 + i, (Math.tanh(1.5 * Math.sin(ph)) * Math.exp(-tt * 2.6) + rnd() * Math.exp(-tt * 30) * 0.35) * e.gain * 0.7);
        }
        break;
      }
      case "riser": // noise + tone rising into the cut, cut off sharply
        sweep(e.t, e.len, e.gain * 0.7, 250, 6000, 0.3, 0.7, (p) => Math.pow(p, 2.2));
        for (let i = 0, m = Math.round(e.len * SR); i < m; i++) {
          const p = i / m, tt = i / SR;
          put(s0 + i, Math.sin(2 * Math.PI * (180 * tt + 600 * p * tt)) * Math.pow(p, 3) * e.gain * 0.12);
        }
        break;
      case "shimmer": // airy sparkle
        for (const [k, f] of [2093, 2637, 3136, 4186].entries()) {
          const b = s0 + Math.round(k * 0.05 * SR);
          for (let i = 0; i < e.len * SR; i++) {
            const tt = i / SR;
            put(b + i, Math.sin(2 * Math.PI * f * tt) * Math.exp(-tt * 3.2) * Math.min(1, tt / 0.02) * e.gain * 0.06, 0.2 + k * 0.2);
          }
        }
        break;
    }
  }
  const buf = Buffer.alloc(44 + n * 4);
  writeHeader(buf, n, 2, SR);
  for (let s = 0; s < n; s++) {
    buf.writeInt16LE(Math.round(Math.tanh(L[s]) * 30000), 44 + s * 4);
    buf.writeInt16LE(Math.round(Math.tanh(R[s]) * 30000), 46 + s * 4);
  }
  await fs.writeFile(file, buf);
  return file;
}
