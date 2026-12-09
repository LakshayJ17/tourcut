// End-to-end pipeline: capture → script → voice → music → render → mix.
import { isBlank } from "./blank.js";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { captureSite, viewportFor } from "./capture.js";
import { writeStoryboard, finalizeStoryboard, geometryFor } from "./script/index.js";
import { wordsOf, overlap } from "./script/llm.js";
import { synthesize, synthesizeGeminiScript, localStandIn, processVoice, VOICE_FX } from "./voice.js";
import { geminiVoicesReady } from "./gemini-tts.js";
import { generateMusic, MOODS, beatOf } from "./music.js";
import { generateSfx, sfxEvents } from "./sfx.js";
import { recordLive } from "./live.js";
import { FORMATS, renderFrames, inspectTimeline, mixAudio, mux, makeThumbnail, resolutionScale } from "./render.js";

// Starting points people can pick. The brief steers the script and the AI's choices.
export const PRESETS = {
  launch: { brief: "This is a launch video: open with the boldest hook, keep the pace quick and the energy high, and end on a clear call to try it." },
  explainer: { brief: "This is an explainer: walk through how the product works step by step, in a calm and clear way, so a newcomer fully understands it." },
  social: { brief: "This is a short social clip for a phone feed: hook in the first two seconds, short punchy lines, one idea per shot." },
};

export const TONES = {
  confident: { label: "Confident & clear", speed: 0.9, mood: "warm", prompt: "confident, clear and warm — like a founder demoing to a smart friend" },
  friendly: { label: "Friendly & casual", speed: 0.93, mood: "groove", prompt: "friendly, relaxed and conversational, a little playful" },
  premium: { label: "Premium & cinematic", speed: 0.86, mood: "cinematic", prompt: "calm, premium and understated — like an Apple product film; fewer words, more breathing room" },
  energetic: { label: "Energetic launch", speed: 0.97, mood: "uplifting", prompt: "upbeat and energetic like a launch-day video, but never hypey or salesy" },
};

const MIN_DUR = { intro: 3.2, outro: 3.8, browser: 4.2, focus: 4.4, split: 4.2, phone: 4.0, montage: 4.4 };

export async function runJob(job, ctx) {
  const { log, stage, save, musicDir } = ctx;
  const dir = job.dir;
  const opts = job.options;

  // 1. Capture
  stage("capture", 0.02);
  const capture = await captureSite(job.url, dir, {
    maxPages: Number(opts.length) >= 120 ? 4 : Number(opts.length) >= 60 ? 3 : 2,
    viewport: viewportFor(opts.format),
    log,
    onShot: (f) => {
      job.shots = [...(job.shots || []), f];
      save();
    },
  });
  job.brand = capture.brand;
  // The shape the website shots were taken for (they are laid out for it); kept for re-makes.
  job.shotFormat = opts.format || "16:9";
  job.title = capture.brand.name;
  save();

  // 2. Script
  stage("script", 0.24);
  const tone = TONES[opts.tone] || TONES.confident;
  const notes = [PRESETS[opts.preset]?.brief, opts.notes].filter(Boolean).join(" ");
  const storyboard = await writeStoryboard(capture, { ...opts, notes, tone: tone.prompt, toneKey: opts.tone, tones: TONES, outDir: dir }, log);
  job.storyboard = storyboard;
  // The AI director's picks (tone, music, voice, editing...) replace the manual settings.
  if (opts.aiDirect && storyboard.production) {
    const { why, ...picks } = storyboard.production;
    job.options = { ...opts, ...picks };
    job.direction = storyboard.production;
    const names = [picks.music && MOODS[picks.music]?.label, picks.voice, picks.voiceFx, picks.style].filter(Boolean).join(", ");
    log("Picked a voice, music and editing style to suit your site");
    log(`[dev] AI direction: ${names}${why ? `. ${why}` : ""}`);
  }
  if (storyboard.structure) log(`[dev] Story structure: ${storyboard.structure.replace("_", " ")}`);
  save();
  log("Script ready");

  // Stop here when the person wants to read the script first.
  if (opts.review) {
    job.storyboard = finalizeStoryboard(job.storyboard, capture, job.options);
    save();
    return "review";
  }

  // 3+. Produce
  await produce(job, capture, ctx);
}

// Can be re-run after the user edits the storyboard.
// Voice recordings are reused between versions: each one is saved with a fingerprint of
// everything that changes how it sounds (words, voice, pace, tone, voice style, delivery).
// A line whose fingerprint is unchanged isn't recorded again.
const voiceKey = (parts) => crypto.createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 20);
// Stored by fingerprint (not by scene), so moved or duplicated scenes find theirs too.
async function reuseVoice(voiceDir, _id, key) {
  try {
    const meta = JSON.parse(await fs.readFile(path.join(voiceDir, `k-${key}.json`), "utf8"));
    const file = path.join(voiceDir, `k-${key}.wav`);
    await fs.access(file);
    return { file, duration: meta.duration, captions: meta.captions || [] };
  } catch {
    return null;
  }
}
async function saveVoice(voiceDir, _id, key, vo) {
  try {
    await fs.copyFile(vo.file, path.join(voiceDir, `k-${key}.wav`));
    await fs.writeFile(path.join(voiceDir, `k-${key}.json`), JSON.stringify({ duration: vo.duration, captions: vo.captions }));
  } catch {}
}

// The person's brand kit (name, accent colour, logo) over what was read from the site.
export function withBrand(capture, kit) {
  if (!kit) return capture;
  const brand = { ...capture.brand, colors: { ...(capture.brand?.colors || {}) } };
  if (kit.name && kit.name !== brand.name) (brand.siteName = brand.name), (brand.name = kit.name);
  if (kit.accent) brand.colors.accent = kit.accent;
  if (kit.logo) brand.logo = kit.logo;
  return { ...capture, brand };
}

export async function produce(job, capture, ctx) {
  const { log, stage, progress, save, musicDir } = ctx;
  const dir = job.dir;
  const opts = job.options;
  const tone = TONES[opts.tone] || TONES.confident;
  capture ||= JSON.parse(await fs.readFile(path.join(dir, "capture.json"), "utf8"));
  capture = withBrand(capture, job.brandKit);
  job.storyboard = finalizeStoryboard(job.storyboard, capture, opts);
  // Past every version kept so far, so a restored older version is never overwritten.
  const version = Math.max(job.version || 0, ...(job.versions || []).map((v) => v.v)) + 1;

  // Music choice first: with a generated score, every cut lands on the beat.
  const choice = opts.music || "auto";
  const mood = choice === "auto" ? tone.mood : choice;
  const generated = !choice.startsWith("file:") && choice !== "none";
  const beat = generated ? beatOf(mood) : 0;
  const grid = beat ? (beat > 0.6 ? beat / 2 : beat) : 0;

  // Voice
  stage("voice", 0.34);
  const voiceDir = path.join(dir, "voice");
  await fs.mkdir(voiceDir, { recursive: true });
  const scenes = job.storyboard.scenes;
  const clips = [];
  const vos = new Array(scenes.length).fill(null);
  let voice = opts.voice;
  const remote = String(voice || "").startsWith("gemini:");
  const speed = tone.speed * (Number(opts.speed) || 1);
  const spokenIdx = scenes.map((s, i) => (s.voiceover ? i : -1)).filter((i) => i >= 0);
  // An AI voice reads the whole script in one take, so its lines depend on the whole script.
  const script = remote ? spokenIdx.map((i) => scenes[i].voiceover) : null;
  const keyOf = (i, v = voice) => voiceKey([scenes[i].voiceover, v, speed, opts.tone, opts.voiceFx, Number(opts.pitch) || 0, scenes[i].delivery || "", script]);
  let reused = 0;
  for (const i of spokenIdx) {
    const vo = await reuseVoice(voiceDir, scenes[i].id, keyOf(i));
    if (vo) (vos[i] = vo), reused++;
  }
  if (reused) log(`[dev] Reusing ${reused} of ${spokenIdx.length} voice lines from the last version`);
  let doneCount = reused;
  // Gemini voices: the whole script in one take (one request, one continuous performance).
  // If that fails, the whole video uses one local voice rather than a mix.
  if (remote && reused < spokenIdx.length) {
    try {
      if (!geminiVoicesReady()) throw new Error("no Gemini key");
      log("Recording the voiceover");
      const takes = await synthesizeGeminiScript(
        spokenIdx.map((i) => scenes[i].voiceover),
        spokenIdx.map((i) => path.join(voiceDir, `${scenes[i].id}-raw.wav`)),
        voice,
        { speed, tone: opts.tone, deliveries: spokenIdx.map((i) => scenes[i].delivery || ""), log },
      );
      for (const [k, i] of spokenIdx.entries()) {
        takes[k].file = await processVoice(takes[k].file, path.join(voiceDir, `${scenes[i].id}.wav`), { fx: opts.voiceFx, pitch: opts.pitch });
        vos[i] = takes[k];
        await saveVoice(voiceDir, scenes[i].id, keyOf(i), takes[k]);
      }
      doneCount = spokenIdx.length;
      log(`[dev] Recorded ${spokenIdx.length} lines with ${voice.slice(7)}`);
      progress(0.46);
    } catch (e) {
      const fallback = localStandIn(voice);
      log(e.quota ? "Your Gemini key has used up today's free voice allowance, so this video uses a built-in voice" : "The selected voice isn't available right now, so this video uses a built-in voice");
      log(`[dev] Gemini voice failed (${String(e.message).slice(0, 160)}), using ${fallback}`);
      voice = fallback;
    }
  }
  const record = async (i) => {
    const s = scenes[i];
    if (!s.voiceover || vos[i]) return;
    const kept = await reuseVoice(voiceDir, s.id, keyOf(i));
    if (kept) return void (vos[i] = kept);
    const vo = await synthesize(s.voiceover, path.join(voiceDir, `${s.id}-raw.wav`), { voice, speed, tone: opts.tone, log });
    vo.file = await processVoice(vo.file, path.join(voiceDir, `${s.id}.wav`), { fx: opts.voiceFx, pitch: opts.pitch });
    vos[i] = vo;
    // Saved under the voice that actually spoke it: once an unavailable AI voice works again,
    // its lines are recorded in it rather than reusing the stand-in.
    await saveVoice(voiceDir, s.id, keyOf(i), vo);
    log(`[dev] Recorded voice ${++doneCount}/${scenes.filter((x) => x.voiceover).length}`);
    progress(0.34 + (0.12 * doneCount) / scenes.length);
  };
  // Remote voices are recorded a few lines at a time; local ones one after another.
  const queue = scenes.map((_, i) => i).filter((i) => !vos[i]);
  if (queue.some((i) => scenes[i].voiceover)) log("Recording the voiceover");
  await Promise.all(Array.from({ length: 1 }, async () => {
    while (queue.length) await record(queue.shift());
  }));
  // Lay out the timeline. Each scene gets room to breathe after its line; if the
  // video is still short of the requested length, the extra goes into those pauses.
  const lead = (i) => (i === 0 ? 0.6 : 0.5);
  const tail = (i) => (i === scenes.length - 1 ? 1.6 : 0.65);
  const natural = scenes.map((s, i) => Math.max(MIN_DUR[s.type] || 3.5, lead(i) + (vos[i]?.duration || 0) + tail(i)) + (Number(s.hold) || 0));
  const target = Number(opts.length) || 60;
  const short = target * 0.97 - natural.reduce((a, b) => a + b, 0);
  const middle = scenes.length > 2 ? scenes.length - 2 : 1;
  const extra = short > 0 ? Math.min(short / middle, 2.0) : 0;
  let t = 0;
  for (const [i, s] of scenes.entries()) {
    const vo = vos[i];
    s.start = +t.toFixed(3);
    s.voiceStart = lead(i);
    let end = t + natural[i] + (i > 0 && i < scenes.length - 1 ? extra : 0);
    if (grid && i < scenes.length - 1) end = Math.ceil((end - 0.04) / grid) * grid; // cut on the beat
    s.dur = +(end - t).toFixed(3);
    // Captions show "linear.app", even though the voice says "linear dot app".
    s.captions = (vo?.captions || []).map((c) => ({ ...c, text: c.text.replace(/\b([a-z0-9-]+) dot ([a-z]{2,})\b/gi, "$1.$2") }));
    if (vo) clips.push({ file: vo.file, at: s.start + lead(i) });
    s.beat = beatsFor(s);
    t = end;
  }
  const duration = +t.toFixed(3);
  log(`[dev] Timeline: ${duration.toFixed(1)}s${grid ? `, cuts on the beat (${MOODS[mood]?.bpm} bpm)` : ""}`);
  save();

  // Music, arranged around the cuts: drums drop in on the first cut, final hit on the end card.
  stage("music", 0.46);
  let music = null;
  if (choice.startsWith("file:")) {
    music = { file: path.join(musicDir, path.basename(choice.slice(5))), loop: true, reverb: false };
  } else if (generated) {
    log("Composing the music");
    const marks = { drop: scenes[1]?.start ?? 0, outro: scenes.at(-1).start };
    music = { file: await generateMusic(path.join(dir, "music.wav"), duration, mood, marks), loop: false, reverb: false };
  }
  let sfx = null;
  if (opts.sfx !== false) sfx = await generateSfx(path.join(dir, "sfx.wav"), duration, sfxEvents(scenes, opts.style));

  const fps = [24, 30, 60].includes(Number(opts.fps)) ? Number(opts.fps) : 30;
  const scale = resolutionScale(opts.resolution);
  const fmt = FORMATS[opts.format] || FORMATS["16:9"];
  const timelineOf = () => ({
    ...fmt,
    duration,
    captions: opts.captions !== false,
    captionStyle: opts.captionStyle || "pill",
    style: opts.style || "dynamic",
    brand: capture.brand,
    pages: capture.pages.map((p) => ({ id: p.id, image: p.image, width: p.width, height: p.height, viewportHeight: p.viewportHeight })),
    mobile: capture.mobile,
    scenes,
  });

  // Automatic check: nobody watches every video before it goes out, so every shot is
  // inspected in the real renderer and anything broken is repaired before it's made.
  await checkAndRepair(timelineOf(), capture, dir, log);
  // Live footage of the real site, filmed to match each shot's timing.
  stage("render", 0.5);
  if (opts.live !== false) {
    log("Filming your website");
    try {
      await recordLive(scenes, capture, dir, { style: opts.style, fps, scale, log, onProgress: (p) => progress(0.5 + p * 0.14) });
    } catch (e) {
      log(`[dev] Live filming failed, using screenshots (${e.message.split("\n")[0].slice(0, 120)})`);
    }
  } else scenes.forEach((s) => delete s.live);
  // A click or typing only means something when the real page answers it on screen. A shot
  // shown as a still picture keeps its pointer moving but doesn't pretend to click.
  for (const s of scenes) if (s.action && !s.live) { delete s.action; delete s.actionAt; }

  // Render
  const timeline = timelineOf();
  await fs.writeFile(path.join(dir, "timeline.json"), JSON.stringify(timeline, null, 2));
  const silent = path.join(dir, "video-silent.mp4");
  const outW = Math.round((fmt.width * scale) / 2) * 2, outH = Math.round((fmt.height * scale) / 2) * 2;
  log("Putting the video together");
  log(`[dev] Rendering ${Math.ceil(duration * fps)} frames at ${outW}×${outH}, ${fps} fps, ${opts.quality || "high"} quality`);
  const t0 = Date.now();
  await renderFrames(timeline, dir, silent, { fps, scale, quality: opts.quality, log, onProgress: (p) => progress(0.64 + p * 0.3) });
  log(`[dev] Rendered in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  await fs.rm(path.join(dir, "live"), { recursive: true, force: true }); // frames are big; the video has them
  scenes.forEach((s) => delete s.live);

  // Mix + mux
  stage("mix", 0.95);
  const audio = path.join(dir, "audio.m4a");
  await mixAudio({ clips, duration, music, musicVolume: music && !music.loop ? 1.0 : 0.35, roomTone: VOICE_FX[opts.voiceFx]?.roomTone !== false, sfx, outFile: audio });
  const name = `video-v${version}.mp4`;
  await mux(silent, audio, path.join(dir, name));
  await fs.rm(silent, { force: true });
  await makeThumbnail(path.join(dir, name), Math.min(duration - 0.5, (scenes[1]?.start ?? 0) + 1.5), path.join(dir, "thumb.jpg"));
  job.version = version;
  job.video = name;
  job.duration = duration;
  await keepVersion(job);
  save();
}

// Version history: each finished version keeps its video, thumbnail and timing file
// (video-vN.mp4, thumb-vN.jpg, timeline-vN.json) plus the script and settings that made it,
// so going back restores the script as well. The newest few are kept.
export const VERSIONS_KEPT = 3;
export async function keepVersion(job, at) {
  const v = job.version;
  if (!v || !job.video) return;
  const dir = job.dir;
  for (const [from, to] of [["thumb.jpg", `thumb-v${v}.jpg`], ["timeline.json", `timeline-v${v}.json`]])
    await fs.copyFile(path.join(dir, from), path.join(dir, to)).catch(() => {});
  const entry = {
    v,
    video: job.video,
    at: at || new Date().toISOString(),
    duration: job.duration || 0,
    scenes: JSON.parse(JSON.stringify(job.storyboard?.scenes || [])),
    options: JSON.parse(JSON.stringify(job.options || {})),
  };
  job.versions = [...(job.versions || []).filter((x) => x.v !== v), entry].sort((a, b) => a.v - b.v).slice(-VERSIONS_KEPT);
}

// Finds and fixes what would look broken, up to three rounds:
//  - text running off the frame: that scene's text is set smaller
//  - blank cards in a showcase: those cards are dropped; with fewer than two left, it becomes a tour of the section
//  - a blank website view: the shot moves to the nearest part of the page with something on it
export async function checkAndRepair(timeline, capture, dir, log) {
  const sectionsOf = (pageId) => {
    const page = capture.pages.find((p) => p.id === pageId) || capture.pages[0];
    return { page, sections: page.sections.filter((x) => x.kind !== "header" && x.kind !== "footer") };
  };
  for (let round = 0; round < 3; round++) {
    let found;
    try {
      found = await inspectTimeline(timeline, dir);
    } catch (e) {
      log(`[dev] Automatic check couldn't run (${String(e.message).split("\n")[0].slice(0, 120)})`);
      return;
    }
    if (!found.length) {
      log(round ? "[dev] Automatic check: all shots fixed" : "[dev] Automatic check: no problems");
      return;
    }
    for (const f of found) {
      const sc = timeline.scenes[f.index];
      for (const is of f.issues) {
        log(`[dev] Check: ${f.id} (${f.type}) ${is.kind}${is.text ? ` "${is.text}"` : ""}${is.cards ? ` ${is.cards.length}/${is.total}` : ""}`);
        if (is.kind === "text-outside") sc.textScale = Math.max(0.5, (sc.textScale || 1) * 0.82);
        if (is.kind === "cards-outside") {
          if ((sc.deckScale || 1) > 0.56) sc.deckScale = (sc.deckScale || 1) * 0.84;
          else if ((sc.items || []).length > 2) sc.items = sc.items.slice(0, -1);
        }
        if (is.kind === "blank-cards") {
          const keep = (sc.items || []).filter((_, k) => !is.cards.includes(k));
          if (keep.length >= 2) sc.items = keep;
          else toTour(sc, sectionsOf(sc.page), capture);
        }
        if (is.kind === "blank-view") await showSomething(sc, sectionsOf(sc.page), capture, dir, log);
      }
    }
  }
  log("[dev] Automatic check: some issues remain after three rounds");
}
// A website view came out blank: move the shot to the nearest section of the page that
// has something on it (after the current one first, then before). If the whole page is
// blank, the line plays over a text shot instead.
async function showSomething(sc, { page, sections }, capture, dir, log) {
  const at = Math.max(0, Math.min(sections.length - 1, Number(sc.section) || 0));
  const order = [...sections.keys()].filter((i) => i !== at).sort((a, b) => (a > at) - (b > at) || Math.abs(a - at) - Math.abs(b - at)).reverse();
  const H = page.height || 1;
  for (const i of order) {
    const sec = sections[i];
    const h = Math.min(sec.h, page.viewportHeight || 900);
    const crop = [0.08, Math.min(1, (sec.y + h * 0.14) / H), 0.84, Math.min(1, (h * 0.72) / H)];
    if (await isBlank(path.join(dir, page.image), crop)) continue;
    sc.section = i;
    for (const k of ["focal", "cursor", "focus", "action", "actionAt", "hovers"]) delete sc[k];
    Object.assign(sc, geometryFor(sc, page, sec, capture));
    log(`[dev] Check: ${sc.id} moved to section ${i}, which has something on it`);
    return;
  }
  log(`[dev] Check: ${sc.id} has no visible section; using a text shot`);
  sc.type = "statement";
  sc.headline = String(sc.headline || sc.voiceover || "").split(/[,.;:!?]/)[0].split(/\s+/).slice(0, 5).join(" ");
  for (const k of ["focal", "cursor", "focus", "action", "actionAt", "hovers", "scroll"]) delete sc[k];
}
function toTour(sc, { page, sections }, capture) {
  sc.type = "browser";
  delete sc.items;
  sc.bullets = [];
  Object.assign(sc, geometryFor(sc, page, sections[sc.section] || sections[0], capture));
}

// Beats: the moments inside a shot when the picture changes, taken from the spoken
// phrases so what's on screen follows what's being said. The compositor and the
// live filming both read these, so the overlays and the real page stay in step.
//  - settle: the scroll has arrived (the first phrase introduces, the second gets specific)
//  - move:   the camera moves in on the thing being talked about
//  - act:    the click or typing lands as the control is named
//  - hover:  the cursor reaches each card as its phrase starts
const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
// A timeline for the studio's preview: the scenes laid out as a render would, but with no
// new recording. A line spoken before keeps its real timing and captions; a new or edited
// one is timed from its word count, with captions spread over that time.
export function previewTimeline(scenes, before, capture, opts) {
  const tone = TONES[opts.tone] || TONES.confident;
  const rate = 2.6 * tone.speed * (Number(opts.speed) || 1); // words a second
  const lead = (i) => (i === 0 ? 0.6 : 0.5);
  const tail = (i) => (i === scenes.length - 1 ? 1.6 : 0.65);
  let t = 0;
  const out = scenes.map((src, i) => {
    const s = { ...src };
    delete s.live; // live footage isn't kept after a render; the preview uses the pictures
    const old = before.find((b) => b.voiceover && b.voiceover === s.voiceover && b.captions?.length);
    let spoken = 0;
    if (old) {
      s.captions = old.captions;
      spoken = old.captions.at(-1).end;
    } else if (s.voiceover) {
      const words = s.voiceover.split(/\s+/).filter(Boolean);
      spoken = words.length / rate;
      const chunks = [];
      for (let k = 0; k < words.length; k += 7) chunks.push(words.slice(k, k + 7).join(" "));
      s.captions = chunks.map((text, k) => ({ text, start: (spoken * k) / chunks.length, end: (spoken * (k + 1)) / chunks.length }));
    } else s.captions = [];
    s.start = +t.toFixed(3);
    s.voiceStart = lead(i);
    s.dur = +(Math.max(MIN_DUR[s.type] || 3.5, lead(i) + spoken + tail(i)) + (Number(s.hold) || 0)).toFixed(3);
    s.beat = beatsFor(s);
    t += s.dur;
    return s;
  });
  const fmt = FORMATS[opts.format] || FORMATS["16:9"];
  return {
    ...fmt,
    duration: +t.toFixed(3),
    captions: opts.captions !== false,
    captionStyle: opts.captionStyle || "pill",
    style: opts.style || "dynamic",
    brand: capture.brand,
    pages: capture.pages.map((p) => ({ id: p.id, image: p.image, width: p.width, height: p.height, viewportHeight: p.viewportHeight })),
    mobile: capture.mobile,
    scenes: out,
  };
}

export function beatsFor(s) {
  const d = s.dur, vs = s.voiceStart || 0;
  const caps = (s.captions || []).map((c) => ({ start: c.start + vs, end: c.end + vs, text: c.text }));
  // The first phrase introduces, the second gets specific: that's when the picture moves.
  const second = caps[1]?.start ?? (caps[0] ? caps[0].start + (caps[0].end - caps[0].start) * 0.55 : d * 0.4);
  const b = {};
  if (s.type === "browser") {
    b.settle = clampN(second, 1.4, Math.max(1.4, d - 1.0));
    b.move = clampN(second, 1.2, Math.max(1.2, d - 1.4));
    if (s.action) {
      // The click (or typing) lands as the control is named, or as the line says to use it.
      const label = wordsOf(s.action.label);
      const verbs = /\b(type|typing|search|enter|click|tap|press|open|expand|switch|toggle|choose|pick|select|filter|ask|flip)\b/i;
      const hit = caps.find((c) => overlap(wordsOf(c.text), label) >= 1) || caps.find((c) => verbs.test(c.text));
      const at = hit ? hit.start - 0.1 : d * (s.action.kind === "input" ? 0.3 : 0.38);
      b.act = clampN(at, 1.2, Math.max(1.5, d - 1.8));
      b.settle = Math.min(b.settle, Math.max(0.8, b.act - 0.3));
      s.actionAt = +(b.act / d).toFixed(3);
    } else {
      if (s.hovers?.length) {
        // The cursor reaches the first card as the camera moves in, the next as its phrase starts.
        const after = caps.filter((c) => c.start >= b.move + 0.5);
        b.hover = [];
        let t = b.move + 0.2;
        s.hovers.forEach((_, i) => {
          if (i) t = Math.max(t + 0.9, after[i - 1]?.start ?? t + 1.2);
          b.hover.push(clampN(t, 0.5, Math.max(0.5, d - 0.3)));
        });
      }
      if (s.cursor) {
        b.arrive = clampN(Math.max((b.hover?.at(-1) ?? 0) + 0.9, s.hovers?.length ? d * 0.86 : s.focal ? d * 0.74 : d * 0.82), 0.8, Math.max(0.8, d - 0.25));
        b.click = b.arrive + 0.08;
      }
    }
  } else if (s.type === "focus") {
    const after = d * 0.35 + 0.05; // the scroll has arrived
    b.move = clampN(Math.max(second, after), after, Math.max(after, d - 1.4));
    if (s.cursor) {
      b.arrive = b.move + 0.8;
      b.click = b.move + 1.05;
    }
  }
  if (s.bullets?.length) {
    // Each bullet lights up as its phrase is spoken (else in a steady rhythm).
    b.bullets = s.bullets.map((t, i) => {
      const hit = caps.find((c) => overlap(wordsOf(c.text), wordsOf(t)) >= 1);
      return +(hit ? hit.start : 0.9 + i * 0.28).toFixed(2);
    });
  }
  if (s.type === "stat") {
    // The number finishes counting as it's said.
    const digits = String(s.stat || "").replace(/[^\d]/g, "").slice(0, 3);
    const hit = digits ? caps.find((c) => c.text.replace(/[^\d]/g, "").includes(digits)) : null;
    if (hit) b.count = hit.end;
  }
  for (const k in b) if (typeof b[k] === "number") b[k] = +b[k].toFixed(2);
  return b;
}
