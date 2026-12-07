// Gemini text-to-speech: expressive, directable voices (free tier with a Gemini
// key from aistudio.google.com/apikey). The whole line is performed in one take
// with a director's note, so intonation and emphasis sound like real narration
// rather than sentence-by-sentence reading.
import { getSettings } from "./settings.js";
import crypto from "node:crypto";

const API = "https://generativelanguage.googleapis.com/v1beta";
// 3.1 speaks at a natural pace; 3.8 tends to drawl, so it is the last resort.
const MODELS = ["gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts", "gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"];

// Prebuilt voices (Google's own descriptions).
export const GEMINI_VOICES = [
  ["Charon", "Informative, grounded"], ["Puck", "Upbeat, lively"], ["Kore", "Firm, confident"], ["Achird", "Friendly, warm"],
  ["Sulafat", "Warm, inviting"], ["Algieba", "Smooth, polished"], ["Iapetus", "Clear, steady"], ["Aoede", "Breezy, light"],
  ["Gacrux", "Mature, assured"], ["Sadaltager", "Knowledgeable"], ["Zephyr", "Bright, energetic"], ["Despina", "Smooth, calm"],
  ["Enceladus", "Breathy, intimate"], ["Callirrhoe", "Easy-going"], ["Vindemiatrix", "Gentle"], ["Fenrir", "Excitable, bold"],
  ["Orus", "Firm, direct"], ["Leda", "Youthful"], ["Schedar", "Even, measured"], ["Algenib", "Gravelly, textured"],
].map(([name, desc]) => ({ id: `gemini:${name}`, name, desc, gender: "", group: "Gemini voices (most natural)" }));

export const geminiVoicesReady = () => !!getSettings().geminiKey;

let working = null; // the model that answered last
const exhausted = new Map(); // key fingerprint + model -> time its quota should be back
const fp = (key) => crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 12);
const slot = (key, model) => `${fp(key)}:${model}`;
// When every voice model is used up for this person's key: the time it should be back, else 0.
export function voiceRestingUntil() {
  const key = getSettings().geminiKey;
  if (!key) return 0;
  const t = MODELS.map((m) => exhausted.get(slot(key, m)) || 0);
  return t.every((x) => x > Date.now()) ? Math.min(...t) : 0;
}
const STYLE = {
  confident: "a confident, warm founder showing their product to a smart friend",
  friendly: "a friendly, relaxed person casually telling a friend about something they love, a little playful",
  premium: "a calm, understated narrator of a premium brand film, unhurried, with space between thoughts",
  energetic: "an upbeat, energetic launch-day host, bright but never shouty or salesy",
};

// Returns { samples: Float32Array (24 kHz mono), model }.
// The prompt is deliberately short: one sentence of direction, then the words.
// Anything longer (notes, context lines, labels) risks being read aloud.
const direction = (tone) =>
  `Read this product video narration aloud as ${STYLE[tone] || STYLE.confident}, with lively, natural intonation and a short breath between paragraphs:`;

export async function geminiSpeak(text, voiceName, { tone = "confident" } = {}) {
  return speakPrompt(`${direction(tone)}\n\n${text}`, voiceName);
}

// The whole script in one take: one request per video (the free tier allows only
// a few a day), and the narrator performs it as one continuous story.
export async function geminiSpeakScript(lines, voiceName, { tone = "confident" } = {}) {
  return speakPrompt(`${direction(tone)}\n\n${lines.join("\n\n")}`, voiceName, 240000);
}

async function speakPrompt(prompt, voiceName, timeout = 90000) {
  const key = getSettings().geminiKey;
  if (!key) throw new Error("no Gemini key");
  const order = (working ? [working, ...MODELS.filter((m) => m !== working)] : MODELS).filter((m) => !(exhausted.get(slot(key, m)) > Date.now()));
  let lastErr = Object.assign(new Error("Gemini's free voice quota is used up for today"), { quota: true });
  for (const model of order) {
    try {
      const r = await fetch(`${API}/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        signal: AbortSignal.timeout(timeout),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
        }),
      });
      if (!r.ok) {
        const body = await r.text();
        // Free tier: a handful of voice requests per model per day. Don't keep asking.
        if (r.status === 429) exhausted.set(slot(key, model), Date.now() + (/PerDay/i.test(body) ? 6 * 3600e3 : 90e3));
        throw new Error(`${model} ${r.status}: ${body.slice(0, 120)}`);
      }
      const j = await r.json();
      const part = (j.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData)?.inlineData;
      if (!part) throw new Error(`${model} returned no audio`);
      working = model;
      return { samples: decode(Buffer.from(part.data, "base64"), part.mimeType || ""), model };
    } catch (e) {
      lastErr = e;
      if (/\b429\b/.test(e.message)) lastErr.quota = true;
    }
  }
  throw lastErr;
}

// audio/wav (with header) or raw 16-bit PCM at 24 kHz → Float32.
function decode(buf, mime) {
  let off = 0, rate = 24000;
  if (/wav/i.test(mime) || buf.toString("ascii", 0, 4) === "RIFF") {
    rate = buf.readUInt32LE(24);
    let p = 12;
    while (p + 8 <= buf.length) {
      const id = buf.toString("ascii", p, p + 4), len = buf.readUInt32LE(p + 4);
      if (id === "data") { off = p + 8; break; }
      p += 8 + len;
    }
  } else {
    const m = /rate=(\d+)/.exec(mime);
    if (m) rate = Number(m[1]);
  }
  const n = Math.floor((buf.length - off) / 2);
  let out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(off + i * 2) / 32768;
  if (rate !== 24000) {
    const r = rate / 24000, m2 = Math.floor(n / r), o2 = new Float32Array(m2);
    for (let j = 0; j < m2; j++) { const p = j * r, i = Math.floor(p), f = p - i; o2[j] = (out[i] || 0) * (1 - f) + (out[i + 1] || 0) * f; }
    out = o2;
  }
  return out;
}
