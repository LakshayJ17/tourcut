// Storyboard writing.
// 1. planShots() decides what the video shows (code, from the real layout).
// 2. A writer fills each shot with narration:
//      gemini / groq (free API tiers) · ollama (free, local) · claude (paid) · builtin (offline fallback)
// 3. finalizeStoryboard() turns shots into camera moves (scrolls, zooms, cursor, transitions).
import { writeBuiltin } from "./builtin.js";
import { planShots, cardItems } from "./plan.js";
import { writeWithLLM } from "./llm.js";
import { ollamaStatus, ollamaChat, ensureOllama } from "./ollama.js";
import { claudeStatus, claudeChat } from "./claude.js";
import { workingGeminiModels, geminiChat, geminiRestingUntil } from "./gemini.js";
import { groqModels, pickGroqModel, groqChat } from "./groq.js";
import { getSettings } from "../settings.js";
import { humanize, noDashes } from "./style.js";

export { ollamaStatus, claudeStatus };

// Which AI writers are usable right now, best first.
export async function writerStatus() {
  const st = getSettings();
  const out = {};
  const rest = geminiRestingUntil(st.geminiKey);
  out.gemini = { available: !!st.geminiKey, configured: !!st.geminiKey, ...(rest ? { resting: true, restingUntil: new Date(rest).toISOString() } : {}) };
  out.groq = { available: !!st.groqKey, configured: !!st.groqKey };
  out.ollama = await ollamaStatus();
  out.claude = claudeStatus();
  out.builtin = { available: true };
  return out;
}

async function resolveWriter(name, capture, opts) {
  const st = getSettings();
  if (name === "gemini" && st.geminiKey) {
    // "Auto" skips a key that hit its limit; picking Gemini by hand still tries it.
    if (opts.writer !== "gemini" && geminiRestingUntil(st.geminiKey)) throw new Error("resting after hitting its free limit");
    const models = await workingGeminiModels(st.geminiKey, st.geminiModel);
    if (!models.length) throw new Error("no Gemini model is answering right now (busy or out of free quota)");
    return { label: `Gemini (${models[0]})`, chat: geminiChat({ key: st.geminiKey, models, capture, outDir: opts.outDir, log: opts.log }) };
  }
  if (name === "groq" && st.groqKey) {
    const model = pickGroqModel(await groqModels(st.groqKey), st.groqModel);
    if (!model) throw new Error("no Groq models available for this key");
    return { label: `Groq (${model})`, chat: groqChat({ key: st.groqKey, model }) };
  }
  if (name === "ollama") {
    // Only start Ollama when the user picked it explicitly; "Auto" uses it only if it's already running.
    const o = opts.writer === "ollama" ? await ensureOllama() : await ollamaStatus();
    if (!o.running) throw new Error("Ollama is not running");
    if (!o.available) throw new Error("no local model installed");
    const model = opts.ollamaModel && o.models.includes(opts.ollamaModel) ? opts.ollamaModel : o.best;
    return { label: `local model ${model}`, chat: ollamaChat(model) };
  }
  if (name === "claude" && claudeStatus().available) return { label: "Claude Opus 5.5", chat: claudeChat(capture, opts.outDir) };
  return null;
}

// Errors that mean "this AI can't answer now" (quota, rate limit, overloaded), not "bad request".
const OUT_OF_TURNS = /quota|429|rate.?limit|resource.?exhausted|exhausted|too many requests|resting|overloaded|503|unavailable|busy|no .*model is answering/i;
function chainChat(first, rest, resolve, log) {
  let cur = first;
  const queue = [...rest];
  const used = [first.label];
  const chat = async (req) => {
    for (;;) {
      try {
        return await cur.chat(req);
      } catch (e) {
        if (!OUT_OF_TURNS.test(String(e?.message || e))) throw e;
        let next = null;
        while (queue.length && !next) {
          const n = queue.shift();
          try {
            next = await resolve(n);
          } catch (err) {
            log(`[dev] ${n}: ${err.message}`);
          }
        }
        if (!next) throw e;
        log(`[dev] ${cur.label} is out of quota or busy; continuing with ${next.label}`);
        cur = next;
        used.push(next.label);
      }
    }
  };
  return { chat, labels: () => used };
}

export async function writeStoryboard(capture, opts, log = () => {}) {
  const slots = planShots(capture, opts);
  const choice = opts.writer || "auto";
  const order = choice === "auto" ? ["gemini", "groq", "ollama", "claude"] : choice === "builtin" ? [] : [choice, ...["gemini", "groq", "ollama"].filter((x) => x !== choice)];
  for (const name of order) {
    let w;
    try {
      w = await resolveWriter(name, capture, { ...opts, log });
    } catch (e) {
      log(`[dev] ${name}: ${e.message}`);
      continue;
    }
    if (!w) continue;
    try {
      log("Reading your website and writing the script");
      log(`[dev] Writing with ${w.label}`);
      // If this AI runs out of quota partway, the next available one carries on
      // from the same step, so later steps (like the fact check) still happen.
      const rest = order.slice(order.indexOf(name) + 1);
      const chain = chainChat(w, rest, (n) => resolveWriter(n, capture, { ...opts, writer: "auto", log }), log);
      const raw = await writeWithLLM(capture, opts, slots, chain.chat, log);
      return finalizeStoryboard({ ...raw, writer: chain.labels().join(" + ") }, capture, opts);
    } catch (e) {
      log(`[dev] ${w.label} failed: ${e.message.split("\n")[0].slice(0, 160)}`);
    }
  }
  log(order.length ? "The AI writer is busy or has reached today's free limit, so this video uses the basic writer" : "Writing the script");
  return finalizeStoryboard(writeBuiltin(capture, opts, slots), capture, opts);
}

// Rewrites one narration line (shorter, punchier or plainer) with the same AI writers and
// fallbacks as the script, using the person's own keys. Returns null if no AI is available.
const REWRITE_HOW = {
  shorter: "Make it noticeably shorter (about two thirds of the words) while keeping the main point.",
  punchier: "Make it punchier and more vivid: concrete verbs, a confident rhythm, no hype words. Keep about the same length.",
  plainer: "Make it plainer: everyday words a 12-year-old would understand, no jargon. Keep about the same length.",
};
export async function rewriteLine({ text, how, headline = "", brand = "", writer = "auto", ollamaModel, log = () => {} }) {
  const order = writer === "auto" || writer === "builtin" ? ["gemini", "groq", "ollama", "claude"] : [writer, ...["gemini", "groq", "ollama"].filter((x) => x !== writer)];
  const req = {
    system: "You edit voiceover lines for short product videos. The line is read aloud by a narrator. Keep every fact with exactly the same meaning (do not turn 'from day one' into 'instantly', 'most' into 'all', and so on); never add claims, numbers, timings or features. Shorter means dropping words, not changing what is said. No dashes, no emoji, no quotation marks. One or two sentences.",
    user: `Product: ${brand}\nOn-screen headline for this scene: ${headline || "(none)"}\nCurrent line: ${text}\n\n${REWRITE_HOW[how] || REWRITE_HOW.punchier}`,
    schema: { type: "object", properties: { line: { type: "string" } }, required: ["line"] },
  };
  return chatWithAny(order, req, { ollamaModel, log }, (out) => {
    const line = humanize(noDashes(String(out?.line || "").replace(/["“”]/g, "").trim()));
    return line ? { line } : null;
  });
}

// Tries each AI writer in order until one gives a usable answer (accept() returns non-null).
async function chatWithAny(order, req, { ollamaModel, log = () => {} }, accept) {
  for (const name of order) {
    let w;
    try {
      w = await resolveWriter(name, null, { writer: name, ollamaModel, log });
    } catch (e) {
      log(`[dev] AI ${name}: ${e.message}`);
      continue;
    }
    if (!w) continue;
    try {
      const got = accept(await w.chat(req));
      if (got) return { ...got, by: w.label };
    } catch (e) {
      log(`[dev] AI with ${w.label} failed: ${String(e.message).split("\n")[0].slice(0, 160)}`);
    }
  }
  return null;
}

// "Tell the AI what to change": applies a request written in plain words to the script
// and the settings. Gets the scenes (numbered) and the settings with their allowed values;
// answers with only what changes. Everything it returns is checked again by the caller.
export async function editByRequest({ request, scenes, settings, choices, brand = "", writer = "auto", ollamaModel, log = () => {} }) {
  const order = writer === "auto" || writer === "builtin" ? ["gemini", "groq", "ollama", "claude"] : [writer, ...["gemini", "groq", "ollama"].filter((x) => x !== writer)];
  const list = scenes.map((x, i) => ({ n: i + 1, type: x.type, headline: x.headline || "", voiceover: x.voiceover || "", extraSeconds: x.hold || 0 }));
  const req = {
    system: [
      "You edit short narrated product videos for the person who made them. They tell you, in their own words, what to change; you change exactly that and nothing else.",
      "Script rules: each scene's voiceover is read aloud by a narrator, its headline shows on screen. Keep every fact with the same meaning; never add claims, numbers, prices, timings or features that are not already in the script. No dashes, no emoji, no quotation marks. The intro and outro headlines are the brand name unless the person asks otherwise.",
      "You can: rewrite a scene's voiceover or headline, give a scene 0 to 3 extra seconds, remove scenes (never all of them), and change settings to one of the allowed values listed. You cannot add new scenes, film new parts of the website, change colours or logos, or change anything not listed; say so in cantDo if asked.",
      "When the person gives wording to use, use it, but rewrite the sentence around it so it reads naturally aloud: drop words it makes redundant, never stack two phrases that say the same thing (not 'answers backed by sources complete with source citations').",
      "If a scene's on-screen headline says the thing being changed, change the headline too, so it says the new point in its own right (for 'tells you plainly when the answer isn't there', a headline like 'Says when it doesn't know', never the opposite or a vaguer claim). Headlines are 2 to 6 words, no full stop.",
      "A request about specific words or claims changes only the scenes that contain them. A request about the whole video (shorter, more casual) may change every scene.",
      "Return only scenes you change (by their number n) and only settings you change. summary: one short plain sentence to the person, starting with a verb, saying what changed (e.g. 'Shortened every line and switched to a calmer voice'). Never start it with I.",
    ].join("\n"),
    user: `Product: ${brand}\n\nScenes:\n${JSON.stringify(list, null, 1)}\n\nCurrent settings:\n${JSON.stringify(settings)}\n\nAllowed values:\n${JSON.stringify(choices)}\n\nWhat the person wants:\n${request}`,
    schema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        cantDo: { type: "string" },
        scenes: {
          type: "array",
          items: { type: "object", properties: { n: { type: "integer" }, headline: { type: "string" }, voiceover: { type: "string" }, extraSeconds: { type: "integer" }, remove: { type: "boolean" } }, required: ["n"] },
        },
        settings: {
          type: "object",
          properties: Object.fromEntries(Object.keys(choices).map((k) => [k, { type: "string" }])),
        },
      },
      required: ["summary"],
    },
  };
  return chatWithAny(order, req, { ollamaModel, log }, (out) => (out && typeof out.summary === "string" ? { out } : null));
}

// The AI box with the full picture: the request plus a measured report of the video
// (see src/director.js). One AI call; the answer is checked by the caller.
export async function directByRequest(prompt, { writer = "auto", ollamaModel, log = () => {} } = {}) {
  const order = writer === "auto" || writer === "builtin" ? ["gemini", "groq", "ollama", "claude"] : [writer, ...["gemini", "groq", "ollama"].filter((x) => x !== writer)];
  return chatWithAny(order, prompt, { ollamaModel, log }, (out) => (out && typeof out.summary === "string" ? { out } : null));
}

// Turn section references into concrete camera moves; validate everything.
export function finalizeStoryboard(raw, capture, opts = {}) {
  const pages = Object.fromEntries(capture.pages.map((p) => [p.id, p]));
  const types = new Set(["intro", "browser", "focus", "split", "phone", "montage", "outro", "statement", "stat"]);
  let scenes = (raw.scenes || []).filter((s) => s && types.has(s.type));
  if (!capture.mobile) scenes = scenes.filter((s) => s.type !== "phone");
  // The title card opens the video, or comes second after a cold open.
  // The built-in writer always opens on the logo card; an AI director may choose not to.
  if (!raw.structure && !scenes.slice(0, 2).some((s) => s.type === "intro")) scenes.unshift({ type: "intro", voiceover: "", headline: capture.brand.name });
  if (scenes.at(-1).type !== "outro") scenes.push({ type: "outro", voiceover: `Give ${capture.brand.name} a try.` });

  const out = scenes.map((s, i) => {
    const page = pages[s.page] || capture.pages[0];
    const sections = page.sections.filter((x) => x.kind !== "header" && x.kind !== "footer");
    const sec = Number.isInteger(s.section) && sections[s.section] ? sections[s.section] : s.type === "browser" && i <= 2 ? sections[0] : sections[Math.min(i, sections.length - 1)];
    // Floating cards need at least three items that can each stand alone; otherwise the
    // section is shown whole, with a camera that differs from the shot before.
    let type = s.type;
    if (type === "montage" && cardItems(sec, page.width, page.height).length < 3) type = ["focus", "browser"].find((t) => t !== scenes[i - 1]?.type && t !== scenes[i + 1]?.type) || "browser";
    const scene = {
      id: `s${i + 1}`,
      type,
      page: page.id,
      section: Math.max(0, sections.indexOf(sec)),
      voiceover: humanize(String(s.voiceover || "").trim()),
      headline: noDashes(s.headline).slice(0, 80),
      subline: noDashes(s.subline).slice(0, 140),
      bullets: (s.bullets || []).map((b) => noDashes(b)).filter(Boolean).slice(0, 3).map((b) => b.slice(0, 60)),
      ...(s.cta ? { cta: String(s.cta).slice(0, 30) } : {}),
      ...(s.delivery ? { delivery: noDashes(String(s.delivery)).slice(0, 80) } : {}),
      ...(s.transition ? { transition: s.transition } : {}),
      ...(s.action ? { action: s.action } : {}),
      ...(s.stat ? { stat: String(s.stat).slice(0, 16) } : {}),
      ...(s.hold > 0 ? { hold: Math.min(3, Number(s.hold)) } : {}),
      // Set by the AI box or the automatic checks: film nothing live / no pointer on this shot.
      ...(s.still ? { still: true } : {}),
      ...(s.noPointer ? { noPointer: true } : {}),
    };
    if (scene.noPointer) delete scene.action;
    Object.assign(scene, geometryFor(scene, page, sec, capture));
    if (scene.noPointer) for (const k of ["cursor", "hovers", "actionAt"]) delete scene[k];
    return scene;
  });
  // The first look at the website starts at the top of the page, the way a visitor sees
  // it. A section close by is reached by scrolling down from the top; one far down the
  // page gives way to the top of the page for this first shot.
  const first = out.find((sc) => ["browser", "focus", "split"].includes(sc.type));
  if (first && first.scroll?.[0] > 0) {
    const page = pages[first.page] || capture.pages[0];
    const top = page.sections.filter((x) => x.kind !== "header" && x.kind !== "footer")[0];
    if (first.type === "browser" && first.scroll[1] <= 2600) {
      first.scroll = [0, first.scroll[1]];
    } else {
      first.section = 0;
      for (const k of ["focal", "cursor", "focus", "action", "actionAt"]) delete first[k];
      Object.assign(first, geometryFor(first, page, top, capture));
    }
  }

  // A brand name from the person's brand kit replaces titles that were just the site's name.
  if (capture.brand.siteName) {
    const same = (x) => String(x || "").trim().toLowerCase() === capture.brand.siteName.trim().toLowerCase();
    for (const sc of out) if (same(sc.headline)) sc.headline = capture.brand.name;
  }
  // Intro/outro always carry the brand.
  for (const sc of out) if (sc.type === "intro") sc.headline ||= capture.brand.name;
  const last = out.at(-1);
  last.headline ||= capture.brand.name;
  last.subline ||= capture.brand.domain;
  last.cta ||= pickCta(capture.pages[0])?.text || "Check it out";

  // Editing rhythm: the director's transition for each cut when it chose one; otherwise
  // a varied pick (never the same twice in a row, never a fixed cycle). "Smooth" style
  // keeps to the softer transitions. Light leaks land on a few of the bigger moments.
  const style = opts.style || "dynamic";
  const pool = style === "dynamic" ? ["cut", "slide", "whip", "zoom", "fade"] : ["fade", "slide", "cut"];
  const rnd = seeded(`${capture.url}|${out.map((s) => s.voiceover).join("|")}`);
  out.forEach((sc, i) => {
    const prev = out[i - 1]?.transition;
    let tr = sc.transition && pool.includes(sc.transition) ? sc.transition : null;
    if (style !== "dynamic" && (sc.transition === "whip" || sc.transition === "zoom")) tr = "slide";
    if (!tr) {
      const opts2 = pool.filter((t) => t !== prev);
      tr = opts2[Math.floor(rnd() * opts2.length)];
    }
    sc.transition = i === 0 ? "none" : tr;
    sc.leak = style === "dynamic" && i > 0 && (sc.transition === "zoom" || sc.transition === "whip") && rnd() < 0.5;
  });

  return {
    title: raw.title || `${capture.brand.name} — explainer`,
    writer: raw.writer || opts.writer || "builtin",
    ...(raw.structure ? { structure: raw.structure } : {}),
    ...(raw.production ? { production: raw.production } : {}),
    ...(raw.brief ? { brief: raw.brief } : {}),
    scenes: out,
  };
}

// Small deterministic random generator, so a re-render of the same script keeps its edit.
function seeded(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0) / 4294967296;
}

export function geometryFor(scene, page, sec, capture) {
  const vh = page.viewportHeight || 900;
  const maxScroll = Math.max(0, page.height - vh);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const g = {};
  if (!sec) sec = { y: 0, h: vh, x: 0, w: page.width };
  switch (scene.type) {
    case "intro":
    case "outro":
    case "statement":
    case "stat":
      g.scroll = [0, 0];
      break;
    case "browser": {
      // A scroll-story page is pictured screen by screen: the camera stays on its section's screens.
      const story = sec.hint === "story";
      const from = clamp(sec.kind === "hero" || story ? sec.y : sec.y - 40, 0, maxScroll);
      const to = clamp(story ? from + Math.max(0, sec.h - vh) : from + Math.min(Math.max(sec.h - vh * 0.6, 260), 900), 0, maxScroll);
      g.scroll = [from, to];
      break;
    }
    case "split": {
      const from = clamp(sec.hint === "story" ? sec.y : sec.y - 20, 0, maxScroll);
      const to = clamp(sec.y + Math.max(0, Math.min(sec.h - vh, 600)), 0, maxScroll);
      g.scroll = [from, to];
      break;
    }
    case "focus": {
      // Zoom into the heading + supporting copy of the section.
      const hb = sec.headingBox || { x: sec.x + 80, y: sec.y + 80, w: 600, h: 80 };
      const w = clamp(Math.max(hb.w + 120, 820), 500, page.width);
      const h = clamp(Math.max(hb.h + 300, 460), 300, 800);
      const x = clamp(hb.x - 60, 0, page.width - w);
      const y = clamp(hb.y - 80, 0, page.height - h);
      g.focus = { x, y, w, h };
      const center = y + h / 2;
      const s = clamp(center - vh / 2, 0, maxScroll);
      g.scroll = [clamp(s - 160, 0, maxScroll), s];
      break;
    }
    case "montage": {
      // Floating cards: the section's repeated items (posts, products, topics...).
      // Only items that stand alone (see cardItems). If there are none, the one card is the
      // section itself, whole: never an arbitrary slice of the page.
      let items = cardItems(sec, page.width, page.height).slice(0, 4);
      if (items.length < 2) {
        const w = Math.min(sec.w || page.width, page.width);
        items = [{ x: clamp(sec.x || 0, 0, page.width - w), y: clamp(sec.y, 0, Math.max(0, page.height - 300)), w, h: clamp(sec.h, 300, Math.min(900, page.height)) }];
      }
      g.items = items.map(({ x, y, w, h }) => ({ x, y, w, h }));
      g.scroll = [0, 0];
      break;
    }
    case "phone": {
      const m = capture.mobile;
      const max = m ? Math.max(0, m.height - m.viewportHeight) : 0;
      g.scroll = [0, clamp(1400, 0, max)];
      break;
    }
  }
  // A real action on the live site: scroll so the control sits in view, then the
  // cursor goes to it and it's clicked (or typed into) a bit before the middle of
  // the shot, leaving time to show what happens.
  if (scene.type === "browser" && scene.action) {
    const a = scene.action;
    const target = clamp(a.y + a.h / 2 - vh * 0.42, 0, maxScroll);
    g.scroll = [clamp(target - 260, 0, maxScroll), target];
    g.cursor = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
    g.actionAt = a.kind === "input" ? 0.3 : 0.38;
    return g;
  }
  // Cursor target: a button inside the section (or the hero CTA on the outro).
  const cta = (page.ctas || []).find((c) => c.y >= sec.y && c.y + c.h <= sec.y + sec.h && c.y < page.height) || null;
  const visibleAtEnd = cta && g.scroll && cta.y > g.scroll[1] + 60 && cta.y < g.scroll[1] + vh - 60;
  if (cta && (scene.type === "focus" || (scene.type === "browser" && visibleAtEnd))) g.cursor = { x: cta.x + cta.w / 2, y: cta.y + cta.h / 2 };
  // Focal point for punch-in zooms on tour shots: the item the line talks about if it
  // names one, else the heading (or button) on screen at the end of the scroll.
  if (scene.type === "browser" && g.scroll) {
    const named = itemsNamedIn(scene.voiceover, sec, page);
    if (named.length) {
      // Scroll so the named item is in view, then move in on it.
      const it = named[0];
      const to = clamp(it.y + Math.min(it.h, vh * 0.6) / 2 - vh * 0.5, 0, maxScroll);
      if (to > g.scroll[0]) g.scroll[1] = to;
    }
    const end = g.scroll[1];
    const inView = (it) => it.y > end + 30 && it.y + Math.min(it.h, 220) < end + vh - 30;
    const hb = sec.headingBox;
    if (g.cursor) g.focal = { ...g.cursor };
    else if (named.length && inView(named[0])) g.focal = { x: named[0].x + named[0].w / 2, y: named[0].y + Math.min(named[0].h, 300) / 2 };
    else if (hb && hb.y > end + 40 && hb.y + hb.h < end + vh - 40) g.focal = { x: hb.x + Math.min(hb.w, 700) / 2, y: hb.y + hb.h / 2 + 60 };
    else g.focal = { x: page.width / 2, y: end + vh * 0.45 };
    // Hovers: the real cursor passes over the cards (or a button) the line is about, so
    // the live page shows its hover states. Not when the shot already clicks something.
    const onScreen = (it) => it.x >= 0 && it.x + it.w <= page.width + 2 && inView(it);
    const cards = (named.length ? named : goodCards(sec, page)).filter(onScreen).slice(0, 2);
    const btn = (sec.controls || []).filter((x) => x.kind !== "input" && onScreen(x)).slice(0, 1);
    const hov = (cards.length ? cards : btn).map((it) => ({ x: it.x + it.w / 2, y: it.y + Math.min(it.h, 320) / 2 }));
    if (hov.length && !(g.cursor && hov.length === 1 && Math.abs(hov[0].y - g.cursor.y) < 60)) g.hovers = hov;
  }
  if (scene.type === "focus" && g.cursor) {
    const f = g.focus;
    if (g.cursor.y < f.y || g.cursor.y > f.y + f.h || g.cursor.x < f.x || g.cursor.x > f.x + f.w) delete g.cursor;
  }
  return g;
}

// Cards and controls the line mentions by name, in the order it mentions them.
const SMALL = new Set("that this with your from into have will what when then them they their there here more less than over every each about just also only been were which while where would could should most some much many".split(" "));
const sigWords = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !SMALL.has(w)).map((w) => w.replace(/(ies|es|s|ing|ed)$/, ""));
const goodCards = (sec, page) => (sec?.items || []).filter((it) => it.x >= 0 && it.x + it.w <= page.width + 2 && it.w > 110 && it.h >= 90);
function itemsNamedIn(vo, sec, page) {
  const v = sigWords(vo);
  if (!v.length) return [];
  const pos = (it) => {
    const w = sigWords(it.title);
    if (!w.length) return -1;
    const hits = w.filter((x) => v.includes(x));
    // Short titles must match whole; longer ones need two words.
    return hits.length >= Math.min(2, w.length) ? Math.min(...hits.map((x) => v.indexOf(x))) : -1;
  };
  return goodCards(sec, page).map((it) => ({ it, at: pos(it) })).filter((o) => o.at >= 0).sort((a, b) => a.at - b.at).map((o) => o.it);
}

export function pickCta(page) {
  const re = /(get started|start|try|sign ?up|join|download|book|request|get|create|install|buy|shop|explore)/i;
  return (page.ctas || []).find((c) => c.y < 1200 && re.test(c.text) && c.text.length < 28) || null;
}

export function spokenDomain(domain) {
  return domain.replace(/\./g, " dot ");
}
