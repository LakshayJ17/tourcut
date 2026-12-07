import { columns, lines, table, ranks, esc, fmtDate } from "/js/charts.js";
// User dashboard: the signed-in person's own numbers only (server: /api/me/analytics).
const $ = (s) => document.querySelector(s);
const fmtInt = (n) => Math.round(n).toLocaleString();
const fmtDur = (s) => ((s = Math.round(s)), `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.round(b / 1e3)} KB`);
const css = (name) => getComputedStyle($(".dash")).getPropertyValue(name).trim();

let days = 30;
let data = null;

// ---------- header ----------
fetch("/api/auth/me")
  .then((r) => (r.ok ? r.json() : Promise.reject()))
  .then(({ user }) => {
    $("#who").textContent = user.email;
    $("#admin-link").hidden = user.role !== "admin";
  })
  .catch(() => (location.href = "/login?next=/dashboard"));
$("#logout").addEventListener("click", async () => {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.href = "/";
});

// ---------- range ----------
document.querySelectorAll(".range button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll(".range button").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
    days = Number(b.dataset.days);
    load();
  }),
);

async function load() {
  const r = await fetch(`/api/me/analytics?days=${days}`);
  if (r.status === 401) return (location.href = "/login?next=/dashboard");
  data = await r.json();
  const any = data.totals.videos > 0;
  $("#empty").hidden = any;
  $("#content").hidden = !any;
  if (any) render();
}

// ---------- render ----------
function delta(cur, prev, unit = "") {
  const span = `previous ${days} days`;
  if (!cur && !prev) return "None in this or the previous period";
  if (!prev) return `<b>New</b> vs the ${span}`;
  const diff = cur - prev;
  if (Math.abs(diff) < 1e-9) return `Same as the ${span}`;
  const pct = Math.round((Math.abs(diff) / prev) * 100);
  return `<b>${diff > 0 ? "▲ Up" : "▼ Down"} ${pct}%</b> vs the ${span}${unit}`;
}

function render() {
  const { totals: T, period: P, daily } = data;
  $("#k-videos").textContent = fmtInt(P.videos);
  $("#d-videos").innerHTML = delta(P.videos, P.prevVideos);
  $("#k-minutes").textContent = P.minutes >= 10 ? fmtInt(P.minutes) : P.minutes.toFixed(1);
  $("#d-minutes").innerHTML = delta(P.minutes, P.prevMinutes);
  $("#k-plays").textContent = fmtInt(P.plays);
  $("#d-plays").innerHTML = delta(P.plays, P.prevPlays);
  $("#k-downloads").textContent = fmtInt(P.downloads);
  $("#d-downloads").innerHTML = delta(P.downloads, P.prevDownloads);

  $("#videos-sum").textContent = `${P.videos} in the last ${days} days`;
  drawCharts();
  $("#table-videos").innerHTML = table([...daily].reverse(), [{ key: "date", label: "Day", fmt: (d) => fmtDate(d, { weekday: "short", month: "short", day: "numeric" }) }, { key: "videos", label: "Videos" }]);
  $("#table-views").innerHTML = table([...daily].reverse(), [{ key: "date", label: "Day", fmt: (d) => fmtDate(d, { weekday: "short", month: "short", day: "numeric" }) }, { key: "plays", label: "Plays" }, { key: "downloads", label: "Downloads" }]);

  $("#top").innerHTML =
    `<thead><tr><th>Video</th><th>Made</th><th>Length</th><th>Format</th><th>Plays</th><th>Downloads</th></tr></thead><tbody>` +
    data.top
      .map(
        (v) => `<tr>
          <td><div class="vid"><img src="${esc(v.thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'"><div><a href="/app/v/${encodeURIComponent(v.id)}">${esc(v.title)}</a><small>${esc(v.url)}</small></div></div></td>
          <td>${fmtDate(v.createdAt.slice(0, 10))}</td><td>${fmtDur(v.duration)}</td><td>${esc(v.format)}</td><td>${fmtInt(v.plays)}</td><td>${fmtInt(v.downloads)}</td>
        </tr>`,
      )
      .join("") +
    `</tbody>`;

  const FORMAT_NAME = { "16:9": "Widescreen 16:9", "9:16": "Vertical 9:16", "1:1": "Square 1:1" };
  $("#formats").innerHTML = ranks(data.formats.map((f) => ({ ...f, key: FORMAT_NAME[f.key] || f.key })), T.videos);
  const group = (title, items) => `<div class="style-group"><h3>${title}</h3>${items.length ? `<p>${items.map((i) => `${esc(i.key)} <span class="muted">(${i.count})</span>`).join(", ")}</p>` : `<p class="muted">Nothing yet</p>`}</div>`;
  $("#style").innerHTML = group("Voices", data.voices) + group("Music", data.music) + group("Tone", data.tones);

  const U = data.usage;
  $("#facts").innerHTML = [
    ["Videos made", fmtInt(T.videos)],
    ["Minutes of video", T.minutes.toFixed(1)],
    ["Finished successfully", T.successRate == null ? "–" : `${Math.round(T.successRate * 100)}%`],
    ["Average time to make", T.avgMakeSeconds == null ? "Not measured yet" : fmtDur(T.avgMakeSeconds)],
    ["Space used", U.storage?.limit ? `${fmtBytes(U.storage.used)} of ${fmtBytes(U.storage.limit)}` : fmtBytes(T.storageBytes)],
    ["Today", U.dailyLimit ? `${U.today} of ${U.dailyLimit} videos` : `${U.today} videos`],
  ]
    .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
    .join("") + (U.storage?.limit ? `<div class="meter" role="meter" aria-label="Storage used" aria-valuenow="${U.storage.used}" aria-valuemin="0" aria-valuemax="${U.storage.limit}" title="Storage used"><i style="width:${Math.min(100, (U.storage.used / U.storage.limit) * 100)}%"></i></div>` : "") + (U.dailyLimit ? `<div class="meter" role="meter" aria-label="Daily limit used" aria-valuenow="${U.today}" aria-valuemin="0" aria-valuemax="${U.dailyLimit}"><i style="width:${Math.min(100, (U.today / U.dailyLimit) * 100)}%"></i></div>` : "");
}

function drawCharts() {
  if (!data) return;
  columns($("#chart-videos"), data.daily, "videos", "Videos made per day");
  lines($("#chart-views"), data.daily, [{ key: "plays", label: "Plays", color: css("--series-1") }, { key: "downloads", label: "Downloads", color: css("--series-2") }], `No plays or downloads in the last ${days} days`);
}
let rt;
addEventListener("resize", () => {
  clearTimeout(rt);
  rt = setTimeout(drawCharts, 120);
});

load();
