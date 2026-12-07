// Offline fallback writer (no AI model). Fills the planned shots with narration
// built from the site's descriptive copy — not its headings — joined with
// natural connectives. An AI writer (local Ollama or Claude) does much better;
// this exists so the app always works.
import { planShots, cleanBullets } from "./plan.js";
import { pickCta } from "./index.js";

export function writeBuiltin(capture, opts = {}, slots = planShots(capture, opts)) {
  const brand = capture.brand.name;
  const home = capture.pages[0];
  const seed = hash(capture.brand.domain);
  const pick = (arr, k = 0) => arr[(seed + k) % arr.length];
  const hero = slots.find((s) => s.purpose === "overview")?.sec;
  const tagline = clean(hero?.heading || home.ogTitle || home.title).replace(new RegExp(`^${esc(brand)}\\s*[:|–—-]\\s*`, "i"), "");
  const used = new Set();
  let featureN = 0;
  const connect = ["", "There's also ", "On top of that, ", "And ", "Plus, "];

  const scenes = slots.map((slot) => {
    const s = slot.sec;
    const base = { type: slot.type, page: slot.page, section: slot.section, headline: "", subline: "", bullets: [] };
    switch (slot.purpose) {
      case "intro": {
        const np = nounPhrase(tagline);
        const vo = np ? `Here's ${brand}, ${np}.` : pick([`Here's a quick look at ${brand}.`, `Let's take a quick look at ${brand}.`]);
        return { ...base, voiceover: vo, headline: brand, subline: words(tagline) <= 12 ? tagline.replace(/\.$/, "") : "" };
      }
      case "overview": {
        const d = firstSentences(home.description || s?.text || "", 2, 32);
        used.add(norm(d));
        return { ...base, voiceover: d ? speakable(d) : `It's built around one simple idea: ${lowerFirst(tagline)}.` };
      }
      case "feature": {
        const text = stripHeading(s.text, s.heading);
        let line = firstSentences(text, 1, 28);
        if (words(line) < 7) line = firstSentences(text, 2, 30);
        if (!line || used.has(norm(line))) line = `${sentence(s.heading)}`;
        used.add(norm(line));
        let vo = speakable(line);
        const c = connect[featureN % connect.length];
        if (c && /^(It's|You|Your|Every|Each|Write|Get|Build|Use|Create|Share|Plan|Find|Turn|Send|Ask|Track|Automatically)\b/.test(vo)) vo = c + lowerFirst(vo) + ".";
        featureN++;
        const bullets = slot.type === "split" ? cleanBullets(s) : [];
        return { ...base, voiceover: vo, headline: headlineFrom(s.heading), bullets };
      }
      case "feed": {
        const n = s.itemNoun || "posts";
        const h = (s.heading || "").toLowerCase();
        let vo;
        if (/trend|popular|most/.test(h)) vo = `The most-read ${n} rise to the top, so the good stuff is easy to find.`;
        else if (/featur|pick/.test(h)) vo = `Hand-picked ${n} get featured right on the front page.`;
        else vo = pick([`New ${n} land on the front page as soon as they're published, so there's always something fresh.`, `The front page keeps a live feed of the latest ${n}, so there's always something new to discover.`]);
        return { ...base, voiceover: vo, headline: pick([`Always something new`, `Fresh every day`, `A living feed`]) };
      }
      case "mobile":
        return { ...base, voiceover: pick(["And it feels just as good on your phone.", "It holds up beautifully on mobile, too.", "It's just as clean on a phone."]), headline: pick(["Made for every screen", "Works on mobile", "On the go, too"], 1) };
      case "cta": {
        const cta = pickCta(home);
        // The end card shows the address; the voice says the name, never the address.
        let vo = pick([`Take a look at ${brand} for yourself.`, `Give ${brand} a try.`, `See what ${brand} can do for you.`]);
        if (cta) {
          const t = cta.text.trim();
          if (/free/i.test(t) && /start|try/i.test(t)) vo = `You can try ${brand} for free today.`;
          else if (/^(start|create|join|try|download|book|write|build|sign up|get)\b/i.test(t) && words(t) <= 4) vo = `${capFirst(t.replace(/[.!]$/, ""))} with ${brand} today.`;
        }
        return { ...base, voiceover: vo, headline: brand, subline: capture.brand.domain, cta: cta?.text };
      }
    }
    return { ...base, voiceover: "" };
  });
  return { title: `${brand} — explainer`, writer: "builtin", scenes };
}

// ---------- text helpers ----------
const clean = (s) => {
  s = String(s || "").replace(/\s+/g, " ").trim();
  const m = s.match(/^(.{6,}?)\s*\1$/);
  return m ? m[1] : s;
};
const words = (s) => clean(s).split(" ").filter(Boolean).length;
const norm = (s) => clean(s).toLowerCase().replace(/[^a-z0-9 ]/g, "");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const capFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
// Lowercase the first word unless it's a name/acronym ("A blogging…" → "a blogging…", "AI" stays).
const lowerFirst = (s) => {
  s = clean(s).replace(/[.!]+$/, "");
  const w = s.split(" ")[0] || "";
  if (/^(A|An|The|Your|One|It|Its|You|Every|Each|Write|Get|Build|Use|Create|Share|Plan|Find|Turn|Send|Ask|Track|Automatically|This|Our)$/.test(w) || /^[A-Z][a-z]+$/.test(w)) return s.charAt(0).toLowerCase() + s.slice(1);
  return s;
};
const sentence = (s) => {
  s = clean(s).replace(/[.!]+$/, "");
  return s ? s + "." : "";
};
function hash(s) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}
// "A blogging platform for people with something to say" → "a blogging platform for people with something to say"
function nounPhrase(t) {
  t = clean(t).replace(/[.!]+$/, "");
  if (!t || words(t) > 14) return "";
  if (/^(a|an|the|your|one)\b/i.test(t)) return lowerFirst(t);
  return "";
}
function stripHeading(text, heading) {
  return norm(text).startsWith(norm(heading)) ? text.slice(heading.length).replace(/^[\s.:,–—-]+/, "") || text : text;
}
function firstSentences(text, n, maxWords) {
  const parts = clean(text)
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
    .filter((p) => !/\?$/.test(p) && words(p) >= 3 && !/^(sign (up|in)|log ?in|learn more|read more|get started|book a demo|no credit card)/i.test(p));
  let out = "";
  for (const p of parts.slice(0, n)) {
    const next = (out + " " + p.trim()).trim();
    if (words(next) > maxWords && out) break;
    out = next;
  }
  if (words(out) > maxWords) {
    const ws = out.split(" ");
    let cut = ws.slice(0, maxWords).join(" ");
    const c = Math.max(cut.lastIndexOf(","), cut.lastIndexOf(" and "));
    if (c > cut.length * 0.5) cut = cut.slice(0, c);
    out = cut.replace(/[,;:\s]+$/, "") + ".";
  }
  return out;
}
function speakable(s) {
  s = clean(s);
  return s.replace(/(^|[.!?]\s+)(Purpose-built|Built|Designed|Made|Trusted|Loved|Powered|Crafted|Engineered|Optimized|Used)\b/g, (m, pre, w) => (pre ? `${pre}${w}` : `It's ${w.toLowerCase()}`));
}
function headlineFrom(h) {
  h = clean(h);
  if (words(h) <= 7) return h.replace(/[.]$/, "");
  const first = h.split(/(?<=[.!?:—–])\s+/)[0].replace(/[.:—–]$/, "");
  return words(first) <= 7 ? first : "";
}
