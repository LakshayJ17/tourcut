// AI director + writer (Gemini, Groq, a local model via Ollama, or Claude).
// Step 1 — understand: a plain-English product brief, plus (optionally) the
//          production choices that fit the brand: tone, music, voice, editing.
// Step 2 — direct & write: pick a story structure that fits THIS product, choose
//          which parts of the site to show and in what order, and write the
//          narration in our own words. Code validates every choice and falls
//          back to the fixed plan when the model returns something unusable.
import { BANNED } from "./style.js";
import { wordBudgets, cleanBullets, cardItems, SKIP, targetWords } from "./plan.js";
import { writeBuiltin } from "./builtin.js";
import { spokenDomain, pickCta } from "./index.js";
import { MOODS } from "../music.js";
import { VOICES, VOICE_FX } from "../voice.js";
import { geminiVoicesReady } from "../gemini-tts.js";


export const STRUCTURES = {
  problem: "Problem → fix: open on a specific, relatable frustration, then make the turn out loud (bring in the product by name as the way out) and show how it removes it.",
  cold_open: "Cold open: straight after the opening problem line, cut to the most impressive part of the product with a one-line hook, THEN the title card, then explain.",
  big_idea: "One big idea: name the single core benefit early; every shot after that is evidence for it.",
  walkthrough: "Walkthrough: how it works in three simple steps (first…, then…, and finally…), shown as you go.",
  persona: "Who it's for: speak to one specific kind of person and walk through how the product fits their day.",
  proof: "Proof first: straight after the opening problem line, give the most striking fact, number or outcome found on the site, then show how it delivers that.",
  contrast: "Old way vs. new way: describe how this is usually done (slow, messy), then make the turn out loud (the product by name, as the new way) and show how it does it instead.",
};

// How every video starts. One place, so the brief to the writer and the check after it agree.
const OPENING = "one short line (8 to 16 words) naming a small, specific, everyday problem this customer has, which this product solves, in words they would use themselves. No product name in it. Its headline is 2 to 5 words of that problem.";

const FX_CHOICES = ["natural", "studio", "warm", "broadcast", "bright", "room", "trailer"];
const FLAT = new Set(["gemini:Charon", "gemini:Schedar", "gemini:Iapetus", "gemini:Sadaltager", "gemini:Orus", "gemini:Vindemiatrix"]);
const VOICE_CHOICES = () => geminiVoicesReady() ? VOICES.filter((v) => v.id.startsWith("gemini:") && !FLAT.has(v.id)) : VOICES.filter((v) => v.group === "Tourcut Originals" || ["kokoro:af_heart", "kokoro:af_bella", "kokoro:am_michael", "kokoro:am_fenrir", "kokoro:bf_emma", "kokoro:bm_george"].includes(v.id));

const briefSchema = (direct, tones) => {
  const props = {
    // Understanding the business (worked out before anything is written).
    business_type: { type: "string" },
    customer: { type: "string" },
    customer_job: { type: "string" },
    how_they_do_it_today: { type: "string" },
    what_changes_for_them: { type: "string" },
    why_choose_this: { type: "string" },
    one_message: { type: "string" },
    skeptic_question: { type: "string" },
    product_name: { type: "string" },
    what_it_is: { type: "string" },
    audience: { type: "string" },
    problem: { type: "string" },
    how_it_works: { type: "string" },
    key_features: { type: "array", items: { type: "string" } },
    steps_in_order: { type: "array", items: { type: "string" } },
    facts: { type: "array", items: { type: "string" } },
    what_makes_it_different: { type: "string" },
    proof: { type: "string" },
    brand_personality: { type: "string" },
    call_to_action: { type: "string" },
  };
  if (direct)
    props.production = {
      type: "object",
      additionalProperties: false,
      required: ["tone", "music", "voice", "voice_effect", "editing", "captions", "why"],
      properties: {
        tone: { type: "string", enum: Object.keys(tones) },
        music: { type: "string", enum: Object.keys(MOODS) },
        voice: { type: "string", enum: VOICE_CHOICES().map((v) => v.id) },
        voice_effect: { type: "string", enum: FX_CHOICES },
        editing: { type: "string", enum: ["dynamic", "smooth"] },
        captions: { type: "string", enum: ["subtitles", "karaoke", "bold", "none"] },
        why: { type: "string" },
      },
    };
  return { type: "object", additionalProperties: false, required: Object.keys(props), properties: props };
};

const storySchema = (ids) => ({
  type: "object",
  additionalProperties: false,
  required: ["structure", "shots"],
  properties: {
    structure: { type: "string", enum: Object.keys(STRUCTURES) },
    shots: {
      type: "array",
      minItems: 3,
      maxItems: 11,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["shot", "camera", "transition", "action", "type_text", "voiceover", "delivery", "headline", "stat"],
        properties: {
          shot: { type: "string", enum: ids },
          camera: { type: "string", enum: ["tour", "zoom", "split", "cards"] },
          transition: { type: "string", enum: ["cut", "fade", "slide", "whip", "zoom"] },
          action: { type: "string" },
          type_text: { type: "string" },
          voiceover: { type: "string" },
          delivery: { type: "string" },
          headline: { type: "string" },
          stat: { type: "string" },
        },
      },
    },
  },
});

const BRIEF_SYSTEM = `You are a sharp business strategist and product marketer. Before anything is written, you work out the business behind a website: what kind of business it is, who exactly the customer is, the job they're trying to get done, how they do it today and what that costs them, what changes for them with this product, why they'd pick it over the alternatives, and the one message a viewer should walk away with. Think it through like you're about to pitch it to that customer in person, not like you're summarising a web page. Then explain, in plain everyday words, what the product actually is, who it's for and why they'd care. Be specific: name real features and concrete outcomes from the site, not generic benefits. Be accurate: only state what the site and screenshots actually show. Never guess how the product works; if the site doesn't say, leave it out. Ignore navigation, legal text, cookie notices and individual blog posts/articles/products listed on the page (those are content, not the product). Never copy slogans; restate them plainly.`;

const WRITE_SYSTEM = `You direct and write short product videos that feel made by a real person, a founder showing their product to a friend. You never sound like an AI or an ad, and no two of your videos follow the same pattern.

START FROM THE BUSINESS, NOT THE WEB PAGE
- The brief's business understanding (customer, their job, how they do it today, what changes for them, one_message) is the spine of the script. The video tells that customer's story; the site's features are evidence for it, brought in where they prove a point.
- Never recite the website. Don't walk through its sections in order, don't restate its headings, taglines or bullet lists, and don't string its claims together. Translate each thing the site says into what it means for the customer ("you stop doing X", "you finally see Y").
- Every line should pass this test: would a founder say it out loud to this customer, in their own words? If it sounds like it was read off the page, rewrite it.
- The viewer should come away with one_message.

YOUR JOB
1. Use the story structure you're given (or a clearly better one from the list) and commit to it.
2. Pick the shots that best tell THAT story from the shot list, in the order that tells it best. Skip shots that don't help. Use each shot once; if the site has few shots, you may show a section a second time with a different camera.
3. Write the voiceover for each shot as one continuous story where every line builds on the last.

RULES FOR SHOTS
- What the viewer sees must match what the line says, at that moment. A line about the problem, the old way, or life before the product never plays over the product's own pages: use STATEMENT for it. A line about a number uses STAT (only real numbers from the site). A line about a feature plays over the section that shows that feature.
- Cover what matters before anything else: every MUST COVER feature first, then the rest of the story. Showing the same section twice is a last resort, only when nothing else is left to show.
- Make this video's shape fit THIS product. Don't fall into the same sequence every time (tours, cards, phone, end). Mix website shots with STATEMENT and STAT where they help, and skip shots that add nothing.
- THE OPENING is the one fixed thing, in purpose, never in wording: the first shot is always a STATEMENT that names one small, specific, everyday problem this customer has, which this product solves. One short sentence in the customer's own words, something they'd nod at. No product name, no question, no "tired of". Keep it small: one line, about five seconds. The second shot is the turn: it brings in the product by name as the way out and puts it on screen. Don't spend a second shot on the problem.
- END must be the last shot. TITLE (logo card) is optional: use it right after the opening problem line as the turn into the product, or skip it when the story moves faster without it. Never open on it.
- MOBILE shows the site resizing from desktop to a phone, then scrolling on the phone. It is optional: use it only when using the product on a phone is part of this story (the site talks about its app, mobile use, or people on the move). Most videos should not have it. When you do use it, use it once, never as the first two shots or the last, and its line must be about using it on a phone, not a generic "works on mobile".
- Pick a camera for each website shot: "tour" (browser scrolling through the real page), "zoom" (push in on the section), "split" (section next to its bullet points, only if it has bullets), "cards" (floating cards, only for sections with item cards). Choose the camera that shows THAT line best. Mix cameras; avoid the same camera twice in a row; "cards" at most once.
- A line that describes doing something on the site (typing, searching, clicking, pressing a button, asking a question) plays over a "tour" shot of a section that "can use" that control, with "action" set to it, so the viewer watches it happen.
- A feed/list of posts, articles or products: talk about what the feed gives the viewer. Never name or summarize an individual item.

SHOW IT WORKING
- Some shots list things the viewer can see being used ("can use: ..."). When a line talks about that feature, set "action" to that control's exact label and the video will really click it (or type into it) on the live site, so the viewer sees the result appear, like a summary being generated or a search filtering results.
- For a text box, also set "type_text" to a short, realistic thing a user would type there. Otherwise "type_text" is "".
- Seeing the site being used is what makes the video feel real. Whenever a shot lists things it "can use", prefer a "tour" shot that uses one of them: switching a tab, opening a question, typing a search, pressing a toggle. Aim for 2 to 4 interactions in a video when the site offers them, each on a different shot; only on "tour" camera shots. Otherwise "action" is "".
- Time the line so it talks about the feature as it happens: say what you're doing, then what you get. Name the thing on screen early in the line (the tab, the question, the box you type in), because the click lands the moment you name it.
- On any website shot the camera moves in on what the line names, so name the concrete thing the viewer is looking at early, then say what it means for them.

STORY FLOW (the script must make sense heard with eyes closed)
- Every line follows from the one before. A listener should never wonder "wait, what is this now?"
- When the story turns (pain or old way to the product, a cold open to the explanation, one feature to the next), the first line after the turn says so in your own words and, at the turn into the product, names it. Make it a short bridge that fits this story, never the same stock phrase every time.
- Don't jump from describing a problem straight into product steps ("You type a name...") without first saying that this is where the product comes in.

EDITING (your choice, no fixed pattern)
- Pick each shot's "transition" into it to fit the story's rhythm: "cut" (hard cut, energetic or matter-of-fact), "fade" (soft, reflective), "slide" (gentle continuation), "whip" (fast pan, change of topic), "zoom" (punch into a big moment). The first shot's transition is ignored. Vary them; don't fall into a repeating cycle.

ACCURACY (most important)
- Only say things that are in the brief's facts, features and steps. Never invent features, numbers or claims.
- When you describe how it works, follow steps_in_order exactly. Never reorder steps, skip the first step, or make up steps.
- If you're not sure something is true, leave it out.

HOW TO WRITE
- Talk to the viewer as "you". Conversational, warm, specific. Use contractions.
- Write for the ear: vary rhythm. Mix a short punchy line ("No setup.") with a longer flowing one. At most one short question in the whole script.
- Say things in your own words. NEVER read the site's headings or slogans word for word; the viewer can see them.
- Be concrete: real features, real outcomes, numbers if the site has them. Cover the key features and what makes it different.
- Never start with "This is", "Introducing", "Meet", "Welcome to", "Say hello to", "Are you tired of", "Imagine".
- No exclamation marks. No emoji. Never use em dashes (—) or en dashes (–); use commas or full stops.
- Never use: ${BANNED.join(", ")}.
- Never read a web address aloud; it's shown on the end card. Say the product's name instead.
- Say well-known abbreviations the way people say them (AI, PDF, SEO, CRM, API), never spelled out in full.
- Only claim speeds, numbers and results the site states, worded the same way (if the site says "about 15 minutes", never say "in seconds").
- Delivery: for every line, a 3 to 8 word acting note for the narrator, like a director would give: the feeling and how to say it ("curious, leaning in", "quick, a little wry", "warm, slowing down on the payoff", "proud but understated", "brisk and matter-of-fact"). Follow the story's emotional arc so the read rises and falls; never repeat the same note.
- Headlines: 2–5 words of on-screen text that add to the voiceover (not a copy of it, not the site's heading). Use "" for TITLE and END.`;

// Every place on the site the video could show, with a stable id for the model.
const CTRL_WORD = { tab: "tab", expand: "opens", toggle: "toggle", button: "button", input: "text box" };
export function shotCatalog(capture) {
  const out = [{ id: "TITLE", kind: "title", desc: "Title card: logo and product name." }];
  let n = 0;
  for (const p of capture.pages) {
    const secs = p.sections.filter((x) => x.kind !== "header" && x.kind !== "footer");
    secs.forEach((s, idx) => {
      if (SKIP.test(`${s.heading} ${s.hint}`)) return;
      const isFeed = s.kind === "feed";
      if (!isFeed && s.kind !== "hero" && (!s.heading || s.heading.length > 140)) return;
      if (!isFeed && s.kind !== "hero" && (!s.text || s.text.length < 20) && (s.items || []).length < 3) return;
      if (n >= 18) return;
      const id = `S${++n}`;
      let where = "homepage";
      try {
        if (p.kind === "item") where = "an example item page (one post/product from the site; never name or summarize this specific item)";
        else if (p !== capture.pages[0]) where = `page ${new URL(p.url).pathname}`;
      } catch {}
      const ctrls = (s.controls || []).slice(0, 8).map((c) => `"${c.label}" (${CTRL_WORD[c.sub] || (c.kind === "input" ? "text box" : "button")})`).join(", ");
      const cards = goodItems(s, p.width).length;
      const extras = [cleanBullets(s).length >= 2 ? "has bullets" : "", cards >= 3 ? `has ${cards} item cards` : "", ctrls ? `can use: ${ctrls}` : ""].filter(Boolean).join(", ");
      const desc = isFeed
        ? `${where}: a live feed of ${s.itemNoun || "posts"} ("${s.heading}"). Content by users/editors; never name an item.`
        : `${where}${s.kind === "hero" ? " (hero, top of page)" : ""}: "${s.heading}". ${String(s.text || "").slice(0, 700)}${(s.items || []).length ? ` Cards: ${s.items.map((it) => it.title).filter(Boolean).slice(0, 8).join("; ")}.` : ""}`;
      out.push({ id, kind: isFeed ? "feed" : s.kind === "hero" ? "hero" : "section", page: p.id, section: idx, sec: s, desc: desc + (extras ? ` [${extras}]` : "") });
    });
  }
  out.push({ id: "STATEMENT", kind: "statement", desc: "Full-screen moving text in the brand's colours, no website on screen. For a hook, the problem or 'old way', or a punchline. Put its 2 to 7 on-screen words in headline. Can be used up to twice." });
  out.push({ id: "STAT", kind: "stat", desc: "One big number counting up, with a short label. Only for a number that is actually on the site (e.g. '23', '$0', '15 min', '99.9%'). Put the number exactly as written in stat and, in headline, 2 to 5 words saying what the number counts, as the site says it (e.g. 'leads booked by AI'); never the number again. The spoken line must be about that same number. Up to twice, different numbers." });
  if (capture.mobile) out.push({ id: "MOBILE", kind: "mobile", desc: "The site resizing from desktop to phone, then scrolling on the phone. Optional, at most once, only when phone use is part of the story (see RULES FOR SHOTS)." });
  out.push({ id: "END", kind: "end", desc: `End card: logo, the main button and the address ${capture.brand.domain} shown on screen (don't read the address out).` });
  return out;
}

export async function writeWithLLM(capture, opts, slots, chatJSON, log = () => {}) {
  const home = capture.pages[0];
  const tones = opts.tones || {};
  const direct = !!opts.aiDirect && Object.keys(tones).length > 0;

  // ---- Step 1: brief (+ production choices)
  log("Understanding the business behind your site");
  const pagesText = capture.pages
    .map((p) => {
      const secs = p.sections
        .filter((s) => s.kind !== "footer" && s.kind !== "header")
        .map((s) => (s.kind === "feed" ? `[A feed of ${s.itemNoun || "posts"} titled "${s.heading}" (content, not features)]` : `## ${s.heading}\n${s.text}${(s.bullets || []).length ? `\n- ${s.bullets.slice(0, 6).join("\n- ")}` : ""}`))
        .join("\n");
      return `=== ${p.url}\nTitle: ${p.title}\nDescription: ${p.description}\n${secs}`;
    })
    .join("\n\n")
    .slice(0, 14000);
  const voiceList = VOICE_CHOICES().map((v) => `${v.id} (${v.name}: ${v.desc})`).join("; ");
  const directAsk = direct
    ? `\n\nAlso choose the production that fits this brand's personality (look at its colors, typography and copy):
- tone: ${Object.entries(tones).map(([k, t]) => `${k} (${t.label})`).join(", ")}
- music: ${Object.entries(MOODS).map(([k, m]) => `${k} (${m.label}: ${m.desc})`).join(", ")}
- voice: ${voiceList}
- voice_effect: ${FX_CHOICES.map((k) => `${k} (${VOICE_FX[k].label})`).join(", ")}. Use "trailer" only for bold, dramatic brands.
- editing: dynamic (zooms, whip pans) or smooth (calm)
- captions: subtitles (the line in clean type, quiet and editorial), karaoke (the whole line in clean type, the spoken word on a colour block that glides from word to word: lively but still polished), bold (big uppercase social captions, for loud consumer brands and 9:16 feeds), or none (no captions: the picture and voice carry it, for calm premium brands)
- why: one short sentence explaining the choices.
A calm finance tool, a playful consumer app and a developer tool should get very different choices.`
    : "";
  const brief = await chatJSON({
    system: BRIEF_SYSTEM,
    user: `Website: ${capture.url}\nBrand: ${capture.brand.name}\nBrand colors: ${JSON.stringify(capture.brand.colors || {})}\nFonts: ${JSON.stringify(home.fonts || {})}\n\n${pagesText}\n\nWrite the brief as JSON. First the business understanding, in your own words (never copied from the site):
business_type: what kind of business this is (e.g. "B2B software for sales teams", "consumer app", "agency service", "marketplace").
customer: the specific person who buys or uses it (role, situation), not "businesses" or "users".
customer_job: what that person is trying to get done.
how_they_do_it_today: how they manage without it, and what that costs them (time, money, stress, missed results). Only what the site implies; "" if it doesn't.
what_changes_for_them: the concrete outcome they get with this product.
why_choose_this: why they'd pick this over the obvious alternatives, based on the site.
one_message: the single sentence a viewer should remember after the video.
skeptic_question: the first doubt a smart customer would have, and how the site answers it ("" if it doesn't).
Then: key_features: 3–7 specific features in plain words, most important first (what a buyer would miss most if the video left it out). Read every section to the end, including cards and small print: features are often listed late in a section. steps_in_order: how a new user actually uses it, step by step, in the exact order the site describes (e.g. sign up / create a workspace / upload files / ask questions); [] if the site doesn't describe a flow. facts: 6–12 short, specific, true statements taken from the site (what it does, for whom, limits, numbers, pricing if shown). proof: notable numbers, customers or outcomes if any, else "". brand_personality: a few words (e.g. "calm, premium, minimal").${directAsk}`,
    schema: briefSchema(direct, tones),
    images: true,
  });

  // Production choices are applied before writing (the tone changes the writing).
  let production = null;
  if (direct && brief?.production) {
    const p = brief.production;
    production = Object.fromEntries(
      Object.entries({
        tone: p.tone in tones ? p.tone : undefined,
        music: p.music in MOODS ? p.music : undefined,
        voice: VOICE_CHOICES().some((v) => v.id === p.voice) ? p.voice : undefined,
        voiceFx: FX_CHOICES.includes(p.voice_effect) ? p.voice_effect : undefined,
        style: ["dynamic", "smooth"].includes(p.editing) ? p.editing : undefined,
        captionStyle: { subtitles: "pill", karaoke: "karaoke", bold: "bold" }[p.captions],
        captions: p.captions === "none" ? false : p.captions ? true : undefined,
        why: String(p.why || "").slice(0, 300),
      }).filter(([, v]) => v !== undefined && v !== ""),
    );
  }
  const toneKey = production?.tone || opts.toneKey;
  const tonePrompt = tones[toneKey]?.prompt || opts.tone || "confident, warm and clear";

  // ---- Step 2: direct + write
  log("Planning the story");
  const L = Number(opts.length) || 60;
  const catalog = shotCatalog(capture);
  const cta = pickCta(home);
  const steps = Array.isArray(brief?.steps_in_order) ? brief.steps_in_order.filter(Boolean) : [];
  const keys = Object.keys(STRUCTURES).filter((k) => k !== "walkthrough" || steps.length >= 2);
  const suggested = keys[Math.floor(Math.random() * keys.length)];
  const hasNumbers = /\d/.test(JSON.stringify(brief?.facts || []) + String(brief?.proof || ""));
  const nShots = L <= 35 ? "4–5" : L <= 50 ? "5–7" : L <= 75 ? "7–9" : L <= 100 ? "9–11" : "12–14";
  const nMid = L <= 35 ? 5 : L <= 50 ? 6 : L <= 75 ? 8 : L <= 100 ? 10 : 13;
  // The main features this length has room for; each gets its own shot.
  const features = (Array.isArray(brief?.key_features) ? brief.key_features : []).filter(Boolean);
  const mustCover = features.slice(0, L <= 35 ? 2 : L <= 50 ? 3 : L <= 75 ? 4 : L <= 100 ? 5 : 7);
  log(`[dev] Main features: ${features.map((f, i) => `${i < mustCover.length ? "*" : ""}${f}`).join(" | ")}`);
  const target = targetWords(L, nMid);
  const user = `PRODUCT BRIEF
${JSON.stringify({ ...brief, production: undefined }, null, 2)}

Brand: ${capture.brand.name}. Its address (${capture.brand.domain}) is shown on the end card; don't say it.${cta ? ` The site's main button says "${cta.text}".` : ""}
Tone: ${tonePrompt}.
Length: ${L} seconds. That is about ${target} spoken words in total (this matters: the video is cut to the narration), across ${nShots} shots (END counts, and TITLE if you use it). TITLE line 6–14 words, END line 8–14 words, other lines 14–28 words. Keep sentences short enough to say in one breath.${mustCover.length ? `\nMUST COVER: these main features each get their own shot and line, over the section that shows them: ${mustCover.map((f, i) => `${i + 1}. ${f}`).join(" ")}. Don't spend two shots on the same feature or section while one of these is missing.` : ""}${opts.notes ? `\nDirection from the client (follow it): ${opts.notes}` : ""}

STORY STRUCTURE FOR THIS VIDEO: ${suggested}: ${STRUCTURES[suggested]}
OPENING FOR THIS VIDEO: the first shot is STATEMENT: ${OPENING} The structure above shapes everything after that line.${recentShapes.length ? `\nRECENT VIDEOS USED THESE SHOT ORDERS. After the opening line yours must be clearly different (different order of cameras, different mix). This never means leaving out MOBILE; move it instead:\n${recentShapes.map((x) => `- ${x}`).join("\n")}` : ""}
(Other options, only if clearly better: ${keys.filter((k) => k !== suggested).join(", ")}.)${steps.length >= 2 ? `\nThe real steps, in order: ${steps.map((x, i) => `${i + 1}. ${x}`).join(" ")}` : "\nThe site doesn't describe step-by-step usage, so don't narrate steps."}

SHOT LIST (pick from these ids)
${catalog.map((c) => `${c.id}: ${c.desc}`).join("\n")}

Return JSON: {"structure":"${suggested}","shots":[{"shot":"<id>","camera":"<tour|zoom|split|cards>","transition":"<cut|fade|slide|whip|zoom>","action":"","type_text":"","voiceover":"...","delivery":"...","headline":"","stat":""}, ...]}`;
  const schema = storySchema(catalog.map((c) => c.id));
  let out = await chatJSON({ system: WRITE_SYSTEM, user, schema, images: true });
  // The logo card is the turn into the product, right after the opening problem line. Later,
  // the product is already on screen and the card only stalls (its line is filler), so it goes;
  // the length check below gives the time back to the story.
  if (Array.isArray(out?.shots)) {
    const t = out.shots.findIndex((x) => x?.shot === "TITLE");
    if (t > 1) {
      log(`[dev] Logo card came at shot ${t + 1}, after the product was introduced; removed it`);
      out.shots.splice(t, 1);
    }
  }
  // Length check: the narration sets the video's length, so fix it now if it's off.
  const count = (o) => (Array.isArray(o?.shots) ? o.shots : []).reduce((a, x) => a + words(x?.voiceover), 0);
  // Models tend to underwrite, so allow two rounds and ask for a little extra.
  for (let round = 0; round < 2; round++) {
    const got = count(out);
    if (got >= target * 0.88 && got <= target * 1.25) break;
    log(`[dev] Script is ${got} words, the video needs about ${target}; ${got < target ? "expanding" : "tightening"} it`);
    try {
      const fix = got < target
        ? `It is only ${got} words but must be about ${Math.round(target * 1.08)} words. Expand it: add shots from the shot list (or show a section again with a different camera) and give every line more substance with real details from the brief. Each middle line must be 18–28 words. Count the words.`
        : `It is ${got} words. Tighten it to about ${target} words without losing the story.`;
      const revised = await chatJSON({ system: WRITE_SYSTEM, user: `${user}\n\nYOUR DRAFT\n${JSON.stringify(out)}\n\n${fix} Return the complete JSON again.`, schema });
      if (Math.abs(count(revised) - target) < Math.abs(got - target) && buildScenes(revised, catalog, capture, opts)) out = revised;
      else break;
    } catch (e) {
      log(`[dev] Couldn't adjust the length (${e.message.slice(0, 80)})`);
      break;
    }
  }
  // Opening check: every video starts on the small problem the product solves.
  const named = new RegExp(`\\b${String(capture.brand.name || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const opensOnProblem = (o) => o?.shots?.[0]?.shot === "STATEMENT" && words(o.shots[0].voiceover) >= 5 && words(o.shots[0].voiceover) <= 24 && !(capture.brand.name && named.test(o.shots[0].voiceover));
  if (Array.isArray(out?.shots) && out.shots.length && !opensOnProblem(out)) {
    log("[dev] The script doesn't open on the customer's problem; asking for that opening");
    try {
      const revised = await chatJSON({ system: WRITE_SYSTEM, user: `${user}\n\nYOUR DRAFT\n${JSON.stringify(out)}\n\nThe first shot must be STATEMENT: ${OPENING} Add that shot at the start (or rewrite your first shot into it), make the second shot bring in ${capture.brand.name} by name and show it, keep the rest of the story, and trim other lines so the total stays about ${target} words. Return the complete JSON again.`, schema });
      if (opensOnProblem(revised) && buildScenes(revised, catalog, capture, opts)) out = revised;
    } catch (e) {
      log(`[dev] Couldn't rewrite the opening (${e.message.slice(0, 80)})`);
    }
  }
  // Coverage check: every main feature this length has room for gets a line. Models drop
  // one now and then (often for a second shot of a section already shown).
  if (Array.isArray(out?.shots) && out.shots.length && mustCover.length) {
    try {
      const seen = await chatJSON({
        system: "You check whether a video script covers a list of product features. A feature is covered when at least one line clearly talks about it (not just a passing word).",
        user: `FEATURES\n${mustCover.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n\nSCRIPT\n${out.shots.map((x, i) => `${i + 1}. ${x.voiceover}`).join("\n")}\n\nReturn JSON {"missing":[numbers of the features no line covers]}.`,
        schema: { type: "object", required: ["missing"], properties: { missing: { type: "array", items: { type: "integer" } } } },
      });
      const missing = [...new Set((seen?.missing || []).filter((k) => k >= 1 && k <= mustCover.length))].map((k) => mustCover[k - 1]);
      if (missing.length) {
        log(`[dev] Script leaves out: ${missing.join(" | ")}; adding ${missing.length > 1 ? "them" : "it"}`);
        const revised = await chatJSON({ system: WRITE_SYSTEM, user: `${user}\n\nYOUR DRAFT\n${JSON.stringify(out)}\n\nThe draft leaves out these main features: ${missing.map((f) => `"${f}"`).join(", ")}. Give each one its own shot and line, over the section that shows it. Make room by replacing a shot that repeats a section or idea already shown, or by tightening other lines, so the total stays about ${target} words. Keep the opening, the phone shot if there is one, and END. Return the complete JSON again.`, schema });
        if (opensOnProblem(revised) && buildScenes(revised, catalog, capture, opts)) out = revised;
      }
    } catch (e) {
      log(`[dev] Couldn't check feature coverage (${e.message.slice(0, 80)})`);
    }
  }
  // Fact check: an editor compares every line with the site and fixes anything wrong.
  if (Array.isArray(out?.shots) && out.shots.length) {
    log("Checking the script against your website");
    try {
      const n = out.shots.length;
      const ids = catalog.map((c) => c.id);
      const checked = await chatJSON({
        system: `You are a meticulous fact-checker and script editor. You compare a video script with the website it describes. Fix any line that states something the site doesn't support, gets the order of steps wrong, or misdescribes how the product works. Also fix the flow, read aloud from start to finish: if a line jumps to a new idea with no bridge (for example from a problem or "the old way" straight into using the product, without saying this is where the product comes in and naming it), add a short, natural bridge at the start of that line, in your own words. Keep each corrected line about the same length, in the same warm spoken style, with no em dashes. Also rewrite any line that just recites the website (its headings, taglines or feature lists read back) into what it means for the customer, in natural spoken words. Leave correct lines exactly as they are.

Then check the pictures. Each line plays over a shot from the SHOT LIST. The shot must show what the line is talking about at that moment: a line about a feature plays over the section that shows that feature; a line about the problem or the old way plays over STATEMENT, never over the product's pages. If another shot shows the line better, return that shot's id (keep the same id when it already fits). If a line describes doing something (typing, searching, clicking, asking) and a shot "can use" a matching control, use that shot and set "action" to the control's exact label (and "type_text" to something realistic to type, for a text box); otherwise action and type_text are "".`,
        user: `WEBSITE TEXT\n${pagesText.slice(0, 9000)}\n\nFACTS\n${JSON.stringify(brief?.facts || [])}\nSTEPS IN ORDER\n${JSON.stringify(steps)}\n\nSHOT LIST\n${catalog.map((c) => `${c.id}: ${c.desc}`).join("\n")}\n\nSCRIPT (${n} lines)\n${out.shots.map((x, i) => `${i + 1}. [${x.shot}${x.action ? `, clicks "${x.action}"` : ""}] ${x.voiceover}`).join("\n")}\n\nReturn JSON {"lines":[{"voiceover":"...","changed":true|false,"why":"...","shot":"<id>","action":"","type_text":""}]} with exactly ${n} items, in order.`,
        schema: { type: "object", additionalProperties: false, required: ["lines"], properties: { lines: { type: "array", minItems: n, maxItems: n, items: { type: "object", additionalProperties: false, required: ["voiceover", "changed", "why", "shot", "action", "type_text"], properties: { voiceover: { type: "string" }, changed: { type: "boolean" }, why: { type: "string" }, shot: { type: "string", enum: ids }, action: { type: "string" }, type_text: { type: "string" } } } } } },
        final: true,
      });
      const lines = Array.isArray(checked?.lines) && checked.lines.length === n ? checked.lines : null;
      let fixed = 0;
      if (lines)
        out.shots.forEach((shot, i) => {
          const l = lines[i];
          const w0 = words(shot.voiceover), w1 = words(l?.voiceover);
          if (l?.changed && w1 >= w0 * 0.6 && w1 <= w0 * 1.5) {
            shot.voiceover = l.voiceover;
            fixed++;
            log(`[dev] Fixed line ${i + 1}: ${String(l.why || "").slice(0, 100)}`);
          }
        });
      // Better pictures for lines (and real clicks), kept only if the whole plan still holds together.
      if (lines) {
        const before = buildScenes(out, catalog, capture, opts)?.length || 0;
        const trial = { ...out, shots: out.shots.map((shot, i) => {
          const l = lines[i];
          if (!l || !ids.includes(l.shot) || ["END"].includes(shot.shot) !== (l.shot === "END")) return shot;
          const moved = l.shot !== shot.shot || (l.action || "") !== (shot.action || "");
          if (!moved) return shot;
          // A shot turned into a text shot gets words from its own line, not the old shot's label.
          const toText = l.shot === "STATEMENT" && shot.shot !== "STATEMENT";
          return { ...shot, shot: l.shot, action: l.action || "", type_text: l.type_text || "", ...(toText ? { headline: firstWords(shot.voiceover), stat: "" } : {}), ...(l.action ? { camera: "tour" } : l.shot !== shot.shot ? { camera: shot.camera } : {}) };
        }) };
        const moved = trial.shots.filter((x, i) => x !== out.shots[i]).length;
        if (moved && (buildScenes(trial, catalog, capture, opts)?.length || 0) >= before) {
          out = trial;
          log(`[dev] Matched ${moved} line(s) to better shots`);
        }
      }
      if (!fixed) log("[dev] Fact check: no problems found");
    } catch (e) {
      log(`[dev] Fact check skipped (${e.message.slice(0, 80)})`);
    }
  }
  // Built-in check: needs no AI, so it runs on every video, even when the AI is out of quota.
  if (Array.isArray(out?.shots)) {
    const n = localCheck(out, catalog, capture, log);
    log(n ? `[dev] Built-in check fixed ${n} thing(s)` : "[dev] Built-in check: no problems");
  }
  const structure = STRUCTURES[out?.structure] ? out.structure : suggested;
  let scenes = buildScenes(out, catalog, capture, opts);
  if (!scenes) {
    log("[dev] The AI's shot list didn't fit the site; using the standard plan with its lines");
    scenes = fallbackScenes(capture, opts, slots, out);
  }
  // Last line of defence for the opening: if no problem line survived the checks, the
  // problem the strategist found in the brief opens the video.
  if (scenes[0]?.type !== "statement") {
    const line = firstSentencesWithin(String(brief?.problem || "").trim(), 20);
    if (words(line) >= 5) {
      log("[dev] Opening on the problem from the brief");
      scenes = [{ type: "statement", page: capture.pages[0].id, section: 0, voiceover: line, delivery: "", transition: "cut", headline: firstWords(line), bullets: [] }, ...scenes];
    }
  }
  noteShape(scenes);
  return { title: `${capture.brand.name} — explainer`, brief: { ...brief, production: undefined }, structure, production, scenes };
}

// Shot orders of the last few videos, so the next one is told not to repeat them.
const recentShapes = [];
const SHAPE_LABEL = { intro: "title", browser: "tour", focus: "zoom", split: "feature", montage: "showcase", phone: "mobile", statement: "statement", stat: "number", outro: "end" };
export function noteShape(scenes) {
  const shape = (scenes || []).map((x) => SHAPE_LABEL[x.type] || x.type).join(" → ");
  if (!shape || recentShapes.includes(shape)) return;
  recentShapes.push(shape);
  if (recentShapes.length > 6) recentShapes.shift();
}

// Validate the model's storyboard and turn it into scenes; null if unusable.
export function buildScenes(out, catalog, capture, opts) {
  const byId = Object.fromEntries(catalog.map((c) => [c.id, c]));
  const vertical = opts.format === "9:16";
  const seen = new Map();
  let feeds = 0;
  let shots = (Array.isArray(out?.shots) ? out.shots : []).filter((s) => {
    const c = byId[s?.shot];
    if (!c) return false;
    const uses = seen.get(c.id) || [];
    // A section may come back once, with a different camera; everything else once.
    if (c.kind === "statement" || c.kind === "stat") {
      if (uses.length >= 2 || !String(s.headline || "").trim()) return false;
      if (c.kind === "stat" && (!numberOnSite(s.stat, capture) || uses.includes(String(s.stat).trim()))) return false;
      seen.set(c.id, [...uses, c.kind === "stat" ? String(s.stat).trim() : s.camera]);
      return !!String(s.voiceover || "").trim();
    }
    if (uses.length && (c.kind !== "section" && c.kind !== "hero" || uses.length > 1 || uses.includes(s.camera))) return false;
    if (!String(s.voiceover || "").trim() && c.kind !== "title") return false;
    if (c.kind === "feed" && feeds++) return false;
    seen.set(c.id, [...uses, s.camera]);
    return true;
  });
  // Structure guarantees: END last. The title card is the director's call (where, or none).
  const end = shots.findLast((s) => s.shot === "END");
  if (!end) return null;
  shots = shots.filter((s) => s !== end).concat(end);
  if (shots.filter((s) => !["TITLE", "END", "STATEMENT", "STAT"].includes(s.shot)).length < 2) return null;

  const cta = pickCta(capture.pages[0]);
  const fb = writeBuiltin(capture, opts).scenes;
  const fbCta = fb.find((s) => s.type === "outro")?.voiceover;
  const fbIntro = fb.find((s) => s.type === "intro");
  let lastCam = "";
  const usedCams = {};
  let autoActs = 0;
  let seed = 0;
  for (const ch of `${capture.url}|${shots.map((x) => x.voiceover).join("|")}`) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  return shots.map((s) => {
    const c = byId[s.shot];
    let vo = String(s.voiceover || "").trim();
    if (words(vo) > 45) vo = firstSentencesWithin(vo, 34);
    let headline = String(s.headline || "").trim().replace(/[.]$/, "");
    if (words(headline) > 6) headline = "";
    const home = capture.pages[0].id;
    if (c.kind === "title") return { type: "intro", page: home, section: 0, voiceover: vo, delivery: String(s.delivery || "").slice(0, 80), transition: s.transition, headline: capture.brand.name, subline: fbIntro?.subline || "", bullets: [] };
    if (c.kind === "end") {
      vo = stripSpokenAddress(vo, capture);
      if (words(vo) < 4) vo = fbCta || `Give ${capture.brand.name} a try.`;
      return { type: "outro", page: home, section: 0, voiceover: vo, delivery: String(s.delivery || "").slice(0, 80), transition: s.transition, headline: capture.brand.name, subline: capture.brand.domain, cta: cta?.text, bullets: [] };
    }
    if (c.kind === "statement" || c.kind === "stat") {
      const out = { type: c.kind, page: home, section: 0, voiceover: vo, delivery: String(s.delivery || "").slice(0, 80), transition: s.transition, headline: String(s.headline || "").trim().replace(/[.]$/, "").slice(0, 60), ...(c.kind === "stat" ? { stat: String(s.stat).trim().slice(0, 16) } : {}), bullets: [] };
      // A number needs words saying what it counts; a label that just repeats the number is
      // replaced with the site's own words next to it, or the shot becomes a statement.
      if (c.kind === "stat" && !/[a-z]{3}/i.test(out.headline.replace(out.stat, ""))) {
        const label = labelForNumber(out.stat, capture);
        if (label) out.headline = label;
        else {
          out.type = "statement";
          out.headline = String(vo).split(/[,.;:!?]/)[0].split(/\s+/).slice(0, 5).join(" ");
          delete out.stat;
        }
      }
      return out;
    }
    if (c.kind === "mobile") return { type: "phone", page: home, section: 0, voiceover: vo, delivery: String(s.delivery || "").slice(0, 80), transition: s.transition, headline, bullets: [] };
    if (c.kind === "feed" && mentionsItem(vo, c.sec)) vo = fb.find((x) => x.type === "montage")?.voiceover || "There's always something new to discover.";
    // Camera: the model's choice when it fits the section, otherwise a varied default.
    const items = goodItems(c.sec, (capture.pages.find((pg) => pg.id === c.page) || capture.pages[0]).width).length;
    const bullets = cleanBullets(c.sec);
    let type = { tour: "browser", zoom: "focus", split: "split", cards: "montage" }[s.camera] || "";
    if (c.kind === "feed") type = "montage";
    if (type === "montage" && items < 3) type = "";
    if (type === "split" && (bullets.length < 2 || vertical)) type = "";
    if (c.kind === "hero" && type !== "browser") type = "browser";
    if (type === "montage" && usedCams.montage) type = "";
    if (!type || (type === lastCam && c.kind !== "feed" && c.kind !== "hero")) {
      // Whatever fits this section, picked at random among those not just used (never a fixed order).
      const fits = [items >= 3 && !vertical && !usedCams.montage ? "montage" : "", bullets.length >= 2 && !vertical ? "split" : "", "focus", "browser"].filter((t) => t && t !== lastCam);
      const fresh = fits.filter((t) => !usedCams[t]);
      const pool = fresh.length ? fresh : fits;
      type = pool[Math.floor(rnd() * pool.length)] || "browser";
    }
    // A real interaction on the live site: only on tour shots, and only with a control this section has.
    let ctrl = s.action ? (c.sec.controls || []).find((x) => x.label.toLowerCase() === String(s.action).trim().toLowerCase()) : null;
    if (!ctrl && c.sec) {
      const vw = wordsOf(vo);
      const ctrls = c.sec.controls || [];
      // The line names a control on this section: click it (typing needs words, so only if the writer gave them).
      const named = ctrls.map((x) => ({ x, k: overlap(vw, wordsOf(x.label)) })).filter((o) => o.k >= Math.min(2, wordsOf(o.x.label).size) && o.k >= 1 && (o.x.kind !== "input" || s.type_text)).sort((a, b) => b.k - a.k)[0];
      // A tab, FAQ question or toggle on a tour shot: use it (at most twice per video unless named).
      const inPlace = ctrls.filter((x) => ["tab", "expand", "toggle"].includes(x.sub) && x.kind !== "input");
      if (named) ctrl = named.x;
      else if (type === "browser" && inPlace.length && autoActs < 2) {
        ctrl = inPlace.map((x) => ({ x, k: overlap(vw, wordsOf(x.label)) })).sort((a, b) => b.k - a.k)[0].x;
        autoActs++;
      }
    }
    // Never fill in a contact or lead form, or press a button that starts a sales conversation
    // (older captures still list them): it shows a form, not the product.
    if (ctrl && (/talk to|speak to|contact|demo|enquir|inquir|book|schedule|quote|get in touch|sign|log ?in|register|submit/i.test(ctrl.label) || (ctrl.kind === "input" && /\bname\b|e-?mail|phone|mobile|whats ?app|company|organi[sz]ation|job|\brole\b|title|message|address|city|budget/i.test(ctrl.label)))) ctrl = null;
    if (ctrl) type = "browser";
    lastCam = type;
    usedCams[type] = (usedCams[type] || 0) + 1;
    return {
      type, page: c.page, section: c.section, voiceover: vo, delivery: String(s.delivery || "").slice(0, 80), transition: s.transition, headline, bullets: type === "split" ? bullets : [],
      ...(ctrl ? { action: { ...ctrl, text: ctrl.kind === "input" ? String(s.type_text || "").slice(0, 60) : "" } } : {}),
    };
  });
}

// The model's lines didn't map onto shots: use the fixed plan and its lines in order.
function fallbackScenes(capture, opts, slots, out) {
  const lines = (Array.isArray(out?.shots) ? out.shots : []).map((s) => String(s.voiceover || "").trim()).filter(Boolean);
  const fb = writeBuiltin(capture, opts, slots).scenes;
  const budgets = wordBudgets(slots, Number(opts.length) || 60);
  return slots.map((slot, i) => {
    let vo = lines[i] || fb[i].voiceover;
    if (words(vo) > budgets[i] * 2.2) vo = firstSentencesWithin(vo, Math.round(budgets[i] * 1.6));
    if (slot.purpose === "feed" && mentionsItem(vo, slot.sec)) vo = fb[i].voiceover;
    if (slot.purpose === "cta") {
      vo = stripSpokenAddress(vo, capture);
      if (words(vo) < 4) vo = fb[i].voiceover;
    }
    return { ...fb[i], voiceover: vo };
  });
}

const words = (s) => String(s || "").split(/\s+/).filter(Boolean).length;
// Item cards that can really be shown: on the page (not a carousel's off-screen slides) and big enough.
const goodItems = (sec, pageW = 1440) => cardItems(sec, pageW);

// ---------- built-in check (no AI) ----------
export { wordsOf, overlap };
const STOP = new Set("that this with your from into have will what when then them they their there here more less than over every each about just also only been were which while where would could should most some much many make makes made".split(" "));
const wordsOf = (t) => new Set(String(t || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w)).map((w) => w.replace(/(ies|es|s|ing|ed)$/, "")));
const overlap = (a, b) => { let n = 0; for (const w of a) if (b.has(w)) n++; return n; };
const secWords = (sec) => wordsOf([sec?.heading, sec?.text, ...(sec?.bullets || []), ...(sec?.items || []).map((i) => `${i.title} ${i.text || ""}`)].join(" "));
const digitsOf = (x) => String(x || "").match(/\d[\d,.]*/)?.[0]?.replace(/,/g, "").replace(/\.$/, "") || "";
// A short on-screen phrase from a line: up to n words, never ending on a little word ("a", "to", "the").
const firstWords = (vo, n = 5) => {
  const w = String(vo).split(/[,.;:!?]/)[0].split(/\s+/).filter(Boolean).slice(0, n + 1);
  while (w.length > 2 && (w.length > n || /^(a|an|the|to|of|and|or|for|with|in|on|at|by|your|our|their|its|that|this|is|are|be|can|will|achieve|get|make|help|helps)$/i.test(w.at(-1)))) w.pop();
  return w.join(" ");
};

// Numbers shown on the site as cards ("25,000+" with its words underneath).
function siteNumbers(capture) {
  const seen = new Set();
  const out = [];
  for (const p of capture.pages) for (const sec of p.sections) for (const it of sec.items || []) {
    const t = String(it.title || "").trim();
    if (!/^\D{0,2}\d[\d,.]*\S{0,4}$/.test(t) || seen.has(digitsOf(t))) continue;
    const label = labelForNumber(t, capture);
    if (label) (seen.add(digitsOf(t)), out.push({ stat: t, label }));
  }
  return out;
}

// Fixes, without any AI:
//  - a number on screen that isn't what the line is about: switch to the site's number that is, or make it a text shot
//  - a tour of a section the line has nothing to do with: move to the section the line describes
//  - a sentence claiming a %, $ or "3x" figure the site never states: dropped when the line has other sentences
export function localCheck(out, catalog, capture, log = () => {}) {
  const byId = Object.fromEntries(catalog.map((c) => [c.id, c]));
  const nums = siteNumbers(capture);
  const used = new Set(out.shots.map((x) => x.shot));
  const siteText = capture.pages.flatMap((p) => [p.title, p.description, ...p.sections.flatMap((x) => [x.heading, x.text, ...(x.bullets || []), ...(x.items || []).flatMap((i) => [i.title, i.text])])]).join(" ").replace(/(\d),(\d)/g, "$1$2");
  // The brand's own name is in every section, so it says nothing about which one a line is about.
  const brandWords = wordsOf(capture.brand?.name);
  const vwOf = (t) => new Set([...wordsOf(t)].filter((w) => !brandWords.has(w)));
  let fixes = 0;
  for (const s of out.shots) {
    const c = byId[s.shot];
    if (!c) continue;
    let vo = String(s.voiceover || "");

    const claims = vo.match(/[^.!?]+[.!?]*/g) || [vo];
    if (claims.length > 1) {
      const keep = claims.filter((x) => !(x.match(/\$\s?\d[\d,.]*\s?[kmb]?|\d[\d,.]*\s?(%|percent|x\b|times\b)/gi) || []).some((m) => !siteText.includes(digitsOf(m))));
      if (keep.length && keep.length < claims.length) {
        log(`[dev] Built-in check: dropped an unsupported figure from "${vo.slice(0, 60)}"`);
        s.voiceover = vo = keep.join(" ").replace(/\s+/g, " ").trim();
        fixes++;
      }
    }

    const vw = vwOf(vo);
    // A text shot showing a number's label (left over from a number shot) says the line instead.
    if (c.kind === "statement" && nums.some((n) => n.label.toLowerCase().startsWith(String(s.headline || "").toLowerCase().slice(0, 14)) && String(s.headline || "").length >= 6)) {
      log(`[dev] Built-in check: text shot "${s.headline}" was a leftover number label; now "${firstWords(vo)}"`);
      s.headline = firstWords(vo);
      fixes++;
    }
    if (c.kind === "stat") {
      const d = digitsOf(s.stat);
      const label = /[a-z]{3}/i.test(String(s.headline || "").replace(s.stat, "")) ? s.headline : labelForNumber(s.stat, capture);
      const score = (dd, lab) => overlap(vw, wordsOf(lab)) + (dd && vo.replace(/,/g, "").includes(dd) ? 3 : 0);
      const own = score(d, label);
      const taken = new Set(out.shots.filter((x) => x !== s && x.shot === "STAT").map((x) => digitsOf(x.stat)));
      const best = nums.filter((n) => !taken.has(digitsOf(n.stat)) && digitsOf(n.stat) !== d).map((n) => ({ n, k: score(digitsOf(n.stat), n.label) })).sort((a, b) => b.k - a.k)[0];
      if (!own || (best && best.k > own)) {
        if (best && best.k >= 1) {
          log(`[dev] Built-in check: number "${s.stat}" swapped for "${best.n.stat}" to match "${vo.slice(0, 50)}"`);
          s.stat = best.n.stat;
          s.headline = best.n.label;
        } else if (out.shots.filter((x) => x.shot === "STATEMENT").length < 2) {
          log(`[dev] Built-in check: number "${s.stat}" didn't match its line; made it a text shot`);
          s.shot = "STATEMENT";
          s.stat = "";
          s.headline = firstWords(vo);
        } else {
          // No better number and no room for another text shot: keep it, with the words it counts.
          if (label && label !== s.headline) s.headline = label;
          continue;
        }
        fixes++;
      }
    }

    if ((c.kind === "section" || c.kind === "hero" || c.kind === "feed") && !s.action) {
      const own = overlap(vw, secWords(c.sec));
      {
        const alt = catalog.filter((x) => x.kind === "section" && !used.has(x.id)).map((x) => ({ x, k: overlap(vw, secWords(x.sec)) })).sort((a, b) => b.k - a.k)[0];
        if (alt && alt.k >= 2 && alt.k >= own * 2 + 2) {
          log(`[dev] Built-in check: "${vo.slice(0, 50)}" moved from ${s.shot} to ${alt.x.id}`);
          used.delete(s.shot);
          used.add(alt.x.id);
          s.shot = alt.x.id;
          const pg = capture.pages.find((pp) => pp.id === alt.x.page) || capture.pages[0];
          if (s.camera === "cards" && goodItems(alt.x.sec, pg.width).length < 3) s.camera = "zoom";
          if (s.camera === "split" && cleanBullets(alt.x.sec).length < 2) s.camera = "zoom";
          fixes++;
        }
      }
    }
  }
  return fixes;
}

// The site's own words beside a number ("25,000+ Leads booked by AI sales agent" -> "Leads booked by AI sales agent").
export function labelForNumber(stat, capture) {
  const digits = String(stat || "").match(/\d[\d,.]*/)?.[0]?.replace(/,/g, "").replace(/\.$/, "");
  if (!digits) return "";
  const re = new RegExp(`(^|[^\\d.])${digits.replace(".", "\\.")}([^\\d]|$)`);
  const texts = capture.pages.flatMap((p) => p.sections.flatMap((s) => [...(s.items || []).flatMap((i) => [i.title, i.text]), ...(s.bullets || []), s.text]));
  for (const t of texts) {
    const flat = String(t || "").replace(/(\d),(\d)/g, "$1$2");
    const at = flat.search(re);
    if (at < 0) continue;
    const after = flat.slice(at).replace(/^\D*\d[\d.]*\S*\s*/, "").split(/[.!?\n|]/)[0].trim();
    const words = after.split(/\s+/).filter(Boolean).slice(0, 6);
    if (words.length >= 2 && /[a-z]{3}/i.test(words.join(" "))) return words.join(" ").replace(/[,;:]$/, "");
  }
  return "";
}
// A stat must be a number the site really shows (digits compared, ignoring commas).
function numberOnSite(stat, capture) {
  const digits = String(stat || "").match(/\d[\d,.]*/)?.[0]?.replace(/,/g, "").replace(/\.$/, "");
  if (!digits) return false;
  const text = capture.pages.flatMap((p) => [p.title, p.description, ...p.sections.flatMap((s) => [s.heading, s.text, ...(s.bullets || []), ...(s.items || []).map((i) => i.title)])]).join(" ").replace(/(\d),(\d)/g, "$1$2");
  return new RegExp(`(^|[^\\d.])${digits.replace(".", "\\.")}([^\\d]|$)`).test(text);
}
// The end card shows the address, so the voice doesn't read it out.
function stripSpokenAddress(vo, capture) {
  const d = capture.brand.domain.replace(/^www\./, "");
  const spoken = d.replace(/\./g, " dot ");
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return String(vo || "")
    .replace(new RegExp(`\\s*(?:at|on|visit|go to|head to)?\\s*(?:${esc(spoken)}|${esc(d)}|localhost(?::\\d+)?)\\b`, "gi"), "")
    .replace(/\s+([.,!?])/g, "$1")
    .replace(/,\s*\./g, ".")
    .trim();
}
function firstSentencesWithin(text, max) {
  const parts = text.split(/(?<=[.!?])\s+/);
  let out = "";
  for (const p of parts) {
    if (words(out + " " + p) > max && out) break;
    out = (out + " " + p).trim();
  }
  return out;
}
// Does the line mention a specific feed item (3+ consecutive words of its title)?
function mentionsItem(vo, sec) {
  const v = " " + vo.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ") + " ";
  for (const it of sec?.items || []) {
    const w = it.title.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
    if (w.length && w.length <= 2 && w.join("").length > 4 && v.includes(" " + w.join(" ") + " ")) return true;
    for (let i = 0; i + 3 <= w.length; i++) if (v.includes(" " + w.slice(i, i + 3).join(" ") + " ")) return true;
  }
  return false;
}
