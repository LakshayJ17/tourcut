// Where each person's videos live, and an optional copy in the cloud.
//
// On this machine:  output/users/<userId>/<videoId>/...   (one folder per person)
//   Videos made before this layout sit at output/<videoId>/ and are moved into
//   their owner's folder at startup.
//
// In the cloud (optional): any S3-compatible bucket, e.g. Oracle Cloud Object
// Storage, Cloudflare R2 or Backblaze B2 (all have a free tier). Set in .env:
//   STORAGE_BUCKET, STORAGE_ENDPOINT, STORAGE_ACCESS_KEY_ID, STORAGE_SECRET_ACCESS_KEY
//   STORAGE_REGION defaults to "auto" (R2). Oracle needs its region (e.g. ap-mumbai-1)
//   and STORAGE_PATH_STYLE=1. See .env.example.
// Finished videos are copied to  users/<userId>/<videoId>/<file>. If the local
// file is ever missing (new machine, cleared disk) it's streamed from the bucket.
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

export const usersRoot = (OUT) => path.join(OUT, "users");
export const jobDirFor = (OUT, userId, jobId) => path.join(OUT, "users", userId, jobId);

// Every folder that holds a video: legacy flat folders and per-user ones.
export async function listJobDirs(OUT) {
  const dirs = [];
  for (const e of await fs.readdir(OUT, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || e.name.startsWith("_")) continue;
    if (e.name === "users") {
      for (const u of await fs.readdir(path.join(OUT, "users"), { withFileTypes: true }).catch(() => [])) {
        if (!u.isDirectory()) continue;
        for (const j of await fs.readdir(path.join(OUT, "users", u.name), { withFileTypes: true }).catch(() => []))
          if (j.isDirectory()) dirs.push(path.join(OUT, "users", u.name, j.name));
      }
    } else dirs.push(path.join(OUT, e.name));
  }
  return dirs.filter((d) => existsSync(path.join(d, "job.json")));
}

// Move a video's folder into its owner's folder (same disk, so it's instant).
export async function moveToOwner(OUT, job, userId) {
  const want = jobDirFor(OUT, userId, job.id);
  if (!userId || job.dir === want) return false;
  await fs.mkdir(path.dirname(want), { recursive: true });
  await fs.rename(job.dir, want);
  job.dir = want;
  return true;
}

// After a successful render: drop older versions of the video and their exports,
// and leftovers from rendering. Keeps everything needed to render again.
export async function tidyJob(job) {
  let freed = 0;
  const drop = async (f) => {
    const p = path.join(job.dir, f);
    const st = await fs.stat(p).catch(() => null);
    if (!st) return;
    freed += st.isDirectory() ? 0 : st.size;
    await fs.rm(p, { recursive: true, force: true });
  };
  for (const f of await fs.readdir(job.dir).catch(() => [])) {
    if (/^video-v\d+\.mp4$/.test(f) && f !== job.video) await drop(f);
    if (f === "video-silent.mp4" || f === "live" || f.endsWith(".part.mp4")) await drop(f);
  }
  const ex = path.join(job.dir, "exports");
  for (const f of await fs.readdir(ex).catch(() => [])) if (!f.includes(`-v${job.version || 1}.`)) await drop(path.join("exports", f));
  return freed;
}

// ---------- optional cloud copy ----------
const env = process.env;
export const cloudEnabled = () => !!(env.STORAGE_BUCKET && env.STORAGE_ENDPOINT && env.STORAGE_ACCESS_KEY_ID && env.STORAGE_SECRET_ACCESS_KEY);
let client = null;
async function s3() {
  if (client) return client;
  const { S3Client } = await import("@aws-sdk/client-s3");
  client = new S3Client({
    region: env.STORAGE_REGION || "auto",
    endpoint: env.STORAGE_ENDPOINT,
    forcePathStyle: env.STORAGE_PATH_STYLE === "1",
    // Only send checksums when the API requires them: Oracle and some other
    // S3-compatible services reject the newer checksum headers.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: env.STORAGE_ACCESS_KEY_ID, secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY },
  });
  return client;
}
const keyFor = (userId, jobId, file) => `users/${userId}/${jobId}/${file}`;
const MIME = { mp4: "video/mp4", jpg: "image/jpeg", json: "application/json", vtt: "text/vtt", srt: "application/x-subrip" };

// Copy the files someone needs to watch and re-download their video.
export async function uploadJob(job, userId, log = () => {}) {
  if (!cloudEnabled() || !job.video) return false;
  const { PutObjectCommand } = await import("@aws-sdk/client-s3");
  const c = await s3();
  const files = [job.video, "thumb.jpg", "timeline.json"];
  for (const f of files) {
    const p = path.join(job.dir, f);
    if (!existsSync(p)) continue;
    const body = await fs.readFile(p);
    await c.send(new PutObjectCommand({ Bucket: env.STORAGE_BUCKET, Key: keyFor(userId, job.id, f), Body: body, ContentType: MIME[f.split(".").pop()] || "application/octet-stream" }));
  }
  const { dir, logs, ...meta } = job;
  await c.send(new PutObjectCommand({ Bucket: env.STORAGE_BUCKET, Key: keyFor(userId, job.id, "job.json"), Body: JSON.stringify(meta), ContentType: "application/json" }));
  log(`[dev] Copied to cloud storage (${files.length + 1} files)`);
  return true;
}

// Stream a file from the bucket (used when the local copy is gone). Supports byte ranges.
export async function cloudStream(userId, jobId, file, range) {
  if (!cloudEnabled()) return null;
  const { GetObjectCommand } = await import("@aws-sdk/client-s3");
  try {
    const r = await (await s3()).send(new GetObjectCommand({ Bucket: env.STORAGE_BUCKET, Key: keyFor(userId, jobId, file), ...(range ? { Range: range } : {}) }));
    return { body: r.Body, type: r.ContentType, length: r.ContentLength, range: r.ContentRange, status: r.ContentRange ? 206 : 200 };
  } catch (e) {
    if (e?.$metadata?.httpStatusCode === 404 || e?.name === "NoSuchKey") return null;
    throw e;
  }
}

export async function cloudDelete(userId, jobId) {
  if (!cloudEnabled()) return;
  const { ListObjectsV2Command, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
  const c = await s3();
  const list = await c.send(new ListObjectsV2Command({ Bucket: env.STORAGE_BUCKET, Prefix: `users/${userId}/${jobId}/` }));
  // One at a time: a video has only a few files, and not every service supports bulk delete.
  for (const o of list.Contents || []) await c.send(new DeleteObjectCommand({ Bucket: env.STORAGE_BUCKET, Key: o.Key }));
}
