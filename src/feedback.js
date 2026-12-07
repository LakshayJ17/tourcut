// Feedback from users: a message, optional screenshots, and optionally a still from
// one of their own videos. Stored locally in data/feedback/<id>/; only admins read it.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "feedback");
export const KINDS = { problem: "Something's wrong", idea: "Idea", praise: "Something I like", other: "Other" };
const MAX_SHOTS = 3;
const MAX_SHOT_BYTES = 4 * 1024 * 1024;
const TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

// Screenshots arrive as data URLs; only real PNG/JPEG/WebP images under 4 MB are kept.
function decodeShot(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) return null;
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length || buf.length > MAX_SHOT_BYTES) return null;
  const magic = { png: buf.subarray(0, 4).toString("hex") === "89504e47", jpg: buf[0] === 0xff && buf[1] === 0xd8, webp: buf.subarray(8, 12).toString() === "WEBP" };
  const ext = TYPES[m[1]];
  return magic[ext] ? { buf, ext } : null;
}

// One frame of the person's own video, at the moment they were looking at.
function grabFrame(video, at, out) {
  return new Promise((resolve) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-y", "-ss", String(Math.max(0, at)), "-i", video, "-frames:v", "1", "-vf", "scale='min(1600,iw)':-2", "-q:v", "3", out]);
    ff.on("close", (c) => resolve(c === 0));
    ff.on("error", () => resolve(false));
  });
}

export async function addFeedback(user, body, job) {
  const message = String(body.message || "").trim().slice(0, 4000);
  if (message.length < 3) throw Object.assign(new Error("Tell us a little more first."), { status: 400 });
  const id = `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(5).toString("hex")}`;
  const dir = path.join(DIR, id);
  await fs.mkdir(dir, { recursive: true });
  const files = [];
  for (const s of (Array.isArray(body.shots) ? body.shots : []).slice(0, MAX_SHOTS)) {
    const shot = decodeShot(s);
    if (!shot) continue;
    const name = `shot${files.length + 1}.${shot.ext}`;
    await fs.writeFile(path.join(dir, name), shot.buf);
    files.push(name);
  }
  let video = null;
  if (job && body.attachFrame && job.video) {
    const at = Math.min(Number(body.at) || 0, (job.duration || 1) - 0.1);
    if (await grabFrame(path.join(job.dir, job.video), at, path.join(dir, "frame.jpg"))) files.push("frame.jpg");
    video = { id: job.id, name: job.brand?.name || job.title || "", at: Math.round(at * 10) / 10 };
  } else if (job) video = { id: job.id, name: job.brand?.name || job.title || "" };
  const fb = {
    id,
    at: new Date().toISOString(),
    user: { id: user.id, email: user.email },
    kind: KINDS[body.kind] ? body.kind : "other",
    message,
    page: String(body.page || "").slice(0, 200),
    files,
    video,
    status: "new",
  };
  await fs.writeFile(path.join(dir, "feedback.json"), JSON.stringify(fb, null, 2));
  return fb;
}

export async function listFeedback() {
  const ids = await fs.readdir(DIR).catch(() => []);
  const all = [];
  for (const id of ids) {
    try {
      all.push(JSON.parse(await fs.readFile(path.join(DIR, id, "feedback.json"), "utf8")));
    } catch {}
  }
  return all.sort((a, b) => b.at.localeCompare(a.at));
}

export async function setStatus(id, status) {
  if (!/^[\w-]+$/.test(id) || !["new", "seen", "done"].includes(status)) return null;
  const file = path.join(DIR, id, "feedback.json");
  const fb = JSON.parse(await fs.readFile(file, "utf8").catch(() => "null"));
  if (!fb) return null;
  fb.status = status;
  await fs.writeFile(file, JSON.stringify(fb, null, 2));
  return fb;
}

// Path of an attachment, or null (only names this module wrote).
export function fileOf(id, name) {
  if (!/^[\w-]+$/.test(id) || !/^(shot[1-3]\.(png|jpg|webp)|frame\.jpg)$/.test(name)) return null;
  return path.join(DIR, id, name);
}

export async function removeFeedbackOf(userId) {
  for (const fb of await listFeedback()) if (fb.user?.id === userId) await fs.rm(path.join(DIR, fb.id), { recursive: true, force: true });
}
