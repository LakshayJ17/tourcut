// Groq (free tier via https://console.groq.com/keys). Very fast open models.
import { parseJSON } from "./gemini.js";

const API = "https://api.groq.com/openai/v1";
let cache = { key: "", models: null };
const PREFERRED = [/kimi-k2/, /gpt-oss-120b/, /llama-4-maverick/, /llama-3\.3-70b/, /qwen3-32b/, /deepseek-r1-distill-llama-70b/, /gpt-oss-20b/, /llama-4-scout/, /70b/];

export async function groqModels(key) {
  if (!key) return [];
  if (cache.key === key && cache.models) return cache.models;
  const r = await fetch(`${API}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Groq key rejected (${r.status})`);
  const j = await r.json();
  const models = (j.data || []).filter((m) => m.active !== false).map((m) => m.id).filter((id) => !/whisper|tts|guard|playai|orpheus|compound|prompt-guard/i.test(id));
  cache = { key, models };
  return models;
}

export function pickGroqModel(models, preferred) {
  if (preferred && models.includes(preferred)) return preferred;
  for (const re of PREFERRED) {
    const m = models.find((x) => re.test(x));
    if (m) return m;
  }
  return models[0];
}

export function groqChat({ key, model }) {
  return async ({ system, user, schema }) => {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(`${API}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          temperature: 0.8,
          top_p: 0.95,
          max_tokens: 6000,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: `${user}\n\nRespond with a JSON object only, matching this JSON Schema:\n${JSON.stringify(schema)}` },
          ],
        }),
        signal: AbortSignal.timeout(120000),
      });
      if (r.status === 429 || r.status >= 500) {
        lastErr = new Error(`Groq ${r.status} (rate limit or busy)`);
        const wait = Number(r.headers.get("retry-after")) || 4 * (attempt + 1);
        await new Promise((res) => setTimeout(res, Math.min(wait, 20) * 1000));
        continue;
      }
      if (!r.ok) throw new Error(`Groq ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const j = await r.json();
      return parseJSON(j.choices[0].message.content.replace(/<think>[\s\S]*?<\/think>/g, ""));
    }
    throw lastErr;
  };
}
