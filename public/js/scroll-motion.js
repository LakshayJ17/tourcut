// Landing page motion, in the spirit of a video timeline:
//  - a playhead along the top of the screen that follows the scroll;
//  - headings rise in word by word, blocks ease in as they arrive (cards, rows, columns and
//    questions one after another), the footer's wordmark rises letter by letter;
//  - the big pictures (studio, formats, comparison) tilt up into place as they are scrolled to,
//    and the hero's video settles back while the hero scrolls away.
// Nothing moves under prefers-reduced-motion; anything already on screen at load stays put.
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

// selector -> how it enters; a group's children enter one after another
const REVEAL = [
  ["main > section:not(.hero) .section-head + .grid > *, #studio .grid > p, #compare .grid > p, #faq .grid > .span-5 > p", "up"],
  ["#formats .t-lead, #formats .span-5 > p", "up"],
  ["#formats .rows > li", "left", true],
  ["#how .card", "up", true],
  ["#compare tbody tr", "up", true],
  ["#faq details", "up", true],
  [".closing__cta .section-head--split > *", "up", true],
  [".closing__links .footer__col, .closing__links .footer__lede", "up", true],
];
// pictures that tilt up into place, tied to the scroll
const TILT = ["#studio .studio", "#formats .frame", "#compare .cmp"];

const below = (el) => el.getBoundingClientRect().top > innerHeight;

// Splits an element's text into word (or letter) spans that can rise one after another.
function split(el, unit) {
  const text = el.textContent;
  el.setAttribute("aria-label", text.trim());
  el.textContent = "";
  const parts = unit === "letter" ? [...text] : text.split(/(\s+)/);
  let i = 0;
  for (const part of parts) {
    if (!part) continue;
    if (/^\s+$/.test(part)) { el.append(part); continue; }
    const outer = document.createElement("span");
    outer.className = "rv-w";
    outer.setAttribute("aria-hidden", "true");
    const inner = document.createElement("span");
    inner.textContent = part;
    inner.style.setProperty("--i", String(i++));
    outer.append(inner);
    el.append(outer);
  }
}

if (!reduced && "IntersectionObserver" in window) {
  const html = document.documentElement;
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add("is-in");
        io.unobserve(e.target);
      }
    },
    { rootMargin: "0px 0px -6% 0px", threshold: 0.01 },
  );

  // headings word by word, the footer's wordmark letter by letter
  for (const h of document.querySelectorAll("main > section:not(.hero) h2, .closing__cta h2")) {
    if (!below(h)) continue;
    split(h, "word");
    h.dataset.rv = "words";
    io.observe(h);
  }
  const word = document.querySelector(".close__word");
  if (word && below(word)) {
    split(word, "letter");
    word.dataset.rv = "words";
    io.observe(word);
  }

  const seen = new Set();
  for (const [sel, kind, stagger] of REVEAL) {
    const els = [...document.querySelectorAll(sel)].filter((el) => !seen.has(el));
    els.forEach((el, i) => {
      seen.add(el);
      if (!below(el)) return; // already on screen: no flash
      el.dataset.rv = kind;
      if (stagger) el.style.setProperty("--i", String(i % 6));
      io.observe(el);
    });
  }
  html.classList.add("rv-on");

  // the playhead
  const bar = document.createElement("div");
  bar.className = "playhead";
  bar.setAttribute("aria-hidden", "true");
  document.body.append(bar);

  const tilts = TILT.map((s) => document.querySelector(s)).filter(Boolean);
  tilts.forEach((el) => el.classList.add("tilt"));
  const player = document.querySelector(".reel__player");
  const title = document.querySelector(".reel__title");
  const hero = document.querySelector(".hero--reel");

  let queued = false;
  const draw = () => {
    queued = false;
    const vh = innerHeight;
    const max = document.documentElement.scrollHeight - vh;
    bar.style.transform = `scaleX(${max > 0 ? (scrollY / max).toFixed(4) : 0})`;
    for (const el of tilts) {
      const r = el.getBoundingClientRect();
      if (r.top > vh || r.bottom < 0) continue;
      // 0 as its top comes in at the bottom of the screen, 1 once it is a third of the way up
      const p = Math.min(1, Math.max(0, (vh - r.top) / (vh * 0.65)));
      const e = 1 - Math.pow(1 - p, 3);
      el.style.transform = `perspective(1600px) rotateX(${((1 - e) * 16).toFixed(2)}deg) translate3d(0, ${((1 - e) * 60).toFixed(1)}px, 0) scale(${(0.94 + 0.06 * e).toFixed(4)})`;
      el.style.opacity = String(0.35 + 0.65 * e);
    }
    if (player && hero) {
      const k = Math.min(1, Math.max(0, scrollY / (hero.offsetHeight || vh)));
      player.style.transform = `translate3d(0, ${(k * 60).toFixed(1)}px, 0) scale(${(1 - k * 0.06).toFixed(4)})`;
      if (title) title.style.transform = `translate3d(0, ${(k * -40).toFixed(1)}px, 0)`;
      if (title) title.style.opacity = String(1 - k * 0.6);
    }
  };
  addEventListener("scroll", () => { if (!queued) (queued = true), requestAnimationFrame(draw); }, { passive: true });
  addEventListener("resize", draw);
  draw();
}
