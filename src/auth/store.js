// Accounts and sessions, stored locally in data/users.json (mode 0600).
// Passwords: scrypt with a random salt. Sessions: random tokens (only a hash is stored).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "data", "users.json");
const SESSION_DAYS = 30;
export const DEFAULT_DAILY_LIMIT = 10;
// Space each person gets for their videos, in GB (STORAGE_LIMIT_GB in .env changes the default).
export const DEFAULT_STORAGE_GB = Number(process.env.STORAGE_LIMIT_GB) > 0 ? Number(process.env.STORAGE_LIMIT_GB) : 5;

let db = { users: [], sessions: [] };
let loadedAt = 0;
const mtime = () => {
  try {
    return fs.statSync(FILE).mtimeMs;
  } catch {
    return 0;
  }
};
// Reload if the file changed on disk (the admin command-line tool writes to it
// while the server is running), so neither side overwrites the other.
function sync() {
  const m = mtime();
  if (m === loadedAt) return;
  try {
    db = { users: [], sessions: [], ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
  } catch {}
  loadedAt = m;
}
sync();

function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  loadedAt = mtime();
}

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
export const normEmail = (e) => String(e || "").trim().toLowerCase();
const SCRYPT = { N: 16384, r: 8, p: 1 };

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 64, SCRYPT);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}
const DUMMY = hashPassword(crypto.randomBytes(12).toString("hex"));
function checkPassword(pw, stored) {
  const [, saltHex, hashHex] = String(stored || "").split("$");
  if (!saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, "hex");
  const got = crypto.scryptSync(String(pw), Buffer.from(saltHex, "hex"), want.length, SCRYPT);
  return crypto.timingSafeEqual(want, got);
}
export function validatePassword(pw) {
  if (typeof pw !== "string" || pw.length < 8) return "Use at least 8 characters for the password.";
  if (pw.length > 200) return "That password is too long.";
  return null;
}

export const publicUser = (u) =>
  u && { id: u.id, email: u.email, role: u.role, disabled: !!u.disabled, dailyLimit: u.dailyLimit ?? null, storageGB: u.storageGB ?? null, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null };

export const listUsers = () => (sync(), db.users);
export const findUser = (id) => (sync(), db.users.find((u) => u.id === id) || null);
export const findByEmail = (email) => (sync(), db.users.find((u) => u.email === normEmail(email)) || null);
export const firstAdmin = () => (sync(), db.users.find((u) => u.role === "admin" && !u.disabled) || db.users.find((u) => u.role === "admin") || null);

// Sign-ups are always regular users. Admins are made only from the command line
// on the machine running Tourcut (npm run admin), never through the website.
// An account made with "Sign in with Google" (googleSub set) has no password,
// so logging in to it with a password simply never matches.
export function createUser(email, password, { role = "user", googleSub } = {}) {
  sync();
  email = normEmail(email);
  if (!EMAIL_RE.test(email) || email.length > 254) throw new Error("That doesn't look like an email address.");
  const bad = googleSub ? null : validatePassword(password);
  if (bad) throw new Error(bad);
  if (findByEmail(email)) throw new Error("There's already an account with that email. Try logging in.");
  const user = {
    id: crypto.randomUUID(),
    email,
    password: googleSub ? "" : hashPassword(password),
    role: role === "admin" ? "admin" : "user",
    dailyLimit: null, // null = default
    createdAt: new Date().toISOString(),
  };
  if (googleSub) user.googleSub = String(googleSub);
  db.users.push(user);
  save();
  return user;
}

export function verifyLogin(email, password) {
  sync();
  const u = findByEmail(email);
  // Always spend the scrypt time, so response timing doesn't reveal which emails exist.
  const ok = checkPassword(password, u?.password || DUMMY);
  return u && ok ? u : null;
}

export function updateUser(id, patch) {
  sync();
  const u = findUser(id);
  if (!u) return null;
  if ("role" in patch && ["admin", "user"].includes(patch.role)) u.role = patch.role;
  if ("disabled" in patch) {
    u.disabled = !!patch.disabled;
    if (u.disabled) db.sessions = db.sessions.filter((s) => s.userId !== id);
  }
  if ("dailyLimit" in patch) u.dailyLimit = patch.dailyLimit === null || patch.dailyLimit === "" ? null : Math.max(0, Math.min(1000, Math.round(Number(patch.dailyLimit) || 0)));
  if ("storageGB" in patch) u.storageGB = patch.storageGB === null || patch.storageGB === "" ? null : Math.max(0.1, Math.min(10000, Number(patch.storageGB) || 0.1));
  if ("lastLoginAt" in patch) u.lastLoginAt = patch.lastLoginAt;
  if ("googleSub" in patch && patch.googleSub) u.googleSub = String(patch.googleSub);
  save();
  return u;
}
export function changePassword(id, current, next) {
  sync();
  const u = findUser(id);
  if (!u || !checkPassword(current, u.password)) throw new Error("Your current password isn't right.");
  const bad = validatePassword(next);
  if (bad) throw new Error(bad);
  u.password = hashPassword(next);
  save();
}
export function checkUserPassword(id, pw) {
  sync();
  const u = findUser(id);
  return !!u && checkPassword(pw, u.password);
}

export function deleteUser(id) {
  sync();
  db.users = db.users.filter((u) => u.id !== id);
  db.sessions = db.sessions.filter((s) => s.userId !== id);
  save();
}

// Bytes this person may keep. Admins have no limit.
export function storageLimitOf(u) {
  if (!u) return 0;
  if (u.role === "admin") return Infinity;
  return (u.storageGB ?? DEFAULT_STORAGE_GB) * 1e9;
}
export function dailyLimitOf(u) {
  if (!u) return 0;
  if (u.role === "admin") return Infinity;
  return u.dailyLimit ?? DEFAULT_DAILY_LIMIT;
}

// ---------- sessions ----------
export function createSession(userId) {
  sync();
  const token = crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  db.sessions = db.sessions.filter((s) => s.expires > now);
  db.sessions.push({ hash: sha(token), userId, created: now, expires: now + SESSION_DAYS * 864e5 });
  save();
  return { token, maxAge: SESSION_DAYS * 86400 };
}
export function userForToken(token) {
  sync();
  if (!token) return null;
  const h = sha(token);
  const s = db.sessions.find((x) => x.hash === h);
  if (!s || s.expires < Date.now()) return null;
  const u = findUser(s.userId);
  if (!u || u.disabled) return null;
  return u;
}
export function destroySession(token) {
  sync();
  if (!token) return;
  const h = sha(token);
  db.sessions = db.sessions.filter((s) => s.hash !== h);
  save();
}
export function destroyOtherSessions(userId, keepToken) {
  sync();
  const h = keepToken ? sha(keepToken) : "";
  db.sessions = db.sessions.filter((s) => s.userId !== userId || s.hash === h);
  save();
}
export const sessionCount = () => db.sessions.filter((s) => s.expires > Date.now()).length;

// ---------- login rate limiting (in memory) ----------
const attempts = new Map(); // key -> [timestamps]
const WINDOW = 15 * 60 * 1000, MAX = 10;
export function rateLimited(key) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < WINDOW);
  attempts.set(key, list);
  return list.length >= MAX;
}
export function noteFailure(key) {
  const list = attempts.get(key) || [];
  list.push(Date.now());
  attempts.set(key, list);
}
export const clearFailures = (key) => attempts.delete(key);
