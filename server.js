// Tourcut — paste a URL, get a polished explainer video. Runs 100% locally.
import express from "express";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { runJob, produce, TONES, keepVersion } from "./src/pipeline.js";
import { VOICES, ORIGINALS, VOICE_FX, warmUpVoice, synthesize, processVoice, isValidVoice } from "./src/voice.js";
import { MOODS, listUserTracks } from "./src/music.js";
import { FORMATS } from "./src/render.js";
import { writerStatus } from "./src/script/index.js";
import { humanize, noDashes } from "./src/script/style.js";
import { ensureOllama, pullModel, ollamaStatus, RECOMMENDED_MODEL } from "./src/script/ollama.js";
import { geminiModels, pickGeminiModel } from "./src/script/gemini.js";
import { groqModels, pickGroqModel } from "./src/script/groq.js";
import { getSettings, saveSettings, withUserKeys, legacyKeys } from "./src/settings.js";
import * as auth from "./src/auth/store.js";
import * as userKeys from "./src/auth/keys.js";
import * as storage from "./src/storage.js";
import { assertPublicUrl } from "./src/net-guard.js";
import { noteShape } from "./src/script/llm.js";
import * as feedback from "./src/feedback.js";
import * as director from "./src/director.js";
import { voiceRestingUntil } from "./src/gemini-tts.js";

const root = path.dirname(fileURLToPath(import.meta.url));
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));
const OUT = path.join(root, "output");
const MUSIC = path.join(root, "music");
const PORT = Number(process.env.PORT) || 3000;
await fs.mkdir(OUT, { recursive: true });
await fs.mkdir(MUSIC, { recursive: true });

const app = express();
// The server only listens on this machine; on a real server a web front (Caddy, nginx) passes
// visitors in and says who they are. Trust only that local front, so each visitor's own address
// (for sign-in limits and view counts) and HTTPS are seen correctly, and nobody else can claim either.
app.set("trust proxy", "loopback");
// Cookies are HTTPS-only when the site is served over HTTPS.
const secureFlag = (res) => (res.req?.secure ? "; Secure" : "");
app.disable("x-powered-by");
const PUBLIC = path.join(root, "public");

// ---------- security headers ----------
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
  next();
});
// Feedback can carry a few screenshots, so it gets a bigger limit than everything else.
const bigJson = express.json({ limit: "16mb" });
const smallJson = express.json({ limit: "2mb" });
app.use((req, res, next) => (req.path === "/api/feedback" ? bigJson : smallJson)(req, res, next));

// ---------- sessions ----------
const COOKIE = "tourcut_session";
// The name before the rename to Tourcut: still accepted, and swapped for the new name.
const OLD_COOKIE = "sitereel_session";
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}
function setSessionCookie(res, token, maxAge) {
  res.setHeader("Set-Cookie", `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureFlag(res)}`);
}
const clearSessionCookie = (res) => res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag(res)}`);
app.use((req, res, next) => {
  req.token = readCookie(req, COOKIE);
  if (!req.token && (req.token = readCookie(req, OLD_COOKIE))) {
    req.user = auth.userForToken(req.token);
    if (req.user) {
      res.append("Set-Cookie", `${COOKIE}=${encodeURIComponent(req.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${secureFlag(res)}`);
      res.append("Set-Cookie", `${OLD_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag(res)}`);
    }
    return next();
  }
  req.user = auth.userForToken(req.token);
  next();
});
// CSRF: cookies are SameSite=Lax and every state-changing API call must be JSON
// (a cross-site form can't send that content type without a CORS preflight).
app.use("/api", (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return res.status(415).json({ error: "Expected a JSON request" });
  next();
});
const isAdmin = (u) => u?.role === "admin";
function requireUser(req, res, next) {
  if (req.user) return next();
  if (req.path.startsWith("/api/") || req.originalUrl.startsWith("/api/") || req.originalUrl.startsWith("/output/")) return res.status(401).json({ error: "Please log in" });
  res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
}
function requireAdmin(req, res, next) {
  if (!req.user) return requireUser(req, res, next);
  if (isAdmin(req.user)) return next();
  if (req.originalUrl.startsWith("/api/")) return res.status(403).json({ error: "Admins only" });
  res.status(403).sendFile(path.join(PUBLIC, "403.html"));
}

// ---------- pages ----------
// Pages are sent with their own .css/.js links stamped with each file's last change
// (app.css?v=…), so after an update every browser loads the new files instead of a
// copy it kept from before, with no manual reload needed.
const stamped = new Map(); // file -> { key, html }
async function stampLinks(file) {
  const full = path.join(PUBLIC, file);
  const html = await fs.readFile(full, "utf8");
  const refs = [...new Set([...html.matchAll(/(?:href|src)="\/([\w-][\w./-]*\.(?:css|js))"/g)].map((m) => m[1]))];
  const times = await Promise.all([full, ...refs.map((r) => path.join(PUBLIC, r))].map((f) => fs.stat(f).then((s) => s.mtimeMs, () => 0)));
  const key = times.join(",");
  const hit = stamped.get(file);
  if (hit?.key === key) return hit.html;
  let out = html;
  refs.forEach((r, i) => {
    const v = Math.round(times[i + 1]).toString(36);
    out = out.replaceAll(`="/${r}"`, `="/${r}?v=${v}"`);
  });
  stamped.set(file, { key, html: out });
  return out;
}
const page = (file) => async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-cache").type("html").send(await stampLinks(file));
  } catch (e) { next(e); }
};
app.get("/", page("landing.html"));
app.get("/login", (req, res) => (req.user ? res.redirect("/app") : page("login.html")(req, res)));
app.get("/signup", (req, res) => (req.user ? res.redirect("/app") : page("signup.html")(req, res)));
app.get(["/app", "/app/v/:id"], requireUser, page("app.html"));
app.get("/dashboard", requireUser, page("dashboard.html"));
app.get("/admin", requireAdmin, page("admin.html"));
app.get(["/index.html", "/app.html", "/admin.html", "/dashboard.html"], (req, res) => res.redirect("/"));
app.use(express.static(PUBLIC, { index: false }));

// ---------- jobs ----------
const jobs = new Map();
const listeners = new Map(); // id -> Set(res)
const queue = [];
// How many videos are made at the same time (each uses its own browser and video encoder).
const PARALLEL = Math.min(4, Math.max(1, Number(process.env.RENDER_PARALLEL) || 2));
let running = 0;

// Jobs made before accounts existed (or whose owner is gone) belong to the first admin.
const ownerOf = (j) => (j.owner && auth.findUser(j.owner) ? j.owner : auth.firstAdmin()?.id || null);
// Privacy: only the person who made a video can see it. Admins included.
const canSee = (u, j) => !!u && !!j && ownerOf(j) === u.id;
function videosToday(userId) {
  const d = new Date();
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
  // Videos that failed or were stopped don't count: the person got nothing for them.
  return [...jobs.values()].filter((j) => ownerOf(j) === userId && j.status !== "failed" && j.status !== "stopped" && (j.createdAt || "") >= start).length;
}
const PUBLIC_FIELDS = ["stopRequested", "stoppedAt", "id", "url", "title", "status", "stage", "progress", "logs", "shots", "storyboard", "video", "duration", "options", "brand", "error", "createdAt", "updatedAt", "version", "queuePos", "direction", "share", "brandKit", "shotFormat"];
const pub = (j) => ({
  ...Object.fromEntries(PUBLIC_FIELDS.map((k) => [k, j[k]])),
  eta: etaFor(j),
  // the version history, newest first, without the stored scripts
  versions: (j.versions || []).map((v) => ({ v: v.v, at: v.at, duration: v.duration })).reverse(),
});

// ---------- time estimates ----------
// Work for a video grows with its length, its pixel count and its frame rate.
// Past full runs give seconds per unit of work on this machine; a running job
// blends that with its own progress, leaning on progress as it gets further.
const workUnits = (o = {}) => {
  const res = Number(o.resolution) || 1080;
  return ((Number(o.length) || 60) / 60) * (0.35 + 0.65 * (res / 1080) ** 2) * (0.5 + 0.5 * ((Number(o.fps) || 30) / 30)) * (o.liveCapture ? 1.25 : 1);
};
let spuCache = { at: 0, v: 0 };
function secondsPerUnit() {
  if (Date.now() - spuCache.at < 60000) return spuCache.v;
  const r = [...jobs.values()].filter((j) => j.makeSeconds > 20).map((j) => j.makeSeconds / workUnits(j.options)).sort((a, b) => a - b);
  spuCache = { at: Date.now(), v: r.length ? r[Math.floor(r.length / 2)] : 200 };
  return spuCache.v;
}
// A run that stops for script review only covers the visit and the script.
const runShare = (j, kind) => (kind === "full" ? (j.options?.review ? 0.35 : 1) : 0.6);
const runEnd = (j, kind) => (kind === "full" && j.options?.review ? 0.3 : 1);
const expectedSeconds = (j, kind = j.runKind || "full") => secondsPerUnit() * workUnits(j.options) * runShare(j, kind);
function remainingSeconds(j) {
  if (j.status !== "running") return expectedSeconds(j);
  const elapsed = (Date.now() - (j.runStartedAt || Date.now())) / 1000;
  const p0 = j.runStartProgress || 0;
  const p = Math.min(1, Math.max(0, ((j.progress || 0) - p0) / (runEnd(j, j.runKind || "full") - p0 || 1)));
  const byPlan = Math.max(0, expectedSeconds(j) - elapsed);
  const byProgress = p > 0.02 ? (elapsed / p) * (1 - p) : byPlan;
  const w = Math.min(1, Math.max(0, (p - 0.1) / 0.5));
  return Math.max(10 * (1 - p), w * byProgress + (1 - w) * byPlan);
}
function etaFor(j) {
  if (j.status === "running") return Math.round(remainingSeconds(j) / 5) * 5;
  if (j.status !== "queued") return null;
  const ahead = queue.slice(0, Math.max(0, (j.queuePos || 1) - 1)).reduce((a, q) => a + expectedSeconds(q.job, q.kind), 0);
  // Up to PARALLEL videos are made at once, so the work ahead is shared between them.
  const busyNow = [...jobs.values()].filter((x) => x.status === "running").reduce((a, x) => a + remainingSeconds(x), 0);
  return Math.round(((busyNow + ahead) / PARALLEL + expectedSeconds(j)) / 5) * 5;
}

async function persist(job) {
  job.updatedAt = new Date().toISOString();
  const { dir, ...rest } = job;
  await fs.writeFile(path.join(job.dir, "job.json"), JSON.stringify(rest, null, 2));
  storage.syncMeta(job); // keeps the cloud copy's details (title, share link) current
}
function broadcast(job) {
  const set = listeners.get(job.id);
  if (!set) return;
  const msg = `data: ${JSON.stringify(pub(job))}\n\n`;
  for (const res of set) res.write(msg);
}
function touch(job) {
  broadcast(job);
  persist(job).catch(() => {});
}

// Optional cloud copy: check it's reachable, and bring back videos that are in
// the bucket but not on this machine (new machine, cleared disk).
if (storage.cloudEnabled()) {
  const check = await storage.cloudCheck();
  if (check.ok) {
    console.log(`Cloud storage: connected to ${process.env.STORAGE_BUCKET}`);
    try {
      const n = await storage.restoreFromCloud(OUT);
      if (n) console.log(`Cloud storage: brought back ${n} video(s) from the cloud copy`);
    } catch (e) {
      console.error(`[dev] Cloud storage: restore failed: ${e.message.split("\n")[0].slice(0, 160)}`);
    }
  } else console.error(`[dev] Cloud storage: can't reach the bucket: ${check.reason}`);
}

// Load past jobs. Videos that were still being made when the server stopped
// are picked up again below (in the order they were started), at most twice.
const interrupted = [];
for (const dir of await storage.listJobDirs(OUT)) {
  try {
    const j = JSON.parse(await fs.readFile(path.join(dir, "job.json"), "utf8"));
    j.dir = dir;
    if (j.status === "running" || j.status === "queued") interrupted.push(j);
    jobs.set(j.id, j);
  } catch {}
}

function enqueue(job, kind) {
  job.status = "queued";
  queue.push({ job, kind });
  queue.forEach((q, i) => (q.job.queuePos = i + 1));
  touch(job);
  pump();
}

function pump() {
  while (running < PARALLEL && queue.length) {
    const next = queue.shift();
    queue.forEach((q, i) => {
      q.job.queuePos = i + 1;
      touch(q.job);
    });
    running++;
    runOne(next).finally(() => {
      running--;
      pump();
    });
  }
}

async function runOne({ job, kind }) {
  job.queuePos = 0;
  job.status = "running";
  job.error = undefined;
  job.runKind = kind;
  job.runStartedAt = Date.now();
  job.runStartProgress = job.progress || 0;
  const startedAt = Date.now();
  job.stopRequested = false;
  job.stoppedAt = undefined;
  // The pipeline reports progress constantly; a stop request ends the run at its next report.
  const halt = () => {
    if (job.stopRequested) throw new StoppedError();
  };
  const ctx = {
    musicDir: MUSIC,
    log: (m) => {
      halt();
      console.log(`[${job.id.slice(0, 6)}] ${m}`);
      // "[dev]" messages are technical details for the server console only.
      if (m.startsWith("[dev] ")) return;
      job.logs = [...(job.logs || []), { t: Date.now(), m }].slice(-300);
      touch(job);
    },
    stage: (s, p) => {
      halt();
      job.stage = s;
      if (p != null) job.progress = p;
      touch(job);
    },
    progress: (p) => {
      halt();
      if (Math.abs(p - (job.progress || 0)) >= 0.004) {
        job.progress = p;
        broadcast(job);
      }
    },
    save: () => (halt(), touch(job)),
  };
  try {
    // The job runs with its owner's own AI keys (or none); see src/settings.js.
    const result = await withUserKeys(userKeys.effectiveKeys(ownerOf(job)), () => (kind === "full" ? runJob(job, ctx) : produce(job, null, ctx)));
    job.stopRequested = false; // finished before the stop took effect: keep the result
    // Last check before the person sees it: if a shot came out blank anyway, it's fixed and
    // the video is made once more; the broken version isn't kept.
    if (result !== "review" && job.video) {
      const broken = job.version;
      if (await repairBlankShots(job, ctx)) {
        await withUserKeys(userKeys.effectiveKeys(ownerOf(job)), () => produce(job, null, ctx));
        if (job.version !== broken) await dropVersion(job, broken);
      }
    }
    if (result === "review") {
      // The script is written; the person reads and edits it before the video is made.
      job.status = "review";
      job.stage = "review";
      job.progress = 0.3;
      if (!job.resumes) job.scriptSeconds = Math.round((Date.now() - startedAt) / 1000);
      job.resumes = 0;
      ctx.log("Your script is ready to check");
      touch(job);
      return;
    }
    // A video made after a script review: its timing sample is both halves together.
    if (kind === "produce" && job.scriptSeconds && !job.makeSeconds && !job.resumes) job.makeSeconds = job.scriptSeconds + Math.round((Date.now() - startedAt) / 1000);
    job.status = "done";
    job.stage = "done";
    job.progress = 1;
    job.finishedAt = new Date().toISOString();
    // A resumed run isn't a fair timing sample for the estimates.
    if (kind === "full" && !job.resumes) job.makeSeconds = Math.round((Date.now() - startedAt) / 1000);
    job.resumes = 0;
    ctx.log("Video ready");
    const freed = await storage.tidyJob(job).catch(() => 0);
    if (freed) ctx.log(`[dev] Tidied older versions, freed ${Math.round(freed / 1e6)} MB`);
    sizeCache.delete(job.id);
    // Runs after every finished render and re-render. Retries on its own; a failure is only logged.
    storage.uploadJob(job, ownerOf(job), ctx.log).then((ok) => ok && persist(job).catch(() => {})).catch((e) => ctx.log(`[dev] Cloud copy failed: ${String(e?.message).slice(0, 120)}`));
  } catch (e) {
    if (job.stopRequested) {
      await afterStop(job, kind);
      touch(job);
      return;
    }
    console.error(e);
    // Kept on disk too (data/errors.log, never shown to users) so the cause survives a restart.
    fs.appendFile(path.join(root, "data", "errors.log"), `${new Date().toISOString()} ${job.id} ${kind}\n${String(e?.stack || e).slice(0, 4000)}\n\n`).catch(() => {});
    job.status = "failed";
    job.error = friendlyError(e);
    ctx.log(`[dev] Failed: ${e.message.split("\n")[0].slice(0, 400)}`);
  }
  touch(job);
}

// Measures the finished video; blank website shots become still pictures of a part of the
// site that has something on it. Returns true when something was changed.
async function repairBlankShots(job, ctx) {
  try {
    const report = await director.videoReport(job);
    if (!report.shots.some((s) => s.problem)) return false;
    const capture = await captureOfJob(job);
    const fixes = director.autoFixes(report, capture.pages ? await director.placesOf(capture, job.dir) : []);
    const scenes = job.storyboard?.scenes || [];
    if (!fixes.length || report.shots.length !== scenes.length) return false;
    for (const f of fixes) {
      const sc = scenes[f.n - 1];
      Object.assign(sc, { still: true, noPointer: true }, f.page ? { page: f.page, section: f.section } : {}, f.type ? { type: f.type } : {});
      delete sc.n;
    }
    ctx.log(`[dev] Final check: shot(s) ${fixes.map((f) => f.n).join(", ")} came out blank; remaking with still pictures`);
    ctx.log("A shot came out empty, so it's being fixed before your video is ready");
    return true;
  } catch (e) {
    ctx.log(`[dev] Final check couldn't run: ${String(e.message).slice(0, 120)}`);
    return false;
  }
}
// Removes one version and its files (used when a version was replaced by a fixed one).
async function dropVersion(job, v) {
  job.versions = (job.versions || []).filter((x) => x.v !== v);
  for (const f of [`video-v${v}.mp4`, `thumb-v${v}.jpg`, `timeline-v${v}.json`]) await fs.rm(path.join(job.dir, f), { force: true }).catch(() => {});
}

class StoppedError extends Error {
  constructor() {
    super("Stopped by the person who started it");
  }
}

// Where a stopped run leaves the video. A first run ends "stopped" (start it again or
// change the settings). A new version leaves the last finished one as it was, and a
// first make from a reviewed script goes back to the script.
async function afterStop(job, kind) {
  job.stopRequested = false;
  job.stoppedAt = Date.now();
  job.queuePos = 0;
  job.error = undefined;
  job.resumes = 0;
  const cur = job.video && (job.versions || []).find((v) => v.v === job.version);
  if (kind !== "full" && cur) {
    for (const [from, to] of [[`thumb-v${cur.v}.jpg`, "thumb.jpg"], [`timeline-v${cur.v}.json`, "timeline.json"]])
      await fs.copyFile(path.join(job.dir, from), path.join(job.dir, to)).catch(() => {});
    if (job.storyboard && cur.scenes?.length) job.storyboard.scenes = JSON.parse(JSON.stringify(cur.scenes));
    if (cur.options) job.options = JSON.parse(JSON.stringify(cur.options));
    job.duration = cur.duration;
    job.status = job.stage = "done";
    job.progress = 1;
    job.logs = [...(job.logs || []), { t: Date.now(), m: "Stopped. Your video is as it was." }];
  } else if (kind !== "full" && job.storyboard && !job.video) {
    job.status = job.stage = "review";
    job.progress = 0.3;
    job.logs = [...(job.logs || []), { t: Date.now(), m: "Stopped. Your script is still here." }];
  } else {
    job.status = "stopped";
    job.logs = [...(job.logs || []), { t: Date.now(), m: "Stopped" }];
  }
  console.log(`[${job.id.slice(0, 6)}] [dev] Stopped (${kind})`);
}

// What the person sees when a video fails. The real error goes to the server console.
function friendlyError(e) {
  const m = String(e?.message || "");
  if (/net::|ERR_NAME|ERR_CONNECTION|getaddrinfo|ENOTFOUND|Navigation|goto/i.test(m)) return "We couldn't open that website. Check the address and make sure the site is public.";
  if (/Timeout|timed out/i.test(m)) return "The website took too long to load. Try again in a moment.";
  return "Something went wrong while making this video. Please try again.";
}

function normalizeUrl(input) {
  let s = String(input || "").trim();
  if (!s) throw new Error("Please enter a website URL");
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  const u = new URL(s);
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http(s) URLs are supported");
  if (!u.hostname.includes(".") && u.hostname !== "localhost") throw new Error("That doesn't look like a website address");
  return u.href;
}


function cleanOptions(o = {}, prev = {}) {
  const pick = (v, ok, d) => (ok(v) ? v : d);
  const get = (k) => o[k] ?? prev[k];
  return {
    length: pick(Number(get("length")), (v) => [30, 45, 60, 90, 120].includes(v), 60),
    tone: pick(get("tone"), (v) => v in TONES, "confident"),
    format: pick(get("format"), (v) => v in FORMATS, "16:9"),
    voice: pick(get("voice"), isValidVoice, "orig:aria"),
    voiceFx: pick(get("voiceFx"), (v) => v in VOICE_FX, "natural"),
    pitch: pick(Number(get("pitch") ?? 0), (v) => v >= -4 && v <= 4, 0),
    speed: pick(Number(get("speed") ?? 1), (v) => v >= 0.8 && v <= 1.25, 1),
    music: pick(get("music"), (v) => typeof v === "string" && v.length < 200, "auto"),
    captions: get("captions") !== false,
    captionStyle: pick(get("captionStyle"), (v) => ["pill", "karaoke", "bold"].includes(v), "karaoke"),
    style: pick(get("style"), (v) => ["dynamic", "smooth"].includes(v), "dynamic"),
    writer: pick(get("writer"), (v) => ["auto", "gemini", "groq", "ollama", "claude", "builtin"].includes(v), "auto"),
    ollamaModel: typeof get("ollamaModel") === "string" ? get("ollamaModel") : undefined,
    notes: String(get("notes") ?? "").slice(0, 1000),
    aiDirect: get("aiDirect") !== false,
    sfx: get("sfx") !== false,
    live: true, // always filmed live; it falls back to screenshots on its own
    // export
    // export: 30 fps and high quality for every video; sharpness is 1080p or 4K
    // (older 720p and 1440p choices map to the nearer of the two).
    fps: 30,
    resolution: Number(get("resolution")) > 1440 ? "2160" : "1080",
    quality: "high",
    // workflow
    review: get("review") === true,
    preset: pick(get("preset"), (v) => ["launch", "explainer", "social"].includes(v), ""),
  };
}

// ---------- API ----------
const keysOf = (u) => (u ? userKeys.effectiveKeys(u.id) : null);
app.get("/api/config", requireUser, (req, res) => withUserKeys(keysOf(req.user), async () => {
  const k = userKeys.keyStatus(req.user.id);
  res.json({
    voices: VOICES,
    voiceBases: VOICES.filter((v) => v.id.startsWith("kokoro:")).map((v) => ({ id: v.id.slice(7), name: v.name, desc: v.desc })),
    voiceFx: Object.entries(VOICE_FX).map(([id, f]) => ({ id, label: f.label })),
    tones: Object.entries(TONES).map(([id, t]) => ({ id, label: t.label })),
    moods: Object.entries(MOODS).map(([id, m]) => ({ id, label: m.label, desc: m.desc, bpm: m.bpm })),
    formats: Object.keys(FORMATS),
    tracks: await listUserTracks(MUSIC),
    // Regular users only learn whether each writer is usable, not how the server runs it.
    writers: isAdmin(req.user) ? await writerStatus() : Object.fromEntries(Object.entries(await writerStatus()).map(([k, v]) => [k, { available: !!v.available, ...(k === "gemini" || k === "groq" ? { configured: !!v.configured } : {}), ...(v.resting ? { resting: true, restingUntil: v.restingUntil } : {}) }])),
    keys: { gemini: k.gemini, groq: k.groq }, // masked; raw keys never leave the server
    useKeys: k.useKeys,
    geminiVoices: !!getSettings().geminiKey,
    geminiVoicesBackAt: voiceRestingUntil() ? new Date(voiceRestingUntil()).toISOString() : null,
    ...(isAdmin(req.user) ? { recommendedModel: RECOMMENDED_MODEL } : {}),
  });
}));

// Each person's own AI keys: validated against the provider, then stored encrypted.
app.post("/api/settings", requireUser, async (req, res) => {
  const uid = req.user.id;
  const out = {};
  try {
    if ("useKeys" in (req.body || {})) userKeys.setUseKeys(uid, !!req.body.useKeys);
    for (const [name, list, pick] of [["gemini", geminiModels, pickGeminiModel], ["groq", groqModels, pickGroqModel]]) {
      const key = req.body?.[`${name}Key`];
      if (key === undefined) continue;
      if (key === "") {
        userKeys.setKey(uid, name, "");
        out[name] = { removed: true };
        continue;
      }
      const clean = String(key).trim();
      if (clean.length < 10 || clean.length > 300 || /\s/.test(clean)) throw new Error(`That doesn't look like a ${name === "gemini" ? "Gemini" : "Groq"} API key.`);
      let models = [];
      try {
        models = await list(clean);
      } catch {
        models = [];
      }
      if (!models.length) throw new Error(`That ${name === "gemini" ? "Gemini" : "Groq"} key didn't work. Check it and try again.`);
      userKeys.setKey(uid, name, clean);
      out[name] = { ok: true, model: pick(models, getSettings()[`${name}Model`]) };
    }
    res.json({ ...out, keys: userKeys.keyStatus(uid) });
  } catch (e) {
    res.status(400).json({ error: e.message, keys: userKeys.keyStatus(uid) });
  }
});

app.get("/api/ollama", requireAdmin, async (req, res) => res.json(await ollamaStatus()));
app.post("/api/ollama/pull", requireAdmin, async (req, res) => {
  pullModel(req.body?.model || RECOMMENDED_MODEL);
  res.json({ started: true });
});

app.get("/api/jobs", requireUser, (req, res) => {
  const list = [...jobs.values()].filter((j) => ownerOf(j) === req.user.id);
  res.json(
    list
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
      .map((j) => ({ ...pub(j), logs: undefined, storyboard: undefined })),
  );
});

app.post("/api/jobs", requireUser, async (req, res) => {
  try {
    const limit = auth.dailyLimitOf(req.user);
    if (videosToday(req.user.id) >= limit) return res.status(429).json({ error: `You've made ${limit} videos today, which is your daily limit. It resets at midnight.` });
    const full = await storageFull(req.user);
    if (full) return res.status(413).json({ error: full });
    const url = normalizeUrl(req.body.url);
    await assertPublicUrl(url);
    const id = crypto.randomUUID();
    const job = { id, owner: req.user.id, url, title: new URL(url).hostname.replace(/^www\./, ""), options: cleanOptions(req.body.options), createdAt: new Date().toISOString(), logs: [], shots: [], progress: 0, stage: "queued", dir: storage.jobDirFor(OUT, req.user.id, id) };
    await fs.mkdir(job.dir, { recursive: true });
    const kit = await userBrandKit(req.user.id);
    if (kit) {
      job.brandKit = { ...(kit.accent ? { accent: kit.accent } : {}) };
      if (kit.logo) {
        const name = `brand-logo${path.extname(kit.logo)}`;
        await fs.copyFile(path.join(OUT, "users", req.user.id, kit.logo), path.join(job.dir, name)).then(() => (job.brandKit.logo = name), () => {});
      }
    }
    jobs.set(id, job);
    enqueue(job, "full");
    res.json(pub(job));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/jobs/:id", requireUser, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  res.json(pub(j));
});

app.get("/api/jobs/:id/events", requireUser, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).end();
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.write(`data: ${JSON.stringify(pub(j))}\n\n`);
  if (!listeners.has(j.id)) listeners.set(j.id, new Set());
  listeners.get(j.id).add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 20000);
  req.on("close", () => {
    clearInterval(ping);
    listeners.get(j.id)?.delete(res);
  });
});

// Stop a video that's waiting or being made. A waiting one stops at once; one being
// made stops at its next step (a few seconds at most), so the reply only confirms the request.
app.post("/api/jobs/:id/stop", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (j.status === "queued") {
    const qi = queue.findIndex((q) => q.job.id === j.id);
    const kind = qi >= 0 ? queue[qi].kind : j.runKind || "full";
    if (qi >= 0) queue.splice(qi, 1);
    queue.forEach((q, i) => ((q.job.queuePos = i + 1), touch(q.job)));
    await afterStop(j, kind);
    touch(j);
  } else if (j.status === "running") {
    j.stopRequested = true;
    touch(j);
  } else return res.status(409).json({ error: "This video isn't being made right now" });
  res.json(pub(j));
});

// Start a stopped video again from the beginning, with the same link and settings.
app.post("/api/jobs/:id/restart", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (j.status !== "stopped") return res.status(409).json({ error: "Only a stopped video can be started again" });
  const limit = auth.dailyLimitOf(req.user);
  if (videosToday(req.user.id) >= limit) return res.status(429).json({ error: `You've made ${limit} videos today, which is your daily limit. It resets at midnight.` });
  const full = await storageFull(req.user);
  if (full) return res.status(413).json({ error: full });
  j.shots = [];
  j.progress = 0;
  j.stage = "queued";
  j.logs = [...(j.logs || []), { t: Date.now(), m: "Starting again" }];
  enqueue(j, "full");
  res.json(pub(j));
});

// Re-render with an edited script and/or new options (voice, format, music...).
app.post("/api/jobs/:id/render", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (j.status === "running" || j.status === "queued") return res.status(409).json({ error: "This video is still being made" });
  if (!existsSync(path.join(j.dir, "capture.json"))) return res.status(400).json({ error: "This job has no captured site; start a new video" });
  if (Array.isArray(req.body.scenes) && !req.body.scenes.length) return res.status(400).json({ error: "A video needs at least one scene" });
  const full = await storageFull(req.user);
  if (full) return res.status(413).json({ error: full });
  // Videos made before version history: keep the current version (and the script that
  // made it) before the edits below replace it.
  if (j.video && j.version && !(j.versions || []).some((v) => v.v === j.version)) await keepVersion(j, j.finishedAt);
  j.options = cleanOptions(req.body.options || {}, j.options);
  if (Array.isArray(req.body.scenes) && j.storyboard) j.storyboard.scenes = applySceneEdits(j, req.body.scenes, await captureOfJob(j));
  const first = j.status === "review";
  j.logs = [...(j.logs || []), { t: Date.now(), m: first ? "Making the video from your script" : "Making a new version with your changes" }];
  j.progress = 0.3;
  enqueue(j, "produce");
  res.json(pub(j));
});

// Go back to an earlier version: its video, thumbnail and timing become current again,
// along with the script and settings that made it, so the next edit starts from there.
app.post("/api/jobs/:id/versions/:v/restore", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (j.status === "running" || j.status === "queued") return res.status(409).json({ error: "Wait for the new version to finish first" });
  const ver = (j.versions || []).find((x) => x.v === Number(req.params.v));
  if (!ver) return res.status(404).json({ error: "That version isn't kept any more" });
  try {
    for (const [from, to] of [[ver.video, null], [`thumb-v${ver.v}.jpg`, "thumb.jpg"], [`timeline-v${ver.v}.json`, "timeline.json"]]) {
      const p = path.join(j.dir, from);
      if (!existsSync(p) && !(await storage.cloudFetch(cloudOwnerOf(j), j.id, from, p))) {
        if (from === ver.video) throw Object.assign(new Error(`missing ${from}`), { missing: true });
        continue;
      }
      if (to) await fs.copyFile(p, path.join(j.dir, to));
    }
  } catch (e) {
    console.error(`[dev] restore ${j.id} v${ver.v}:`, e.message);
    return res.status(e.missing ? 404 : 500).json({ error: e.missing ? "That version's file isn't available any more" : "Couldn't go back to that version. Please try again." });
  }
  j.version = ver.v;
  j.video = ver.video;
  j.duration = ver.duration;
  if (j.storyboard && ver.scenes?.length) j.storyboard.scenes = JSON.parse(JSON.stringify(ver.scenes));
  if (ver.options) j.options = JSON.parse(JSON.stringify(ver.options));
  sizeCache.delete(j.id);
  await persist(j);
  storage.uploadJob(j, ownerOf(j)).catch(() => {});
  res.json(pub(j));
});

// ---------- brand kit ----------
// Per video: a brand name, accent colour and logo used instead of what was read from the
// site. Saved for new videos too when asked (the colour and logo; the name is per video).
const kitFile = (uid) => path.join(OUT, "users", uid, "brand-kit.json");
const userBrandKit = (uid) => fs.readFile(kitFile(uid), "utf8").then(JSON.parse, () => null);
const IMAGE_SIGS = [
  ["png", (b) => b.length > 8 && b[0] === 0x89 && b.toString("ascii", 1, 4) === "PNG"],
  ["jpg", (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["webp", (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP"],
];
// A logo from a data URL: PNG, JPEG or WebP only, judged by the bytes (never SVG, which can carry scripts).
function logoFromDataUrl(dataUrl) {
  const m = /^data:image\/[\w+.-]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) return null;
  const buf = Buffer.from(m[1], "base64");
  if (buf.length > 1e6) return { error: "That logo is too big. Use one under 1 MB." };
  const kind = IMAGE_SIGS.find(([, ok]) => ok(buf))?.[0];
  return kind ? { buf, ext: `.${kind}` } : { error: "Use a PNG, JPEG or WebP logo." };
}
app.post("/api/jobs/:id/brand", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  const b = req.body || {};
  const kit = { ...(j.brandKit || {}) };
  if ("name" in b) {
    const name = noDashes(String(b.name || "")).trim().slice(0, 40);
    name ? (kit.name = name) : delete kit.name;
  }
  if ("accent" in b) {
    if (b.accent && !/^#[0-9a-f]{6}$/i.test(b.accent)) return res.status(400).json({ error: "Pick a colour" });
    b.accent ? (kit.accent = b.accent.toLowerCase()) : delete kit.accent;
  }
  if ("logo" in b) {
    for (const f of await fs.readdir(j.dir).catch(() => [])) if (/^brand-logo(-\w+)?\.\w+$/.test(f)) await fs.rm(path.join(j.dir, f), { force: true });
    delete kit.logo;
    if (b.logo) {
      const logo = logoFromDataUrl(b.logo);
      if (!logo || logo.error) return res.status(400).json({ error: logo?.error || "Use a PNG, JPEG or WebP logo." });
      kit.logo = `brand-logo-${Date.now().toString(36)}${logo.ext}`; // a new name, so nothing shows a cached old logo
      await fs.writeFile(path.join(j.dir, kit.logo), logo.buf);
    }
  }
  j.brandKit = Object.keys(kit).length ? kit : undefined;
  // Remember the colour and logo for new videos, or forget them.
  if ("forNew" in b) {
    const userDir = path.join(OUT, "users", req.user.id);
    const replace = b.forNew ? !!(kit.accent || kit.logo) : true;
    if (replace) for (const f of await fs.readdir(userDir).catch(() => [])) if (/^brand-kit-logo\.\w+$/.test(f)) await fs.rm(path.join(userDir, f), { force: true });
    if (b.forNew && (kit.accent || kit.logo)) {
      const saved = { ...(kit.accent ? { accent: kit.accent } : {}) };
      if (kit.logo) {
        saved.logo = `brand-kit-logo${path.extname(kit.logo)}`;
        await fs.copyFile(path.join(j.dir, kit.logo), path.join(userDir, saved.logo));
      }
      await fs.writeFile(kitFile(req.user.id), JSON.stringify(saved));
    } else if (!b.forNew) await fs.rm(kitFile(req.user.id), { force: true });
  }
  await persist(j);
  res.json({ brandKit: j.brandKit || null, forNew: !!(await userBrandKit(req.user.id)) });
});
app.get("/api/me/brand-kit", requireUser, async (req, res) => res.json({ kit: await userBrandKit(req.user.id) }));

// ---------- script edits (shared by "make a new version" and the live preview) ----------
const captureOfJob = async (j) => JSON.parse(await fs.readFile(path.join(j.dir, "capture.json"), "utf8").catch(() => "{}"));
// The studio's scene list, checked and merged onto the current scenes: order, duplicates
// (a copy of the scene it came from), type, page, part of the page, extra time and text.
function applySceneEdits(j, list, capture) {
  const partsOf = (pageId) => (capture.pages || []).find((p) => p.id === pageId)?.sections.filter((x) => x.kind !== "header" && x.kind !== "footer").length || 0;
  return list.slice(0, 20).map((s, i) => {
    const prev = j.storyboard.scenes.find((x) => x.id === (s.from || s.id)) || j.storyboard.scenes[i] || {};
    const page = (capture.pages || []).some((p) => p.id === s.page) ? s.page : prev.page;
    const section = Number.isInteger(s.section) && s.section >= 0 && s.section < partsOf(page) ? s.section : page === prev.page ? prev.section : 0;
    return {
      ...prev,
      page,
      section,
      hold: [0, 1, 2, 3].includes(Number(s.hold)) ? Number(s.hold) : prev.hold || 0,
      type: ["intro", "browser", "focus", "split", "phone", "montage", "outro", "statement", "stat"].includes(s.type) ? s.type : prev.type,
      voiceover: humanize(String(s.voiceover ?? prev.voiceover ?? "").slice(0, 600)),
      headline: noDashes(s.headline ?? prev.headline ?? "").slice(0, 80),
      subline: noDashes(s.subline ?? prev.subline ?? "").slice(0, 140),
      bullets: Array.isArray(s.bullets) ? s.bullets.map(String).slice(0, 3) : prev.bullets || [],
      cta: s.cta != null ? String(s.cta).slice(0, 30) : prev.cta,
      // Picture fixes (from the AI box): a still picture instead of live footage, no pointer.
      still: s.still === true || (s.still !== false && !!prev.still) || undefined,
      noPointer: s.noPointer === true || (s.noPointer !== false && !!prev.noPointer) || undefined,
    };
  });
}

// The video's built-in font, for the studio's live preview (the drawing page asks for it next to itself).
app.use("/app/fonts", requireUser, express.static(path.join(root, "src", "compositor", "fonts"), { maxAge: "30d", fallthrough: false }));

// The video's drawing page, for the studio's live preview. Only Tourcut's own pages may frame it.
app.get("/app/compositor", requireUser, (req, res) => {
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'");
  res.sendFile(path.join(root, "src", "compositor", "index.html"));
});

// A preview of the edited script, drawn by the same engine as the video, without recording,
// filming or encoding anything. Lines that didn't change keep their real timing; new or
// edited lines are timed from their word count. Nothing is saved.
app.post("/api/jobs/:id/preview", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (!j.storyboard || !Array.isArray(req.body?.scenes) || !req.body.scenes.length) return res.status(400).json({ error: "Nothing to preview" });
  const capture = await captureOfJob(j);
  if (!capture.pages) return res.status(404).json({ error: "This video's website pictures aren't available any more" });
  const opts = cleanOptions(req.body.options || {}, j.options);
  try {
    const { finalizeStoryboard } = await import("./src/script/index.js");
    const { previewTimeline } = await import("./src/pipeline.js");
    const { withBrand } = await import("./src/pipeline.js");
    const branded = withBrand(capture, j.brandKit);
    const sb = finalizeStoryboard({ ...j.storyboard, scenes: applySceneEdits(j, req.body.scenes, branded) }, branded, opts);
    res.json(previewTimeline(sb.scenes, j.storyboard.scenes, branded, opts));
  } catch (e) {
    console.error(`[dev] preview ${j.id}:`, e);
    res.status(500).json({ error: "Couldn't preview these changes. Making a new version still works." });
  }
});

// Rewrite one narration line with AI, on the person's own keys. Nothing is saved: the
// studio puts the new line in the editor, where it can be changed further or undone.
app.post("/api/jobs/:id/rewrite", requireUser, (req, res) => withUserKeys(keysOf(req.user), async () => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  const text = String(req.body?.text || "").trim().slice(0, 600);
  const how = ["shorter", "punchier", "plainer"].includes(req.body?.how) ? req.body.how : "punchier";
  if (!text) return res.status(400).json({ error: "This scene has no narration to rewrite" });
  const { rewriteLine } = await import("./src/script/index.js");
  const out = await rewriteLine({ text, how, headline: String(req.body?.headline || "").slice(0, 80), brand: j.brand?.name || "", writer: j.options?.writer, ollamaModel: j.options?.ollamaModel, log: (m) => console.log(`[${j.id.slice(0, 6)}] ${m}`) }).catch((e) => (console.error(e), null));
  if (!out) return res.status(503).json({ error: "Rewriting needs an AI writer. Add a free key in AI keys, or try again in a minute." });
  res.json({ text: out.line });
}));

// "Ask AI": a change request in plain words, applied to the script and settings as they
// are in the editor. Nothing is saved here; the editor shows the changes, and they're used
// by the next version like any other edit.
app.post("/api/jobs/:id/ai-edit", requireUser, (req, res) => withUserKeys(keysOf(req.user), async () => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  const request = String(req.body?.request || "").trim().slice(0, 800);
  if (!request) return res.status(400).json({ error: "Write what you'd like to change" });
  const scenes = (Array.isArray(req.body?.scenes) ? req.body.scenes : []).slice(0, 40).map((x) => ({
    type: String(x?.type || "").slice(0, 20),
    headline: String(x?.headline || "").slice(0, 120),
    voiceover: String(x?.voiceover || "").slice(0, 600),
    hold: Number(x?.hold) || 0,
  }));
  if (!scenes.length) return res.status(400).json({ error: "This video has no script to change" });
  const hasGemini = !!getSettings().geminiKey;
  // Allowed values, in the editor's own terms (what its fields hold).
  const opt = (id, label) => ({ id: String(id), label });
  const choices = {
    voice: VOICES.filter((v) => hasGemini || !v.id.startsWith("gemini:")).map((v) => opt(v.id, `${v.name}: ${v.desc || ""}${v.gender ? ` (${v.gender === "f" ? "female" : "male"})` : ""}`)),
    voiceFx: Object.entries(VOICE_FX).map(([id, f]) => opt(id, f.label)),
    tone: Object.entries(TONES).map(([id, t]) => opt(id, t.label)),
    music: [opt("auto", "Music matched to the tone"), ...Object.entries(MOODS).map(([id, m]) => opt(id, `${m.label}: ${m.desc || ""}`)), opt("none", "No music")],
    style: [opt("dynamic", "Dynamic editing, quick cuts"), opt("smooth", "Smooth editing, slow camera")],
    format: [opt("16:9", "Wide, for YouTube and websites"), opt("9:16", "Tall, for Reels, Shorts and TikTok"), opt("1:1", "Square, for feeds")],
    speed: [opt("0.9", "Slower voice"), opt("1", "Normal pace"), opt("1.1", "Faster voice")],
    captions: [opt("karaoke", "Captions word by word"), opt("bold", "Bold captions"), opt("pill", "Subtitles"), opt("off", "No captions")],
    sfx: [opt("true", "Sound effects on"), opt("false", "Sound effects off")],
    resolution: [opt("1080", "1080p"), opt("2160", "4K")],
  };
  const settings = Object.fromEntries(Object.keys(choices).map((k) => [k, String(req.body?.settings?.[k] ?? "")]));
  const at = Number.isFinite(Number(req.body?.at)) && req.body?.at !== null ? Number(req.body.at) : null;
  const log = (m) => console.log(`[${j.id.slice(0, 6)}] ${m}`);

  // 1. Look: what the current video actually shows (measured, no AI).
  const capture = await captureOfJob(j);
  const report = await director.videoReport(j).catch((e) => (log(`[dev] AI box report failed: ${e.message}`), { shots: [] }));
  // The report describes the current version; once scenes were added, removed or moved in
  // the editor, the numbers don't line up, so only the script is sent.
  const aligned = report.shots.length === scenes.length;
  if (!aligned) report.shots = scenes.map((x, i) => ({ n: i + 1, shot: x.type }));
  const places = capture.pages ? await director.placesOf(capture, j.dir).catch(() => []) : [];

  // 2. Plan: one AI call with the request and the report.
  const { directByRequest } = await import("./src/script/index.js");
  const prompt = director.directorPrompt({ request, at: aligned ? at : null, report, places, scenes, settings, choices, brand: j.brandKit?.name || j.brand?.name || "" });
  const got = await directByRequest(prompt, { writer: j.options?.writer, ollamaModel: j.options?.ollamaModel, log }).catch((e) => (console.error(e), null));
  const fixes = aligned ? director.autoFixes(report, places) : [];
  if (!got && !fixes.length) return res.status(503).json({ error: "This needs an AI writer. Add a free key in AI keys, or try again in a minute." });
  const out = got?.out || { summary: "", scenes: [], settings: {} };

  // 3. Check every change.
  const clean = (t, max) => humanize(noDashes(String(t).replace(/["“”]/g, "").trim())).slice(0, max);
  const placeOk = new Map(places.map((p) => [p.id, p]));
  const SHOTS = new Set(["browser", "focus", "split", "montage", "statement", "phone"]);
  const byN = new Map();
  for (const c of Array.isArray(out.scenes) ? out.scenes : []) {
    const n = Number(c?.n);
    if (!Number.isInteger(n) || n < 1 || n > scenes.length || byN.has(n)) continue;
    const cur = scenes[n - 1];
    const ch = { n };
    if (c.remove === true) ch.remove = true;
    if (typeof c.voiceover === "string" && c.voiceover.trim() && clean(c.voiceover, 600) !== cur.voiceover) ch.voiceover = clean(c.voiceover, 600);
    if (typeof c.headline === "string" && c.headline.trim() !== cur.headline) ch.headline = clean(c.headline, 80).replace(/\.$/, ""); // headlines carry no full stop
    if (Number.isInteger(c.extraSeconds) && c.extraSeconds >= 0 && c.extraSeconds <= 3 && c.extraSeconds !== cur.hold) ch.hold = c.extraSeconds;
    // Picture changes only on shots that are pictures of the site (not title or end cards).
    const web = director.WEB_SHOTS.has(cur.type) || cur.type === "statement" || cur.type === "stat";
    if (aligned && web) {
      if (c.place && placeOk.has(c.place)) Object.assign(ch, { page: placeOk.get(c.place).page, section: placeOk.get(c.place).section });
      if (c.shot && SHOTS.has(c.shot) && c.shot !== cur.type && (c.shot !== "phone" || capture.mobile)) ch.type = c.shot;
      if (c.still === true) ch.still = true;
      if (c.noPointer === true) ch.noPointer = true;
    }
    if (Object.keys(ch).length > 1) byN.set(n, ch);
  }
  // Measured problems are fixed even when the AI didn't mention them.
  for (const f of fixes) byN.set(f.n, { ...f, ...(byN.get(f.n) || {}), still: true, noPointer: true });
  const changes = [...byN.values()].sort((a, b) => a.n - b.n);
  // Never remove every scene.
  if (changes.filter((c) => c.remove).length >= scenes.length) changes.forEach((c) => delete c.remove);
  const set = {};
  for (const [k, v] of Object.entries(out.settings || {})) {
    if (!choices[k] || v == null) continue;
    const val = String(v);
    if (choices[k].some((c) => c.id === val) && val !== settings[k]) set[k] = val;
  }
  const picture = changes.some((c) => c.still || c.noPointer || c.page || c.type);
  const nothing = !changes.length && !Object.keys(set).length;
  const autoOnly = !got && fixes.length;
  log(`[dev] AI box: ${changes.length} shot change(s), ${Object.keys(set).length} setting(s), ${fixes.length} measured fix(es)${got ? ` by ${got.by}` : ", no AI"}`);
  res.json({
    summary: autoOnly ? "Replaced the shots that came out blank with pictures of the site" : clean(out.summary || "", 300) || (nothing ? "" : "Done"),
    cantDo: out.cantDo ? clean(out.cantDo, 300) : "",
    scenes: changes,
    settings: set,
    picture,
  });
}));

// Short sample so people can audition a voice (with effect + pitch) before generating.
const previewing = new Map();
app.get("/api/voice-preview", requireUser, (req, res) => withUserKeys(keysOf(req.user), async () => {
  const voice = String(req.query.voice || "");
  if (voice.startsWith("gemini:") && !getSettings().geminiKey) return res.status(403).json({ error: "Gemini voices need your own Gemini key. Add it in AI keys." });
  const fx = VOICE_FX[req.query.fx] ? req.query.fx : "natural";
  const pitch = Math.max(-4, Math.min(4, Number(req.query.pitch) || 0));
  if (!isValidVoice(voice)) return res.status(404).end();
  const known = VOICES.find((x) => x.id === voice);
  const name = known ? known.name.split(" ")[0] : "your custom voice";
  const dir = path.join(OUT, "_previews");
  const base = voice.replace(/[^a-z0-9_]/gi, "_");
  const raw = path.join(dir, `${base}.wav`);
  const file = path.join(dir, `${base}-${fx}-${pitch}.wav`);
  try {
    if (!existsSync(file)) {
      await fs.mkdir(dir, { recursive: true });
      if (!previewing.has(file))
        previewing.set(
          file,
          (async () => {
            if (!existsSync(raw)) await synthesize(`Hi, I'm ${name}. Send me a link, and I'll walk people through it like I've been using it for years.`, raw, { voice });
            await processVoice(raw, file, { fx, pitch });
          })().finally(() => previewing.delete(file)),
        );
      await previewing.get(file);
    }
    res.sendFile(file);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

async function removeJob(j) {
  const qi = queue.findIndex((q) => q.job.id === j.id);
  if (qi >= 0) queue.splice(qi, 1);
  jobs.delete(j.id);
  sizeCache?.delete(j.id);
  await fs.rm(j.dir, { recursive: true, force: true });
  storage.cloudDelete(cloudOwnerOf(j), j.id).catch((e) => console.error("[dev] cloud delete failed:", e.message));
}
app.delete("/api/jobs/:id", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (j.status === "running") return res.status(409).json({ error: "Can't delete while rendering" });
  await removeJob(j);
  res.json({ ok: true });
});

// Other formats of a finished video (GIF preview, audio, subtitles). Cached by src/export.js.
const EXPORT_KINDS = ["mp4", "gif", "audio", "srt"];
const exporting = new Map();
app.get("/api/jobs/:id/export", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  const kind = String(req.query.kind || "mp4");
  if (!EXPORT_KINDS.includes(kind)) return res.status(400).json({ error: "Unknown export type" });
  if (!j.video || j.status === "running" || j.status === "queued") return res.status(409).json({ error: "The video isn't finished yet" });
  try {
    const { exportVideo } = await import("./src/export.js");
    await ensureLocalFiles(j, kind);
    const key = `${j.id}:${j.version}:${kind}`;
    if (!exporting.has(key)) exporting.set(key, Promise.resolve(exportVideo(j, kind)).finally(() => exporting.delete(key)));
    const { file, filename, mime } = await exporting.get(key);
    if (req.query.check === "1") return res.json({ ready: true, filename }); // lets the UI wait, then download
    countView(j, "downloads", 0);
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Disposition", `attachment; filename="${String(filename).replace(/[^\w.-]+/g, "-")}"`);
    res.sendFile(file);
  } catch (e) {
    if (e.code === "ERR_MODULE_NOT_FOUND") return res.status(503).json({ error: "Exports aren't available yet" });
    if (e.missing) return res.status(404).json({ error: "This video's file isn't available any more." });
    console.error(e);
    res.status(500).json({ error: "Couldn't prepare that file. Please try again." });
  }
});

// Several videos at once, from the sidebar's select mode. Only the person's own videos;
// anything else in the list is ignored as if it didn't exist.
const pickedJobs = (req, ids) =>
  [...new Set((Array.isArray(ids) ? ids : String(ids || "").split(",")).map(String).filter((x) => /^[\w-]{8,64}$/.test(x)))]
    .slice(0, 200)
    .map((id) => jobs.get(id))
    .filter((j) => canSee(req.user, j));

app.post("/api/jobs-batch/delete", requireUser, async (req, res) => {
  const list = pickedJobs(req, req.body?.ids);
  let deleted = 0, busy = 0;
  for (const j of list) {
    if (j.status === "running") { busy++; continue; } // same rule as deleting one
    await removeJob(j);
    deleted++;
  }
  res.json({ deleted, busy });
});

// One finished video: its MP4. Several: one ZIP with their MP4s.
app.get("/api/jobs-batch/download", requireUser, async (req, res) => {
  const list = pickedJobs(req, req.query.ids).filter((j) => j.video && j.status !== "running" && j.status !== "queued");
  if (!list.length) return res.status(404).json({ error: "None of those videos are ready to download." });
  if (list.length === 1) return res.redirect(303, `/api/jobs/${list[0].id}/export?kind=mp4`);
  try {
    const { exportVideo } = await import("./src/export.js");
    const zip = await import("./src/zip.js");
    const files = [];
    for (const j of list) {
      try {
        await ensureLocalFiles(j, "mp4");
        const { file, filename } = await exportVideo(j, "mp4");
        const st = await fs.stat(file);
        files.push({ j, file, filename, size: st.size, mtime: st.mtime });
      } catch (e) {
        console.error(`[dev] download: skipped ${j.id}: ${e.message}`);
      }
    }
    if (!files.length) return res.status(404).json({ error: "Those videos' files aren't available any more." });
    const names = zip.uniqueNames(files.map((f) => f.filename));
    const entries = files.map((f, i) => ({ name: names[i], file: f.file, size: f.size, mtime: f.mtime }));
    const total = zip.zipSize(entries);
    if (total > zip.ZIP_LIMIT) return res.status(413).json({ error: "That's more than 4 GB in one go. Please choose fewer videos." });
    for (const f of files) countView(f.j, "downloads", 0);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Length", String(total));
    res.setHeader("Content-Disposition", `attachment; filename="tourcut-videos-${new Date().toISOString().slice(0, 10)}.zip"`);
    await zip.writeZip(res, entries);
    res.end();
  } catch (e) {
    if (!res.headersSent) return res.status(500).json({ error: "Couldn't prepare the download. Please try again." });
    console.error(`[dev] download failed mid-way: ${e.message}`);
    res.destroy();
  }
});

// ---------- usage analytics (each person's own videos only) ----------
const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);
const recentViews = new Map(); // `${jobId}:${type}:${viewer}` -> last counted time
// A viewer is a salted hash of their address and browser, kept in memory for 30 minutes and never
// stored, so ten different people count as ten views while one person replaying counts once.
const VIEW_SALT = crypto.randomBytes(16).toString("hex");
const viewerOf = (req) => crypto.createHash("sha256").update(`${VIEW_SALT}|${req.ip}|${req.get("user-agent") || ""}`).digest("base64url").slice(0, 16);
function countView(j, type, dedupeMs = 30 * 60 * 1000, viewer = "") {
  const k = `${j.id}:${type}:${viewer}`;
  if (dedupeMs && Date.now() - (recentViews.get(k) || 0) < dedupeMs) return false;
  recentViews.set(k, Date.now());
  if (recentViews.size > 50000) for (const [key, t] of recentViews) if (Date.now() - t > dedupeMs) recentViews.delete(key);
  j.stats ||= { plays: 0, downloads: 0, byDay: {} };
  j.stats[type] = (j.stats[type] || 0) + 1;
  const d = (j.stats.byDay[dayKey()] ||= {});
  d[type] = (d[type] || 0) + 1;
  persist(j).catch(() => {});
  return true;
}
// Where a view came from: the referring site's host (no path, nothing about the person).
const sourceOf = (ref) => {
  try {
    const h = new URL(String(ref)).hostname.replace(/^www\./, "").toLowerCase();
    return /^[a-z0-9.-]{1,80}$/.test(h) ? h : "";
  } catch {
    return "";
  }
};
const sizeCache = new Map(); // jobId -> { at, bytes }
async function dirBytes(dir) {
  let total = 0;
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(p);
    else total += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
  }
  return total;
}
async function jobBytes(j) {
  const c = sizeCache.get(j.id);
  if (c && Date.now() - c.at < 5 * 60 * 1000) return c.bytes;
  const bytes = await dirBytes(j.dir);
  sizeCache.set(j.id, { at: Date.now(), bytes });
  return bytes;
}

// ---------- storage per person ----------
async function storageUsed(userId) {
  let total = 0;
  for (const j of jobs.values()) if (ownerOf(j) === userId) total += await jobBytes(j);
  return total;
}
async function storageInfo(u) {
  const limit = auth.storageLimitOf(u);
  return { used: await storageUsed(u.id), limit: Number.isFinite(limit) ? limit : null, cloud: storage.cloudEnabled() };
}
// A message if this person has no room left, else null.
async function storageFull(u) {
  const { used, limit } = await storageInfo(u);
  if (limit == null || used < limit) return null;
  return `Your storage is full (${(used / 1e9).toFixed(1)} GB of ${(limit / 1e9).toFixed(1)} GB). Delete a few videos you don't need and try again.`;
}
app.get("/api/me/storage", requireUser, async (req, res) => res.json(await storageInfo(req.user)));

app.get("/api/me/analytics", requireUser, async (req, res) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const mine = [...jobs.values()].filter((j) => ownerOf(j) === req.user.id);
  const done = mine.filter((j) => j.status === "done" && j.video);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const end = new Date(today.getTime() + 864e5);
  const start = new Date(today.getTime() - (days - 1) * 864e5);
  const prevStart = new Date(start.getTime() - days * 864e5);
  const inRange = (iso, a, b) => !!iso && new Date(iso) >= a && new Date(iso) < b;
  const dayList = [];
  for (let t = start.getTime(); t < end.getTime(); t += 864e5) dayList.push(dayKey(new Date(t)));
  // a count of one kind for one video between two days
  const sum = (j, type, a, b) => Object.entries(j.stats?.byDay || {}).reduce((x, [d, v]) => x + (new Date(d) >= a && new Date(d) < b ? v[type] || 0 : 0), 0);
  const all = (type, a, b) => mine.reduce((x, j) => x + sum(j, type, a, b), 0);
  // how far people watched: the share of starts that reached each step
  const reach = (a, b) => {
    const st = all("views", a, b);
    return { starts: st, steps: ["q25", "q50", "q75", "q100"].map((q) => all(q, a, b)) };
  };
  const avgWatched = (r) => (r.starts ? Math.min(1, (0.125 * r.starts + 0.25 * (r.steps[0] + r.steps[1] + r.steps[2]) + 0.125 * r.steps[3]) / r.starts) : null);
  const now = reach(start, end), before = reach(prevStart, start);
  const sources = new Map();
  for (const j of mine) for (const [d, v] of Object.entries(j.stats?.byDay || {})) if (new Date(d) >= start && new Date(d) < end) for (const [k, n] of Object.entries(v.src || {})) sources.set(k, (sources.get(k) || 0) + n);
  const voiceName = (id) => VOICES.find((v) => v.id === id)?.name || String(id || "").replace(/^\w+:/, "");
  const videos = [];
  for (const j of done) {
    const r = { starts: sum(j, "views", start, end), steps: ["q25", "q50", "q75", "q100"].map((q) => sum(j, q, start, end)) };
    videos.push({
      id: j.id,
      title: j.brand?.name || j.title || j.url,
      url: j.url,
      thumb: `/output/${j.id}/thumb.jpg`,
      src: `/output/${j.id}/${encodeURIComponent(j.video)}`,
      duration: j.duration || 0,
      format: j.options?.format || "16:9",
      createdAt: j.createdAt,
      views: r.starts,
      allViews: j.stats?.views || 0,
      finished: r.steps[3],
      watched: avgWatched(r),
      downloads: sum(j, "downloads", start, end),
      share: j.share?.token || null,
      bytes: await jobBytes(j),
      daily: dayList.map((d) => j.stats?.byDay?.[d]?.views || 0),
      voice: voiceName(j.options?.voice),
      music: MOODS[j.options?.music]?.label || (j.options?.music ? "Your own track" : ""),
    });
  }
  videos.sort((a, b) => b.views - a.views || b.downloads - a.downloads || (b.createdAt || "").localeCompare(a.createdAt || ""));
  const finished = mine.filter((j) => j.status === "done" || j.status === "failed");
  const made = mine.filter((j) => j.makeSeconds);
  res.json({
    days,
    period: {
      views: now.starts,
      prevViews: before.starts,
      watched: avgWatched(now),
      prevWatched: avgWatched(before),
      finishRate: now.starts ? now.steps[3] / now.starts : null,
      prevFinishRate: before.starts ? before.steps[3] / before.starts : null,
      downloads: all("downloads", start, end),
      prevDownloads: all("downloads", prevStart, start),
      videos: done.filter((j) => inRange(j.createdAt, start, end)).length,
      prevVideos: done.filter((j) => inRange(j.createdAt, prevStart, start)).length,
    },
    reach: now,
    daily: dayList.map((d) => ({
      date: d,
      views: mine.reduce((a, j) => a + (j.stats?.byDay?.[d]?.views || 0), 0),
      downloads: mine.reduce((a, j) => a + (j.stats?.byDay?.[d]?.downloads || 0), 0),
      videos: done.filter((j) => (j.createdAt || "").slice(0, 10) === d).length,
    })),
    sources: [...sources.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, 8),
    videos,
    totals: {
      videos: done.length,
      shared: done.filter((j) => j.share).length,
      successRate: finished.length ? done.length / finished.length : null,
      avgMakeSeconds: made.length ? made.reduce((a, j) => a + j.makeSeconds, 0) / made.length : null,
    },
    usage: { today: videosToday(req.user.id), dailyLimit: Number.isFinite(auth.dailyLimitOf(req.user)) ? auth.dailyLimitOf(req.user) : null, storage: await storageInfo(req.user) },
  });
});

// ---------- video files (owner only) ----------
// ---------- share links ----------
// Off by default. The owner turns a link on for one video; anyone with the link
// can watch it (nothing else of theirs). Turning it off makes the old link dead.
app.post("/api/jobs/:id/share", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (req.body?.on === false) j.share = null;
  else {
    if (!j.video) return res.status(409).json({ error: "The video isn't finished yet" });
    j.share ||= { token: crypto.randomBytes(16).toString("base64url"), at: new Date().toISOString() };
  }
  await persist(j);
  res.json({ share: j.share || null });
});
const sharedJob = (token) => {
  if (!/^[\w-]{16,40}$/.test(String(token))) return null;
  for (const j of jobs.values()) if (j.share?.token === token && j.video) return j;
  return null;
};
const htmlEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function watchPage(j, req, embed) {
  const t = j.share.token;
  const name = j.brand?.name || j.title || "Video";
  const origin = `${req.protocol}://${req.get("host")}`;
  const [w, h] = { "9:16": [1080, 1920], "1:1": [1080, 1080] }[j.options?.format] || [1920, 1080];
  const tracker = `<script>(()=>{const v=document.querySelector("video"),u="/v/${t}/watch",sent={};const send=(e,x)=>{if(sent[e])return;sent[e]=1;const b=JSON.stringify(Object.assign({e},x||{}));navigator.sendBeacon?navigator.sendBeacon(u,new Blob([b],{type:"application/json"})):fetch(u,{method:"POST",headers:{"content-type":"application/json"},body:b,keepalive:true})};v.addEventListener("playing",()=>send("start",{src:document.referrer,embed:${embed ? 1 : 0}}));v.addEventListener("timeupdate",()=>{if(!v.duration)return;const p=v.currentTime/v.duration;for(const q of [25,50,75])if(p>=q/100)send("q"+q);if(p>=.97)send("q100")});v.addEventListener("ended",()=>send("q100"))})()</script>`;
  const video = `<video src="/v/${t}/video.mp4" poster="/v/${t}/thumb.jpg" controls playsinline preload="metadata"${embed ? "" : " autoplay muted"} style="aspect-ratio:${w}/${h}${embed ? "" : `;width:min(100%,calc(76vh*${w}/${h}))`}"><track kind="captions" src="/v/${t}/captions.vtt" srclang="en" label="English"${embed ? "" : " default"}></video>`;
  if (embed)
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEsc(name)}</title><meta name="robots" content="noindex"><style>html,body{margin:0;height:100%;background:#000}video{width:100%;height:100%;display:block;object-fit:contain}</style></head><body>${video}${tracker}</body></html>`;
  return `<!DOCTYPE html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${htmlEsc(name)} · video</title><meta name="robots" content="noindex">
<meta property="og:type" content="video.other"><meta property="og:title" content="${htmlEsc(name)}"><meta property="og:image" content="${origin}/v/${t}/thumb.jpg"><meta property="og:video" content="${origin}/v/${t}/video.mp4"><meta property="og:video:type" content="video/mp4"><meta property="og:video:width" content="${w}"><meta property="og:video:height" content="${h}"><meta name="twitter:card" content="player"><meta name="twitter:player" content="${origin}/embed/${t}"><meta name="twitter:player:width" content="${w}"><meta name="twitter:player:height" content="${h}">
<link rel="stylesheet" href="/css/base.css"><style>body{min-height:100vh;display:flex;flex-direction:column;background:radial-gradient(60% 50% at 50% 0%,rgba(255,255,255,.06),transparent 70%),var(--paper)}header{padding:18px 24px 0}main{flex:1;display:grid;place-items:center;padding:20px 20px 28px}.box{width:min(1100px,100%)}video{display:block;max-width:100%;background:#000;margin:0 auto;border-radius:16px;box-shadow:var(--sh-3)}h1{font-size:24px;margin:22px 0 4px}p{margin:0;color:var(--ink3);font-size:14px}p a{color:var(--ink2)}footer{padding:14px 24px 26px;font-size:13.5px;color:var(--ink3);text-align:center}footer a{color:var(--ink);font-weight:600}</style></head>
<body><header><a class="wordmark" href="/">Tourcut</a></header><main><div class="box">${video}<h1>${htmlEsc(name)}</h1><p><a href="${htmlEsc(j.url)}" rel="noopener nofollow" target="_blank">${htmlEsc(j.brand?.domain || j.title || "")}</a></p></div></main><footer>Made with <a href="/">Tourcut</a>. Turn your own website into a video.</footer>${tracker}</body></html>`;
}
app.get(["/v/:token", "/embed/:token"], (req, res) => {
  const j = sharedJob(req.params.token);
  if (!j) return res.status(404).type("html").send('<!DOCTYPE html><html lang="en" data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not available</title><link rel="stylesheet" href="/css/base.css"><body style="min-height:100vh;display:grid;place-items:center;text-align:center;padding:24px"><div><h1 style="font-size:28px;margin:0 0 8px">This video isn\'t shared any more.</h1><p class="muted" style="margin:0 0 22px">The person who made it turned its link off.</p><a class="btn" href="/">Go to Tourcut</a></div></body></html>');
  res.setHeader("X-Robots-Tag", "noindex");
  if (req.path.startsWith("/embed/")) {
    // Only the embed player may be shown inside other sites.
    res.removeHeader("X-Frame-Options");
    res.setHeader("Content-Security-Policy", "frame-ancestors *; base-uri 'self'; form-action 'self'; object-src 'none'");
  }
  res.type("html").send(watchPage(j, req, req.path.startsWith("/embed/")));
});
// The share and embed players report a view when playback starts and how far it got (25, 50,
// 75 and 100%), with the referring site. Each viewer counts once per step per 30 minutes.
const WATCH_STEPS = ["start", "q25", "q50", "q75", "q100"];
app.post("/v/:token/watch", smallJson, (req, res) => {
  const j = sharedJob(req.params.token);
  const step = String(req.body?.e || "");
  if (!j || !WATCH_STEPS.includes(step)) return res.status(204).end();
  const viewer = viewerOf(req);
  if (step === "start") {
    if (countView(j, "plays", 30 * 60 * 1000, viewer)) {
      j.stats.views = (j.stats.views || 0) + 1;
      const d = j.stats.byDay[dayKey()];
      d.views = (d.views || 0) + 1;
      const src = sourceOf(req.body?.src) || (req.body?.embed ? "embed" : "direct");
      d.src ||= {};
      if (d.src[src] || Object.keys(d.src).length < 40) d.src[src] = (d.src[src] || 0) + 1;
      persist(j).catch(() => {});
    }
  } else countView(j, step, 30 * 60 * 1000, viewer);
  res.status(204).end();
});
app.get("/v/:token/:file", async (req, res) => {
  const j = sharedJob(req.params.token);
  if (!j) return res.status(404).end();
  const f = req.params.file;
  if (f === "video.mp4") return sendJobFile(j, j.video, req, res); // views are counted by the player (below)
  if (f === "thumb.jpg") return sendJobFile(j, "thumb.jpg", req, res);
  if (f === "captions.vtt") {
    try {
      const { subtitleCues, toVTT } = await import("./src/export.js");
      return res.type("text/vtt").send(toVTT(await subtitleCues(j)));
    } catch {
      return res.status(404).end();
    }
  }
  res.status(404).end();
});

app.use("/output/:id", requireUser, (req, res, next) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).end();
  // The owner watching their own video is not a view; views come from share links and embeds.
  sendJobFile(j, req.path, req, res);
});

// Serve one file of a video from its owner's folder, or from cloud storage if
// the local copy is gone. Paths can't leave the video's folder.
// Where a video's files sit in the bucket: the owner when it was copied there.
const cloudOwnerOf = (j) => j.cloudOwner || ownerOf(j) || j.owner;
// Downloads in other formats are made from the local video file. A video brought
// back from the cloud copy only has its details on this machine, so fetch what's needed first.
async function ensureLocalFiles(j, kind) {
  const need = kind === "srt" || kind === "vtt" ? ["timeline.json"] : [j.video];
  for (const f of need) {
    const p = path.join(j.dir, f);
    if (existsSync(p)) continue;
    if (!(await storage.cloudFetch(cloudOwnerOf(j), j.id, f, p))) throw Object.assign(new Error(`missing ${f}`), { missing: true });
    sizeCache.delete(j.id);
  }
}
async function sendJobFile(j, rel, req, res) {
  const clean = path.normalize(decodeURIComponent(String(rel || ""))).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
  if (!clean || clean.split(/[/\\]/).some((p) => p.startsWith("."))) return res.status(404).end();
  const file = path.join(j.dir, clean);
  if (!file.startsWith(j.dir + path.sep)) return res.status(404).end();
  if (existsSync(file)) return res.sendFile(file, { maxAge: 0, dotfiles: "deny" });
  try {
    const c = await storage.cloudStream(cloudOwnerOf(j), j.id, clean, req.headers.range);
    if (!c) return res.status(404).end();
    res.status(c.status);
    if (c.type) res.setHeader("Content-Type", c.type);
    if (c.length != null) res.setHeader("Content-Length", c.length);
    if (c.range) res.setHeader("Content-Range", c.range);
    res.setHeader("Accept-Ranges", "bytes");
    c.body.on("error", (e) => {
      console.error("[dev] cloud read failed:", e.message);
      res.destroy();
    });
    c.body.pipe(res);
  } catch (e) {
    console.error("[dev] cloud read failed:", e.message);
    res.status(502).end();
  }
}

// ---------- auth API ----------
const meOf = (u) => ({ ...auth.publicUser(u), videosToday: videosToday(u.id), dailyLimit: Number.isFinite(auth.dailyLimitOf(u)) ? auth.dailyLimitOf(u) : null });
app.post("/api/auth/signup", (req, res) => {
  const ip = req.ip;
  if (auth.rateLimited(`signup:${ip}`)) return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  try {
    const u = auth.createUser(req.body?.email, req.body?.password); // always a regular user
    auth.noteFailure(`signup:${ip}`); // counts sign-ups per IP too
    const { token, maxAge } = auth.createSession(u.id);
    auth.updateUser(u.id, { lastLoginAt: new Date().toISOString() });
    setSessionCookie(res, token, maxAge);
    res.json({ user: meOf(u) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post("/api/auth/login", (req, res) => {
  const email = auth.normEmail(req.body?.email);
  const key = `login:${req.ip}:${email}`;
  if (auth.rateLimited(key)) return res.status(429).json({ error: "Too many attempts. Wait 15 minutes and try again." });
  const u = auth.verifyLogin(email, String(req.body?.password || ""));
  if (!u) {
    auth.noteFailure(key);
    return res.status(401).json({ error: "That email and password don't match." });
  }
  if (u.disabled) return res.status(403).json({ error: "This account has been disabled. Ask your admin." });
  auth.clearFailures(key);
  if (u.role === "admin") claimLegacy();
  const { token, maxAge } = auth.createSession(u.id);
  auth.updateUser(u.id, { lastLoginAt: new Date().toISOString() });
  setSessionCookie(res, token, maxAge);
  res.json({ user: meOf(u) });
});
app.post("/api/auth/logout", (req, res) => {
  auth.destroySession(req.token);
  clearSessionCookie(res);
  res.json({ ok: true });
});
app.get("/api/auth/me", (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Please log in" });
  res.json({ user: meOf(req.user), firstRun: false });
});
app.get("/api/auth/state", (req, res) => res.json({ loggedIn: !!req.user, google: googleReady() }));
app.post("/api/auth/password", requireUser, (req, res) => {
  try {
    auth.changePassword(req.user.id, String(req.body?.current || ""), req.body?.next);
    auth.destroyOtherSessions(req.user.id, req.token);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post("/api/auth/delete-account", requireUser, async (req, res) => {
  const u = req.user;
  if (!auth.checkUserPassword(u.id, String(req.body?.password || ""))) return res.status(400).json({ error: "Your password isn't right." });
  if (isAdmin(u) && auth.listUsers().filter((x) => x.role === "admin" && x.id !== u.id).length === 0 && auth.listUsers().length > 1)
    return res.status(400).json({ error: "You're the only admin. Make someone else an admin first." });
  const mine = [...jobs.values()].filter((j) => ownerOf(j) === u.id);
  if (mine.some((j) => j.status === "running")) return res.status(409).json({ error: "One of your videos is rendering. Try again when it's done." });
  for (const j of mine) await removeJob(j);
  await feedback.removeFeedbackOf(u.id).catch(() => {});
  userKeys.deleteKeys(u.id);
  auth.deleteUser(u.id);
  await fs.rm(path.join(storage.usersRoot(OUT), u.id), { recursive: true, force: true }).catch(() => {});
  storage.cloudDeleteUser(u.id).catch((e) => console.error("[dev] cloud delete failed:", e.message));
  clearSessionCookie(res);
  res.json({ ok: true });
});

// ---------- Sign in with Google ----------
// Off (and the button stays hidden) until GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set in .env.
const GOOGLE_COOKIE = "tourcut_google";
const googleKeys = () => ({ id: (process.env.GOOGLE_CLIENT_ID || "").trim(), secret: (process.env.GOOGLE_CLIENT_SECRET || "").trim() });
const googleReady = () => !!(googleKeys().id && googleKeys().secret);
const googleRedirectUrl = (req) => (process.env.GOOGLE_REDIRECT_URL || "").trim() || `${req.protocol}://${req.get("host")}/auth/google/callback`;
// Signs the short-lived cookie that remembers a sign-in in progress. It's new on
// every start, so a restart in the middle just means starting the sign-in again.
const STATE_KEY = crypto.randomBytes(32);
const signState = (s) => crypto.createHmac("sha256", STATE_KEY).update(s).digest("base64url");
const setGoogleCookie = (res, value, maxAge) => res.append("Set-Cookie", `${GOOGLE_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=${maxAge}${secureFlag(res)}`);
// Only same-site paths are allowed as a destination after logging in (same rule as public/js/auth.js).
function safeNext(n) {
  n = typeof n === "string" ? n : "";
  return n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/\\") && n.length < 2000 && !/[\x00-\x1f]/.test(n) ? n : "/app";
}
const logSafe = (s) => String(s ?? "").replace(/[^\w .:-]/g, "").slice(0, 120);
function googleFail(res, code, next, detail) {
  if (detail) console.error(`[dev] Google sign-in: ${detail}`);
  setGoogleCookie(res, "", 0);
  res.redirect(`/login?error=${code}${next && next !== "/app" ? `&next=${encodeURIComponent(next)}` : ""}`);
}
app.get("/auth/google", (req, res) => {
  const next = safeNext(req.query.next);
  if (req.user) return res.redirect(next);
  if (!googleReady()) return googleFail(res, "google_unavailable", next);
  const state = crypto.randomBytes(24).toString("base64url");
  const body = `${state}.${Buffer.from(next).toString("base64url")}`;
  setGoogleCookie(res, `${body}.${signState(body)}`, 600);
  const q = new URLSearchParams({ client_id: googleKeys().id, redirect_uri: googleRedirectUrl(req), response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`);
});
app.get("/auth/google/callback", async (req, res) => {
  const [state = "", nextB64 = "", sig = ""] = readCookie(req, GOOGLE_COOKIE).split(".");
  const want = signState(`${state}.${nextB64}`);
  const stateOk = !!state && sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) && req.query.state === state;
  const next = stateOk ? safeNext(Buffer.from(nextB64, "base64url").toString()) : "/app";
  const fail = (code, detail) => googleFail(res, code, next, detail);
  if (!googleReady()) return fail("google_unavailable");
  if (!stateOk) return fail("google_failed", "the state didn't match (it expired, or the sign-in was started in another browser)");
  if (req.query.error) return fail(req.query.error === "access_denied" ? "google_cancelled" : "google_failed", `Google answered "${logSafe(req.query.error)}"`);
  if (typeof req.query.code !== "string" || !req.query.code) return fail("google_failed", "Google sent no code back");
  const { id, secret } = googleKeys();
  let who;
  try {
    const tr = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: req.query.code, client_id: id, client_secret: secret, redirect_uri: googleRedirectUrl(req), grant_type: "authorization_code" }),
      signal: AbortSignal.timeout(10000),
    });
    const tj = await tr.json().catch(() => ({}));
    if (!tr.ok || typeof tj.id_token !== "string") return fail("google_failed", `the code exchange was refused (${tr.status} ${logSafe(tj.error)} ${logSafe(tj.error_description)})`);
    const ir = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tj.id_token)}`, { signal: AbortSignal.timeout(10000) });
    who = await ir.json().catch(() => ({}));
    if (!ir.ok || who.aud !== id || !["accounts.google.com", "https://accounts.google.com"].includes(who.iss) || !who.sub || !who.email)
      return fail("google_failed", `the identity check didn't pass (${ir.status}${ir.ok ? ", wrong audience or issuer" : ""})`);
  } catch (e) {
    // Only the kind of error is logged: the message could carry the request address.
    return fail("google_failed", `couldn't reach Google (${logSafe(e.name)} ${logSafe(e.cause?.code)})`);
  }
  if (who.email_verified !== true && who.email_verified !== "true") return fail("google_unverified", "that Google account's email isn't verified");
  try {
    let u = auth.findByEmail(who.email);
    if (u) {
      if (u.disabled) return fail("account_disabled");
      // The address now belongs to a different Google account than the one linked before.
      if (u.googleSub && u.googleSub !== String(who.sub)) return fail("google_failed", "this email is linked to a different Google account");
      if (!u.googleSub) auth.updateUser(u.id, { googleSub: who.sub });
      if (u.role === "admin") claimLegacy();
    } else {
      const key = `signup:${req.ip}`;
      if (auth.rateLimited(key)) return fail("signups_closed", "too many sign-ups from one address");
      u = auth.createUser(who.email, null, { googleSub: who.sub }); // always a regular user, no password
      auth.noteFailure(key); // counts sign-ups per IP too
    }
    const { token, maxAge } = auth.createSession(u.id);
    auth.updateUser(u.id, { lastLoginAt: new Date().toISOString() });
    setSessionCookie(res, token, maxAge);
    setGoogleCookie(res, "", 0);
    res.redirect(next);
  } catch (e) {
    fail("google_failed", `couldn't open the account (${logSafe(e.message)})`);
  }
});

// ---------- admin API ----------
async function dirSize(dir) {
  let total = 0;
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else total += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
  }
  return total;
}
let diskCache = { at: 0, bytes: 0 };
// ---------- feedback ----------
const feedbackSent = new Map(); // userId -> { day, n }
app.post("/api/feedback", requireUser, async (req, res) => {
  const u = req.user;
  const day = new Date().toISOString().slice(0, 10);
  const c = feedbackSent.get(u.id);
  const n = c && c.day === day ? c.n : 0;
  if (n >= 20) return res.status(429).json({ error: "You've sent a lot of feedback today. Thank you! Try again tomorrow." });
  const body = req.body || {};
  const job = body.jobId ? jobs.get(String(body.jobId)) : null;
  try {
    const fb = await feedback.addFeedback(u, body, canSee(u, job) ? job : null);
    feedbackSent.set(u.id, { day, n: n + 1 });
    console.log(`[dev] Feedback ${fb.id} (${fb.kind}, ${fb.files.length} file(s))`);
    res.json({ ok: true });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error("[dev] Feedback save failed:", e.message);
    res.status(500).json({ error: "We couldn't send that. Please try again." });
  }
});
app.get("/api/admin/feedback", requireAdmin, async (req, res) => {
  res.json({ items: await feedback.listFeedback(), kinds: feedback.KINDS });
});
app.patch("/api/admin/feedback/:id", requireAdmin, async (req, res) => {
  const fb = await feedback.setStatus(req.params.id, String(req.body?.status || ""));
  if (!fb) return res.status(404).json({ error: "Not found" });
  res.json(fb);
});
app.get("/api/admin/feedback/:id/:file", requireAdmin, (req, res) => {
  const f = feedback.fileOf(req.params.id, req.params.file);
  if (!f || !existsSync(f)) return res.status(404).end();
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.sendFile(f);
});

app.get("/api/admin/overview", requireAdmin, async (req, res) => {
  if (Date.now() - diskCache.at > 60000) diskCache = { at: Date.now(), bytes: await dirSize(OUT) };
  const d = new Date();
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
  const all = [...jobs.values()];
  res.json({
    users: auth.listUsers().length,
    admins: auth.listUsers().filter((u) => u.role === "admin").length,
    videos: all.length,
    videosToday: all.filter((j) => (j.createdAt || "") >= start).length,
    failed: all.filter((j) => j.status === "failed").length,
    running: all.filter((j) => j.status === "running").length,
    queued: queue.length,
    diskBytes: diskCache.bytes,
    sessions: auth.sessionCount(),
    feedbackNew: (await feedback.listFeedback()).filter((f) => f.status === "new").length,
    writers: await withUserKeys(null, () => writerStatus()), // machine-level writers only
    keyStats: auth.listUsers().reduce((a, u) => {
      const k = userKeys.keyStatus(u.id);
      if (k.gemini) a.gemini++;
      if (k.groq) a.groq++;
      if ((k.gemini || k.groq) && k.useKeys) a.using++;
      return a;
    }, { gemini: 0, groq: 0, using: 0 }),
    defaultDailyLimit: auth.DEFAULT_DAILY_LIMIT,
    defaultStorageGB: auth.DEFAULT_STORAGE_GB,
    cloudStorage: storage.cloudEnabled(),
    cloudStorageHost: storage.cloudHost(),
    system: { node: process.version, platform: `${process.platform} ${process.arch}`, uptime: Math.round(process.uptime()), rss: process.memoryUsage().rss, port: Number(PORT), outputDir: OUT },
  });
});
// Platform-wide analytics for admins: counts and totals only. No titles, links,
// thumbnails or anything else that would show another person's videos.
app.get("/api/admin/analytics", requireAdmin, (req, res) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const all = [...jobs.values()];
  const users = auth.listUsers();
  const done = all.filter((j) => j.status === "done" && j.video);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const end = new Date(today.getTime() + 864e5);
  const start = new Date(today.getTime() - (days - 1) * 864e5);
  const prevStart = new Date(start.getTime() - days * 864e5);
  const inRange = (iso, a, b) => !!iso && new Date(iso) >= a && new Date(iso) < b;
  const views = (type, a, b) => all.reduce((acc, j) => acc + Object.entries(j.stats?.byDay || {}).reduce((x, [d, v]) => x + (new Date(d) >= a && new Date(d) < b ? v[type] || 0 : 0), 0), 0);
  const activeIn = (a, b) => new Set(all.filter((j) => inRange(j.createdAt, a, b)).map(ownerOf)).size;
  const period = (a, b) => {
    const made = done.filter((j) => inRange(j.createdAt, a, b));
    const ended = all.filter((j) => (j.status === "done" || j.status === "failed") && inRange(j.createdAt, a, b));
    return {
      videos: made.length,
      minutes: made.reduce((x, j) => x + (j.duration || 0), 0) / 60,
      signups: users.filter((u) => inRange(u.createdAt, a, b)).length,
      activeUsers: activeIn(a, b),
      failed: ended.filter((j) => j.status === "failed").length,
      successRate: ended.length ? made.length / ended.length : null,
      plays: views("plays", a, b),
      downloads: views("downloads", a, b),
    };
  };
  const daily = [];
  for (let t = start.getTime(); t < end.getTime(); t += 864e5) {
    const a = new Date(t), b = new Date(t + 864e5);
    const d = dayKey(a);
    daily.push({
      date: d,
      videos: done.filter((j) => (j.createdAt || "").slice(0, 10) === d).length,
      failed: all.filter((j) => j.status === "failed" && (j.createdAt || "").slice(0, 10) === d).length,
      signups: users.filter((u) => (u.createdAt || "").slice(0, 10) === d).length,
      active: activeIn(a, b),
      plays: all.reduce((x, j) => x + (j.stats?.byDay?.[d]?.plays || 0), 0),
      downloads: all.reduce((x, j) => x + (j.stats?.byDay?.[d]?.downloads || 0), 0),
    });
  }
  const recent = done.filter((j) => inRange(j.createdAt, start, end));
  const tally = (list, fn) => {
    const m = new Map();
    for (const j of list) {
      const k = fn(j);
      if (k) m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
  };
  const voiceName = (id) => VOICES.find((v) => v.id === id)?.name || String(id || "").replace(/^\w+:/, "");
  const timed = recent.filter((j) => j.makeSeconds);
  const keys = users.reduce((a, u) => {
    const k = userKeys.keyStatus(u.id);
    if (k.gemini || k.groq) a.withKey++;
    return a;
  }, { withKey: 0 });
  const perUser = new Map();
  for (const j of recent) perUser.set(ownerOf(j), (perUser.get(ownerOf(j)) || 0) + 1);
  const byId = new Map(users.map((u) => [u.id, u]));
  res.json({
    days,
    totals: { users: users.length, videos: done.length, minutes: done.reduce((x, j) => x + (j.duration || 0), 0) / 60, withKey: keys.withKey },
    period: period(start, end),
    prev: period(prevStart, start),
    avgMakeSeconds: timed.length ? timed.reduce((x, j) => x + j.makeSeconds, 0) / timed.length : null,
    daily,
    formats: tally(recent, (j) => j.options?.format || "16:9"),
    voices: tally(recent, (j) => voiceName(j.options?.voice)).slice(0, 6),
    music: tally(recent, (j) => MOODS[j.options?.music]?.label || (j.options?.music ? "Own track" : "")).slice(0, 6),
    tones: tally(recent, (j) => TONES[j.options?.tone]?.label || "").slice(0, 5),
    topMakers: [...perUser.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([id, count]) => ({ email: byId.get(id)?.email || "Deleted account", count })),
  });
});
app.get("/api/admin/users", requireAdmin, async (req, res) => {
  const counts = {}, usedBy = {};
  for (const j of jobs.values()) {
    counts[ownerOf(j)] = (counts[ownerOf(j)] || 0) + 1;
    usedBy[ownerOf(j)] = (usedBy[ownerOf(j)] || 0) + (await jobBytes(j));
  }
  res.json(auth.listUsers().map((u) => ({ ...auth.publicUser(u), aiKeys: (({ gemini, groq, useKeys }) => ({ gemini: !!gemini, groq: !!groq, useKeys }))(userKeys.keyStatus(u.id)), videos: counts[u.id] || 0, videosToday: videosToday(u.id), storageUsed: usedBy[u.id] || 0, storageLimit: Number.isFinite(auth.storageLimitOf(u)) ? auth.storageLimitOf(u) : null, effectiveLimit: Number.isFinite(auth.dailyLimitOf(u)) ? auth.dailyLimitOf(u) : null, you: u.id === req.user.id })));
});
app.patch("/api/admin/users/:id", requireAdmin, (req, res) => {
  const u = auth.findUser(req.params.id);
  if (!u) return res.status(404).json({ error: "No such user" });
  const patch = {};
  if ("role" in req.body) patch.role = req.body.role;
  if ("disabled" in req.body) patch.disabled = !!req.body.disabled;
  if ("dailyLimit" in req.body) patch.dailyLimit = req.body.dailyLimit;
  if ("storageGB" in req.body) patch.storageGB = req.body.storageGB;
  if (u.id === req.user.id && (patch.role === "user" || patch.disabled)) return res.status(400).json({ error: "You can't demote or disable yourself." });
  res.json(auth.publicUser(auth.updateUser(u.id, patch)));
});
app.delete("/api/admin/users/:id", requireAdmin, async (req, res) => {
  const u = auth.findUser(req.params.id);
  if (!u) return res.status(404).json({ error: "No such user" });
  if (u.id === req.user.id) return res.status(400).json({ error: "You can't delete yourself here. Use Account instead." });
  const theirs = [...jobs.values()].filter((j) => ownerOf(j) === u.id);
  if (theirs.some((j) => j.status === "running")) return res.status(409).json({ error: "One of their videos is rendering. Try again when it's done." });
  for (const j of theirs) await removeJob(j);
  await feedback.removeFeedbackOf(u.id).catch(() => {});
  userKeys.deleteKeys(u.id);
  auth.deleteUser(u.id);
  await fs.rm(path.join(storage.usersRoot(OUT), u.id), { recursive: true, force: true }).catch(() => {});
  storage.cloudDeleteUser(u.id).catch((e) => console.error("[dev] cloud delete failed:", e.message));
  res.json({ ok: true, removedVideos: theirs.length });
});

// Keys saved globally before accounts existed move to the first admin's own (encrypted) keys.
function migrateLegacyKeys() {
  const lk = legacyKeys();
  if (!lk.geminiKey && !lk.groqKey) return;
  const admin = auth.firstAdmin();
  if (!admin || userKeys.hasAnyKey(admin.id)) return;
  if (lk.geminiKey) userKeys.setKey(admin.id, "gemini", lk.geminiKey);
  if (lk.groqKey) userKeys.setKey(admin.id, "groq", lk.groqKey);
  saveSettings({ geminiKey: "", groqKey: "" });
  console.log(`Moved the saved AI keys to ${admin.email}'s account.`);
}
// Videos and keys from before accounts existed go to the first admin (made with npm run admin).
function claimLegacy() {
  const admin = auth.firstAdmin();
  if (!admin) return;
  migrateLegacyKeys();
  for (const j of jobs.values())
    if (!j.owner || !auth.findUser(j.owner)) {
      j.owner = admin.id;
      persist(j).catch(() => {});
    }
  organizeStorage().catch(() => {});
}
claimLegacy();
organizeStorage().catch(() => {});

// Each person's videos live in their own folder (output/users/<id>/). Move any
// older videos that still sit in the shared output folder.
async function organizeStorage() {
  let moved = 0, freed = 0;
  for (const j of jobs.values()) {
    const owner = ownerOf(j);
    if (!owner || j.status === "running" || j.status === "queued") continue;
    try {
      if (await storage.moveToOwner(OUT, j, owner)) moved++;
      if (j.status === "done" && j.video) freed += await storage.tidyJob(j);
    } catch (e) {
      console.error(`[dev] Couldn't move ${j.id}: ${e.message}`);
    }
  }
  if (moved) console.log(`[dev] Moved ${moved} video folder(s) into their owners' folders`);
  if (freed) console.log(`[dev] Tidied older video versions, freed ${Math.round(freed / 1e6)} MB`);
  sizeCache.clear();
}

// The writer avoids repeating the shot orders of the latest videos.
for (const j of [...jobs.values()].filter((x) => x.storyboard?.scenes && x.storyboard.writer !== "builtin").sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "")).slice(-6)) noteShape(j.storyboard.scenes);

// Pick up videos the last run didn't finish (server restart, crash, sleep). Runs only
// once this process owns the port: a second copy started while one is still running
// must not take over videos the first one is making.
async function resumeInterrupted() {
for (const j of interrupted.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""))) {
  const kind = j.runKind || (j.storyboard && j.video ? "produce" : "full");
  if (j.stopRequested) {
    await afterStop(j, kind);
    persist(j).catch(() => {});
    continue;
  }
  const resumable = (j.resumes || 0) < 2 && (kind === "full" || existsSync(path.join(j.dir, "capture.json")));
  if (!resumable) {
    j.status = j.video ? "done" : "failed";
    j.error = j.video ? undefined : "This video was interrupted. Please try again.";
    persist(j).catch(() => {});
    continue;
  }
  j.resumes = (j.resumes || 0) + 1;
  j.progress = kind === "full" ? 0 : 0.3;
  j.logs = [...(j.logs || []), { t: Date.now(), m: "Starting again after an interruption" }];
  console.log(`[${j.id.slice(0, 6)}] [dev] Resuming interrupted ${kind} job`);
  enqueue(j, kind);
}
}
if (!auth.firstAdmin()) console.log("No admin account yet. Create one on this machine with:  npm run admin -- you@example.com");

app.listen(PORT, "127.0.0.1", (err) => {
  // Express 5 also calls this when listening failed (with the error), so check first.
  if (err) {
    if (err.code === "EADDRINUSE") console.error(`\n  Tourcut is already running on port ${PORT}. Stop that copy first, then start again.\n`);
    else console.error(err);
    process.exit(1);
  }
  console.log(`\n  Tourcut is running →  http://localhost:${PORT}\n`);
  resumeInterrupted();
  warmUpVoice(); // downloads/loads the local voice model in the background
});
