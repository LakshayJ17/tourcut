// The AI box ("Ask AI"): one request in plain words, turned into concrete changes to the
// video, made as a new version.
//
// How it works (cheaper and steadier than an agent calling tools one by one):
//   1. Look  (no AI)  measure the current video: every shot's timing, what it shows, whether
//                     it's filmed live, what the pointer does, whether its frames are blank;
//                     and which parts of the website have something to show.
//   2. Plan  (1 call) the AI reads the request with that report and answers with changes
//                     from a fixed set: rewrite a line or headline, show another part of the
//                     site, change the kind of shot, use a still picture instead of live
//                     footage, drop a click, remove a shot, add time, change settings.
//   3. Check (no AI)  every change is validated here; problems the report can measure
//                     (blank shots) are fixed even if the AI misses them or isn't available.
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { frameFlatShare, isBlank } from "./blank.js";

const SHOT_WORDS = { intro: "title card", outro: "end card", statement: "full-screen text", stat: "big number", browser: "website tour", focus: "zoom into a part of the website", split: "website with bullet points", montage: "floating cards from the website", phone: "website on a phone" };
export const WEB_SHOTS = new Set(["browser", "focus", "split", "montage", "phone"]);
const LIVE_SHOTS = new Set(["browser", "focus", "split", "phone"]);
const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

// Parts of each page with something to show (blank ones are left out, so the AI can't pick them).
export async function placesOf(capture, dir) {
  const out = [];
  for (const p of capture.pages || []) {
    const secs = p.sections.filter((x) => x.kind !== "header" && x.kind !== "footer");
    for (const [i, sec] of secs.entries()) {
      const h = Math.min(sec.h, p.viewportHeight || 900);
      const H = p.height || 1;
      const empty = existsSync(path.join(dir, p.image)) ? await isBlank(path.join(dir, p.image), [0.08, Math.min(1, (sec.y + h * 0.14) / H), 0.84, Math.min(1, (h * 0.72) / H)]) : false;
      if (empty) continue;
      let where = "homepage";
      try {
        if (p !== capture.pages[0]) where = new URL(p.url).pathname;
      } catch {}
      out.push({ id: `${p.id}:${i}`, page: p.id, section: i, label: `${where}: "${String(sec.heading || sec.text || "").slice(0, 70)}"` });
    }
  }
  return out;
}

// What each shot of the current version is, and whether it came out blank.
export async function videoReport(job) {
  const tl = JSON.parse(await fs.readFile(path.join(job.dir, "timeline.json"), "utf8").catch(() => "null")) || { scenes: [] };
  const video = job.video ? path.join(job.dir, job.video) : null;
  const canMeasure = video && existsSync(video);
  const capture = JSON.parse(await fs.readFile(path.join(job.dir, "capture.json"), "utf8").catch(() => "null"));
  const shots = [];
  for (const [i, s] of (tl.scenes || []).entries()) {
    const start = Number(s.start) || 0, dur = Number(s.dur ?? s.duration) || 0;
    const page = capture?.pages?.find((p) => p.id === s.page);
    const sec = page?.sections.filter((x) => x.kind !== "header" && x.kind !== "footer")[s.section ?? 0];
    let blank = false;
    if (canMeasure && WEB_SHOTS.has(s.type) && s.type !== "phone" && dur > 0.8) {
      const shares = await Promise.all([0.25, 0.5, 0.75].map((f) => frameFlatShare(video, start + dur * f)));
      blank = shares.filter((x) => x >= 0.985).length >= 2;
    }
    const pointer = s.action
      ? s.action.kind === "input" ? `types "${s.action.text || ""}" into "${s.action.label}"` : `clicks "${s.action.label}"`
      : s.cursor ? "moves the pointer to a button and clicks it" : s.hovers?.length ? "points at items" : "";
    shots.push({
      n: i + 1,
      id: s.id,
      time: `${mmss(start)}-${mmss(start + dur)}`,
      start,
      end: start + dur,
      shot: SHOT_WORDS[s.type] || s.type,
      type: s.type,
      ...(WEB_SHOTS.has(s.type) ? { shows: `${page && page !== capture.pages[0] ? (() => { try { return new URL(page.url).pathname; } catch { return page.id; } })() : "homepage"}: "${String(sec?.heading || "").slice(0, 60)}"`, place: `${s.page}:${s.section ?? 0}` } : {}),
      ...(LIVE_SHOTS.has(s.type) ? { footage: s.live ? "filmed live" : "still picture" } : {}),
      ...(pointer ? { pointer } : {}),
      ...(blank ? { problem: "comes out blank (one flat colour, nothing on screen)" } : {}),
    });
  }
  return { shots, measured: !!canMeasure };
}

// Changes for problems the report can measure, made without any AI: a blank shot is shown
// as a still picture of a part of the site that has something on it.
export function autoFixes(report, places) {
  const out = [];
  const used = new Set(report.shots.map((s) => s.place).filter(Boolean));
  for (const s of report.shots) {
    if (!s.problem) continue;
    // A part of the site not shown elsewhere in the video, if there is one.
    const alt = places.find((p) => p.id !== s.place && !used.has(p.id)) || places.find((p) => p.id !== s.place) || null;
    if (alt) used.add(alt.id);
    out.push({ n: s.n, still: true, noPointer: true, ...(alt && !places.some((p) => p.id === s.place) ? { page: alt.page, section: alt.section } : {}), ...(!alt ? { type: "statement" } : {}) });
  }
  return out;
}

export function directorPrompt({ request, at, report, places, scenes, settings, choices, brand }) {
  const atShot = at != null ? report.shots.find((s) => at >= s.start && at < s.end) : null;
  const shots = report.shots.map((s) => {
    const ed = scenes[s.n - 1] || {};
    return { ...s, start: undefined, end: undefined, id: undefined, type: undefined, headline: ed.headline || "", voiceover: ed.voiceover || "", extraSeconds: ed.hold || 0 };
  });
  return {
    system: [
      "You are the editor of a short narrated product video made from a website. The person who made it tells you, in their own words, what to change or what looks wrong. You change exactly that, and fix the cause, nothing else.",
      "You get a REPORT of the current video: every shot with its time, what kind of shot it is, which part of the website it shows (place), whether it's filmed live or a still picture, what the pointer does, its headline and narration, and measured problems.",
      "What you can change, per shot (by its number n): voiceover, headline (2 to 6 words, no full stop), extraSeconds (0 to 3), remove (true), place (another place id from PLACES, to show a different part of the site), shot (one of: browser = website tour, focus = zoom into a part, split = website with bullet points, montage = floating cards, statement = full-screen text, phone = website on a phone), still (true = use a still picture of the website instead of live footage; this fixes shots that come out blank, glitchy or show a loading page), noPointer (true = no pointer movement and no clicking or typing). And settings, to one of the allowed values.",
      "Fixing pictures: a shot that is blank, empty, black, white, loading or broken gets still: true, and if its place itself looks empty or wrong, a different place from PLACES that fits its narration. A pointer that clicks or types something pointless gets noPointer: true. A shot showing the wrong thing gets the place that matches its narration. When nothing fits, use shot: statement.",
      "When the person points at a moment in the video, the shot playing then is marked AT THIS MOMENT; that is usually what they mean.",
      "Script rules: keep every fact with the same meaning; never add claims, numbers or features that aren't already in the script. No dashes, no emoji, no quotation marks.",
      "You cannot add new shots, film new pages of the website, or change colours or logos; say so in cantDo if asked.",
      "Return only shots you change and only settings you change. summary: one short plain sentence to the person, starting with a verb, saying what changed (e.g. 'Replaced the blank website shots with pictures of the page'). Never start it with I. Never mention ids, places or technical words in the summary.",
    ].join("\n"),
    user: `Product: ${brand}\n\nREPORT\n${JSON.stringify(shots, null, 1)}\n${atShot ? `\nAT THIS MOMENT (${mmss(at)}): shot ${atShot.n}\n` : ""}\nPLACES (parts of the website with something on them)\n${places.map((p) => `${p.id} = ${p.label}`).join("\n") || "(none)"}\n\nCurrent settings:\n${JSON.stringify(settings)}\n\nAllowed values:\n${JSON.stringify(choices)}\n\nWhat the person says:\n${request}`,
    schema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        cantDo: { type: "string" },
        scenes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              n: { type: "integer" },
              headline: { type: "string" },
              voiceover: { type: "string" },
              extraSeconds: { type: "integer" },
              remove: { type: "boolean" },
              place: { type: "string" },
              shot: { type: "string", enum: ["browser", "focus", "split", "montage", "statement", "phone", ""] },
              still: { type: "boolean" },
              noPointer: { type: "boolean" },
            },
            required: ["n"],
          },
        },
        settings: { type: "object", properties: Object.fromEntries(Object.keys(choices).map((k) => [k, { type: "string" }])) },
      },
      required: ["summary"],
    },
  };
}
