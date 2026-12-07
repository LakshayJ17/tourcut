// Landing page: swap CTAs for signed-in visitors, the demo player, and the link box.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

fetch("/api/auth/state")
  .then((r) => r.json())
  .then((s) => $$("[data-auth]").forEach((el) => (el.hidden = el.dataset.auth !== (s.loggedIn ? "in" : "out"))))
  .catch(() => {});

// Demo reel: a big play button first, the browser's own controls once it plays.
const video = $("#demo-video");
const play = $("#demo-play");
const tc = $("#tc");
const missing = () => {
  video.hidden = true;
  play.hidden = true;
  $("#demo-empty").hidden = false;
};
// Only give up when the last source has failed too.
[...video.querySelectorAll("source")].at(-1).addEventListener("error", missing);
video.addEventListener("error", missing);
if (video.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) missing();
play.addEventListener("click", () => {
  video.controls = true;
  video.play();
});
video.addEventListener("play", () => (play.hidden = true));
const pad = (n) => String(Math.floor(n)).padStart(2, "0");
video.addEventListener("timeupdate", () => {
  const t = video.currentTime;
  tc.textContent = `${pad(t / 60)}:${pad(t % 60)}:${pad((t % 1) * 30)}`;
});

// Only one video plays with sound at a time.
const allVideos = () => $$("video");
const soloSound = (v) => allVideos().forEach((o) => o !== v && !o.paused && o.pause());
video.addEventListener("play", () => soloSound(video));

// Examples: muted preview on hover (not for reduced motion or touch), sound and controls on click.
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const canHover = matchMedia("(hover: hover) and (pointer: fine)");
$$(".ex-after").forEach((fig) => {
  const screen = fig.querySelector(".ex-screen");
  const v = screen.querySelector("video");
  const btn = screen.querySelector(".ex-play");
  const t = fig.querySelector(".ex-bar .t");
  let full = false;
  const show = (n) => `${pad(n / 60)}:${pad(n % 60)}`;
  v.addEventListener("timeupdate", () => (t.textContent = show(v.currentTime)));
  screen.addEventListener("mouseenter", () => {
    if (full || calm.matches || !canHover.matches) return;
    screen.classList.add("previewing");
    v.muted = true;
    v.play().catch(() => {});
  });
  screen.addEventListener("mouseleave", () => {
    if (full) return;
    screen.classList.remove("previewing");
    v.pause();
  });
  btn.addEventListener("click", () => {
    full = true;
    screen.classList.remove("previewing");
    btn.hidden = true;
    v.currentTime = 0;
    v.muted = false;
    v.controls = true;
    soloSound(v);
    v.play().catch(() => {});
    v.focus();
  });
  v.addEventListener("play", () => full && soloSound(v));
});

// Link box: tidy the address, then go to the studio (login happens on the way if needed).
$$("form.go").forEach((f) =>
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = f.querySelector("input").value.trim();
    const url = raw.replace(/^https?:\/\//i, "");
    location.href = url ? `/app?url=${encodeURIComponent("https://" + url)}` : "/app";
  }),
);
