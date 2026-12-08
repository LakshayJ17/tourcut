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
// file is ever missing (new machine, cleared disk) it's streamed from the bucket,
// and at startup videos that are only in the bucket get their folder back
// (job.json, thumb.jpg, timeline.json) so they show up in the library again.
// Check the settings with:  npm run storage:check
import fs from "node:fs/promises";
import { existsSync, createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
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
// A version stays while it's current or in the job's version history.
const keptVersion = (job, v) => v === job.version || (job.versions || []).some((x) => x.v === v);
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
    // Older versions are kept while they're in the version history; anything else goes.
    const m = /^(?:video|thumb|timeline)-v(\d+)\.(?:mp4|jpg|json)$/.exec(f);
    if (m && !keptVersion(job, Number(m[1]))) await drop(f);
    if (f === "video-silent.mp4" || f === "live" || f.endsWith(".part.mp4")) await drop(f);
  }
  const ex = path.join(job.dir, "exports");
  for (const f of await fs.readdir(ex).catch(() => [])) if (!f.includes(`-v${job.version || 1}.`)) await drop(path.join("exports", f));
  return freed;
}

// ---------- optional cloud copy ----------
const env = process.env;
export const cloudEnabled = () => !!(env.STORAGE_BUCKET && env.STORAGE_ENDPOINT && env.STORAGE_ACCESS_KEY_ID && env.STORAGE_SECRET_ACCESS_KEY);
// The storage service's address without keys, e.g. "s3.us-west-004.backblazeb2.com".
export function cloudHost() {
  if (!cloudEnabled()) return null;
  try {
    return new URL(env.STORAGE_ENDPOINT).host;
  } catch {
    return null;
  }
}
const bucket = () => env.STORAGE_BUCKET;
let client = null;
export async function cloudClient() {
  if (client) return client;
  const { S3Client } = await import("@aws-sdk/client-s3");
  client = new S3Client({
    region: env.STORAGE_REGION || "auto",
    endpoint: env.STORAGE_ENDPOINT,
    forcePathStyle: env.STORAGE_PATH_STYLE === "1",
    // Only send checksums when the API requires them: Oracle, B2 and some other
    // S3-compatible services reject the newer checksum headers.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: env.STORAGE_ACCESS_KEY_ID, secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY },
    // The SDK's own warnings go to the console unprefixed; failures are logged by us with "[dev]".
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
  });
  return client;
}
const s3 = cloudClient;
const sdk = () => import("@aws-sdk/client-s3");
const keyFor = (userId, jobId, file) => `users/${userId}/${jobId}/${file}`;
const MIME = { mp4: "video/mp4", jpg: "image/jpeg", json: "application/json", vtt: "text/vtt", srt: "application/x-subrip" };
const mimeOf = (f) => MIME[f.split(".").pop()] || "application/octet-stream";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isMissing = (e) => e?.$metadata?.httpStatusCode === 404 || e?.name === "NoSuchKey" || e?.name === "NotFound";
const short = (e) => String(e?.name && e.name !== "Error" ? `${e.name}: ${e.message}` : e?.message || e).split("\n")[0].slice(0, 160);

// Try a few times with a growing pause: free tiers can be briefly busy.
async function withRetry(fn, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const status = e?.$metadata?.httpStatusCode;
      // Wrong keys, missing bucket etc. won't fix themselves.
      if (i >= tries || (status && status >= 400 && status < 500 && status !== 408 && status !== 429)) throw e;
      await sleep(1000 * 2 ** (i - 1) + Math.random() * 300);
    }
  }
}

// Sends a file from disk without reading it all into memory. A fresh stream per attempt.
async function putFile(userId, jobId, file, p) {
  const { PutObjectCommand } = await sdk();
  const c = await s3();
  await withRetry(async () => {
    const { size } = await fs.stat(p);
    await c.send(new PutObjectCommand({ Bucket: bucket(), Key: keyFor(userId, jobId, file), Body: createReadStream(p), ContentLength: size, ContentType: mimeOf(file) }));
  });
}
const metaOf = (job) => {
  const { dir, logs, ...meta } = job;
  return JSON.stringify(meta);
};
async function putMeta(userId, job) {
  const { PutObjectCommand } = await sdk();
  const c = await s3();
  const body = metaOf(job);
  await withRetry(() => c.send(new PutObjectCommand({ Bucket: bucket(), Key: keyFor(userId, job.id, "job.json"), Body: body, ContentLength: Buffer.byteLength(body), ContentType: "application/json" })));
}

// Copy the files someone needs to watch, share and re-download their video:
// the video, its thumbnail, its timeline (for subtitles) and its details.
// Runs after every finished render, including a re-render (a new video-v<N>.mp4).
// Never throws for the caller's sake: a failed copy is logged and the render stands.
export async function uploadJob(job, userId, log = () => {}) {
  if (!cloudEnabled() || !job.video || !userId) return false;
  try {
    let n = 0;
    for (const f of [job.video, "thumb.jpg", "timeline.json", `thumb-v${job.version}.jpg`, `timeline-v${job.version}.json`]) {
      const p = path.join(job.dir, f);
      if (!existsSync(p)) continue;
      await putFile(userId, job.id, f, p);
      n++;
    }
    job.cloudOwner = userId; // where its files are in the bucket, even if the owner changes later
    job.cloudVideo = job.video;
    await putMeta(userId, job);
    log(`[dev] Copied to cloud storage (${n + 1} files)`);
    // Older versions of the video were removed locally by tidyJob; drop them from the bucket too.
    dropOldVersions(userId, job).catch(() => {});
    return true;
  } catch (e) {
    log(`[dev] Cloud copy failed: ${short(e)}`);
    return false;
  }
}
async function dropOldVersions(userId, job) {
  const { DeleteObjectCommand } = await sdk();
  const c = await s3();
  for (const key of await listKeys(`users/${userId}/${job.id}/`))
    {
      const m = /\/(?:video|thumb|timeline)-v(\d+)\.(?:mp4|jpg|json)$/.exec(key);
      if (m && !keptVersion(job, Number(m[1]))) await c.send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
    }
}

// Keep the bucket's job.json in step with changes like a new title or a share link
// being turned on or off. Waits a few seconds so a burst of changes is one upload.
const metaTimers = new Map();
export function syncMeta(job) {
  if (!cloudEnabled() || job.status !== "done" || !job.video || !job.cloudOwner || job.cloudVideo !== job.video) return;
  clearTimeout(metaTimers.get(job.id));
  metaTimers.set(
    job.id,
    setTimeout(() => {
      metaTimers.delete(job.id);
      putMeta(job.cloudOwner, job).catch((e) => console.error(`[dev] Cloud details update failed: ${short(e)}`));
    }, 5000).unref(),
  );
}

// Stream a file from the bucket (used when the local copy is gone). Supports byte ranges.
export async function cloudStream(userId, jobId, file, range) {
  if (!cloudEnabled()) return null;
  const { GetObjectCommand } = await sdk();
  try {
    const r = await (await s3()).send(new GetObjectCommand({ Bucket: bucket(), Key: keyFor(userId, jobId, file), ...(range ? { Range: range } : {}) }));
    return { body: r.Body, type: r.ContentType, length: r.ContentLength, range: r.ContentRange, status: r.ContentRange ? 206 : 200 };
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

// Download one file from the bucket to disk (written next to it first, then moved
// into place, so a half-finished download is never mistaken for the real file).
// Returns false if the bucket doesn't have it.
const fetching = new Map();
export function cloudFetch(userId, jobId, file, dest) {
  if (!cloudEnabled()) return Promise.resolve(false);
  if (!fetching.has(dest))
    fetching.set(
      dest,
      (async () => {
        const c = await cloudStream(userId, jobId, file);
        if (!c) return false;
        await fs.mkdir(path.dirname(dest), { recursive: true });
        const tmp = `${dest}.${process.pid}.download`;
        try {
          await pipeline(c.body, createWriteStream(tmp));
          await fs.rename(tmp, dest);
        } catch (e) {
          await fs.rm(tmp, { force: true });
          throw e;
        }
        return true;
      })().finally(() => fetching.delete(dest)),
    );
  return fetching.get(dest);
}

// Every key under a prefix, page by page (a page holds at most 1000).
async function listKeys(prefix) {
  const { ListObjectsV2Command } = await sdk();
  const c = await s3();
  const keys = [];
  let token;
  do {
    const r = await withRetry(() => c.send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) })));
    for (const o of r.Contents || []) keys.push(o.Key);
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return keys;
}
// One at a time: a video has only a few files, and not every service supports bulk delete.
async function deletePrefix(prefix) {
  const { DeleteObjectCommand } = await sdk();
  const c = await s3();
  let n = 0;
  for (const Key of await listKeys(prefix)) {
    await withRetry(() => c.send(new DeleteObjectCommand({ Bucket: bucket(), Key })));
    n++;
  }
  return n;
}

export async function cloudDelete(userId, jobId) {
  if (!cloudEnabled() || !userId || !jobId) return 0;
  clearTimeout(metaTimers.get(jobId));
  metaTimers.delete(jobId);
  return deletePrefix(`users/${userId}/${jobId}/`);
}
// Everything a person has in the bucket (when their account is deleted).
export async function cloudDeleteUser(userId) {
  if (!cloudEnabled() || !userId) return 0;
  return deletePrefix(`users/${userId}/`);
}

// A quick "can we reach the bucket?" at startup. Returns { ok, reason }.
export async function cloudCheck() {
  if (!cloudEnabled()) return { ok: false, reason: "not set up" };
  const { ListObjectsV2Command } = await sdk();
  try {
    await (await s3()).send(new ListObjectsV2Command({ Bucket: bucket(), MaxKeys: 1 }), { abortSignal: AbortSignal.timeout(15000) });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: short(e) };
  }
}

// Videos that are in the bucket but not on this machine (new machine, cleared
// disk): recreate their folder with job.json, thumb.jpg and timeline.json so the
// library lists them. The video itself keeps streaming from the bucket and is
// downloaded only when a download needs it. Returns how many were restored.
export async function restoreFromCloud(OUT, log = console.log) {
  if (!cloudEnabled()) return 0;
  const local = new Set((await listJobDirs(OUT)).map((d) => path.basename(d)));
  let restored = 0;
  for (const key of await listKeys("users/")) {
    const m = /^users\/([^/]+)\/([^/]+)\/job\.json$/.exec(key);
    if (!m) continue;
    const [, userId, jobId] = m;
    if (local.has(jobId) || /^[._]/.test(userId) || /^[._]/.test(jobId)) continue;
    const dir = jobDirFor(OUT, userId, jobId);
    try {
      const c = await cloudStream(userId, jobId, "job.json");
      if (!c) continue;
      const job = JSON.parse(await c.body.transformToString());
      if (job.id !== jobId || !job.video) continue;
      // Only finished videos are copied to the bucket; make sure it's never re-run.
      job.status = "done";
      job.stage = "done";
      job.progress = 1;
      job.queuePos = 0;
      job.logs = [];
      job.error = undefined;
      job.cloudOwner = userId;
      job.owner ||= userId;
      job.restoredAt = new Date().toISOString();
      await fs.mkdir(dir, { recursive: true });
      for (const f of ["thumb.jpg", "timeline.json"]) await cloudFetch(userId, jobId, f, path.join(dir, f)).catch(() => false);
      // job.json last: a folder without it is ignored, so a half-restored one is retried next start.
      await fs.writeFile(path.join(dir, "job.json"), JSON.stringify(job, null, 2));
      local.add(jobId);
      restored++;
    } catch (e) {
      log(`[dev] Couldn't restore ${jobId} from cloud storage: ${short(e)}`);
    }
  }
  return restored;
}
