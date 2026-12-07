// Extra download formats, made from the master MP4 on demand and cached per version.
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { run } from "./render.js";

export const EXPORT_KINDS = {
  mp4: { label: "MP4 (H.264)", ext: "mp4", mime: "video/mp4" },
  hevc: { label: "MP4 (HEVC, smaller)", ext: "mp4", mime: "video/mp4" },
  webm: { label: "WebM (VP9)", ext: "webm", mime: "video/webm" },
  gif: { label: "GIF preview (10 s)", ext: "gif", mime: "image/gif" },
  audio: { label: "Audio only (M4A)", ext: "m4a", mime: "audio/mp4" },
  srt: { label: "Subtitles (SRT)", ext: "srt", mime: "application/x-subrip" },
  vtt: { label: "Subtitles (WebVTT)", ext: "vtt", mime: "text/vtt" },
};

// Subtitle cues from the timeline the video was rendered from: each scene's
// caption phrases, shifted to where the scene and its voice start.
export async function subtitleCues(job) {
  const t = JSON.parse(await fs.readFile(path.join(job.dir, "timeline.json"), "utf8"));
  const cues = [];
  for (const s of t.scenes || []) {
    const at = (s.start || 0) + (s.voiceStart || 0);
    if (Array.isArray(s.captions) && s.captions.length) for (const c of s.captions) cues.push({ start: at + c.start, end: at + c.end, text: String(c.text).trim() });
    else if (s.voiceover) cues.push({ start: at, end: (s.start || 0) + (s.dur || 0) - 0.2, text: s.voiceover.trim() });
  }
  // Join tiny fragments into readable two-line phrases (about 42 characters a line).
  const out = [];
  for (const c of cues.filter((c) => c.text && c.end > c.start)) {
    const last = out.at(-1);
    if (last && last.text.length + c.text.length < 84 && c.start - last.end < 0.4 && !/[.!?]$/.test(last.text)) {
      last.text += " " + c.text;
      last.end = c.end;
    } else out.push({ ...c });
  }
  return out;
}
const stamp = (sec, sep) => {
  const ms = Math.max(0, Math.round(sec * 1000));
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}${sep}${p(ms % 1000, 3)}`;
};
const wrap = (text) => {
  if (text.length <= 42) return text;
  const words = text.split(" ");
  let best = text, diff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" "), b = words.slice(i).join(" ");
    if (Math.abs(a.length - b.length) < diff) (diff = Math.abs(a.length - b.length)), (best = `${a}\n${b}`);
  }
  return best;
};
export const toSRT = (cues) => cues.map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${wrap(c.text)}\n`).join("\n");
export const toVTT = (cues) => `WEBVTT\n\n` + cues.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${wrap(c.text)}\n`).join("\n");

const building = new Map();

// Returns { file, filename, mime }.
export async function exportVideo(job, kind = "mp4") {
  const k = EXPORT_KINDS[kind];
  if (!k) throw new Error("Unknown export format");
  if (!job.video) throw new Error("This video isn't ready yet");
  const master = path.join(job.dir, job.video);
  const base = `${String(job.brand?.name || job.title || "video").replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "") || "video"}-${String(job.options?.format || "16:9").replace(":", "x")}`;
  const filename = `${base}${kind === "hevc" ? "-hevc" : kind === "gif" ? "-preview" : ""}.${k.ext}`;
  if (kind === "mp4") return { file: master, filename, mime: k.mime };
  if (kind === "srt" || kind === "vtt") {
    const out = path.join(job.dir, "exports", `${kind}-v${job.version || 1}.${k.ext}`);
    await fs.mkdir(path.dirname(out), { recursive: true });
    const cues = await subtitleCues(job);
    await fs.writeFile(out, kind === "srt" ? toSRT(cues) : toVTT(cues));
    return { file: out, filename: `${base}.${k.ext}`, mime: k.mime };
  }
  const out = path.join(job.dir, "exports", `${kind}-v${job.version || 1}.${k.ext}`);
  if (existsSync(out)) return { file: out, filename, mime: k.mime };
  if (!building.has(out)) {
    building.set(
      out,
      (async () => {
        await fs.mkdir(path.dirname(out), { recursive: true });
        const tmp = out + ".part." + k.ext;
        const common = ["-y", "-v", "error", "-i", master];
        switch (kind) {
          case "hevc":
            await run("ffmpeg", [...common, "-c:v", "libx265", "-crf", "22", "-preset", "medium", "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", tmp]);
            break;
          case "webm":
            await run("ffmpeg", [...common, "-c:v", "libvpx-vp9", "-crf", "28", "-b:v", "0", "-row-mt", "1", "-deadline", "good", "-cpu-used", "2", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "128k", tmp]);
            break;
          case "gif": {
            const w = (job.options?.format || "16:9") === "16:9" ? 720 : 480;
            const vf = `fps=15,scale=${w}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=192:stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a`;
            await run("ffmpeg", ["-y", "-v", "error", "-t", "10", "-i", master, "-filter_complex", vf, "-loop", "0", tmp]);
            break;
          }
          case "audio":
            await run("ffmpeg", [...common, "-vn", "-c:a", "copy", "-movflags", "+faststart", tmp]);
            break;
        }
        await fs.rename(tmp, out);
      })().finally(() => building.delete(out)),
    );
  }
  await building.get(out);
  return { file: out, filename, mime: k.mime };
}
