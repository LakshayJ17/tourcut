import { columns, lines, table, ranks, fmtDate } from "/js/charts.js";
// Admin dashboard: overview, users, local AI, system.
// Privacy: admins see counts only, never other people's videos or AI keys.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const SECTIONS = ["overview", "analytics", "users", "feedback", "writers", "system"];

async function api(url, opts = {}) {
  const o = { ...opts, headers: { ...(opts.headers || {}) } };
  if (o.method && o.method !== "GET") o.headers["content-type"] = "application/json";
  const r = await fetch(url, o);
  if (r.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.hash)}`;
    throw new Error("Please log in again.");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

let me = null;
let users = [];

// ---------- helpers ----------
const day = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "never");
const ago = (iso) => {
  if (!iso) return "never";
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return day(iso);
};
const bytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${Math.round(n / 1e6)} MB` : n > 0 ? "<1 MB" : "0 MB");
const uptime = (s) => (s > 86400 ? `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h` : s > 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : `${Math.floor(s / 60)} min`);

let toastTimer = null;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast ${bad ? "bad" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

// ---------- navigation ----------
function show() {
  const sec = SECTIONS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "overview";
  SECTIONS.forEach((s) => ($(`#sec-${s}`).hidden = s !== sec));
  $$(".side a").forEach((a) => a.classList.toggle("on", a.dataset.sec === sec));
  if (sec === "writers") refreshOllama();
  if (sec === "analytics") loadAnalytics();
  if (sec === "feedback") loadFeedback();
}
window.addEventListener("hashchange", show);

// ---------- overview + system ----------
async function loadOverview() {
  const o = await api("/api/admin/overview");
  const stat = (n, l, sub = "") => `<div class="stat"><b>${esc(n)}</b><span>${esc(l)}</span>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
  $("#stats").innerHTML = [
    stat(o.users, o.users === 1 ? "account" : "accounts", `${o.admins} admin${o.admins === 1 ? "" : "s"}`),
    stat(o.videos, "videos", `${o.videosToday} today`),
    stat(o.running + o.queued, "in progress", `${o.running} rendering, ${o.queued} queued`),
    stat(o.failed, "failed"),
    stat(bytes(o.diskBytes), "on disk", "output folder"),
    stat(o.sessions, "active sessions"),
    stat(o.feedbackNew, "new feedback", o.feedbackNew ? "see Feedback" : "all read"),
  ].join("");
  const w = o.writers;
  const ks = o.keyStats;
  const row = (name, ok, note) => `<li class="${ok ? "ok" : ""}"><i></i><b>${esc(name)}</b><span>${esc(note)}</span></li>`;
  $("#writers-mini").innerHTML = [
    row("Personal Gemini keys", ks.gemini > 0, `${ks.gemini} ${ks.gemini === 1 ? "person" : "people"}`),
    row("Personal Groq keys", ks.groq > 0, `${ks.groq} ${ks.groq === 1 ? "person" : "people"}`),
    row("Local AI (Ollama)", w.ollama.available, w.ollama.available ? w.ollama.best : w.ollama.installed ? "No model yet" : "Not installed"),
    row("Claude", w.claude.available, w.claude.available ? "API key in environment" : "Not set"),
    row("Built-in", true, "Always available"),
  ].join("");
  $("#key-stats").textContent = "Each person adds their own Gemini or Groq key in the studio. Admins can't see them.";
  $("#default-limit").textContent = o.defaultDailyLimit;
  $("#default-storage").textContent = o.defaultStorageGB;
  $("#n-feedback").textContent = o.feedbackNew || "";
  renderMachineWriters(w);
  const s = o.system;
  const kv = [
    ["Server", `http://localhost:${s.port}`],
    ["Uptime", uptime(s.uptime)],
    ["Node", s.node],
    ["Platform", s.platform],
    ["Memory", bytes(s.rss)],
    ["Output folder", s.outputDir],
    ["Disk used by videos", bytes(o.diskBytes)],
    ["Accounts", `${o.users} (${o.admins} admin)`],
    ["Active sessions", o.sessions],
    ["Render queue", `${o.running} rendering, ${o.queued} waiting`],
    ["Accounts file", "data/users.json (readable by you only)"],
    ["AI keys", "data/keys/, encrypted with data/secret.key"],
    ["Video storage", `output/users/<person>/ on this machine${o.cloudStorage ? ", with a copy in cloud storage" : " (cloud copy off: set STORAGE_* in .env)"}`],
  ];
  $("#system-kv").innerHTML = kv.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("");
}


// ---------- analytics (platform totals; never anyone's videos) ----------
let aDays = 30;
let aData = null;
const seriesColor = (n) => getComputedStyle($(".admin-shell")).getPropertyValue(`--series-${n}`).trim();
$$("#sec-analytics .range button").forEach((b) =>
  b.addEventListener("click", () => {
    $$("#sec-analytics .range button").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
    aDays = Number(b.dataset.days);
    loadAnalytics();
  }),
);
function aDelta(cur, prev, pct = false) {
  const span = `previous ${aDays} days`;
  if (cur == null || prev == null) return prev == null && cur != null ? `Nothing to compare with the ${span}` : "";
  if (!cur && !prev) return `None in this or the ${span}`;
  if (pct) {
    const pts = Math.round((cur - prev) * 100);
    return pts ? `<b>${pts > 0 ? "▲ Up" : "▼ Down"} ${Math.abs(pts)} pts</b> vs the ${span}` : `Same as the ${span}`;
  }
  if (!prev) return `<b>New</b> vs the ${span}`;
  const diff = cur - prev;
  if (!diff) return `Same as the ${span}`;
  return `<b>${diff > 0 ? "▲ Up" : "▼ Down"} ${Math.round((Math.abs(diff) / prev) * 100)}%</b> vs the ${span}`;
}
async function loadAnalytics() {
  try {
    aData = await api(`/api/admin/analytics?days=${aDays}`);
  } catch (e) {
    return toast(e.message, true);
  }
  const { period: P, prev: Q, totals: T, daily } = aData;
  const n = (v) => Math.round(v).toLocaleString();
  $("#a-videos").textContent = n(P.videos);
  $("#ad-videos").innerHTML = aDelta(P.videos, Q.videos);
  $("#a-active").textContent = n(P.activeUsers);
  $("#ad-active").innerHTML = aDelta(P.activeUsers, Q.activeUsers);
  $("#a-signups").textContent = n(P.signups);
  $("#ad-signups").innerHTML = aDelta(P.signups, Q.signups);
  $("#a-success").textContent = P.successRate == null ? "–" : `${Math.round(P.successRate * 100)}%`;
  $("#ad-success").innerHTML = P.successRate == null ? "No finished videos yet" : aDelta(P.successRate, Q.successRate, true);
  $("#a-videos-sum").textContent = `${P.videos} in the last ${aDays} days${P.failed ? `, ${P.failed} failed` : ""}`;
  drawAnalytics();
  const dayCol = { key: "date", label: "Day", fmt: (d) => fmtDate(d, { weekday: "short", month: "short", day: "numeric" }) };
  const rev = [...daily].reverse();
  $("#a-table-videos").innerHTML = table(rev, [dayCol, { key: "videos", label: "Made" }, { key: "failed", label: "Failed" }]);
  $("#a-table-people").innerHTML = table(rev, [dayCol, { key: "active", label: "Active" }, { key: "signups", label: "New sign-ups" }]);
  $("#a-table-views").innerHTML = table(rev, [dayCol, { key: "plays", label: "Plays" }, { key: "downloads", label: "Downloads" }]);
  $("#a-makers-sum").textContent = `Last ${aDays} days`;
  $("#a-makers").innerHTML = aData.topMakers.length ? ranks(aData.topMakers.map((m) => ({ key: m.email, count: m.count })), Math.max(...aData.topMakers.map((m) => m.count))) : '<p class="muted small">No videos in this period.</p>';
  const FORMAT_NAME = { "16:9": "Widescreen 16:9", "9:16": "Vertical 9:16", "1:1": "Square 1:1" };
  $("#a-formats").innerHTML = aData.formats.length ? ranks(aData.formats.map((f) => ({ ...f, key: FORMAT_NAME[f.key] || f.key })), P.videos) : '<p class="muted small">No videos in this period.</p>';
  const group = (title, items) => `<div class="style-group"><h3>${title}</h3>${items.length ? `<p>${items.map((i) => `${esc(i.key)} <span class="muted">(${i.count})</span>`).join(", ")}</p>` : `<p class="muted">Nothing yet</p>`}</div>`;
  $("#a-style").innerHTML = group("Voices", aData.voices) + group("Music", aData.music) + group("Tone", aData.tones);
  const mins = (m) => (m >= 10 ? n(m) : m.toFixed(1));
  const dur = (s) => ((s = Math.round(s)), `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
  $("#a-facts").innerHTML = [
    ["Accounts", n(T.users)],
    ["Videos, all time", n(T.videos)],
    ["Minutes of video, all time", mins(T.minutes)],
    [`Minutes made, last ${aDays} days`, mins(P.minutes)],
    ["Average time to make", aData.avgMakeSeconds == null ? "Not measured yet" : dur(aData.avgMakeSeconds)],
    ["People with their own AI key", `${T.withKey} of ${T.users}`],
  ]
    .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
    .join("");
}
function drawAnalytics() {
  if (!aData || $("#sec-analytics").hidden) return;
  columns($("#a-chart-videos"), aData.daily, "videos", "Videos made per day");
  lines($("#a-chart-people"), aData.daily, [{ key: "active", label: "Active", color: seriesColor(1) }, { key: "signups", label: "New sign-ups", color: seriesColor(2) }], `No activity in the last ${aDays} days`);
  lines($("#a-chart-views"), aData.daily, [{ key: "plays", label: "Plays", color: seriesColor(1) }, { key: "downloads", label: "Downloads", color: seriesColor(2) }], `No plays or downloads in the last ${aDays} days`);
}
let aResize;
addEventListener("resize", () => {
  clearTimeout(aResize);
  aResize = setTimeout(drawAnalytics, 120);
});
addEventListener("themechange", drawAnalytics); // line colours differ between light and dark

// ---------- users ----------
const keysCell = (k) => {
  const list = [k.gemini && "Gemini", k.groq && "Groq"].filter(Boolean);
  if (!list.length) return '<span class="muted">none</span>';
  return esc(list.join(", ")) + (k.useKeys ? "" : ' <span class="muted">(off)</span>');
};
async function loadUsers() {
  users = await api("/api/admin/users");
  $("#n-users").textContent = users.length;
  $("#users-note").textContent = `${users.length} account${users.length === 1 ? "" : "s"}`;
  $("#users-table").innerHTML =
    `<thead><tr><th>Email</th><th>Role</th><th>Status</th><th class="num">Videos</th><th class="num">Today</th><th>Daily limit</th><th>Storage</th><th>AI keys</th><th>Joined</th><th>Last login</th><th></th></tr></thead><tbody>` +
    users
      .map(
        (u) => `<tr data-id="${esc(u.id)}" class="${u.disabled ? "off" : ""}">
      <td><b>${esc(u.email)}</b>${u.you ? ' <span class="muted small">(you)</span>' : ""}</td>
      <td><select class="mini" data-act="role" ${u.you ? "disabled" : ""}><option value="user" ${u.role === "user" ? "selected" : ""}>user</option><option value="admin" ${u.role === "admin" ? "selected" : ""}>admin</option></select></td>
      <td>${u.disabled ? '<span class="st st-failed">disabled</span>' : '<span class="st st-done">active</span>'}</td>
      <td class="num">${u.videos}</td>
      <td class="num">${u.videosToday}</td>
      <td>${u.role === "admin" ? '<span class="muted small">no limit</span>' : `<input type="number" class="mini" min="0" max="1000" data-act="limit" value="${u.dailyLimit ?? ""}" placeholder="${u.effectiveLimit} (default)">`}</td>
      <td class="storage-cell"><span class="small mono">${bytes(u.storageUsed || 0)}</span>${u.role === "admin" ? ' <span class="muted small">no limit</span>' : ` <span class="muted small">of</span> <input type="number" class="mini gb" min="0.1" max="10000" step="0.5" data-act="storage" value="${u.storageGB ?? ""}" placeholder="${u.storageLimit ? u.storageLimit / 1e9 : ""}" title="Storage limit in GB (empty = default)"> <span class="muted small">GB</span>`}</td>
      <td class="small mono">${keysCell(u.aiKeys || {})}</td>
      <td class="small">${day(u.createdAt)}</td>
      <td class="small">${ago(u.lastLoginAt)}</td>
      <td class="actions">${u.you ? "" : `<button class="btn sm" data-act="toggle">${u.disabled ? "Enable" : "Disable"}</button><button class="btn sm danger" data-act="delete">Delete</button>`}</td>
    </tr>`,
      )
      .join("") +
    "</tbody>";
  $("#per-user").innerHTML =
    `<thead><tr><th>Person</th><th class="num">Videos</th><th class="num">Today</th><th>Last login</th></tr></thead><tbody>` +
    [...users]
      .sort((a, b) => b.videos - a.videos)
      .slice(0, 8)
      .map((u) => `<tr><td>${esc(u.email)}${u.you ? ' <span class="muted small">(you)</span>' : ""}</td><td class="num">${u.videos}</td><td class="num">${u.videosToday}</td><td class="small">${ago(u.lastLoginAt)}</td></tr>`)
      .join("") +
    "</tbody>";
}
async function patchUser(id, body, okMsg) {
  try {
    await api(`/api/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(body) });
    toast(okMsg);
  } catch (e) {
    toast(e.message, true);
  }
  await Promise.all([loadUsers(), loadOverview()]);
}
$("#users-table").addEventListener("change", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (!tr) return;
  const u = users.find((x) => x.id === tr.dataset.id);
  if (e.target.dataset.act === "role") {
    const role = e.target.value;
    if (!confirm(role === "admin" ? `Make ${u.email} an admin? They'll be able to manage accounts and the local AI setup.` : `Make ${u.email} a regular user?`)) return loadUsers();
    patchUser(u.id, { role }, `${u.email} is now ${role === "admin" ? "an admin" : "a user"}.`);
  }
  if (e.target.dataset.act === "storage") {
    const v = e.target.value.trim();
    patchUser(u.id, { storageGB: v === "" ? null : Number(v) }, v === "" ? "Back to the default storage." : `Storage set to ${Number(v)} GB.`);
  }
  if (e.target.dataset.act === "limit") {
    const v = e.target.value.trim();
    patchUser(u.id, { dailyLimit: v === "" ? null : Number(v) }, v === "" ? "Back to the default limit." : `Limit set to ${Number(v)} a day.`);
  }
});
$("#users-table").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const u = users.find((x) => x.id === b.closest("tr").dataset.id);
  if (b.dataset.act === "toggle") return patchUser(u.id, { disabled: !u.disabled }, u.disabled ? `${u.email} can log in again.` : `${u.email} is disabled and signed out.`);
  if (b.dataset.act === "delete") {
    if (!confirm(`Delete ${u.email}, their AI keys and their ${u.videos} video${u.videos === 1 ? "" : "s"}? This can't be undone.`)) return;
    try {
      const r = await api(`/api/admin/users/${u.id}`, { method: "DELETE" });
      toast(`Deleted ${u.email} and ${r.removedVideos} video${r.removedVideos === 1 ? "" : "s"}.`);
    } catch (ex) {
      toast(ex.message, true);
    }
    await Promise.all([loadUsers(), loadOverview()]);
  }
});

// ---------- machine-level writers (Ollama, Claude) ----------
function renderMachineWriters(w) {
  const box = $("#prov-claude");
  box.classList.toggle("connected", !!w.claude?.available);
  $(".tag.ok", box).hidden = !w.claude?.available;
  renderOllama(w.ollama);
}
async function refreshOllama() {
  try {
    const o = await api("/api/ollama");
    renderOllama(o);
    return o;
  } catch {}
}
function renderOllama(o) {
  if (!o) return;
  const box = $("#prov-ollama");
  const text = $("#ollama-text");
  const dl = $("#ollama-download");
  box.classList.toggle("connected", !!o.available);
  $(".tag.ok", box).hidden = !o.available;
  const p = o.pull || {};
  $("#ollama-pull").hidden = !p.active;
  if (p.active) {
    const pct = p.total ? Math.round((p.completed / p.total) * 100) : 0;
    $("#ollama-pull .meter span").style.width = `${pct}%`;
    $("#pull-text").textContent = p.total ? `Downloading ${p.model}: ${pct}% of ${(p.total / 1e9).toFixed(1)} GB` : `${p.model}: ${p.status}`;
  }
  dl.hidden = true;
  if (!o.installed) text.innerHTML = `Install the free Ollama app from <a href="https://ollama.com/download" target="_blank" rel="noopener">ollama.com</a>, then come back to this page.`;
  else if (o.available) text.textContent = `Ready with ${o.best}. Runs fully on this computer, for everyone on this install.`;
  else if (!p.active) {
    text.textContent = `Ollama is installed. Download a writing model (${o.recommended}, about 8 GB) so everyone can write scripts offline.`;
    dl.hidden = false;
    dl.textContent = `Download ${o.recommended}`;
  } else text.textContent = "Downloading the writing model. Tourcut keeps working meanwhile.";
  if (p.error) text.textContent = `Download failed: ${p.error}`;
}
let ollamaTimer = null;
async function pollOllama() {
  clearTimeout(ollamaTimer);
  const o = await refreshOllama();
  if (o?.pull?.active) ollamaTimer = setTimeout(pollOllama, 1500);
  else loadOverview();
}
$("#ollama-download").addEventListener("click", async () => {
  try {
    await api("/api/ollama/pull", { method: "POST", body: "{}" });
    pollOllama();
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- feedback ----------
let fbItems = [];
let fbKinds = {};
let fbFilter = "open";
async function loadFeedback() {
  const r = await api("/api/admin/feedback");
  fbItems = r.items;
  fbKinds = r.kinds;
  drawFeedback();
}
function drawFeedback() {
  const list = fbItems.filter((f) => (fbFilter === "all" ? true : fbFilter === "done" ? f.status === "done" : f.status !== "done"));
  const n = fbItems.filter((f) => f.status === "new").length;
  $("#n-feedback").textContent = n || "";
  if (!list.length) {
    $("#fb-list").innerHTML = `<p class="muted fb-empty">${fbFilter === "done" ? "Nothing marked done yet." : fbItems.length ? "You're all caught up." : "No feedback yet."}</p>`;
    return;
  }
  const at = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  $("#fb-list").innerHTML = list
    .map((f) => {
      const files = f.files
        .map((name) => `<button type="button" class="fb-thumb" data-img="/api/admin/feedback/${encodeURIComponent(f.id)}/${encodeURIComponent(name)}"><img loading="lazy" src="/api/admin/feedback/${encodeURIComponent(f.id)}/${encodeURIComponent(name)}" alt="${name === "frame.jpg" ? "Video still" : "Screenshot"}">${name === "frame.jpg" ? `<span>Video at ${at(f.video?.at || 0)}</span>` : ""}</button>`)
        .join("");
      const ctx = [f.video ? `About the video “${esc(f.video.name || "untitled")}”${f.video.at != null ? ` at ${at(f.video.at)}` : ""}` : "", f.page ? `from ${esc(f.page.startsWith("/app/v/") ? "the video editor" : f.page === "/app" ? "the create page" : f.page)}` : ""].filter(Boolean).join(" · ");
      return `<article class="fb-item ${f.status}" data-id="${esc(f.id)}">
        <header><span class="fb-kind k-${esc(f.kind)}">${esc(fbKinds[f.kind] || f.kind)}</span><b>${esc(f.user?.email || "deleted account")}</b><time title="${esc(new Date(f.at).toLocaleString())}">${esc(ago(f.at))}</time>${f.status === "new" ? `<span class="fb-new">New</span>` : ""}</header>
        <p class="fb-msg">${esc(f.message)}</p>
        ${ctx ? `<p class="small muted">${ctx}</p>` : ""}
        ${files ? `<div class="fb-files">${files}</div>` : ""}
        <footer>${f.status === "new" ? `<button class="btn sm" data-st="seen">Mark as read</button>` : ""}${f.status !== "done" ? `<button class="btn sm ink" data-st="done">Mark done</button>` : `<button class="btn sm" data-st="seen">Reopen</button>`}</footer>
      </article>`;
    })
    .join("");
}
$("#fb-filter").addEventListener("click", (e) => {
  const b = e.target.closest("[data-v]");
  if (!b) return;
  fbFilter = b.dataset.v;
  $$("#fb-filter [data-v]").forEach((x) => x.classList.toggle("on", x === b));
  drawFeedback();
});
$("#fb-list").addEventListener("click", async (e) => {
  const t = e.target.closest("[data-img]");
  if (t) {
    $("#fb-zoom img").src = t.dataset.img;
    $("#fb-zoom").hidden = false;
    return;
  }
  const b = e.target.closest("[data-st]");
  if (!b) return;
  const id = b.closest(".fb-item").dataset.id;
  try {
    const fb = await api(`/api/admin/feedback/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ status: b.dataset.st }) });
    fbItems = fbItems.map((f) => (f.id === id ? fb : f));
    drawFeedback();
  } catch (err) {
    toast(err.message, true);
  }
});
$("#fb-zoom").addEventListener("click", () => ($("#fb-zoom").hidden = true));
document.addEventListener("keydown", (e) => e.key === "Escape" && ($("#fb-zoom").hidden = true));

// ---------- menu ----------
$("#menu-btn").addEventListener("click", (e) => (e.stopPropagation(), ($("#menu-pop").hidden = !$("#menu-pop").hidden)));
document.addEventListener("click", (e) => !e.target.closest(".menu") && ($("#menu-pop").hidden = true));
document.addEventListener("keydown", (e) => e.key === "Escape" && ($("#menu-pop").hidden = true));
$("#logout").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST", body: "{}" }).catch(() => {});
  location.href = "/";
});
$$("[data-refresh]").forEach((b) => b.addEventListener("click", () => Promise.all([loadOverview(), loadUsers(), !$("#sec-analytics").hidden && loadAnalytics(), !$("#sec-feedback").hidden && loadFeedback()]).then(() => toast("Up to date."))));

// ---------- start ----------
(async () => {
  me = (await api("/api/auth/me")).user;
  $("#menu-avatar").textContent = me.email[0];
  $("#menu-email").textContent = me.email;
  $("#pop-email").textContent = me.email;
  show();
  await Promise.all([loadOverview(), loadUsers()]);
  const o = await refreshOllama();
  if (o?.pull?.active) pollOllama();
})().catch((e) => toast(e.message, true));
