import { lines, table, esc, fmtDate, showTip } from "/js/charts.js";
// User dashboard: the signed-in person's own numbers only (server: /api/me/analytics).
// Views come from share links and embeds (the owner's own plays never count); the
// share page reports how far each viewer got, which drives "watched" and "to the end".
const $ = (s) => document.querySelector(s);
const fmtInt = (n) => Math.round(n).toLocaleString();
const fmtPct = (r) => (r == null ? "–" : `${Math.round(r * 100)}%`);
const fmtDur = (s) => ((s = Math.round(s)), `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);
const css = (name) => getComputedStyle($(".dash")).getPropertyValue(name).trim();
const hideTip = () => ($("#tip").hidden = true);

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

document.querySelectorAll(".range button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll(".range button").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
    days = Number(b.dataset.days);
    load();
  }),
);

let toastT;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("on");
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove("on"), 2200);
}

async function load() {
  const r = await fetch(`/api/me/analytics?days=${days}`);
  if (r.status === 401) return (location.href = "/login?next=/dashboard");
  if (!r.ok) return toast("Couldn't load your numbers. Try again in a moment.");
  data = await r.json();
  const any = data.totals.videos > 0;
  $("#empty").hidden = any;
  $("#content").hidden = !any;
  if (!any) return;
  renderUsage();
  renderKpis();
  renderViews();
  renderReach();
  renderVideos();
  renderSources();
  renderStorage();
}

// ---------- limits ----------
function meter(label, value, used, limit) {
  const p = limit ? Math.min(1, used / limit) : 0;
  const level = p >= 0.9 ? " is-full" : p >= 0.7 ? " is-high" : "";
  return `<div class="use__row"><span class="use__label">${label}</span><span class="use__val">${value}</span></div>
    ${limit ? `<div class="use__bar${level}" role="meter" aria-label="${label}" aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${used}"><i style="width:${(p * 100).toFixed(1)}%"></i></div>` : ""}`;
}
function renderUsage() {
  const u = data.usage;
  $("#use-today").innerHTML = meter("Videos made today", u.dailyLimit ? `${u.today} of ${u.dailyLimit}` : `${u.today}`, u.today, u.dailyLimit);
  const s = u.storage;
  $("#use-storage").innerHTML = meter("Storage", s.limit ? `${fmtBytes(s.used)} of ${fmtBytes(s.limit)}` : fmtBytes(s.used), s.used, s.limit);
}

// ---------- headline numbers ----------
// The change against the previous period of the same length.
function delta(now, prev, kind) {
  if (now == null) return "";
  const title = `vs the ${days} days before`;
  if (kind === "pts") {
    if (prev == null) return "";
    const d = Math.round((now - prev) * 100);
    return `<span class="chip ${d > 0 ? "up" : d < 0 ? "down" : ""}" title="${title}">${d > 0 ? "+" : ""}${d} pts</span>`;
  }
  if (!prev) return now ? `<span class="chip up" title="${title}">New</span>` : "";
  const d = Math.round(((now - prev) / prev) * 100);
  return `<span class="chip ${d > 0 ? "up" : d < 0 ? "down" : ""}" title="${title}">${d > 0 ? "+" : ""}${d}%</span>`;
}
function spark(values, color) {
  const W = 120, H = 32, max = Math.max(1, ...values), n = values.length;
  if (n < 2) return "";
  const pts = values.map((v, i) => `${((i / (n - 1)) * W).toFixed(1)},${(H - 2 - (v / max) * (H - 4)).toFixed(1)}`);
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="M0,${H} L${pts.join(" L")} L${W},${H} Z" fill="${color}" opacity=".12"/><polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}
function kpi(el, label, value, chip, extra, help) {
  $(el).innerHTML = `<p class="kpi-label">${label}${help ? `<span class="q" tabindex="0" title="${esc(help)}" aria-label="${esc(help)}">?</span>` : ""}</p>
    <div class="kpi-row"><p class="kpi-value">${value}</p>${chip}</div>${extra}`;
}
function rateBar(r) {
  if (r == null) return `<p class="kpi-foot">Shows once someone watches a shared video</p>`;
  return `<div class="kpi-meter" aria-hidden="true"><i style="width:${(r * 100).toFixed(1)}%"></i></div>`;
}
function renderKpis() {
  const p = data.period;
  kpi("#k-views", "Views", fmtInt(p.views), delta(p.views, p.prevViews), spark(data.daily.map((d) => d.views), css("--series-1")));
  kpi("#k-watched", "Average watched", fmtPct(p.watched), delta(p.watched, p.prevWatched, "pts"), rateBar(p.watched), "How much of the video a viewer sees, on average.");
  kpi("#k-finished", "Watched to the end", fmtPct(p.finishRate), delta(p.finishRate, p.prevFinishRate, "pts"), rateBar(p.finishRate), "The share of viewers who reached the last seconds.");
  kpi("#k-downloads", "Downloads", fmtInt(p.downloads), delta(p.downloads, p.prevDownloads), spark(data.daily.map((d) => d.downloads), css("--series-2")));
}

// ---------- views over time ----------
function renderViews() {
  const series = [
    { key: "views", label: "Views", color: css("--series-1") },
    { key: "downloads", label: "Downloads", color: css("--series-2") },
  ];
  const none = data.daily.every((d) => !d.views && !d.downloads);
  lines($("#chart-views"), data.daily, series, "No views or downloads in this period");
  const hint = $("#views-hint");
  hint.hidden = !none || data.totals.shared > 0;
  hint.textContent = "Views come from share links. Turn one on in Your videos below, then post it.";
  $("#table-views").innerHTML = table([...data.daily].reverse(), [
    { key: "date", label: "Day", fmt: (d) => fmtDate(d, { weekday: "short", month: "short", day: "numeric" }) },
    { key: "views", label: "Views" },
    { key: "downloads", label: "Downloads" },
  ]);
}

// ---------- how far people watch ----------
const STEPS = ["Started", "A quarter in", "Halfway", "Three quarters in", "To the end"];
function renderReach() {
  const { starts, steps } = data.reach;
  const rows = [starts, ...steps].map((n, i) => ({ label: STEPS[i], n, p: starts ? Math.min(1, n / starts) : 0 }));
  const box = $("#reach");
  box.innerHTML =
    `<ol class="reach${starts ? "" : " is-empty"}">${rows
      .map((r, i) => `<li data-i="${i}"><span class="reach__label">${r.label}</span><span class="reach__track"><span class="reach__fill" style="width:${(r.p * 100).toFixed(1)}%"></span></span><span class="reach__n">${starts ? fmtPct(r.p) : "–"}</span></li>`)
      .join("")}</ol>` + (starts ? "" : `<p class="hint">Once someone watches a shared video, you'll see where they stop.</p>`);
  $("#reach-sum").textContent = starts ? `${fmtInt(starts)} ${starts === 1 ? "view" : "views"}` : "";
  box.querySelectorAll(".reach li").forEach((li) => {
    const r = rows[li.dataset.i];
    li.addEventListener("mousemove", (e) => starts && showTip(`<b>${r.label}</b><br>${fmtInt(r.n)} of ${fmtInt(starts)} ${starts === 1 ? "viewer" : "viewers"}`, e.clientX, e.clientY));
    li.addEventListener("mouseleave", hideTip);
  });
}

// ---------- your videos ----------
const shareUrl = (token) => `${location.origin}/v/${token}`;
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Link copied");
  } catch {
    prompt("Copy this link", text);
  }
}
async function setShare(v, on) {
  const r = await fetch(`/api/jobs/${encodeURIComponent(v.id)}/share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }) });
  if (!r.ok) return toast((await r.json().catch(() => ({}))).error || "Couldn't change the link. Try again."), false;
  const { share } = await r.json();
  v.share = share?.token || null;
  data.totals.shared += on ? 1 : -1;
  if (!on) toast("Link is off. The old link no longer works.");
  return true;
}
function shareCell(v) {
  return `<div class="share" data-id="${esc(v.id)}">
    <button type="button" class="switch" role="switch" aria-checked="${!!v.share}" aria-label="Share link for ${esc(v.title)}"><i></i></button>
    <span class="share__label" aria-hidden="true">Share link</span>
    <button type="button" class="btn ghost sm share__copy" ${v.share ? "" : "hidden"}>Copy link</button>
  </div>`;
}
function bindShare(root, after) {
  root.querySelectorAll(".share").forEach((box) => {
    const v = data.videos.find((x) => x.id === box.dataset.id);
    const sw = box.querySelector(".switch"), cp = box.querySelector(".share__copy");
    box.addEventListener("click", (e) => e.stopPropagation());
    box.addEventListener("keydown", (e) => e.stopPropagation());
    sw.addEventListener("click", async () => {
      const on = sw.getAttribute("aria-checked") !== "true";
      sw.disabled = true;
      const ok = await setShare(v, on);
      sw.disabled = false;
      if (!ok) return;
      sw.setAttribute("aria-checked", String(on));
      cp.hidden = !on;
      if (on) copy(shareUrl(v.share));
      after?.();
    });
    cp.addEventListener("click", () => v.share && copy(shareUrl(v.share)));
  });
}
function renderVideos() {
  const t = $("#vids");
  t.innerHTML = `<thead><tr><th scope="col">Video</th><th scope="col">Views</th><th scope="col">Watched</th><th scope="col">To the end</th><th scope="col">Downloads</th><th scope="col" class="c-share">Share link</th></tr></thead>
  <tbody>${data.videos
    .map(
      (v) => `<tr tabindex="0" data-id="${esc(v.id)}" aria-label="${esc(v.title)}: open details">
      <td><div class="vid"><img src="${esc(v.thumb)}" alt="" loading="lazy" width="80" height="45"><div><b>${esc(v.title)}</b><small>${fmtDur(v.duration)} · ${esc(v.format)} · ${fmtDate(String(v.createdAt || "").slice(0, 10) || new Date().toISOString().slice(0, 10))}</small></div></div></td>
      <td data-k="Views">${fmtInt(v.views)}</td>
      <td data-k="Watched">${fmtPct(v.watched)}</td>
      <td data-k="To the end">${v.views ? fmtPct(v.finished / v.views) : "–"}</td>
      <td data-k="Downloads">${fmtInt(v.downloads)}</td>
      <td class="c-share">${shareCell(v)}</td></tr>`,
    )
    .join("")}</tbody>`;
  t.querySelectorAll("tbody tr").forEach((tr) => {
    const open = () => openDrawer(tr.dataset.id);
    tr.addEventListener("click", open);
    tr.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && e.target === tr && (e.preventDefault(), open()));
  });
  bindShare(t, () => renderViews());
}

// ---------- detail drawer ----------
const drawer = $("#drawer");
$("#dr-close").addEventListener("click", () => drawer.close());
drawer.addEventListener("click", (e) => e.target === drawer && drawer.close());
drawer.addEventListener("close", () => {
  drawer.querySelector("video")?.pause();
  hideTip();
  if (drawer.dataset.ret) document.querySelector(`#vids tr[data-id="${CSS.escape(drawer.dataset.ret)}"]`)?.focus();
});
const shareNote = (v) => (v.share ? `<span class="dr-url">${esc(shareUrl(v.share))}</span>` : "Off. Only you can watch this video.");
function openDrawer(id) {
  const v = data.videos.find((x) => x.id === id);
  if (!v) return;
  drawer.dataset.ret = id;
  $("#dr-title").textContent = v.title;
  let host = v.url;
  try { host = new URL(v.url).host.replace(/^www\./, ""); } catch {}
  const made = String(v.createdAt || "").slice(0, 10);
  const facts = [
    made && ["Made", fmtDate(made, { month: "long", day: "numeric", year: "numeric" })],
    ["Length", fmtDur(v.duration)],
    ["Shape", v.format],
    v.voice && ["Voice", v.voice],
    v.music && ["Music", v.music],
    ["File size", fmtBytes(v.bytes)],
    ["Views, all time", fmtInt(v.allViews)],
  ].filter(Boolean);
  $("#dr-body").innerHTML = `
    <video class="vd__video ${v.format === "9:16" ? "is-tall" : v.format === "1:1" ? "is-square" : ""}" src="${esc(v.src)}" poster="${esc(v.thumb)}" controls playsinline preload="none"></video>
    <p class="vd__from">Made from <a href="${esc(v.url)}" target="_blank" rel="noopener nofollow">${esc(host)}</a></p>
    <div class="vd__stats">
      <div><b>${fmtInt(v.views)}</b><span>Views</span></div>
      <div><b>${fmtPct(v.watched)}</b><span>Average watched</span></div>
      <div><b>${v.views ? fmtPct(v.finished / v.views) : "–"}</b><span>To the end</span></div>
      <div><b>${fmtInt(v.downloads)}</b><span>Downloads</span></div>
    </div>
    <section class="vd__sec"><h3>Views, last ${days} days</h3><div class="chart chart--sm" id="dr-chart"></div></section>
    <section class="vd__sec"><h3>Share link</h3>${shareCell(v)}<p class="small muted dr-share-note">${shareNote(v)}</p></section>
    <section class="vd__sec"><h3>Details</h3><dl class="facts">${facts.map(([k, val]) => `<div><dt>${k}</dt><dd>${esc(val)}</dd></div>`).join("")}</dl></section>
    <div class="vd__actions">
      <a class="btn ink" href="/app/v/${encodeURIComponent(v.id)}">Open in studio</a>
      <a class="btn" href="${esc(v.src)}" download>Download</a>
    </div>`;
  drawer.showModal();
  const dl = data.daily.map((d, i) => ({ date: d.date, views: v.daily[i] || 0 }));
  lines($("#dr-chart"), dl, [{ key: "views", label: "Views", color: css("--series-1") }], "No views in this period");
  bindShare($("#dr-body"), () => {
    $(".dr-share-note").innerHTML = shareNote(v);
    const row = document.querySelector(`#vids tr[data-id="${CSS.escape(v.id)}"] .share`);
    if (row) {
      row.querySelector(".switch").setAttribute("aria-checked", String(!!v.share));
      row.querySelector(".share__copy").hidden = !v.share;
    }
    renderViews();
  });
}

// ---------- sources ----------
const SOURCE_NAMES = [
  [/^(t\.co|x\.com|twitter\.com)$/, "X"],
  [/^(linkedin\.com|lnkd\.in)$/, "LinkedIn"],
  [/(^|\.)facebook\.com$|^fb\.me$/, "Facebook"],
  [/(^|\.)google\.[a-z.]+$/, "Google"],
  [/(^|\.)youtube\.com$|^youtu\.be$/, "YouTube"],
  [/(^|\.)reddit\.com$/, "Reddit"],
  [/^news\.ycombinator\.com$/, "Hacker News"],
  [/(^|\.)producthunt\.com$/, "Product Hunt"],
  [/(^|\.)instagram\.com$/, "Instagram"],
  [/(^|\.)slack\.com$/, "Slack"],
];
const sourceName = (k) => (k === "direct" ? "Direct or an app" : k === "embed" ? "Your embedded player" : SOURCE_NAMES.find(([re]) => re.test(k))?.[1] || k);
function renderSources() {
  const box = $("#sources");
  const items = [];
  for (const s of data.sources) {
    const name = sourceName(s.key);
    const have = items.find((i) => i.name === name);
    have ? (have.count += s.count) : items.push({ name, count: s.count });
  }
  items.sort((a, b) => b.count - a.count);
  if (!items.length) return (box.innerHTML = `<p class="hint">When people open your share links, you'll see which sites sent them.</p>`);
  const total = items.reduce((a, i) => a + i.count, 0), max = items[0].count;
  box.innerHTML = `<ul class="ranks">${items
    .map((i) => `<li><span>${esc(i.name)}</span><span class="track"><span class="fill" style="width:${(i.count / max) * 100}%"></span></span><span class="n">${fmtInt(i.count)} <small>${Math.round((i.count / total) * 100)}%</small></span></li>`)
    .join("")}</ul>`;
}

// ---------- storage ----------
function renderStorage() {
  const s = data.usage.storage;
  $("#storage-sum").textContent = s.limit ? `${fmtBytes(s.used)} of ${fmtBytes(s.limit)} used` : `${fmtBytes(s.used)} used`;
  const big = [...data.videos].sort((a, b) => b.bytes - a.bytes).slice(0, 5);
  const max = Math.max(1, ...big.map((v) => v.bytes));
  $("#storage").innerHTML = `<p class="small muted st-lead">Your largest videos. Delete old ones in the studio to free space.</p><ul class="ranks ranks--ink">${big
    .map((v) => `<li><span title="${esc(v.title)}">${esc(v.title)}</span><span class="track"><span class="fill" style="width:${(v.bytes / max) * 100}%"></span></span><span class="n">${fmtBytes(v.bytes)}</span></li>`)
    .join("")}</ul>`;
}

let rz;
addEventListener("resize", () => {
  clearTimeout(rz);
  rz = setTimeout(() => data && data.totals.videos && renderViews(), 150);
});
load();
