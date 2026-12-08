// Landing page: signed-in visitors don't need the "Log in" link.
fetch("/api/auth/state")
  .then((r) => r.json())
  .then((s) => document.querySelectorAll("[data-auth]").forEach((el) => (el.hidden = el.dataset.auth !== (s.loggedIn ? "in" : "out"))))
  .catch(() => {});
// The demo reel plays muted in the hero, with pause and sound buttons in its corner.
const reel = document.getElementById("demo-video");
if (reel) {
  const pause = document.getElementById("demo-pause");
  const len = document.querySelector("[data-demo-len]");
  const showLen = () => {
    const d = Math.round(reel.duration);
    if (len && d > 0) len.textContent = `${Math.floor(d / 60)}:${String(d % 60).padStart(2, "0")}`;
  };
  reel.addEventListener("loadedmetadata", showLen);
  if (reel.readyState >= 1) showLen();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) reel.removeAttribute("autoplay"), reel.pause();
  const ICON_PAUSE = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5 3h2v10H5zM9 3h2v10H9z" fill="currentColor"/></svg>';
  const ICON_PLAY = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5 3.2v9.6c0 .6.7 1 1.2.7l7.3-4.8c.5-.3.5-1 0-1.4L6.2 2.5C5.7 2.2 5 2.6 5 3.2Z" fill="currentColor"/></svg>';
  const toggle = () => (reel.paused ? reel.play().catch(() => {}) : reel.pause());
  const show = () => {
    pause.innerHTML = reel.paused ? ICON_PLAY : ICON_PAUSE;
    pause.setAttribute("aria-label", reel.paused ? "Play the video" : "Pause the video");
  };
  pause.addEventListener("click", toggle);
  reel.addEventListener("click", toggle);
  reel.addEventListener("play", show);
  reel.addEventListener("pause", show);
  show();
  // Sound on and off, from the player's corner.
  const mute = document.getElementById("demo-mute");
  mute.addEventListener("click", () => {
    reel.muted = !reel.muted;
    if (!reel.muted && reel.paused) reel.play().catch(() => {});
    mute.setAttribute("aria-pressed", String(!reel.muted));
    mute.setAttribute("aria-label", reel.muted ? "Turn sound on" : "Turn sound off");
  });
}

// The demo's own scenes (a JSON <script id="demo-scenes-data"> from the timeline Tourcut made it with): the one playing is lit and fills
// as it plays; a click jumps to it. No list, no strip.
const strip = document.getElementById("demo-scenes");
if (reel && strip) {
  const data = document.getElementById("demo-scenes-data");
  Promise.resolve(data ? JSON.parse(data.textContent) : [])
    .then((scenes) => {
      if (!Array.isArray(scenes) || !scenes.length) return;
      const items = scenes.map((sc) => {
        const li = document.createElement("li");
        li.style.setProperty("--d", sc.d);
        const b = document.createElement("button");
        b.type = "button";
        const label = document.createElement("span");
        label.textContent = sc.label;
        b.append(label);
        b.setAttribute("aria-label", `Play from: ${sc.label}`);
        b.addEventListener("click", () => {
          reel.currentTime = sc.t + 0.05;
          reel.play().catch(() => {});
        });
        li.append(b);
        strip.append(li);
        return { li, b, sc };
      });
      strip.hidden = false;
      const tick = () => {
        const t = reel.currentTime;
        for (const { li, b, sc } of items) {
          const p = Math.min(1, Math.max(0, (t - sc.t) / sc.d));
          b.style.setProperty("--p", `${(p * 100).toFixed(1)}%`);
          li.classList.toggle("is-on", t >= sc.t && t < sc.t + sc.d);
        }
      };
      reel.addEventListener("timeupdate", tick);
      reel.addEventListener("seeked", tick);
      tick();
    })
    .catch(() => {});
}

// One primary button on screen at a time: while the hero's "Make your video" is visible, the
// navbar's is hidden (its space kept, so nothing moves); it fades in once the hero's scrolls away.
const heroCta = document.querySelector(".reel__cta");
if (heroCta && "IntersectionObserver" in window) {
  const navCta = document.querySelector(".nav__cta");
  // its real width, so the space opens at an even pace instead of racing to a guessed one
  const measure = () => {
    if (!navCta) return;
    const was = document.documentElement.classList.contains("hero-cta-on");
    navCta.style.transition = "none";
    document.documentElement.classList.remove("hero-cta-on");
    navCta.style.maxWidth = "none";
    navCta.style.setProperty("--cta-w", `${Math.ceil(navCta.scrollWidth) + 2}px`);
    navCta.style.maxWidth = "";
    document.documentElement.classList.toggle("hero-cta-on", was);
    void navCta.offsetWidth;
    navCta.style.transition = "";
  };
  measure();
  document.fonts?.ready.then(measure);
  addEventListener("resize", measure);
  new IntersectionObserver(([e]) => {
    document.documentElement.classList.toggle("hero-cta-on", e.isIntersecting);
    if (navCta) navCta.toggleAttribute("inert", e.isIntersecting);
  }, { rootMargin: "-72px 0px 0px 0px" }).observe(heroCta);
}
