// Free local AI via Ollama (https://ollama.com). Tourcut starts the server
// itself when Ollama is installed, and can download the writing model.
import { spawn, execFileSync } from "node:child_process";

const HOST = process.env.OLLAMA_HOST || "http://127.0.0.1:11434";
export const RECOMMENDED_MODEL = process.env.OLLAMA_MODEL || "gemma3:12b";
const PREFERRED = [/gemma3:12b/, /gemma3:27b/, /qwen3(-vl)?:(8|14)b/, /qwen2\.5:(7|14)b/, /llama3\.1:8b/, /mistral-nemo/, /gemma3/, /qwen/, /llama/];

export const pullState = { active: false, model: "", completed: 0, total: 0, status: "", error: "" };

export function ollamaInstalled() {
  try {
    execFileSync("which", ["ollama"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export async function ollamaStatus() {
  try {
    const r = await fetch(`${HOST}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    const models = (j.models || []).map((m) => m.name).filter((n) => !/embed/i.test(n));
    return { installed: true, running: true, available: models.length > 0, models, best: bestModel(models), recommended: RECOMMENDED_MODEL, pull: pullState };
  } catch {
    return { installed: ollamaInstalled(), running: false, available: false, models: [], best: null, recommended: RECOMMENDED_MODEL, pull: pullState };
  }
}

function bestModel(models) {
  if (process.env.OLLAMA_MODEL && models.includes(process.env.OLLAMA_MODEL)) return process.env.OLLAMA_MODEL;
  for (const re of PREFERRED) {
    const m = models.find((x) => re.test(x));
    if (m) return m;
  }
  return models[0] || null;
}

// Start `ollama serve` in the background if Ollama is installed but not running.
export async function ensureOllama() {
  const st = await ollamaStatus();
  if (st.running || !st.installed) return st;
  const p = spawn("ollama", ["serve"], { detached: true, stdio: "ignore" });
  p.unref();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const s = await ollamaStatus();
    if (s.running) return s;
  }
  return ollamaStatus();
}

// Download a model, tracking progress for the UI.
export async function pullModel(model = RECOMMENDED_MODEL) {
  if (pullState.active) return;
  Object.assign(pullState, { active: true, model, completed: 0, total: 0, status: "starting", error: "" });
  try {
    await ensureOllama();
    const r = await fetch(`${HOST}/api/pull`, { method: "POST", body: JSON.stringify({ model, stream: true }) });
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const j = JSON.parse(line);
        if (j.error) throw new Error(j.error);
        pullState.status = j.status || pullState.status;
        if (j.total) Object.assign(pullState, { total: j.total, completed: j.completed || 0 });
      }
    }
    pullState.status = "success";
  } catch (e) {
    pullState.error = e.message;
  } finally {
    pullState.active = false;
  }
}

// JSON chat call used by the AI writer.
export function ollamaChat(model) {
  return async ({ system, user, schema, final }) => {
    const r = await fetch(`${HOST}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        format: schema,
        keep_alive: final ? 0 : "5m", // free the RAM before rendering
        options: { temperature: 0.75, top_p: 0.92, num_ctx: 12288, repeat_penalty: 1.08 },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    if (!r.ok) throw new Error(`Ollama HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    return JSON.parse(j.message.content);
  };
}
