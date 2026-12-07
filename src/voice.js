// Free, local text-to-speech.
//   kokoro:*  — Kokoro-82M neural TTS (open-source, runs on your CPU, very natural)
//   say:*     — macOS built-in voices (fallback, lower quality)
// Each sentence is generated separately so we know exactly when it is spoken
// (for captions) and can place natural breaths between sentences.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GEMINI_VOICES, geminiSpeak, geminiSpeakScript, geminiVoicesReady } from "./gemini-tts.js";

const SR = 24000;

const K = (id, name, desc, gender, group = "Kokoro") => ({ id: `kokoro:${id}`, name, desc, gender, group });
export const VOICES = [
  // Kokoro neural voices (grades from the model card: A/B best).
  K("af_heart", "Heart", "Warm, natural · US", "f"),
  K("af_bella", "Bella", "Bright, friendly · US", "f"),
  K("af_nicole", "Nicole", "Soft, whispery · US", "f"),
  K("af_aoede", "Aoede", "Smooth, calm · US", "f"),
  K("af_kore", "Kore", "Clear, confident · US", "f"),
  K("af_sarah", "Sarah", "Neutral, crisp · US", "f"),
  K("af_nova", "Nova", "Light, modern · US", "f"),
  K("af_sky", "Sky", "Airy, young · US", "f"),
  K("af_alloy", "Alloy", "Even, steady · US", "f"),
  K("af_jessica", "Jessica", "Casual · US", "f"),
  K("af_river", "River", "Relaxed · US", "f"),
  K("am_michael", "Michael", "Grounded, steady · US", "m"),
  K("am_fenrir", "Fenrir", "Deep, confident · US", "m"),
  K("am_puck", "Puck", "Upbeat, lively · US", "m"),
  K("am_echo", "Echo", "Calm, low · US", "m"),
  K("am_eric", "Eric", "Professional · US", "m"),
  K("am_liam", "Liam", "Youthful · US", "m"),
  K("am_onyx", "Onyx", "Rich, slow · US", "m"),
  K("am_adam", "Adam", "Plain · US", "m"),
  K("bf_emma", "Emma", "Polished · British", "f"),
  K("bf_isabella", "Isabella", "Elegant · British", "f"),
  K("bf_alice", "Alice", "Bright · British", "f"),
  K("bf_lily", "Lily", "Gentle · British", "f"),
  K("bm_george", "George", "Classic narrator · British", "m"),
  K("bm_fable", "Fable", "Storyteller · British", "m"),
  K("bm_lewis", "Lewis", "Warm, deep · British", "m"),
  K("bm_daniel", "Daniel", "Measured · British", "m"),
];

// Tourcut Originals: new voices made by blending Kokoro voice models.
// Nobody else ships these exact voices, which also makes them less recognisable as "stock TTS".
export const ORIGINALS = [
  { key: "aria", name: "Aria", desc: "Soft, intimate · US", gender: "f", mix: [["af_heart", 0.6], ["af_nicole", 0.4]] },
  { key: "maya", name: "Maya", desc: "Bright storyteller · US", gender: "f", mix: [["af_bella", 0.55], ["af_heart", 0.45]] },
  { key: "jade", name: "Jade", desc: "Crisp professional · US", gender: "f", mix: [["af_kore", 0.5], ["af_sarah", 0.5]] },
  { key: "ivy", name: "Ivy", desc: "Mid-Atlantic, polished", gender: "f", mix: [["af_heart", 0.55], ["bf_emma", 0.45]] },
  { key: "leo", name: "Leo", desc: "Warm baritone · US", gender: "m", mix: [["am_michael", 0.6], ["am_fenrir", 0.4]] },
  { key: "ethan", name: "Ethan", desc: "Easygoing founder · US", gender: "m", mix: [["am_michael", 0.6], ["am_puck", 0.4]] },
  { key: "oliver", name: "Oliver", desc: "Documentary · British", gender: "m", mix: [["bm_george", 0.55], ["bm_fable", 0.45]] },
  { key: "sophie", name: "Sophie", desc: "Elegant · British", gender: "f", mix: [["bf_emma", 0.6], ["bf_isabella", 0.4]] },
  { key: "river", name: "Rowan", desc: "Gender-neutral, calm", gender: "n", mix: [["af_aoede", 0.5], ["am_echo", 0.5]] },
];
for (const o of ORIGINALS) VOICES.unshift({ id: `orig:${o.key}`, name: o.name, desc: o.desc, gender: o.gender, group: "Tourcut Originals" });
VOICES.unshift(...VOICES.splice(0, ORIGINALS.length).reverse());

// Gemini voices first: the most natural (they need a Gemini key; without one we fall back to Kokoro).
VOICES.unshift(...GEMINI_VOICES);

// macOS voices that sound reasonably human (novelty voices skipped).
if (os.platform() === "darwin") {
  const GOOD = /^(Samantha|Daniel|Karen|Moira|Tessa|Rishi|Aman|Tara|Ava|Allison|Susan|Tom|Nathan|Evan|Joelle|Noelle|Zoe|Serena|Kate|Oliver|Jamie|Lee|Isha|Veena|Fiona|Alex)\b/;
  const LOCALE = { en_US: "US", en_GB: "British", en_AU: "Australian", en_IE: "Irish", en_IN: "Indian English", en_ZA: "South African", en_SC: "Scottish" };
  try {
    const seen = new Set();
    for (const line of execFileSync("say", ["-v", "?"], { encoding: "utf8" }).split("\n")) {
      const m = line.match(/^(.+?)\s{2,}(en_[A-Z]{2})\s/);
      if (!m || !GOOD.test(m[1]) || seen.has(m[1])) continue;
      seen.add(m[1]);
      const quality = /premium/i.test(m[1]) ? "Premium" : /enhanced/i.test(m[1]) ? "Enhanced" : "Basic";
      VOICES.push({ id: `say:${m[1]}`, name: m[1].replace(/ \(English \(.+\)\)/, ""), desc: `${LOCALE[m[2]] || m[2]} · macOS ${quality}`, gender: "", group: "macOS voices" });
    }
  } catch {}
}

export const VOICE_FX = {
  natural: { label: "Natural", chain: "highpass=f=70,equalizer=f=250:t=q:w=1:g=-1.5,equalizer=f=3200:t=q:w=1.2:g=2,acompressor=threshold=-20dB:ratio=3:attack=8:release=120:makeup=2" },
  studio: { label: "Podcast studio", chain: "highpass=f=80,equalizer=f=160:t=q:w=1:g=2.5,equalizer=f=420:t=q:w=1:g=-2,equalizer=f=3000:t=q:w=1:g=2.5,equalizer=f=10000:t=q:w=1.5:g=2,deesser,acompressor=threshold=-20dB:ratio=2.5:attack=8:release=120:makeup=2", ir: { rt: 0.25, wet: 0.1, predelay: 0.004, damp: 5000 } },
  warm: { label: "Warm & close", chain: "highpass=f=60,equalizer=f=180:t=q:w=1:g=3.5,equalizer=f=900:t=q:w=1:g=-1,equalizer=f=6500:t=q:w=1:g=-2,acompressor=threshold=-20dB:ratio=3:attack=10:release=150:makeup=2" },
  broadcast: { label: "Radio host", chain: "highpass=f=90,equalizer=f=120:t=q:w=1:g=4,equalizer=f=2500:t=q:w=1:g=3,acompressor=threshold=-24dB:ratio=6:attack=3:release=80:makeup=4,asoftclip=type=tanh,alimiter=limit=0.9" },
  bright: { label: "Bright & crisp", chain: "highpass=f=90,aexciter=amount=2:freq=4000:blend=0,equalizer=f=8000:t=q:w=1:g=2.5,acompressor=threshold=-20dB:ratio=3:attack=6:release=100:makeup=2" },
  room: { label: "Live room", chain: "highpass=f=80,equalizer=f=3000:t=q:w=1:g=1,acompressor=threshold=-20dB:ratio=3:makeup=2", ir: { rt: 0.7, wet: 0.2, predelay: 0.012, damp: 6000 }, tail: 0.5 },
  // Deep, close and punchy, like a trailer narrator in a big booth. A short dark
  // hall adds size; no audible echoes.
  trailer: { label: "Movie trailer", pitch: -3, chain: "highpass=f=45,equalizer=f=95:t=q:w=0.9:g=6,equalizer=f=320:t=q:w=1:g=-2.5,equalizer=f=2600:t=q:w=1:g=3,equalizer=f=9000:t=q:w=1.5:g=-2,acompressor=threshold=-28dB:ratio=7:attack=4:release=90:makeup=5,asoftclip=type=tanh:param=0.9,alimiter=limit=0.92", ir: { rt: 1.1, wet: 0.09, predelay: 0.02, damp: 2600 }, tail: 0.6 },
  vintage: { label: "Vintage radio", chain: "highpass=f=350,lowpass=f=3400,equalizer=f=1200:t=q:w=1:g=4,acrusher=bits=9:mix=0.2:mode=log,asoftclip=type=atan,acompressor=threshold=-18dB:ratio=5:makeup=3", roomTone: false },
  phone: { label: "On a call", chain: "highpass=f=420,lowpass=f=3100,equalizer=f=1600:t=q:w=1:g=5,asoftclip=type=hard,acompressor=threshold=-18dB:ratio=6:makeup=4", roomTone: false },
};

// Process a raw voice clip: pitch shift (keeps timing) + effect chain, 48 kHz.
export async function processVoice(inFile, outFile, { fx = "natural", pitch = 0 } = {}) {
  const preset = VOICE_FX[fx] || VOICE_FX.natural;
  const semis = Number(pitch || 0) + (preset.pitch || 0);
  const parts = ["aresample=48000"];
  if (semis) {
    const r = Math.pow(2, semis / 12);
    parts.push(`asetrate=${Math.round(48000 * r)}`, "aresample=48000", `atempo=${(1 / r).toFixed(5)}`);
  }
  if (preset.tail) parts.push(`apad=pad_dur=${preset.tail}`);
  parts.push(preset.chain);
  if (!preset.ir) {
    await runFF(["-y", "-v", "error", "-i", inFile, "-af", parts.join(","), "-ac", "1", "-ar", "48000", outFile]);
    return outFile;
  }
  // Convolution reverb with a generated impulse response (a real space, not echoes).
  const ir = await impulseResponse(preset.ir);
  const graph = `[0:a]${parts.join(",")},asplit=2[dry][send];[send][1:a]afir=gtype=none:irnorm=1[rev];[rev]volume=${preset.ir.wet}[wet];[dry][wet]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.95`;
  await runFF(["-y", "-v", "error", "-i", inFile, "-i", ir, "-filter_complex", graph, "-ac", "1", "-ar", "48000", outFile]);
  return outFile;
}

// Exponentially decaying noise that gets darker as it decays, like a real room.
async function impulseResponse({ rt, predelay = 0.01, damp = 5000 }) {
  const dir = path.join(os.tmpdir(), "sitereel-ir");
  const file = path.join(dir, `ir-${rt}-${predelay}-${damp}.wav`);
  if (existsSync(file)) return file;
  await fs.mkdir(dir, { recursive: true });
  const sr = 48000;
  const n = Math.round((predelay + rt * 1.2) * sr);
  const out = new Float32Array(n);
  let seed = 77, lp = 0;
  const p0 = Math.round(predelay * sr);
  for (let i = p0; i < n; i++) {
    const t = (i - p0) / sr;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const nz = (seed / 0x7fffffff) * 2 - 1;
    const fc = damp * Math.exp(-t * 2.2) + 400; // high frequencies die first
    const a = Math.exp((-2 * Math.PI * fc) / sr);
    lp = (1 - a) * nz + a * lp;
    out[i] = lp * Math.exp((-6.9 * t) / rt) * Math.min(1, t / 0.004);
  }
  let e = 0;
  for (const v of out) e += v * v;
  const g = 1 / Math.sqrt(e || 1);
  for (let i = 0; i < n; i++) out[i] *= g;
  await fs.writeFile(file, encodeWav(out, sr));
  return file;
}
function runFF(args) {
  return new Promise((res, rej) => {
    const p = spawn("ffmpeg", args);
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (c) => (c === 0 ? res() : rej(new Error(`ffmpeg voice fx failed: ${err.slice(-300)}`))));
  });
}

let kokoroPromise = null;
async function getKokoro() {
  if (!kokoroPromise) {
    kokoroPromise = (async () => {
      const { KokoroTTS } = await import("kokoro-js");
      return KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", { dtype: "q8", device: "cpu" });
    })();
    kokoroPromise.catch(() => (kokoroPromise = null));
  }
  return kokoroPromise;
}
export function warmUpVoice() {
  getKokoro().catch(() => {});
}

// Blend Kokoro voice embeddings into a new voice (registered on the fly).
const KOKORO_VOICES_DIR = path.join(path.dirname(fileURLToPath(import.meta.resolve("kokoro-js"))), "..", "voices");
const blends = new Map();
async function blendVoice(tts, mix) {
  const lang = mix[0][0][0]; // "a" (US) or "b" (UK) — decides pronunciation
  const id = `${lang}x_${mix.map(([v, w]) => `${v}${Math.round(w * 100)}`).join("_")}`;
  if (blends.has(id)) return blends.get(id);
  const p = (async () => {
    const file = path.join(KOKORO_VOICES_DIR, `${id}.bin`);
    if (!existsSync(file)) {
      const total = mix.reduce((a, [, w]) => a + w, 0);
      let acc = null;
      for (const [v, w] of mix) {
        const b = await fs.readFile(path.join(KOKORO_VOICES_DIR, `${v}.bin`));
        const arr = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
        if (!acc) acc = new Float32Array(arr.length);
        for (let i = 0; i < acc.length; i++) acc[i] += (arr[i] * w) / total;
      }
      await fs.writeFile(file, Buffer.from(acc.buffer));
    }
    // The voice registry is frozen; teach the validator about blended voices instead.
    if (!tts.__blendAware) {
      const orig = tts._validate_voice.bind(tts);
      tts._validate_voice = (v) => (/^[ab]x_/.test(v) ? v.at(0) : orig(v));
      tts.__blendAware = true;
    }
    return id;
  })();
  blends.set(id, p);
  return p;
}
// Voice id forms: kokoro:af_heart · orig:aria · mix:af_heart:am_michael:60 · say:Samantha
async function kokoroVoiceId(tts, voiceId) {
  const [kind, a, b, pct] = voiceId.split(":");
  if (kind === "kokoro") return a;
  if (kind === "orig") {
    const o = ORIGINALS.find((x) => x.key === a) || ORIGINALS[0];
    return blendVoice(tts, o.mix);
  }
  if (kind === "mix") {
    const w = Math.max(0, Math.min(100, Number(pct) || 50)) / 100;
    if (!Object.hasOwn(tts.voices, a) || !Object.hasOwn(tts.voices, b)) throw new Error("Unknown voice in mix");
    return blendVoice(tts, [[a, w], [b, 1 - w]]);
  }
  return "af_heart";
}
export function isValidVoice(id) {
  if (VOICES.some((v) => v.id === id)) return true;
  const m = /^mix:([ab][fm]_[a-z]+):([ab][fm]_[a-z]+):(\d{1,3})$/.exec(id || "");
  return !!m && VOICES.some((v) => v.id === `kokoro:${m[1]}`) && VOICES.some((v) => v.id === `kokoro:${m[2]}`);
}

async function generateSentence(text, voiceId, speed) {
  const [provider] = voiceId.split(":");
  if (provider === "say") return sayToSamples(text, voiceId.slice(4), speed);
  const tts = await getKokoro();
  const out = await tts.generate(text, { voice: await kokoroVoiceId(tts, voiceId), speed });
  return resampleIfNeeded(out.audio, out.sampling_rate);
}

// Synthesize one scene's narration → WAV file + timing info for captions.
// Delivery: real narrators don't read every sentence at the same pitch and pace.
// Each sentence gets its own small pitch and tempo offset (pitch drifts down over a
// paragraph and resets on a new thought, short punchy lines are quicker and
// brighter, questions lift), pauses vary with what comes next, and a faint breath
// is taken before longer sentences.
export async function synthesize(text, file, { voice = "kokoro:af_heart", speed = 1.0, expressive = true, tone = "confident", direction = {}, log = () => {} } = {}) {
  if (voice.startsWith("gemini:")) {
    if (geminiVoicesReady()) {
      try {
        return await synthesizeGemini(text, file, voice.slice(7), { speed, tone });
      } catch (e) {
        log(`[dev] Gemini voice unavailable (${e.message.slice(0, 90)}); using a local voice for this line`);
      }
    }
    voice = localStandIn(voice);
  }
  const sentences = splitSentences(text);
  const chunks = [];
  const timeline = []; // [{text, start, end}] seconds
  let cursor = 0;
  const N = sentences.length;
  const neural = !voice.startsWith("say:");
  for (const [i, s] of sentences.entries()) {
    const words = s.split(/\s+/).length;
    const jit = (k) => ((hashStr(s + k) % 1000) / 1000 - 0.5) * 2; // -1..1, stable per sentence
    let semi = 0, sp = speed;
    if (expressive) {
      semi = (N > 1 ? 0.7 - (1.4 * i) / (N - 1) : 0.2) + jit("p") * 0.45;
      if (words <= 5) { semi += 0.35; sp *= 1.02; }
      if (/\?$/.test(s)) semi += 0.3;
      if (i === 0 && N > 1) sp *= 0.98;
      if (i === N - 1 && N > 1 && words <= 9) sp *= 0.96; // land the payoff
      sp *= 1 + jit("s") * 0.05;
    }
    const r = neural ? Math.pow(2, semi / 12) : 1;
    let samples = trimSilence(await generateSentence(s, voice, sp / r));
    if (r !== 1) samples = resampleBy(samples, r);
    if (i > 0) {
      // Pause before this sentence: longer before a turn or the payoff, shorter between quick lines.
      const prev = sentences[i - 1];
      let gap = /[.?]$/.test(prev) ? 0.46 : 0.3;
      if (/^(But|So|And|Now|Plus|Then|That's|Best of all|First|Finally)\b/.test(s)) gap += 0.1;
      if (i === N - 1 && N > 2) gap += 0.12;
      if (prev.split(/\s+/).length <= 5) gap -= 0.06;
      if (expressive) gap += jit("g") * 0.05;
      gap = Math.max(0.16, gap);
      const g = new Float32Array(Math.round(gap * SR));
      if (expressive && neural && gap >= 0.3 && words >= 8) addBreath(g, hashStr(s));
      chunks.push(g);
      cursor += gap;
    }
    chunks.push(samples);
    const dur = samples.length / SR;
    timeline.push({ text: s, start: cursor, end: cursor + dur });
    cursor += dur;
  }
  const total = concat(chunks);
  await fs.writeFile(file, encodeWav(total, SR));
  return { file, duration: total.length / SR, captions: buildCaptions(timeline) };
}
// One expressive take of the whole line; sentence timings come from the pauses.
// A take much longer than its words need means the voice added speech of its own
// (e.g. read the direction aloud): never speed that up to fit, reject it instead.
function checkTake(samples, text) {
  const words = text.split(/\s+/).filter(Boolean).length;
  const secs = samples.length / SR;
  if (secs > 3 + words / 1.3) throw new Error(`the voice take was ${secs.toFixed(0)}s for ${words} words, so it likely contains extra speech`);
}

async function synthesizeGemini(text, file, name, { speed, tone }) {
  const { samples: raw } = await geminiSpeak(text, name, { tone });
  const trimmed = trimSilence(raw, 0.008);
  checkTake(trimmed, text);
  const samples = await normalisePace(trimmed, text, speed);
  await fs.writeFile(file, encodeWav(samples, SR));
  return { file, duration: samples.length / SR, captions: buildCaptions(alignSentences(samples, text)) };
}

// Keep the delivery at a natural narration pace (~2.6 words/s); some takes drawl.
// Long breaths between paragraphs don't count as speaking time.
async function normalisePace(samples, text, speed, { ignoreGapsOver = 0 } = {}) {
  const nWords = text.split(/\s+/).filter(Boolean).length;
  let talk = samples.length / SR;
  if (ignoreGapsOver) for (const p of findPauses(samples, ignoreGapsOver)) talk -= p.len - 0.35;
  const wps = nWords / Math.max(1, talk);
  const want = 2.6 * (speed / 0.9);
  if (wps < want * 0.85 || wps > want * 1.25) return timeStretch(samples, Math.max(0.85, Math.min(1.25, want / wps)));
  return samples;
}

// Stretches of near-silence at least `min` seconds long: { at (middle), start, end, len }.
function findPauses(samples, min = 0.16) {
  const win = Math.round(0.02 * SR), out = [];
  let quiet = 0;
  for (let i = 0; i + win <= samples.length; i += win) {
    let e = 0;
    for (let k = i; k < i + win; k++) e = Math.max(e, Math.abs(samples[k]));
    if (e < 0.02) quiet += win;
    else {
      if (quiet >= min * SR) out.push({ at: (i - quiet / 2) / SR, start: (i - quiet) / SR, end: i / SR, len: quiet / SR });
      quiet = 0;
    }
  }
  return out;
}

// Sentence timings inside one line: match sentence ends (expected by length) to real pauses.
function alignSentences(samples, text) {
  const sentences = splitSentences(text);
  const pauses = findPauses(samples, 0.16).map((p) => p.at);
  const total = samples.length / SR;
  const weights = sentences.map((s) => s.replace(/[^a-z0-9]/gi, "").length + 3);
  const W = weights.reduce((a, b) => a + b, 0);
  const timeline = [];
  let start = 0, acc = 0;
  sentences.forEach((s, i) => {
    acc += weights[i];
    let end = i === sentences.length - 1 ? total : (acc / W) * total;
    if (i < sentences.length - 1 && pauses.length) {
      const near = pauses.reduce((b, p) => (Math.abs(p - end) < Math.abs(b - end) ? p : b), pauses[0]);
      if (Math.abs(near - end) < 1.2 && near > start + 0.3) end = near;
    }
    timeline.push({ text: s, start, end });
    start = end;
  });
  return timeline;
}

// The whole script as one Gemini take, cut back into one clip per line at the
// breaths between paragraphs. Returns [{file, duration, captions}] (same order as
// lines), or throws (err.quota when the free daily quota is used up).
export async function synthesizeGeminiScript(lines, files, voice, { speed = 0.9, tone = "confident", deliveries = [], log = () => {} } = {}) {
  const name = voice.replace(/^gemini:/, "");
  const { samples: raw } = await geminiSpeakScript(lines, name, { tone });
  const trimmed = trimSilence(raw, 0.008);
  checkTake(trimmed, lines.join(" ") + " " + "x ".repeat(lines.length)); // allow a breath per paragraph
  const samples = await normalisePace(trimmed, lines.join(" "), speed, { ignoreGapsOver: 0.5 });
  return splitTake(samples, lines, files, log);
}

// Cut one recorded take back into a clip per line, at the breaths between them.
export async function splitTake(samples, lines, files, log = () => {}) {
  const total = samples.length / SR;
  // Where each line should end if speech were spread evenly by length.
  const weights = lines.map((l) => l.replace(/[^a-z0-9]/gi, "").length + 6);
  const W = weights.reduce((a, b) => a + b, 0);
  const expected = [];
  weights.reduce((acc, w) => (expected.push(((acc + w) / W) * total), acc + w), 0);
  expected.pop();
  // Pick one pause per boundary, in order, preferring long pauses near the expected spot (DP).
  const cands = findPauses(samples, 0.22);
  const K = expected.length, C = cands.length;
  let cuts;
  if (K === 0) cuts = [];
  else if (C < K) throw new Error("couldn't find the breaks between lines in the take");
  else {
    const cost = (k, c) => Math.abs(cands[c].at - expected[k]) - 1.6 * Math.min(cands[c].len, 1.2);
    const dp = Array.from({ length: K }, () => new Float64Array(C).fill(Infinity));
    const from = Array.from({ length: K }, () => new Int32Array(C).fill(-1));
    for (let c = 0; c < C; c++) dp[0][c] = cost(0, c);
    for (let k = 1; k < K; k++) {
      let best = Infinity, bi = -1;
      for (let c = 0; c < C; c++) {
        if (c > 0 && dp[k - 1][c - 1] < best) (best = dp[k - 1][c - 1]), (bi = c - 1);
        if (bi >= 0) (dp[k][c] = best + cost(k, c)), (from[k][c] = bi);
      }
    }
    let c = 0;
    for (let j = 1; j < C; j++) if (dp[K - 1][j] < dp[K - 1][c]) c = j;
    cuts = new Array(K);
    for (let k = K - 1; k >= 0; k--) (cuts[k] = cands[c]), (c = from[k][c]);
  }
  const bounds = [0, ...cuts.map((p) => p.at), total];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const seg = trimSilence(samples.subarray(Math.round(bounds[i] * SR), Math.round(bounds[i + 1] * SR)), 0.008);
    const dur = seg.length / SR;
    const exp = (weights[i] / W) * total;
    if (dur < exp * 0.35 || dur > exp * 2.4) log(`[dev] Line ${i + 1} of the voice take may be cut slightly off (${dur.toFixed(1)}s, expected about ${exp.toFixed(1)}s)`);
    await fs.writeFile(files[i], encodeWav(seg, SR));
    out.push({ file: files[i], duration: dur, captions: buildCaptions(alignSentences(seg, lines[i])) });
  }
  return out;
}

// The local voice used when a Gemini voice can't be reached.
export const localStandIn = (voice) => (/Kore|Aoede|Sulafat|Despina|Leda|Zephyr|Callirrhoe|Vindemiatrix|Gacrux|Enceladus/.test(voice) ? "orig:aria" : "orig:leo");

// Pitch-preserving tempo change via ffmpeg (atempo).
async function timeStretch(samples, factor) {
  const tmp = path.join(os.tmpdir(), `sitereel-ts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.writeFile(`${tmp}-in.wav`, encodeWav(samples, SR));
  await runFF(["-y", "-v", "error", "-i", `${tmp}-in.wav`, "-af", `atempo=${factor.toFixed(4)}`, "-ar", String(SR), "-ac", "1", "-c:a", "pcm_s16le", "-bitexact", "-map_metadata", "-1", `${tmp}-out.wav`]);
  const b = await fs.readFile(`${tmp}-out.wav`);
  await fs.rm(`${tmp}-in.wav`, { force: true });
  await fs.rm(`${tmp}-out.wav`, { force: true });
  let off = 12;
  while (off + 8 <= b.length && b.toString("ascii", off, off + 4) !== "data") off += 8 + b.readUInt32LE(off + 4);
  off += 8;
  const out = new Float32Array(Math.floor((b.length - off) / 2));
  for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(off + i * 2) / 32768;
  return out;
}

function hashStr(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h;
}
// Play the clip r× faster (raises pitch by r); the TTS speed was lowered by r first, so timing is unchanged.
function resampleBy(x, r) {
  const n = Math.floor(x.length / r);
  const out = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const p = j * r, i = Math.floor(p), f = p - i;
    out[j] = (x[i] || 0) * (1 - f) + (x[i + 1] || 0) * f;
  }
  return out;
}
// A soft, short inhale near the end of a pause (band-limited noise, very quiet).
function addBreath(g, seed) {
  const len = Math.min(g.length - 1, Math.round(0.2 * SR));
  const start = Math.max(0, g.length - len - Math.round(0.05 * SR));
  let lp = 0, hp = 0, prev = 0;
  for (let i = 0; i < len; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const nz = (seed / 0x7fffffff) * 2 - 1;
    lp = lp * 0.75 + nz * 0.25; // remove hiss
    hp = lp - prev; // remove rumble
    prev = lp;
    const env = Math.pow(Math.sin((Math.PI * i) / len), 2);
    g[start + i] = hp * env * 0.045;
  }
}

// Captions: short phrases (≤ 6 words), timed within each sentence by character weight.
function buildCaptions(timeline) {
  const out = [];
  for (const seg of timeline) {
    const words = seg.text.split(/\s+/).filter(Boolean);
    const phrases = [];
    let cur = [];
    for (const w of words) {
      cur.push(w);
      const breakHere = cur.length >= 7 || (/[,;:—.!?]$/.test(w) && cur.length >= 4);
      if (breakHere) {
        phrases.push(cur.join(" "));
        cur = [];
      }
    }
    if (cur.length) {
      if (cur.length <= 2 && phrases.length) phrases[phrases.length - 1] += " " + cur.join(" ");
      else phrases.push(cur.join(" "));
    }
    const weight = (p) => p.replace(/[^a-z0-9]/gi, "").length + 2;
    const totalW = phrases.reduce((a, p) => a + weight(p), 0);
    let t = seg.start;
    for (const p of phrases) {
      const d = ((seg.end - seg.start) * weight(p)) / totalW;
      out.push({ text: p, start: +t.toFixed(3), end: +(t + d).toFixed(3) });
      t += d;
    }
  }
  return out;
}

function splitSentences(text) {
  // Split only where punctuation is followed by a space, so "cal.com" stays whole.
  const parts = String(text).replace(/\s+/g, " ").trim().split(/(?<=[.!?]["')\]]?)\s+(?=[A-Z0-9"'(])/);
  // Very long sentences are split at commas so the model keeps a natural cadence.
  const out = [];
  for (let p of parts.map((x) => x.trim()).filter(Boolean)) {
    while (p.split(" ").length > 38) {
      const idx = p.indexOf(", ", Math.floor(p.length / 2) - 40);
      if (idx < 0) break;
      out.push(p.slice(0, idx + 1));
      p = p.slice(idx + 2);
    }
    out.push(p);
  }
  return out;
}

function trimSilence(s, thr = 0.012) {
  let a = 0, b = s.length - 1;
  while (a < b && Math.abs(s[a]) < thr) a++;
  while (b > a && Math.abs(s[b]) < thr) b--;
  const pad = Math.round(0.03 * SR);
  return s.slice(Math.max(0, a - pad), Math.min(s.length, b + pad));
}

function concat(chunks) {
  const out = new Float32Array(chunks.reduce((a, c) => a + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function resampleIfNeeded(samples, rate) {
  if (rate === SR) return samples;
  const ratio = rate / SR;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio, i0 = Math.floor(x), f = x - i0;
    out[i] = samples[i0] * (1 - f) + (samples[i0 + 1] ?? samples[i0]) * f;
  }
  return out;
}

export function encodeWav(samples, rate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(Math.max(-1, Math.min(1, samples[i])) * 32767, 44 + i * 2);
  return buf;
}

function sayToSamples(text, voice, speed) {
  return new Promise(async (resolve, reject) => {
    const tmp = `${os.tmpdir()}/sitereel-say-${process.pid}-${Date.now()}.aiff`;
    const say = spawn("say", ["-v", voice, "-r", String(Math.round(175 * speed)), "-o", tmp, text]);
    say.on("error", reject);
    say.on("close", (code) => {
      if (code !== 0) return reject(new Error(`say exited ${code}`));
      const ff = spawn("ffmpeg", ["-v", "error", "-i", tmp, "-f", "f32le", "-ac", "1", "-ar", String(SR), "-"]);
      const bufs = [];
      ff.stdout.on("data", (d) => bufs.push(d));
      ff.on("close", async () => {
        await fs.rm(tmp, { force: true });
        const b = Buffer.concat(bufs);
        resolve(new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4)).slice());
      });
    });
  });
}
