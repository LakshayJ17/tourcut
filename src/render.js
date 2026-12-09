// Renders the compositor frame-by-frame in headless Chromium (several pages in
// parallel), pipes JPEG frames to ffmpeg/x264, then joins the segments.
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const COMPOSITOR = pathToFileURL(path.join(here, "compositor", "index.html")).href;

export const FORMATS = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
};

// Quality presets for the master file (x264). "max" is visually lossless.
export const QUALITY = {
  standard: { crf: 21, preset: "medium", jpeg: 90 },
  high: { crf: 18, preset: "slow", jpeg: 93 },
  max: { crf: 15, preset: "slow", jpeg: 96 },
};
// Resolution = the short side of the output; the layout is always designed at 1080.
export const resolutionScale = (res) => (Number(res) || 1080) / 1080;

// Runs the compositor's own check on every scene (see __inspect) and returns the problems found.
export async function inspectTimeline(timeline, assetsDir) {
  const browser = await chromium.launch({ args: ["--allow-file-access-from-files", "--disable-web-security", "--font-render-hinting=none"] });
  try {
    const page = await browser.newPage({ viewport: { width: timeline.width, height: timeline.height } });
    await page.goto(COMPOSITOR);
    await page.evaluate((d) => window.__init(d), { ...timeline, base: pathToFileURL(assetsDir).href + "/" });
    const out = [];
    for (let i = 0; i < timeline.scenes.length; i++) {
      const issues = await page.evaluate((k) => window.__inspect(k), i);
      if (issues.length) out.push({ index: i, id: timeline.scenes[i].id, type: timeline.scenes[i].type, issues });
    }
    return out;
  } finally {
    await browser.close();
  }
}

// Chrome draws a page in tiles, in the background. A frame grabbed before every tile is drawn
// shows white blocks for that one frame: a flash. These flags make Chrome finish every
// drawing stage (and decode every image) before it produces a frame, so a grab never sees
// a half-drawn page.
const RENDER_ARGS = [
  "--allow-file-access-from-files", "--disable-web-security", "--font-render-hinting=none",
  "--run-all-compositor-stages-before-draw", "--disable-checker-imaging",
  "--disable-new-content-rendering-timeout", "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  "--force-gpu-mem-available-mb=8192", "--force-gpu-mem-discardable-limit-mb=4096",
];

// Standard video colour labels (see the encoder below).
export const COLOR_TAGS = ["-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];

export async function renderFrames(timeline, assetsDir, outFile, { fps = 30, scale = 1, quality = "high", onProgress = () => {}, workers, log = () => {} } = {}) {
  const Q = QUALITY[quality] || QUALITY.high;
  const total = Math.ceil(timeline.duration * fps);
  // Big frames use a lot of memory per page: fewer pages in parallel at 1440p and 4K.
  const cap = scale >= 1.9 ? 3 : scale > 1.1 ? 4 : 6;
  const n = Math.max(1, Math.min(workers || Math.max(2, Math.floor(os.cpus().length / 2)), cap));
  const per = Math.ceil(total / n);
  const browser = await chromium.launch({ args: RENDER_ARGS });
  const segDir = path.join(path.dirname(outFile), "segments");
  await fs.rm(segDir, { recursive: true, force: true });
  await fs.mkdir(segDir, { recursive: true });
  const done = new Array(n).fill(0);
  const data = { ...timeline, base: pathToFileURL(assetsDir).href + "/" };
  const ranges = [];
  for (let w = 0; w < n; w++) {
    const from = w * per, to = Math.min(total, from + per);
    if (from < to) ranges.push({ w, from, to, file: path.join(segDir, `seg${String(w).padStart(2, "0")}.mp4`) });
  }

  // One part of the video: its frames, drawn by its own page and encoded to its own file.
  // "careful" (used to redo a part that flashed) waits a little longer before each frame.
  const renderSegment = async ({ w, from, to, file }, careful = false) => {
    const page = await browser.newPage({ viewport: { width: timeline.width, height: timeline.height }, deviceScaleFactor: scale });
    page.on("pageerror", (e) => console.error("[compositor]", e.message));
    await page.goto(COMPOSITOR);
    await page.evaluate((d) => window.__init(d), data);
    // Grab frames straight from the compositor surface (much faster than page.screenshot at 4K).
    const cdp = await page.context().newCDPSession(page);
    const grab = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const shot = await Promise.race([
            cdp.send("Page.captureScreenshot", { format: "jpeg", quality: Q.jpeg, optimizeForSpeed: true, clip: { x: 0, y: 0, width: timeline.width, height: timeline.height, scale } }),
            new Promise((_, rej) => setTimeout(() => rej(new Error("frame capture timed out")), 120000)),
          ]);
          return Buffer.from(shot.data, "base64");
        } catch (e) {
          if (attempt >= 2) throw e;
        }
      }
    };
    const ff = spawn("ffmpeg", [
      "-y", "-v", "error",
      "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(fps), "-i", "-",
      // Chrome's frames are full-range JPEGs. Players everywhere (Safari, iPhone, Windows,
      // and sites that re-encode uploads) expect standard video colour: limited range, BT.709,
      // labelled as such. Unlabelled full-range video looks washed out or too dark in some of them.
      "-vf", "scale=in_range=pc:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p",
      "-c:v", "libx264", "-preset", Q.preset, "-crf", String(Q.crf), "-profile:v", "high", "-pix_fmt", "yuv420p",
      ...COLOR_TAGS,
      "-x264-params", `keyint=${fps * 2}:min-keyint=${fps}:colorprim=bt709:transfer=bt709:colormatrix=bt709:range=tv`, "-r", String(fps), file,
    ]);
    let ffErr = "";
    ff.stderr.on("data", (d) => (ffErr += d));
    ff.stdin.on("error", () => {}); // a killed encoder closes its input; the close handler reports it
    const closed = new Promise((res, rej) => ff.on("close", (c) => (c === 0 ? res() : rej(new Error(`ffmpeg: ${ffErr}`)))));
    try {
      for (let f = from; f < to; f++) {
        await page.evaluate((t) => window.__seek(t), f / fps);
        if (careful) await page.evaluate(() => new Promise((r) => setTimeout(r, 40)));
        const buf = await grab();
        if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
        if (!careful) {
          done[w] = f - from + 1;
          if (f % 10 === 0) onProgress(done.reduce((a, b) => a + b, 0) * 0.97 / total);
        }
      }
    } catch (e) {
      // Stopped or failed part-way: don't leave the encoder waiting for frames.
      closed.catch(() => {});
      ff.kill("SIGKILL");
      throw e;
    }
    ff.stdin.end();
    await closed;
    await page.close();
  };
  const join = async () => {
    const list = path.join(segDir, "list.txt");
    await fs.writeFile(list, ranges.map((r) => `file '${path.resolve(r.file).replace(/'/g, "'\\''")}'`).join("\n"));
    await run("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", outFile]);
  };

  try {
    await Promise.all(ranges.map((r) => renderSegment(r)));
    await join();
    // Flash check: a frame that pops out from both its neighbours is a drawing fault, never
    // an effect. Redo just the parts that have one, more carefully, then check again.
    let flashes = await findFlashes(outFile).catch((e) => (log(`[dev] Flash check skipped: ${e.message.slice(0, 160)}`), []));
    if (flashes.length) {
      const redo = ranges.filter((r) => flashes.some((f) => f >= r.from && f < r.to));
      log(`[dev] Flash check: ${flashes.length} flashing frame(s) at ${flashes.slice(0, 8).map((f) => (f / fps).toFixed(2) + "s").join(", ")}; redoing ${redo.length} part(s)`);
      await Promise.all(redo.map((r) => renderSegment(r, true)));
      await join();
      flashes = await findFlashes(outFile).catch(() => []);
      log(flashes.length ? `[dev] Flash check: ${flashes.length} flashing frame(s) remain at ${flashes.slice(0, 8).map((f) => (f / fps).toFixed(2) + "s").join(", ")}` : "[dev] Flash check: fixed");
    } else log("[dev] Flash check: no flashing frames");
    onProgress(1);
  } finally {
    await browser.close();
    await fs.rm(segDir, { recursive: true, force: true }).catch(() => {});
  }
  return outFile;
}

// Frames (by index) that differ sharply from both neighbours while those neighbours are
// calm: a one-frame flash. Measured on a small copy, so it takes seconds.
export async function findFlashes(file, { jump = 6, calm = 1.5 } = {}) {
  const txt = await output("ffmpeg", ["-v", "error", "-i", file, "-vf", "scale=320:-2,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-f", "null", "-"]);
  // d[k] is how much frame k+1 differs from frame k
  const d = [...txt.matchAll(/YAVG=([\d.]+)/g)].map((m) => +m[1]);
  const out = [];
  for (let k = 1; k < d.length - 1; k++) if (d[k] > jump && d[k + 1] > jump && d[k - 1] < calm && (d[k + 2] ?? 0) < calm) out.push(k + 1);
  return out;
}


// Mix narration (already processed per clip) + room tone + music ducked under the voice.
export async function mixAudio({ clips, duration, music, musicVolume = 0.18, roomTone = true, sfx = null, sfxVolume = 0.7, outFile }) {
  const args = ["-y", "-v", "error"];
  const filters = [];
  clips.forEach((c) => args.push("-i", c.file));
  const voiceLabels = clips.map((c, i) => {
    filters.push(`[${i}:a]aresample=48000,aformat=channel_layouts=mono,adelay=${Math.round(c.at * 1000)}:all=1[v${i}]`);
    return `[v${i}]`;
  });
  filters.push(`${voiceLabels.join("")}amix=inputs=${clips.length}:normalize=0,apad,atrim=0:${duration.toFixed(3)},aformat=channel_layouts=stereo[vraw]`);
  // A faint room tone so the voice never sits in dead digital silence.
  if (roomTone) {
    filters.push(`anoisesrc=color=pink:amplitude=0.004:duration=${duration.toFixed(3)}:sample_rate=48000,highpass=f=100,lowpass=f=2500,aformat=channel_layouts=stereo[rt]`);
    filters.push(`[vraw][rt]amix=inputs=2:normalize=0` + (music ? `,asplit=2[voice][sc]` : `[voice]`));
  } else {
    filters.push(`[vraw]` + (music ? `asplit=2[voice][sc]` : `anull[voice]`));
  }
  let out = "[voice]";
  if (music) {
    const mi = clips.length;
    if (music.loop) args.push("-stream_loop", "-1");
    args.push("-i", music.file);
    filters.push(
      `[${mi}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${duration.toFixed(3)},` +
        (music.reverb ? `aecho=0.8:0.6:70|140|230:0.28|0.18|0.1,lowpass=f=7000,` : "") +
        `volume=${musicVolume},afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0, duration - 2.5).toFixed(2)}:d=2.4[m]`,
    );
    filters.push(`[m][sc]sidechaincompress=threshold=0.02:ratio=6:attack=40:release=600:makeup=1[duck]`);
    filters.push(`[voice][duck]amix=inputs=2:normalize=0[mix]`);
    out = "[mix]";
  }
  if (sfx) {
    // Sound effects sit on top of the mix, slightly tucked under the voice.
    const si = clips.length + (music ? 1 : 0);
    args.push("-i", sfx);
    filters.push(`[${si}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${duration.toFixed(3)},volume=${sfxVolume}[fx]`);
    filters.push(`${out}[fx]amix=inputs=2:normalize=0[withfx]`);
    out = "[withfx]";
  }
  filters.push(`${out}loudnorm=I=-15:TP=-1.5:LRA=11,aresample=48000[final]`);
  args.push("-filter_complex", filters.join(";"), "-map", "[final]", "-c:a", "aac", "-b:a", "192k", "-t", duration.toFixed(3), outFile);
  await run("ffmpeg", args);
  return outFile;
}

export async function mux(video, audio, outFile) {
  await run("ffmpeg", ["-y", "-v", "error", "-i", video, "-i", audio, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "copy", "-shortest", "-movflags", "+faststart", outFile]);
  return outFile;
}

export async function makeThumbnail(video, at, outFile) {
  await run("ffmpeg", ["-y", "-v", "error", "-ss", String(at), "-i", video, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "3", outFile]);
  return outFile;
}

function output(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args);
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", rej);
    p.on("close", (c) => (c === 0 ? res(out) : rej(new Error(`${cmd} failed: ${err.slice(-400)}`))));
  });
}

export function run(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args);
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", rej);
    p.on("close", (c) => (c === 0 ? res() : rej(new Error(`${cmd} failed: ${err.slice(-800)}`))));
  });
}
