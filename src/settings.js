// Settings and API keys.
// Inside a user context (withUserKeys), getSettings() returns only that user's own
// keys: there is no fallback to the global file or environment, so one person's
// video never runs on someone else's key. Outside any context (CLI scripts, startup)
// it falls back to data/settings.json and the environment, as before.
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "settings.json");
let settings = {};
try {
  settings = JSON.parse(fs.readFileSync(FILE, "utf8"));
} catch {}

const als = new AsyncLocalStorage();

// Run fn with these keys as "the" keys. null means: a user with no keys.
export function withUserKeys(keys, fn) {
  return als.run({ geminiKey: keys?.geminiKey || "", groqKey: keys?.groqKey || "", geminiModel: keys?.geminiModel || "", groqModel: keys?.groqModel || "" }, fn);
}
export const inUserContext = () => !!als.getStore();

export function getSettings() {
  const store = als.getStore();
  const geminiModel = settings.geminiModel || process.env.GEMINI_MODEL || "";
  const groqModel = settings.groqModel || process.env.GROQ_MODEL || "";
  if (store) return { geminiKey: store.geminiKey, groqKey: store.groqKey, geminiModel: store.geminiModel || geminiModel, groqModel: store.groqModel || groqModel };
  return {
    geminiKey: settings.geminiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "",
    groqKey: settings.groqKey || process.env.GROQ_API_KEY || "",
    geminiModel,
    groqModel,
  };
}

// Keys saved in data/settings.json before accounts existed (not env vars).
export const legacyKeys = () => ({ geminiKey: settings.geminiKey || "", groqKey: settings.groqKey || "" });

export function saveSettings(patch) {
  for (const k of ["geminiKey", "groqKey", "geminiModel", "groqModel"]) if (k in patch) settings[k] = String(patch[k] || "").trim();
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(settings, null, 2), { mode: 0o600 });
  return getSettings();
}

export const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : "");
