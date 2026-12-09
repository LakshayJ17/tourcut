// Shot planning: decides WHAT the video shows (which sections, which scene
// types, in what order). Writers only decide what is SAID over each shot.
// Keeping this in code makes small local models reliable: they never have to
// pick coordinates or section indices.

export const SKIP = /trusted by|loved by|our customers|testimonial|what (people|our users)|faq|frequently asked|before you start|questions|newsletter|subscribe|cookie|footer|logos?\b|press|backed by|join (thousands|over)|©|all rights|contact us/i;

export function planShots(capture, opts = {}) {
  const L = Number(opts.length) || 60;
  const style = opts.style || "dynamic";
  const vertical = opts.format === "9:16";
  const home = capture.pages[0];
  const usable = (p) => p.sections.filter((x) => x.kind !== "header" && x.kind !== "footer");
  const homeSecs = usable(home);
  const hero = homeSecs.find((s) => s.kind === "hero") || homeSecs[0];

  const slots = [];
  slots.push({ purpose: "intro", type: "intro", page: home.id, section: 0 });
  if (hero) slots.push({ purpose: "overview", type: "browser", page: home.id, section: homeSecs.indexOf(hero), sec: hero });

  // Candidate sections across pages, scored for how well they explain the product.
  const cands = [];
  for (const p of capture.pages) {
    const secs = usable(p);
    secs.forEach((s, idx) => {
      if (s === hero || s.kind === "hero") return;
      if (SKIP.test(`${s.heading} ${s.hint}`)) return;
      const isFeed = s.kind === "feed";
      if (!isFeed && (!s.heading || s.heading.length > 120)) return;
      if (!isFeed && (!s.text || s.text.length < 25) && (s.items || []).length < 3) return;
      if (cands.some((c) => c.sec.heading && c.sec.heading === s.heading)) return;
      let score = 0;
      if (s.headingTag === "h2") score += 2;
      if (s.text && s.text.length >= 60 && s.text.length <= 600) score += 1;
      if ((s.bullets || []).length >= 2) score += 0.5;
      if ((s.items || []).length >= 3) score += 0.5;
      if (isFeed) score += 0.8; // a feed is worth one shot: it shows the product is alive
      if (/\b(I|me|my|I'm)\b/.test(s.heading)) score -= 3;
      if (p !== home) score -= 0.6;
      cands.push({ page: p, sec: s, idx, score, order: cands.length });
    });
  }
  const budget = L <= 35 ? 2 : L <= 50 ? 3 : L <= 75 ? 4 : L <= 100 ? 6 : 8;
  let chosen = cands.sort((a, b) => b.score - a.score).slice(0, budget);
  // At most one feed shot.
  const feeds = chosen.filter((c) => c.sec.kind === "feed");
  if (feeds.length > 1) chosen = chosen.filter((c) => c.sec.kind !== "feed" || c === feeds[0]);
  chosen.sort((a, b) => a.order - b.order);

  // A little variety between videos: camera rotation, cold opens, where the phone shot goes.
  const variant = Math.floor(Math.random() * 3);
  chosen.forEach((c, i0) => {
    const i = i0 + variant;
    const s = c.sec;
    const cards = cardItems(s, c.page.width, c.page.height).length >= 3;
    let type;
    if (cards && (s.kind === "feed" || (style === "dynamic" && i % 3 === 2))) type = "montage";
    else if (s.kind === "feed") type = "browser"; // a feed with nothing that can stand alone as a card is scrolled through instead
    else if (vertical) type = i % 2 ? "browser" : "focus";
    else if (i % 3 === 0) type = "focus";
    else if (cleanBullets(s).length >= 2) type = "split";
    else type = i % 2 ? "browser" : "focus";
    const prev = slots.at(-1)?.type;
    if (type === prev && type !== "montage") type = type === "focus" ? "browser" : "focus";
    slots.push({ purpose: s.kind === "feed" ? "feed" : "feature", type, page: c.page.id, section: c.idx, sec: s });
  });

  // The phone shot only when the site itself talks about being used on a phone.
  const aboutPhones = capture.pages.some((p) => /\b(mobile|ios|android|app store|google play|on the go|your phone|smartphone)\b/i.test(p.bodyText || ""));
  if (capture.mobile && L >= 45 && aboutPhones) {
    const m = { purpose: "mobile", type: "phone", page: home.id, section: 0 };
    if (variant === 2 && slots.length > 4) slots.splice(slots.length - 1, 0, m);
    else slots.push(m);
  }
  if (variant === 1 && slots[1]?.purpose === "overview") [slots[0], slots[1]] = [slots[1], slots[0]]; // cold open
  slots.push({ purpose: "cta", type: "outro", page: home.id, section: 0 });
  return slots;
}

// Item cards that can be cut out of the page and shown on their own: fully on the page,
// big enough to read, and not touching any other item of their group. Sites that stack
// their cards on top of each other (collages) would give cut-outs holding slices of the
// neighbours, so a group like that is never shown as cards.
export function cardItems(sec, pageW = 1440, pageH = Infinity) {
  const all = sec?.items || [];
  const hit = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 4 && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 4;
  return all.filter((it) => it.x >= 0 && it.x + it.w <= pageW + 2 && it.y >= 0 && it.y + it.h <= pageH && it.w > 110 && it.h >= 90 && !all.some((o) => o !== it && hit(it, o)));
}

export function cleanBullets(s) {
  const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9 ]/g, "");
  return (s.bullets || [])
    .filter((b) => norm(b) !== norm(s.heading) && b.length <= 44 && b.split(" ").length >= 2 && b.split(" ").length <= 6 && !/\d/.test(b) && !/[.!?]$/.test(b) && /^[A-Z]/.test(b))
    .slice(0, 3);
}

// Word budgets per slot so the total lands near the target length (~2.4 words/sec).
// Spoken words that fit L seconds: ~2.6 words/s, minus ~1.3 s per scene for pauses and cards.
export function targetWords(L, scenes) {
  return Math.round(Math.max(L * 0.6, L - scenes * 1.3) * 2.6);
}
export function wordBudgets(slots, L) {
  const total = targetWords(L, slots.length);
  const fixed = { intro: 12, overview: 22, mobile: 9, cta: 10 };
  const fixedSum = slots.reduce((a, s) => a + (fixed[s.purpose] || 0), 0);
  const flex = slots.filter((s) => !fixed[s.purpose]).length || 1;
  const each = Math.max(12, Math.min(30, Math.round((total - fixedSum - slots.length * 2) / flex)));
  return slots.map((s) => fixed[s.purpose] || each);
}

