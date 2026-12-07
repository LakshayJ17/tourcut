// Tourcut — paste a URL, get a polished explainer video. Runs 100% locally.
import express from "express";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { runJob, produce, TONES } from "./src/pipeline.js";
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
import { noteShape } from "./src/script/llm.js";
import * as feedback from "./src/feedback.js";
import { voiceRestingUntil } from "./src/gemini-tts.js";

const root = path.dirname(fileURLToPath(import.meta.url));
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));
const OUT = path.join(root, "output");
const MUSIC = path.join(root, "music");
const PORT = Number(process.env.PORT) || 3000;
await fs.mkdir(OUT, { recursive: true });
await fs.mkdir(MUSIC, { recursive: true });

const app = express();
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
const COOKIE = "sitereel_session";
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}
function setSessionCookie(res, token, maxAge) {
  res.setHeader("Set-Cookie", `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`);
}
const clearSessionCookie = (res) => res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
app.use((req, res, next) => {
  req.token = readCookie(req, COOKIE);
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
const page = (file) => (req, res) => res.sendFile(path.join(PUBLIC, file));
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
  return [...jobs.values()].filter((j) => ownerOf(j) === userId && (j.createdAt || "") >= start).length;
}
const PUBLIC_FIELDS = ["id", "url", "title", "status", "stage", "progress", "logs", "shots", "storyboard", "video", "duration", "options", "brand", "error", "createdAt", "updatedAt", "version", "queuePos", "direction", "share"];
const pub = (j) => ({ ...Object.fromEntries(PUBLIC_FIELDS.map((k) => [k, j[k]])), eta: etaFor(j) });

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
  const ctx = {
    musicDir: MUSIC,
    log: (m) => {
      console.log(`[${job.id.slice(0, 6)}] ${m}`);
      // "[dev]" messages are technical details for the server console only.
      if (m.startsWith("[dev] ")) return;
      job.logs = [...(job.logs || []), { t: Date.now(), m }].slice(-300);
      touch(job);
    },
    stage: (s, p) => {
      job.stage = s;
      if (p != null) job.progress = p;
      touch(job);
    },
    progress: (p) => {
      if (Math.abs(p - (job.progress || 0)) >= 0.004) {
        job.progress = p;
        broadcast(job);
      }
    },
    save: () => touch(job),
  };
  try {
    // The job runs with its owner's own AI keys (or none); see src/settings.js.
    const result = await withUserKeys(userKeys.effectiveKeys(ownerOf(job)), () => (kind === "full" ? runJob(job, ctx) : produce(job, null, ctx)));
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
    storage.uploadJob(job, ownerOf(job), ctx.log).catch((e) => ctx.log(`[dev] Cloud copy failed: ${e.message.slice(0, 120)}`));
  } catch (e) {
    console.error(e);
    job.status = "failed";
    job.error = friendlyError(e);
    ctx.log(`[dev] Failed: ${e.message.split("\n")[0].slice(0, 400)}`);
  }
  touch(job);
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
    length: pick(Number(get("length")), (v) => [30, 45, 60, 90].includes(v), 60),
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
    live: get("live") !== false,
    // export
    fps: pick(Number(get("fps")), (v) => [24, 30, 60].includes(v), 30),
    resolution: pick(String(get("resolution") ?? ""), (v) => ["720", "1080", "1440", "2160"].includes(v), "1080"),
    quality: pick(get("quality"), (v) => ["standard", "high", "max"].includes(v), "high"),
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
    const id = crypto.randomUUID();
    const job = { id, owner: req.user.id, url, title: new URL(url).hostname.replace(/^www\./, ""), options: cleanOptions(req.body.options), createdAt: new Date().toISOString(), logs: [], shots: [], progress: 0, stage: "queued", dir: storage.jobDirFor(OUT, req.user.id, id) };
    await fs.mkdir(job.dir, { recursive: true });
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

// Re-render with an edited script and/or new options (voice, format, music...).
app.post("/api/jobs/:id/render", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (j.status === "running" || j.status === "queued") return res.status(409).json({ error: "This video is still being made" });
  if (!existsSync(path.join(j.dir, "capture.json"))) return res.status(400).json({ error: "This job has no captured site; start a new video" });
  if (Array.isArray(req.body.scenes) && !req.body.scenes.length) return res.status(400).json({ error: "A video needs at least one scene" });
  const full = await storageFull(req.user);
  if (full) return res.status(413).json({ error: full });
  j.options = cleanOptions(req.body.options || {}, j.options);
  if (Array.isArray(req.body.scenes) && j.storyboard) {
    j.storyboard.scenes = req.body.scenes.slice(0, 20).map((s, i) => {
      const prev = j.storyboard.scenes.find((x) => x.id === s.id) || j.storyboard.scenes[i] || {};
      return {
        ...prev,
        type: ["intro", "browser", "focus", "split", "phone", "montage", "outro", "statement", "stat"].includes(s.type) ? s.type : prev.type,
        voiceover: humanize(String(s.voiceover ?? prev.voiceover ?? "").slice(0, 600)),
        headline: noDashes(s.headline ?? prev.headline ?? "").slice(0, 80),
        subline: noDashes(s.subline ?? prev.subline ?? "").slice(0, 140),
        bullets: Array.isArray(s.bullets) ? s.bullets.map(String).slice(0, 3) : prev.bullets || [],
        cta: s.cta != null ? String(s.cta).slice(0, 30) : prev.cta,
      };
    });
  }
  const first = j.status === "review";
  j.logs = [...(j.logs || []), { t: Date.now(), m: first ? "Making the video from your script" : "Making a new version with your changes" }];
  j.progress = 0.3;
  enqueue(j, "produce");
  res.json(pub(j));
});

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
  storage.cloudDelete(ownerOf(j) || j.owner, j.id).catch((e) => console.error("[dev] cloud delete failed:", e.message));
}
app.delete("/api/jobs/:id", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  if (j.status === "running") return res.status(409).json({ error: "Can't delete while rendering" });
  await removeJob(j);
  res.json({ ok: true });
});

// Other formats of a finished video (H.264, HEVC, WebM, GIF preview, audio). Cached by src/export.js.
const EXPORT_KINDS = ["mp4", "hevc", "webm", "gif", "audio", "srt", "vtt"];
const exporting = new Map();
app.get("/api/jobs/:id/export", requireUser, async (req, res) => {
  const j = jobs.get(req.params.id);
  if (!canSee(req.user, j)) return res.status(404).json({ error: "Not found" });
  const kind = String(req.query.kind || "mp4");
  if (!EXPORT_KINDS.includes(kind)) return res.status(400).json({ error: "Unknown export type" });
  if (!j.video || j.status === "running" || j.status === "queued") return res.status(409).json({ error: "The video isn't finished yet" });
  try {
    const { exportVideo } = await import("./src/export.js");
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
    console.error(e);
    res.status(500).json({ error: "Couldn't prepare that file. Please try again." });
  }
});

// ---------- usage analytics (each person's own videos only) ----------
const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);
const recentViews = new Map(); // `${jobId}:${type}` -> last counted time
function countView(j, type, dedupeMs = 30 * 60 * 1000) {
  const k = `${j.id}:${type}`;
  if (dedupeMs && Date.now() - (recentViews.get(k) || 0) < dedupeMs) return;
  recentViews.set(k, Date.now());
  j.stats ||= { plays: 0, downloads: 0, byDay: {} };
  j.stats[type] = (j.stats[type] || 0) + 1;
  const d = (j.stats.byDay[dayKey()] ||= {});
  d[type] = (d[type] || 0) + 1;
  persist(j).catch(() => {});
}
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
  const start = new Date(today.getTime() - (days - 1) * 864e5);
  const prevStart = new Date(start.getTime() - days * 864e5);
  const inRange = (iso, a, b) => iso && new Date(iso) >= a && new Date(iso) < b;
  const end = new Date(today.getTime() + 864e5);
  const sumViews = (type, a, b) =>
    mine.reduce((acc, j) => acc + Object.entries(j.stats?.byDay || {}).reduce((x, [d, v]) => x + (new Date(d) >= a && new Date(d) < b ? v[type] || 0 : 0), 0), 0);
  const daily = [];
  for (let t = start.getTime(); t < end.getTime(); t += 864e5) {
    const d = dayKey(new Date(t));
    daily.push({
      date: d,
      videos: done.filter((j) => (j.createdAt || "").slice(0, 10) === d).length,
      plays: mine.reduce((a, j) => a + (j.stats?.byDay?.[d]?.plays || 0), 0),
      downloads: mine.reduce((a, j) => a + (j.stats?.byDay?.[d]?.downloads || 0), 0),
    });
  }
  const tally = (fn) => {
    const m = new Map();
    for (const j of done) {
      const k = fn(j);
      if (k) m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
  };
  const voiceName = (id) => VOICES.find((v) => v.id === id)?.name || String(id || "").replace(/^\w+:/, "");
  const made = mine.filter((j) => j.makeSeconds);
  const finished = mine.filter((j) => j.status === "done" || j.status === "failed");
  let storage = 0;
  for (const j of mine) storage += await jobBytes(j);
  res.json({
    days,
    totals: {
      videos: done.length,
      minutes: done.reduce((a, j) => a + (j.duration || 0), 0) / 60,
      plays: mine.reduce((a, j) => a + (j.stats?.plays || 0), 0),
      downloads: mine.reduce((a, j) => a + (j.stats?.downloads || 0), 0),
      successRate: finished.length ? done.length / finished.length : null,
      avgMakeSeconds: made.length ? made.reduce((a, j) => a + j.makeSeconds, 0) / made.length : null,
      storageBytes: storage,
    },
    period: {
      videos: done.filter((j) => inRange(j.createdAt, start, end)).length,
      prevVideos: done.filter((j) => inRange(j.createdAt, prevStart, start)).length,
      minutes: done.filter((j) => inRange(j.createdAt, start, end)).reduce((a, j) => a + (j.duration || 0), 0) / 60,
      prevMinutes: done.filter((j) => inRange(j.createdAt, prevStart, start)).reduce((a, j) => a + (j.duration || 0), 0) / 60,
      plays: sumViews("plays", start, end),
      prevPlays: sumViews("plays", prevStart, start),
      downloads: sumViews("downloads", start, end),
      prevDownloads: sumViews("downloads", prevStart, start),
    },
    daily,
    formats: tally((j) => j.options?.format || "16:9"),
    voices: tally((j) => voiceName(j.options?.voice)).slice(0, 5),
    music: tally((j) => MOODS[j.options?.music]?.label || (j.options?.music ? "Your own track" : "")).slice(0, 5),
    tones: tally((j) => TONES[j.options?.tone]?.label || "").slice(0, 4),
    top: done
      .map((j) => ({ id: j.id, title: j.brand?.name || j.title || j.url, url: j.url, thumb: `/output/${j.id}/thumb.jpg`, duration: j.duration || 0, format: j.options?.format || "16:9", plays: j.stats?.plays || 0, downloads: j.stats?.downloads || 0, createdAt: j.createdAt }))
      .sort((a, b) => b.plays + b.downloads - (a.plays + a.downloads) || (b.createdAt || "").localeCompare(a.createdAt || ""))
      .slice(0, 8),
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
  const video = `<video src="/v/${t}/video.mp4" poster="/v/${t}/thumb.jpg" controls playsinline preload="metadata"${embed ? "" : " autoplay muted"} style="aspect-ratio:${w}/${h}"><track kind="captions" src="/v/${t}/captions.vtt" srclang="en" label="English"${embed ? "" : " default"}></video>`;
  if (embed)
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEsc(name)}</title><meta name="robots" content="noindex"><style>html,body{margin:0;height:100%;background:#000}video{width:100%;height:100%;display:block;object-fit:contain}</style></head><body>${video}</body></html>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${htmlEsc(name)} · video</title><meta name="robots" content="noindex">
<meta property="og:type" content="video.other"><meta property="og:title" content="${htmlEsc(name)}"><meta property="og:image" content="${origin}/v/${t}/thumb.jpg"><meta property="og:video" content="${origin}/v/${t}/video.mp4"><meta property="og:video:type" content="video/mp4"><meta property="og:video:width" content="${w}"><meta property="og:video:height" content="${h}"><meta name="twitter:card" content="player"><meta name="twitter:player" content="${origin}/embed/${t}"><meta name="twitter:player:width" content="${w}"><meta name="twitter:player:height" content="${h}">
<link rel="stylesheet" href="/css/base.css"><style>body{background:#16130f;color:#efe9dc;min-height:100vh;display:flex;flex-direction:column}main{flex:1;display:grid;place-items:center;padding:32px 20px}.box{width:min(1100px,100%)}video{width:100%;max-height:78vh;display:block;background:#000;margin:0 auto}h1{font-family:var(--serif);font-weight:500;font-size:28px;margin:18px 0 4px;color:#efe9dc}p{margin:0;color:#a39b8b;font-size:14px}a{color:#efe9dc}footer{padding:18px 24px;font-size:13px;color:#8f887a;text-align:center}</style></head>
<body><main><div class="box">${video}<h1>${htmlEsc(name)}</h1><p><a href="${htmlEsc(j.url)}" rel="noopener nofollow" target="_blank">${htmlEsc(j.brand?.domain || j.title || "")}</a></p></div></main><footer>Made with <a href="/">Tourcut</a></footer></body></html>`;
}
app.get(["/v/:token", "/embed/:token"], (req, res) => {
  const j = sharedJob(req.params.token);
  if (!j) return res.status(404).type("html").send('<!DOCTYPE html><meta charset="utf-8"><title>Not available</title><body style="font-family:system-ui;padding:40px">This video isn\'t shared any more.</body>');
  res.setHeader("X-Robots-Tag", "noindex");
  if (req.path.startsWith("/embed/")) {
    // Only the embed player may be shown inside other sites.
    res.removeHeader("X-Frame-Options");
    res.setHeader("Content-Security-Policy", "frame-ancestors *; base-uri 'self'; form-action 'self'; object-src 'none'");
  }
  res.type("html").send(watchPage(j, req, req.path.startsWith("/embed/")));
});
app.get("/v/:token/:file", async (req, res) => {
  const j = sharedJob(req.params.token);
  if (!j) return res.status(404).end();
  const f = req.params.file;
  if (f === "video.mp4") {
    const range = String(req.headers.range || "");
    if (!range || /^bytes=0-/.test(range)) countView(j, "plays");
    return sendJobFile(j, j.video, req, res);
  }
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
  // A play = the video being opened (first byte range), counted once per 30 minutes.
  const range = String(req.headers.range || "");
  if (/^\/video-v\d+\.mp4$/.test(req.path) && (!range || /^bytes=0-/.test(range))) countView(j, "plays");
  sendJobFile(j, req.path, req, res);
});

// Serve one file of a video from its owner's folder, or from cloud storage if
// the local copy is gone. Paths can't leave the video's folder.
async function sendJobFile(j, rel, req, res) {
  const clean = path.normalize(decodeURIComponent(String(rel || ""))).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
  if (!clean || clean.split(/[/\\]/).some((p) => p.startsWith("."))) return res.status(404).end();
  const file = path.join(j.dir, clean);
  if (!file.startsWith(j.dir + path.sep)) return res.status(404).end();
  if (existsSync(file)) return res.sendFile(file, { maxAge: 0, dotfiles: "deny" });
  try {
    const c = await storage.cloudStream(ownerOf(j), j.id, clean, req.headers.range);
    if (!c) return res.status(404).end();
    res.status(c.status);
    if (c.type) res.setHeader("Content-Type", c.type);
    if (c.length != null) res.setHeader("Content-Length", c.length);
    if (c.range) res.setHeader("Content-Range", c.range);
    res.setHeader("Accept-Ranges", "bytes");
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
app.get("/api/auth/state", (req, res) => res.json({ loggedIn: !!req.user }));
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
  clearSessionCookie(res);
  res.json({ ok: true });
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

// Pick up videos the last run didn't finish (server restart, crash, sleep).
for (const j of interrupted.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""))) {
  const kind = j.runKind || (j.storyboard && j.video ? "produce" : "full");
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
if (!auth.firstAdmin()) console.log("No admin account yet. Create one on this machine with:  npm run admin -- you@example.com");

app.listen(PORT, "127.0.0.1", () => {
  console.log(`\n  Tourcut is running →  http://localhost:${PORT}\n`);
  warmUpVoice(); // downloads/loads the local voice model in the background
});
