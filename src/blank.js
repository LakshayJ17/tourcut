// Is a picture blank? Used on live footage and on screenshots before they reach a video.
// A picture counts as blank when almost all of it is one flat colour: a page that
// hasn't drawn yet, a 3D scene the browser couldn't render, a spinner on black.
import { spawn } from "node:child_process";

// Browser options for visiting websites. Without a graphics card the browser draws 3D
// (WebGL) scenes as nothing, so sites with a 3D hero came out black or white; software
// graphics draws them properly.
// Always drawn in software, so it works the same on every server (no graphics card needed).
// Heavy 3D pages draw slowly this way; filming notices and uses a still picture for them.
export const SITE_BROWSER = { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--enable-webgl"] };
const withSoftware3d = new WeakSet();
export async function launchSiteBrowser(chromium) {
  const b = await chromium.launch(SITE_BROWSER);
  withSoftware3d.add(b);
  return b;
}
export const draws3d = (browser) => withSoftware3d.has(browser);
// Software 3D slows ordinary pages too (about 40%), so pages are opened normally and only
// a page with a large canvas (a 3D or animated scene) is opened again with it.
export const hasBigCanvas = (page) =>
  page.evaluate(() => [...document.querySelectorAll("canvas")].some((c) => { const r = c.getBoundingClientRect(); return r.width * r.height > innerWidth * innerHeight * 0.25; })).catch(() => false);

// A tiny greyscale copy of a picture (64x40 bytes), for comparing two pictures cheaply.
export function tinyGray(input) {
  return new Promise((resolve) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-i", Buffer.isBuffer(input) ? "pipe:0" : input, "-vf", "scale=64:40", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
    const chunks = [];
    ff.stdout.on("data", (d) => chunks.push(d));
    ff.on("error", () => resolve(null));
    ff.on("close", () => { const b = Buffer.concat(chunks); resolve(b.length >= 64 * 40 ? b : null); });
    if (Buffer.isBuffer(input)) ff.stdin.end(input);
    ff.stdin.on("error", () => {});
  });
}
// Average brightness difference (0..255) between two tiny copies.
export const grayDiff = (a, b) => { if (!a || !b) return 255; let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return d / a.length; };

// Is a large canvas actually showing on the current screen (not scrolled away, faded out or
// clipped by the part of the page holding it)? Those screens need the browser that draws 3D.
export const canvasOnScreen = (page) =>
  page.evaluate(() => {
    for (const c of document.querySelectorAll("canvas")) {
      const r = c.getBoundingClientRect();
      let x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(innerWidth, r.right), y1 = Math.min(innerHeight, r.bottom);
      let o = 1;
      for (let a = c; a && a !== document.documentElement; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.display === "none" || cs.visibility === "hidden") { o = 0; break; }
        o *= +cs.opacity;
        if (a !== c && (cs.overflow !== "visible" || cs.clipPath !== "none")) {
          const q = a.getBoundingClientRect();
          x0 = Math.max(x0, q.left); y0 = Math.max(y0, q.top); x1 = Math.min(x1, q.right); y1 = Math.min(y1, q.bottom);
        }
      }
      if (o > 0.2 && x1 > x0 && y1 > y0 && (x1 - x0) * (y1 - y0) > innerWidth * innerHeight * 0.25) return true;
    }
    return false;
  }).catch(() => false);

// Share (0..1) of pixels close to the picture's typical brightness.
// input: a file path or a Buffer (JPEG/PNG). crop: [x, y, w, h] in pixels, or fractions
// of the picture when all four are <= 1.
export function flatShare(input, crop = null) {
  const W = 64, H = 40;
  const c = crop
    ? crop.every((v) => v <= 1)
      ? `crop=iw*${crop[2]}:ih*${crop[3]}:iw*${crop[0]}:ih*${crop[1]},`
      : `crop=${Math.round(crop[2])}:${Math.round(crop[3])}:${Math.round(crop[0])}:${Math.round(crop[1])},`
    : "";
  const buf = Buffer.isBuffer(input);
  return new Promise((resolve) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-i", buf ? "pipe:0" : input, "-vf", `${c}scale=${W}:${H}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
    const chunks = [];
    ff.stdout.on("data", (d) => chunks.push(d));
    ff.on("error", () => resolve(0));
    ff.on("close", () => {
      const px = Buffer.concat(chunks);
      if (px.length < W * H) return resolve(0);
      const sorted = [...px].sort((a, b) => a - b);
      const med = sorted[sorted.length >> 1];
      let near = 0;
      for (const v of px) if (Math.abs(v - med) <= 10) near++;
      resolve(near / px.length);
    });
    if (buf) ff.stdin.end(input);
    ff.stdin.on("error", () => {});
  });
}

// The middle of a website view (its sticky header and the very bottom left out).
export const VIEW_MIDDLE = [0.08, 0.14, 0.84, 0.72];
export const isBlank = async (input, crop = VIEW_MIDDLE) => (await flatShare(input, crop)) >= 0.985;

// One frame of a finished video at time t (seconds), judged in its middle, where the
// website sits in browser and zoom shots. Returns the flat share like flatShare.
export function frameFlatShare(video, t, crop = [0.3, 0.32, 0.4, 0.36]) {
  const W = 64, H = 40;
  return new Promise((resolve) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-ss", String(Math.max(0, t)), "-i", video, "-vf", `crop=iw*${crop[2]}:ih*${crop[3]}:iw*${crop[0]}:ih*${crop[1]},scale=${W}:${H}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
    const chunks = [];
    ff.stdout.on("data", (d) => chunks.push(d));
    ff.on("error", () => resolve(0));
    ff.on("close", () => {
      const px = Buffer.concat(chunks);
      if (px.length < W * H) return resolve(0);
      const med = [...px].sort((a, b) => a - b)[px.length >> 1];
      let near = 0;
      for (const v of px) if (Math.abs(v - med) <= 10) near++;
      resolve(near / px.length);
    });
  });
}
