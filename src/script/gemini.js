// Google Gemini (free tier via https://aistudio.google.com/apikey). Sees screenshots.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

// When a key's free quota runs out, remember it (by a hash of the key, in memory)
// so the studio can say which writer is really in use and "Auto" skips Gemini
// instead of trying it on every video. Daily quotas reset at midnight Pacific.
const resting = new Map(); // key hash -> time Gemini should answer again
const keyId = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);
function nextPacificMidnight() {
  const now = new Date();
  const la = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const m = new Date(la);
  m.setHours(24, 0, 0, 0);
  return m.getTime() + (now - la);
}
export const geminiRestingUntil = (key) => (key && resting.get(keyId(key)) > Date.now() ? resting.get(keyId(key)) : 0);
export function noteGemini(key, ok, quota = false) {
  if (!key) return;
  if (ok) resting.delete(keyId(key));
  else resting.set(keyId(key), quota ? nextPacificMidnight() : Date.now() + 15 * 60e3);
}

const API = "https://generativelanguage.googleapis.com/v1beta";
let cache = { key: "", models: null };

export async function geminiModels(key) {
  if (!key) return [];
  if (cache.key === key && cache.models) return cache.models;
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Gemini key rejected (${r.status})`);
  const j = await r.json();
  const models = (j.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /^gemini-/.test(n) && !/(tts|image|embedding|audio|live|vision|thinking-exp|learnlm|robotics|computer)/.test(n));
  cache = { key, models };
  return models;
}

const ver = (n) => parseFloat((n.match(/gemini-(\d+(\.\d+)?)/) || [])[1] || 0);
const score = (n) => ver(n) * 10 + (/flash/.test(n) ? 3 : /pro/.test(n) ? 1 : 0) - (/lite/.test(n) ? 2 : 0) - (/preview|exp/.test(n) ? 1.5 : 0) - (/-\d{3}$/.test(n) ? 0.2 : 0);

// Newest stable Flash (free-tier friendly), then Pro, then anything.
export function pickGeminiModel(models, preferred) {
  if (preferred && models.includes(preferred)) return preferred;
  return [...models].sort((a, b) => score(b) - score(a))[0];
}

// Which models actually answer right now? On the free tier some hang, some are
// overloaded and Pro often has no quota. A tiny request to the best candidates
// in parallel; the ones that answer are used in order of preference.
let probeCache = { key: "", at: 0, models: [] };
export async function workingGeminiModels(key, preferred) {
  if (probeCache.key === key && Date.now() - probeCache.at < 20 * 60 * 1000 && probeCache.models.length) return probeCache.models;
  const all = await geminiModels(key);
  const cands = [...new Set([preferred, ...[...all].filter((n) => /flash|pro/.test(n) && !/omni|transcribe|nano|customtools/.test(n)).sort((a, b) => score(b) - score(a))].filter((m) => m && all.includes(m)))].slice(0, 10);
  const results = await Promise.all(
    cands.map(async (model) => {
      const t = Date.now();
      try {
        const r = await fetch(`${API}/models/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: 'Reply with JSON {"ok":true}' }] }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: 20 } }),
          signal: AbortSignal.timeout(15000),
        });
        if (r.status === 429) return { model, quota: true };
        return r.ok ? { model, ms: Date.now() - t } : null;
      } catch {
        return null;
      }
    }),
  );
  const ok = results.filter((r) => r && !r.quota).map((r) => r.model); // keep preference order
  if (!ok.length) noteGemini(key, false, results.some((r) => r?.quota));
  probeCache = { key, at: Date.now(), models: ok };
  return ok;
}

export function geminiChat({ key, models, capture, outDir, log = () => {} }) {
  if (typeof models === "string") models = [models];
  let order = [...models];
  return async ({ system, user, schema, images }) => {
    const parts = [];
    if (images && capture) {
      for (const p of capture.pages) {
        for (const s of p.id === "p0" ? p.shots.slice(0, 5) : p.shots.slice(0, 1)) {
          const data = (await fs.readFile(path.join(outDir, s.file))).toString("base64");
          parts.push({ text: `Screenshot of ${p.url} at y=${s.y}:` }, { inline_data: { mime_type: "image/jpeg", data } });
        }
      }
    }
    parts.push({ text: `${user}\n\nRespond with JSON only, matching this JSON Schema:\n${JSON.stringify(schema)}` });
    const body = JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts }],
      generationConfig: { temperature: 0.8, topP: 0.95, responseMimeType: "application/json", maxOutputTokens: 8192 },
    });
    let lastErr = new Error("no Gemini model answered");
    let quotaHits = 0;
    // Try each working model; a hang, overload or quota error moves on to the next one.
    for (const model of [...order]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await fetch(`${API}/models/${model}:generateContent`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body, signal: AbortSignal.timeout(100000) });
          if (r.status === 503 && attempt === 0) {
            await new Promise((res) => setTimeout(res, 3000));
            continue;
          }
          if (!r.ok) throw new Error(`${model}: ${r.status} ${(await r.text()).slice(0, 120)}`);
          const j = await r.json();
          const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
          if (!text) throw new Error(`${model} returned no text (${j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || "unknown"})`);
          const out = parseJSON(text);
          order = [model, ...order.filter((m) => m !== model)]; // stick with what works
          noteGemini(key, true);
          return out;
        } catch (e) {
          lastErr = e;
          if (/: 429 /.test(e.message)) quotaHits++;
          if (/JSON/.test(e.message) && attempt === 0) continue; // malformed output: one retry
          log(`[dev] Gemini ${model} didn't answer (${e.message.split("\n")[0].slice(0, 80)}), trying another model`);
          break;
        }
      }
    }
    noteGemini(key, false, quotaHits === order.length);
    throw lastErr;
  };
}

export function parseJSON(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    return JSON.parse(t.slice(a, b + 1));
  }
}
