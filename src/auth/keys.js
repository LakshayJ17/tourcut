// Per-user AI keys (Gemini, Groq), encrypted at rest with AES-256-GCM.
// The server secret lives in data/secret.key (created on first run, mode 0600);
// each user's keys live in data/keys/<userId>.json (mode 0600). Raw keys never
// leave this module except to run that user's own jobs.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const SECRET_FILE = path.join(DATA, "secret.key");
const DIR = path.join(DATA, "keys");
const NAMES = ["gemini", "groq"];

function loadSecret() {
  fs.mkdirSync(DATA, { recursive: true });
  try {
    const b = Buffer.from(fs.readFileSync(SECRET_FILE, "utf8").trim(), "base64");
    if (b.length === 32) return b;
  } catch {}
  const b = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, b.toString("base64"), { mode: 0o600, flag: "wx" });
  return b;
}
let SECRET = null;
const secret = () => (SECRET ||= loadSecret());

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", secret(), iv);
  const ct = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}
function decrypt(box) {
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", secret(), Buffer.from(box.iv, "base64"));
    d.setAuthTag(Buffer.from(box.tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(box.ct, "base64")), d.final()]).toString("utf8");
  } catch {
    return ""; // wrong secret or tampered file: treat as no key
  }
}

const safeId = (id) => String(id || "").replace(/[^a-zA-Z0-9-]/g, "");
const fileOf = (userId) => path.join(DIR, `${safeId(userId)}.json`);
function read(userId) {
  try {
    return JSON.parse(fs.readFileSync(fileOf(userId), "utf8"));
  } catch {
    return { useKeys: true };
  }
}
function write(userId, rec) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const f = fileOf(userId);
  fs.writeFileSync(f + ".tmp", JSON.stringify(rec, null, 2), { mode: 0o600 });
  fs.renameSync(f + ".tmp", f);
}

export const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : "");

// Decrypted keys, for running this user's jobs only.
export function rawKeys(userId) {
  const r = read(userId);
  return { geminiKey: r.gemini ? decrypt(r.gemini) : "", groqKey: r.groq ? decrypt(r.groq) : "" };
}
// What a job or request should use: the user's keys if they opted in, otherwise none.
export function effectiveKeys(userId) {
  if (!userId) return { geminiKey: "", groqKey: "" };
  return read(userId).useKeys === false ? { geminiKey: "", groqKey: "" } : rawKeys(userId);
}
// Safe to send to the browser.
export function keyStatus(userId) {
  const r = read(userId);
  const k = rawKeys(userId);
  return { useKeys: r.useKeys !== false, gemini: mask(k.geminiKey), groq: mask(k.groqKey) };
}
export function hasAnyKey(userId) {
  const k = rawKeys(userId);
  return !!(k.geminiKey || k.groqKey);
}
export function setKey(userId, name, key) {
  if (!NAMES.includes(name)) throw new Error("Unknown provider");
  const r = read(userId);
  if (key) r[name] = encrypt(String(key).trim());
  else delete r[name];
  write(userId, r);
}
export function setUseKeys(userId, on) {
  const r = read(userId);
  r.useKeys = !!on;
  write(userId, r);
}
export function deleteKeys(userId) {
  fs.rmSync(fileOf(userId), { force: true });
}
