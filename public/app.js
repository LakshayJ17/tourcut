const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Every request goes through api(): JSON content-type on writes, and a trip to /login if the session ended.
async function api(url, opts = {}) {
  const o = { ...opts, headers: { ...(opts.headers || {}) } };
  if (o.method && o.method !== "GET") o.headers["content-type"] = "application/json";
  const r = await fetch(url, o);
  if (r.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error("Please log in again.");
  }
  return r;
}
let me = null;
const isAdmin = () => me?.role === "admin";
const STAGES = ["capture", "script", "voice", "music", "render", "mix"];
const TYPE_LABEL = { intro: "Title", browser: "Tour", focus: "Zoom", split: "Feature", phone: "Mobile", montage: "Showcase", outro: "End card", statement: "Statement", stat: "Number" };
const STRUCT_LABEL = { problem: "Problem, then the fix", cold_open: "Cold open", big_idea: "One big idea", walkthrough: "Step-by-step walkthrough", persona: "Who it's for", proof: "Proof first", contrast: "Old way vs. new way" };
const WRITER_LABEL = { auto: "Auto", gemini: "Gemini", groq: "Groq", ollama: "Local AI", claude: "Claude", builtin: "Built-in" };

let config = null;
let current = null;
let es = null;
let lastJob = null;
let renderedKey = "";

// A video re-made in another shape keeps its website shots, which were laid out for the
// shape it was first made in: they fit the new shape but look smaller. Say so plainly.
const SHAPE_NAME = { "16:9": "wide (16:9)", "9:16": "tall (9:16)", "1:1": "square (1:1)" };
function syncFormatHint() {
  const hint = document.getElementById("rr-format-hint");
  if (!hint) return;
  const shot = lastJob?.shotFormat || "16:9", pick = document.getElementById("rr-format").value;
  hint.hidden = !lastJob?.storyboard || pick === shot;
  hint.textContent = hint.hidden ? "" : `The website shots in this video were taken for a ${SHAPE_NAME[shot] || shot} video, so they'll look smaller in this shape. For the best fit, make a new video in ${pick}.`;
}

// ---------- options state (remembered between visits) ----------
const DEFAULTS = { review: true, preset: "", aiDirect: true, sfx: true, live: true, length: 60, tone: "confident", writer: "auto", notes: "", format: "16:9", style: "dynamic", captionStyle: "karaoke", voice: "orig:aria", voiceFx: "natural", pitch: 0, speed: 1, music: "auto", fps: 30, resolution: "1080", quality: "high" };
// Saved choices; "sitereel:opts" is the name from before the rename, read once and moved.
if (!localStorage.getItem("tourcut:opts") && localStorage.getItem("sitereel:opts")) localStorage.setItem("tourcut:opts", localStorage.getItem("sitereel:opts"));
localStorage.removeItem("sitereel:opts");
const opt = { ...DEFAULTS, ...JSON.parse(localStorage.getItem("tourcut:opts") || "{}") };
// Settings the studio no longer offers: every video is 30 fps, high quality, filmed live,
// at 1080p or 4K, in an unblended voice at its natural pitch.
Object.assign(opt, { fps: 30, quality: "high", live: true, pitch: 0 });
if (!["1080", "2160"].includes(String(opt.resolution))) opt.resolution = Number(opt.resolution) > 1440 ? "2160" : "1080";
if (String(opt.voice).startsWith("mix:")) opt.voice = DEFAULTS.voice;
const saveOpt = () => {
  localStorage.setItem("tourcut:opts", JSON.stringify(opt));
  summary();
};

// Starting points. Each sets a few choices; the server also uses it to steer the script.
const PRESETS = {
  launch: { length: 45, format: "16:9" },
  explainer: { length: 90, format: "16:9" },
  social: { length: 30, format: "9:16" },
};
const syncGroups = () => $$("[data-name]").forEach((g) => $$("[data-v]", g).forEach((b) => b.classList.toggle("on", String(opt[g.dataset.name]) === b.dataset.v)));
function applyPreset(id) {
  opt.preset = id;
  if (PRESETS[id]) Object.assign(opt, PRESETS[id]);
  syncGroups();
  $$("#music-tiles .tile").forEach((x) => x.classList.toggle("on", x.dataset.v === opt.music));
  syncPresets();
  saveOpt();
  directState();
}
const syncPresets = () => $$("#presets .preset").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.preset === (opt.preset || ""))));

// ---------- init ----------
async function init() {
  const [c, m] = await Promise.all([api("/api/config").then((r) => r.json()), api("/api/auth/me").then((r) => r.json())]);
  config = c;
  me = m.user;
  renderMe();
  if (!config.voices.some((v) => v.id === opt.voice)) opt.voice = DEFAULTS.voice;

  // editor tabs (arrow keys move between them)
  $$(".tabs .tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));
  $(".tabs").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const next = $(".tabs .tab:not(.on)");
    showTab(next.dataset.tab);
    next.focus();
  });

  // presets + script review
  $("#presets").addEventListener("click", (e) => {
    const b = e.target.closest(".preset");
    if (b) applyPreset(b.dataset.preset);
  });
  syncPresets();
  $("#review").checked = !!opt.review;
  $("#review").addEventListener("change", (e) => ((opt.review = e.target.checked), saveOpt(), goLabel()));
  goLabel();

  // tones
  $("#tone-seg").innerHTML = config.tones.map((t) => `<button type="button" data-v="${t.id}">${esc(t.label)}</button>`).join("");

  // generic segmented / tile groups bound to opt[name]
  for (const g of $$("[data-name]")) {
    const name = g.dataset.name;
    const sync = () => $$("[data-v]", g).forEach((b) => b.classList.toggle("on", String(opt[name]) === b.dataset.v));
    g.addEventListener("click", (e) => {
      const b = e.target.closest("[data-v]");
      if (!b) return;
      const v = b.dataset.v;
      opt[name] = name === "length" || name === "fps" ? Number(v) : v === "true" ? true : v === "false" ? false : v;
      if (opt.preset && name in (PRESETS[opt.preset] || {}) && PRESETS[opt.preset][name] !== opt[name]) (opt.preset = ""), syncPresets();
      sync();
      saveOpt();
      directState();
    });
    sync();
  }

  // Touching a setting the AI would pick switches to manual choices.
  $$(".row.ai-row").forEach((r) =>
    r.addEventListener("click", (e) => {
      if (!document.body.classList.contains("ai-on") || !e.target.closest("button, input, select")) return;
      if (e.target.closest(".play, #preview-current")) return;
      opt.aiDirect = false;
      $$('[data-name="aiDirect"] [data-v]').forEach((b) => b.classList.toggle("on", b.dataset.v === "false"));
      saveOpt();
      directState();
      toast("Switched to your own choices");
    }, true),
  );

  // notes
  $("#notes").value = opt.notes;
  $("#notes").addEventListener("input", (e) => ((opt.notes = e.target.value), saveOpt()));

  // writer
  renderWriters();
  $("#writer").addEventListener("change", (e) => {
    opt.writer = e.target.value;
    saveOpt();
    writerHint();
  });

  // voices
  buildVoiceUI();

  // music
  const tracks = [
    ["auto", "Matched to tone", "Composed for each video"],
    ...config.moods.map((m) => [m.id, m.label, `${m.desc}`]),
    ...config.tracks.map((t) => [`file:${t}`, t.replace(/\.[^.]+$/, ""), "From your music folder"]),
    ["none", "No music", "Voice only"],
  ];
  $("#music-tiles").innerHTML = tracks.map(([v, l, s]) => `<button type="button" class="tile" data-v="${esc(v)}"><b>${esc(l)}</b><span>${esc(s)}</span></button>`).join("");
  $("#music-tiles").addEventListener("click", (e) => {
    const b = e.target.closest("[data-v]");
    if (!b) return;
    opt.music = b.dataset.v;
    $$("#music-tiles .tile").forEach((x) => x.classList.toggle("on", x === b));
    saveOpt();
  });
  $$("#music-tiles .tile").forEach((x) => x.classList.toggle("on", x.dataset.v === opt.music));

  // re-render selects
  $("#rr-voice").innerHTML = voiceOptions();
  $("#rr-music").innerHTML = [["auto", "Music matched to tone"], ...config.moods.map((m) => [m.id, `${m.label} music`]), ...config.tracks.map((t) => [`file:${t}`, t]), ["none", "No music"]].map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("");
  $("#rr-tone").innerHTML = config.tones.map((t) => `<option value="${t.id}">${esc(t.label)}</option>`).join("");
  $("#rr-fx").innerHTML = config.voiceFx.map((f) => `<option value="${f.id}">${esc(f.label)}</option>`).join("");

  // events
  $("#create-form").addEventListener("submit", create);
  $("#new-video").addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    showCreate();
    $("#url").focus();
  });
  $("#delete-video").innerHTML = ICON.trash;
  $("#delete-video").addEventListener("click", () => current && deleteVideo(current));
  $("#lib-toggle").addEventListener("click", () => sideOpen(!document.body.classList.contains("side-open")));
  $("#side-bg").addEventListener("click", () => sideOpen(false));
  window.addEventListener("popstate", route);
  $("#rerender").addEventListener("click", rerender);
  $("#stop-btn").addEventListener("click", stopJob);
  initAI();
  initBrand();
  initPreview();
  initVersions();
  initShare();
  $("#open-account").addEventListener("click", () => (closeMenu(), openDrawer()));
  $("#open-keys").addEventListener("click", () => (closeMenu(), openKeys()));
  $("#open-feedback").addEventListener("click", () => (closeMenu(), openFeedback(false)));
  $("#video-feedback").addEventListener("click", () => openFeedback(true));
  initFeedback();
  $("#writer-pill").addEventListener("click", (e) => (e.preventDefault(), openKeys()));
  $$("[data-close]").forEach((b) => b.addEventListener("click", closeDrawer));
  $$("[data-save]").forEach((b) => b.addEventListener("click", () => saveKey(b.dataset.save)));
  $$(".key-row input").forEach((i) => i.addEventListener("keydown", (e) => e.key === "Enter" && saveKey(i.id.replace("-key", ""))));
  $("#use-keys").addEventListener("click", (e) => {
    const b = e.target.closest("[data-v]");
    if (b) setUseKeys(b.dataset.v === "true");
  });
  $("#dl-btn").addEventListener("click", (e) => (e.stopPropagation(), ($("#dl-pop").hidden = !$("#dl-pop").hidden)));
  $("#dl-pop").addEventListener("click", (e) => {
    const b = e.target.closest("[data-kind]");
    if (b) downloadAs(b.dataset.kind, b);
  });
  document.addEventListener("click", (e) => !e.target.closest(".dl-menu") && ($("#dl-pop").hidden = true));
  $("#close-settings").addEventListener("click", closeDrawer);
  $("#drawer-bg").addEventListener("click", closeDrawer);
  $("#menu-btn").addEventListener("click", (e) => (e.stopPropagation(), $("#menu-pop").hidden ? openMenu() : closeMenu()));
  document.addEventListener("click", (e) => !e.target.closest(".menu") && closeMenu());
  $("#logout").addEventListener("click", logout);
  $("#pw-save").addEventListener("click", changePassword);
  $("#del-account").addEventListener("click", deleteAccount);
  document.addEventListener("keydown", (e) => e.key === "Escape" && (closeDrawer(), closeMenu(), sideOpen(false)));
  $("#player").addEventListener("timeupdate", markScene);

  // The make button follows you down the settings once the one at the top scrolls out of view.
  new IntersectionObserver(([en]) => {
    const show = !en.isIntersecting && !$("#create").hidden;
    $("#makebar").classList.toggle("show", show);
    $("#makebar").setAttribute("aria-hidden", String(!show));
    $("#go2").tabIndex = show ? 0 : -1;
  }).observe($("#go"));
  $("#lib-search").addEventListener("input", filterLib);
  initPicking();

  directState();
  await loadGallery();
  const params = new URLSearchParams(location.search);
  if (params.get("job")) history.replaceState(null, "", `/app/v/${params.get("job")}`); // old links
  route();
  if (params.get("url")) {
    // Arrived from the landing page with a link already typed in.
    $("#url").value = params.get("url").slice(0, 500);
    $("#url").focus();
    history.replaceState(null, "", "/app");
  }
}

// /app is the new-video form; /app/v/<id> is the editor for one video.
function route() {
  const m = location.pathname.match(/^\/app\/v\/([\w-]+)/);
  if (m) openStudio(m[1], false);
  else showCreate(false);
}
function sideOpen(on) {
  document.body.classList.toggle("side-open", on);
  $("#side-bg").hidden = !on;
  $("#lib-toggle").setAttribute("aria-expanded", String(on));
}
function showTab(name) {
  $$(".tabs .tab").forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle("on", on);
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
  });
  $("#pane-script").hidden = name !== "script";
  $("#pane-style").hidden = name !== "style";
}
const goLabel = () => $$("#go, #go2").forEach((b) => (b.innerHTML = `${opt.review ? "Write the script" : "Make the video"} <span class="arrow">→</span>`));
async function deleteVideo(id) {
  const j = lastJob?.id === id ? lastJob : null;
  if (!confirm(`Delete ${j?.brand?.name || "this video"}? This can't be undone.`)) return;
  const r = await api(`/api/jobs/${id}`, { method: "DELETE" });
  if (!r.ok) return toast((await r.json()).error, true);
  if (current === id) showCreate();
  loadGallery();
}

function directState() {
  const can = bestWriter() !== "builtin";
  const on = !!opt.aiDirect && can;
  document.body.classList.toggle("ai-on", on);
  $("#direct-hint").innerHTML = !can
    ? `<a href="#" data-open-keys>Add a free AI key</a> to let Tourcut choose the tone, voice, music and editing for you.`
    : on
      ? `Tourcut matches the tone, voice, music and editing to your brand. <a href="#" id="choose-myself">Choose them myself</a>`
      : "You choose everything below.";
  $("#choose-myself")?.addEventListener("click", (e) => {
    e.preventDefault();
    $('#row-direct .seg [data-v="false"]').click();
  });
  summary();
}

function exportHint() {
  const h = $("#export-hint");
  if (!h) return;
  h.textContent = opt.resolution === "2160" ? "4K gives the sharpest picture and takes a little longer to make." : "1080p looks great everywhere and is the quickest to make.";
}
function summary() {
  if (!config) return;
  exportHint();
  const v = voiceName(opt.voice);
  const fx = config.voiceFx.find((f) => f.id === opt.voiceFx)?.label;
  const text = document.body.classList.contains("ai-on")
    ? `${opt.length} s · ${opt.format} · ${resLabel()} · AI picks voice, music and look`
    : `${opt.length} s · ${opt.format} · ${resLabel()} · ${v}${opt.voiceFx !== "natural" ? `, ${fx.toLowerCase()}` : ""} · ${opt.style} edit`;
  $("#summary").textContent = $("#summary2").textContent = text;
}

const resLabel = () => (opt.resolution === "2160" ? "4K" : `${opt.resolution}p`);

// ---------- writers ----------
// A writer that hit today's free limit stays selectable, but Auto moves past it.
const resting = (id) => !!config.writers[id]?.resting;
const backAt = (id) => {
  const t = config.writers[id]?.restingUntil;
  return t ? new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
};
function writerReady(id) {
  const w = config.writers;
  return id === "auto" || id === "builtin" || !!w[id]?.available;
}
function bestWriter() {
  for (const id of ["gemini", "groq", "ollama", "claude"]) if (config.writers[id]?.available && !resting(id)) return id;
  return "builtin";
}
function renderWriters() {
  const w = config.writers;
  const b = bestWriter();
  const items = [
    ["auto", "Best available (recommended)"],
    ["gemini", !w.gemini.available ? "Google Gemini · add your key in AI keys" : resting("gemini") ? "Google Gemini · free limit reached for today" : "Google Gemini · your key"],
    ["groq", w.groq.available ? "Groq · your key" : "Groq · add your key in AI keys"],
    // Server-side writers only appear once they're actually set up on this install.
    ...(w.ollama.available ? [["ollama", "Local AI"]] : []),
    ...(w.claude.available ? [["claude", "Claude"]] : []),
    ["builtin", "Basic (no AI)"],
  ];
  $("#writer").innerHTML = items.map(([v, l]) => `<option value="${v}" ${writerReady(v) ? "" : "disabled"}>${esc(l)}</option>`).join("");
  if (!writerReady(opt.writer)) opt.writer = "auto";
  $("#writer").value = opt.writer;
  writerHint();
  if ($("#direct-hint")) directState();

  const pill = $("#writer-pill");
  pill.href = "#";
  pill.classList.toggle("ok", b !== "builtin");
  pill.classList.toggle("warn", b === "builtin");
  $("#writer-pill-text").textContent = b === "builtin" ? (config.useKeys ? "AI scripts off: add a key" : "AI scripts off") : "AI scripts on";
  pill.title = b === "builtin" ? "Add a free AI key for better scripts" : "Scripts are written by AI";
}
function writerHint() {
  const b = bestWriter();
  const h = $("#writer-hint");
  if (b === "builtin" && (opt.writer === "auto" || opt.writer === "builtin")) {
    h.innerHTML = `<a href="#" data-open-keys>Add a free AI key</a> for scripts written and directed by AI.`;
  } else if (resting("gemini") && (opt.writer === "auto" || opt.writer === "gemini")) {
    h.textContent =
      opt.writer === "gemini"
        ? `Gemini is back${backAt("gemini") ? ` around ${backAt("gemini")}` : " soon"}. Choose Best available to keep going now.`
        : "Turns your site into a clear, compelling story.";
  } else h.textContent = "Turns your site into a clear, compelling story.";
}

// ---------- account ----------
function renderMe() {
  if (!me) return;
  const lim = me.dailyLimit;
  $("#menu-avatar").textContent = me.email[0];
  $("#menu-email").textContent = me.email;
  $("#pop-email").textContent = me.email;
  $("#pop-role").textContent = me.role;
  $("#pop-role").classList.toggle("admin", isAdmin());
  $("#admin-link").hidden = !isAdmin();
  $("#pop-admin").hidden = !isAdmin();
  $("#acct-email").textContent = me.email;
  $("#usage").textContent = lim === null ? `${me.videosToday} made today · no limit` : `${me.videosToday} of ${lim} videos today`;
  $("#usage").classList.toggle("full", lim !== null && me.videosToday >= lim);
  $("#acct-usage").textContent = lim === null ? "As an admin you have no daily limit." : `You can make ${lim} videos a day. ${Math.max(0, lim - me.videosToday)} left today.`;
}
async function refreshMe() {
  try {
    me = (await (await api("/api/auth/me")).json()).user;
    renderMe();
  } catch {}
}
function openMenu() {
  $("#menu-pop").hidden = false;
  $("#menu-btn").setAttribute("aria-expanded", "true");
}
function closeMenu() {
  $("#menu-pop").hidden = true;
  $("#menu-btn").setAttribute("aria-expanded", "false");
}
async function logout() {
  await api("/api/auth/logout", { method: "POST", body: "{}" }).catch(() => {});
  location.href = "/";
}
function openDrawer(id = "drawer") {
  closeDrawer();
  $("#drawer-bg").hidden = false;
  $(`#${id}`).classList.add("open");
  $(`#${id}`).setAttribute("aria-hidden", "false");
}
function closeDrawer() {
  $$(".drawer").forEach((d) => (d.classList.remove("open"), d.setAttribute("aria-hidden", "true")));
  $("#drawer-bg").hidden = true;
}
// Links like "Add your key in AI keys" anywhere on the page.
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-open-keys]");
  if (a) (e.preventDefault(), openKeys());
});

// ---------- AI keys (each person's own) ----------
function openKeys() {
  renderKeys();
  openDrawer("keys-drawer");
}
function renderKeys() {
  const k = config.keys || {};
  $$("#use-keys [data-v]").forEach((b) => b.classList.toggle("on", String(config.useKeys !== false) === b.dataset.v));
  $("#use-keys-note").textContent = config.useKeys === false ? "Off: your videos use the built-in writer and local voices." : "On: your videos use the keys below.";
  for (const id of ["gemini", "groq"]) {
    const box = $(`#prov-${id}`);
    box.classList.toggle("connected", !!k[id]);
    $(".tag.ok", box).hidden = !k[id];
    $(`#${id}-key`).placeholder = k[id] ? `Saved: ${k[id]}` : `Paste your ${id === "gemini" ? "Gemini" : "Groq"} API key`;
    let rm = $(".rm", box);
    if (k[id] && !rm) {
      rm = document.createElement("button");
      rm.className = "btn rm";
      rm.textContent = "Remove";
      rm.onclick = () => saveKey(id, true);
      $(`[data-save="${id}"]`).after(rm);
    }
    if (!k[id]) rm?.remove();
  }
}
let finishedSeen = "";
async function reloadConfig() {
  const c = await (await api("/api/config")).json();
  Object.assign(config, { writers: c.writers, keys: c.keys, useKeys: c.useKeys, geminiVoices: c.geminiVoices });
  renderWriters();
  renderKeys();
  renderVoiceGrid();
  $("#rr-voice").innerHTML = voiceOptions();
}
async function saveKey(id, remove = false) {
  const input = $(`#${id}-key`);
  const status = $(`#prov-${id} .status`);
  const key = remove ? "" : input.value.trim();
  if (!remove && !key) return input.focus();
  if (remove && !confirm(`Remove your ${id === "gemini" ? "Gemini" : "Groq"} key?`)) return;
  status.className = "small status";
  status.textContent = remove ? "Removing." : "Checking the key with the provider.";
  const r = await api("/api/settings", { method: "POST", body: JSON.stringify({ [`${id}Key`]: key }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return say(status, j.error || "Couldn't save the key.", false);
  input.value = "";
  say(status, remove ? "Key removed." : `Connected. Your scripts will now be written by AI.`, true);
  await reloadConfig();
}
async function setUseKeys(on) {
  const r = await api("/api/settings", { method: "POST", body: JSON.stringify({ useKeys: on }) });
  if (!r.ok) return toast("Couldn't change that setting", true);
  await reloadConfig();
  toast(on ? "Using your AI keys" : "AI keys off. Videos use the built-in writer.");
}

// ---------- downloads ----------
async function downloadAs(kind, btn) {
  if (!current || btn.classList.contains("loading")) return;
  const label = btn.firstChild.textContent;
  btn.classList.add("loading");
  btn.firstChild.textContent = "Preparing…";
  try {
    const r = await api(`/api/jobs/${current}/export?kind=${kind}&check=1`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Couldn't prepare that file");
    const a = document.createElement("a");
    a.href = `/api/jobs/${current}/export?kind=${kind}`;
    a.download = j.filename || "";
    document.body.append(a);
    a.click();
    a.remove();
    $("#dl-pop").hidden = true;
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.classList.remove("loading");
    btn.firstChild.textContent = label;
  }
}
function say(el, msg, ok) {
  el.className = `small status ${ok ? "ok" : "bad"}`;
  el.textContent = msg;
}
async function changePassword() {
  const st = $("#pw-status");
  const current = $("#pw-current").value, next = $("#pw-next").value;
  if (!current || !next) return say(st, "Fill in both passwords.", false);
  const r = await api("/api/auth/password", { method: "POST", body: JSON.stringify({ current, next }) });
  const j = await r.json();
  if (!r.ok) return say(st, j.error || "Couldn't change the password.", false);
  $("#pw-current").value = $("#pw-next").value = "";
  say(st, "Password changed. Other devices were signed out.", true);
}
async function deleteAccount() {
  const st = $("#del-status");
  const password = $("#del-pw").value;
  if (!password) return say(st, "Type your password to confirm.", false);
  if (!confirm("Delete your account and all your videos? This can't be undone.")) return;
  const r = await api("/api/auth/delete-account", { method: "POST", body: JSON.stringify({ password }) });
  const j = await r.json();
  if (!r.ok) return say(st, j.error || "Couldn't delete the account.", false);
  location.href = "/";
}

// ---------- voices ----------
function voiceName(id) {
  const v = config.voices.find((x) => x.id === id);
  if (v) return v.name;
  const m = /^mix:([^:]+):([^:]+):(\d+)$/.exec(id || "");
  if (m) return `${baseName(m[1])} × ${baseName(m[2])}`;
  return "Voice";
}
const baseName = (k) => config.voiceBases.find((b) => b.id === k)?.name || k;
function voiceOptions() {
  const groups = {};
  for (const v of config.voices) (groups[v.group || "Voices"] ||= []).push(v);
  let html = Object.entries(groups)
    .map(([g, vs]) => `<optgroup label="${esc(g)}">${vs.map((v) => `<option value="${esc(v.id)}">${esc(v.name)} — ${esc(v.desc || "")}</option>`).join("")}</optgroup>`)
    .join("");
  if (opt.voice.startsWith("mix:")) html = `<optgroup label="Your voice"><option value="${esc(opt.voice)}">${esc(voiceName(opt.voice))}</option></optgroup>` + html;
  return html;
}
const GROUP_LABEL = { "Tourcut Originals": "Originals", Kokoro: "Neural", "macOS voices": "Mac" };
let voiceTab = "";
function buildVoiceUI() {
  const groups = [...new Set(config.voices.map((v) => v.group || "Voices"))];
  // Start on a group the person can actually use (Gemini voices need their own key).
  voiceTab = groups.find((g) => config.geminiVoices || !config.voices.some((v) => (v.group || "Voices") === g && v.id.startsWith("gemini:"))) || groups[0];
  $("#voice-filter").innerHTML =
    groups.map((g) => `<button type="button" data-v="${esc(g)}">${esc(GROUP_LABEL[g] || g)}</button>`).join("");
  const cur = config.voices.find((v) => v.id === opt.voice);
  voiceTab = cur?.group || voiceTab;
  $("#voice-filter").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    voiceTab = b.dataset.v;
    renderVoiceGrid();
  });
  $("#voice-grid").addEventListener("click", (e) => {
    const card = e.target.closest(".voice");
    if (!card) return;
    if (card.classList.contains("locked")) return toast("Add your Gemini key in AI keys to use this voice", true);
    if (e.target.closest(".play")) return playPreview(card.dataset.id, e.target.closest(".play"));
    opt.voice = card.dataset.id;
    saveOpt();
    renderVoiceGrid();
  });

  // fx + sliders
  $("#fx-chips").innerHTML = config.voiceFx.map((f) => `<button type="button" data-v="${f.id}">${esc(f.label)}</button>`).join("");
  const syncFx = () => $$("#fx-chips button").forEach((c) => c.classList.toggle("on", c.dataset.v === opt.voiceFx));
  $("#fx-chips").addEventListener("click", (e) => {
    const c = e.target.closest("button");
    if (!c) return;
    opt.voiceFx = c.dataset.v;
    syncFx();
    saveOpt();
  });
  syncFx();
  const speed = $("#speed");
  speed.value = opt.speed;
  const showVals = () => ($("#speed-val").textContent = `${Number(opt.speed).toFixed(2)}×`);
  speed.addEventListener("input", () => ((opt.speed = Number(speed.value)), showVals(), saveOpt()));
  showVals();
  $("#preview-current").addEventListener("click", (e) => playPreview(opt.voice, e.currentTarget));

  renderVoiceGrid();
}
function renderVoiceGrid() {
  $$("#voice-filter button").forEach((b) => b.classList.toggle("on", b.dataset.v === voiceTab));
  $("#current-voice-name").textContent = voiceName(opt.voice);
  const list = config.voices.filter((v) => (v.group || "Voices") === voiceTab);
  const locked = (v) => v.id.startsWith("gemini:") && !config.geminiVoices;
  const note = list.some(locked)
    ? `<p class="hint voice-lock">These voices need your own Gemini key${config.useKeys === false ? " (your AI keys are off)" : ""}. <a href="#" data-open-keys>Open AI keys</a></p>`
    : list.some((v) => v.id.startsWith("gemini:")) && config.geminiVoicesBackAt
      ? `<p class="hint voice-lock">Today's free AI voice allowance is used up, so new videos use a built-in voice until about ${esc(new Date(config.geminiVoicesBackAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}.</p>`
      : "";
  $("#voice-grid").innerHTML = note + list
    .map((v) => {
      if (locked(v)) return `<div class="voice locked" data-id="${esc(v.id)}" aria-disabled="true"><span class="vi"><b>${esc(v.name)}</b><small>${esc(v.desc || "")}</small></span></div>`;
      return `<div class="voice ${v.id === opt.voice ? "on" : ""}" data-id="${esc(v.id)}" role="button" tabindex="0">
        <span class="vi"><b>${esc(v.name)}</b><small>${esc(v.desc || "")}</small></span>
        <button type="button" class="play" title="Listen">${PLAY}</button>
      </div>`;
    })
    .join("");
}
const PLAY = `<svg viewBox="0 0 20 20" width="11" height="11"><path d="M6 4.5l9 5.5-9 5.5z" fill="currentColor"/></svg>`;
const STOP = `<svg viewBox="0 0 20 20" width="10" height="10"><rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor"/></svg>`;
function hash(s) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}
let playingBtn = null;
async function playPreview(voice, btn) {
  const audio = $("#preview-audio");
  const wasSame = playingBtn === btn && !audio.paused;
  audio.pause();
  if (playingBtn) resetBtn(playingBtn);
  if (wasSame) return (playingBtn = null);
  playingBtn = btn;
  btn.classList.add("loading");
  if (btn.classList.contains("play")) btn.innerHTML = STOP;
  audio.src = `/api/voice-preview?voice=${encodeURIComponent(voice)}&fx=${encodeURIComponent(opt.voiceFx)}&pitch=${opt.pitch}`;
  audio.playbackRate = Number(opt.speed) || 1;
  audio.onplaying = () => (btn.classList.remove("loading"), btn.classList.add("playing"));
  audio.onended = audio.onerror = () => {
    if (audio.error) toast("Couldn't load that voice preview", true);
    resetBtn(btn);
  };
  try {
    await audio.play();
  } catch {
    resetBtn(btn);
  }
}
function resetBtn(b) {
  b.classList.remove("loading", "playing");
  if (b.classList.contains("play")) b.innerHTML = PLAY;
}

// ---------- create ----------
async function create(e) {
  e.preventDefault();
  const err = $("#form-error");
  err.hidden = true;
  const btn = $("#go");
  btn.disabled = $("#go2").disabled = true;
  btn.textContent = $("#go2").textContent = "Starting…";
  try {
    const options = { ...opt, review: !!opt.review, aiDirect: document.body.classList.contains("ai-on"), captions: opt.captionStyle !== "off", captionStyle: opt.captionStyle === "off" ? "pill" : opt.captionStyle };
    const r = await api("/api/jobs", { method: "POST", body: JSON.stringify({ url: $("#url").value, options }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || (r.status === 429 ? "You've reached today's video limit." : "Something went wrong"));
    askToNotify();
    openStudio(j.id);
    loadGallery();
    refreshMe();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    btn.disabled = $("#go2").disabled = false;
    goLabel();
  }
}

// Start the same video again (same link and settings).
async function retryJob(job) {
  const b = $("#retry");
  b.disabled = true;
  b.textContent = "Starting…";
  try {
    const r = await api("/api/jobs", { method: "POST", body: JSON.stringify({ url: job.url, options: job.options }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "Couldn't start it again");
    openStudio(j.id);
    loadGallery();
    refreshMe();
  } catch (e) {
    toast(e.message, true);
    b.disabled = false;
    b.textContent = "Try again";
  }
}

// Stop a video that's waiting or being made (started by mistake, wrong settings...).
async function stopJob() {
  if (!lastJob) return;
  const b = $("#stop-btn");
  b.disabled = true;
  b.textContent = "Stopping…";
  try {
    const r = await api(`/api/jobs/${lastJob.id}/stop`, { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Couldn't stop it");
    loadGallery();
    refreshMe();
  } catch (e) {
    toast(e.message, true);
    b.disabled = false;
    b.textContent = "Stop";
  }
}

// Start a stopped video again, same link and settings.
async function restartJob(job) {
  const b = $("#restart");
  b.disabled = true;
  b.textContent = "Starting…";
  try {
    const r = await api(`/api/jobs/${job.id}/restart`, { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Couldn't start it again");
    $("#shots").innerHTML = "";
    loadGallery();
    refreshMe();
  } catch (e) {
    toast(e.message, true);
    b.disabled = false;
    b.textContent = "Start again";
  }
}

// ---------- studio ----------
function openStudio(id, push = true) {
  sideOpen(false);
  if (current === id && !$("#studio").hidden) return;
  current = id;
  renderedKey = "";
  lastJob = null;
  if (push && location.pathname !== `/app/v/${id}`) history.pushState(null, "", `/app/v/${id}`);
  $("#create").hidden = true;
  $("#studio").hidden = false;
  showTab("script");
  markActive();
  window.scrollTo({ top: 0 });
  $("#shots").innerHTML = "";
  $("#player").hidden = true;
  $("#player").removeAttribute("src");
  $("#timeline").hidden = true;
  $("#st-icon").hidden = true;
  $("#scenes").innerHTML = `<p class="empty-script">The script appears here as soon as it's written.</p>`;
  $("#script-meta").textContent = "";
  if (es) es.close();
  es = new EventSource(`/api/jobs/${id}/events`);
  es.onmessage = (m) => update(JSON.parse(m.data));
  es.onerror = () => {
    // The video no longer exists (deleted, or a link to someone else's).
    if (es?.readyState === EventSource.CLOSED && !lastJob) (toast("That video isn't available", true), showCreate());
  };
}
function showCreate(push = true) {
  sideOpen(false);
  if (es) es.close();
  es = null;
  current = null;
  lastJob = null;
  $("#player").pause();
  $("#studio").hidden = true;
  $("#create").hidden = false;
  document.title = baseTitle;
  if (push && location.pathname !== "/app") history.pushState(null, "", "/app");
  markActive();
}
const markActive = () => {
  $$("#gallery .item").forEach((c) => c.toggleAttribute("aria-current", c.dataset.id === current));
  $("#new-video").toggleAttribute("aria-current", !current);
};

function update(job) {
  if (job.id !== current) return;
  const prev = lastJob;
  lastJob = job;
  if (job.eta != null) etaMark = { id: job.id, eta: job.eta, at: Date.now() };
  let domain = job.url;
  try {
    domain = new URL(job.url).hostname.replace(/^www\./, "");
  } catch {}
  $("#st-domain").textContent = domain;
  $("#st-title").textContent = job.brand?.name || job.title || domain;
  const icon = job.brand?.logo ? `/output/${job.id}/${job.brand.logo}` : job.brand?.icon;
  if (icon && $("#st-icon").dataset.src !== icon) {
    $("#st-icon").dataset.src = icon;
    $("#st-icon").src = icon;
    $("#st-icon").onload = () => ($("#st-icon").hidden = false);
    $("#st-icon").onerror = () => ($("#st-icon").hidden = true);
  }
  const wb = $("#st-writer");
  wb.hidden = !job.storyboard?.writer;
  // Just the provider ("Gemini"), never model names.
  if (job.storyboard?.writer) wb.textContent = job.storyboard.writer === "builtin" ? "Basic script" : "Script written by AI";

  const dirBox = $("#st-direction");
  const pr = job.direction || job.storyboard?.production;
  const st = job.storyboard?.structure;
  dirBox.hidden = !pr && !st;
  if (pr || st) {
    const o = job.options || {};
    const mood = config.moods.find((m) => m.id === o.music)?.label || o.music;
    const fx = config.voiceFx.find((f) => f.id === o.voiceFx)?.label;
    dirBox.innerHTML =
      (st ? `<b>Story</b><span>${esc(STRUCT_LABEL[st] || st)}</span>` : "") +
      (pr ? `<b>AI picked</b><span>${esc([voiceName(o.voice), fx, mood && `${mood} music`, o.style && `${o.style} edit`, config.tones.find((t) => t.id === o.tone)?.label].filter(Boolean).join(" · "))}</span>` : "") +
      (pr?.why ? `<b>Why</b><span class="why">${esc(pr.why)}</span>` : "");
  }

  const fmt = job.options?.format || "16:9";
  $("#player-wrap").classList.toggle("r916", fmt === "9:16");
  $("#player-wrap").classList.toggle("r11", fmt === "1:1");

  // steps
  const si = STAGES.indexOf(job.stage);
  $$("#steps li").forEach((li, i) => {
    li.classList.toggle("done", job.status === "done" || si > i || (job.status === "review" && i <= 1));
    li.classList.toggle("active", job.status === "running" && si === i);
  });

  const busy = job.status === "running" || job.status === "queued";
  const review = job.status === "review";
  const working = $("#working");
  const player = $("#player");
  $("#review-note").hidden = !review;
  const stopped = job.status === "stopped";
  if (busy || review || stopped || job.status === "failed" || !job.video) {
    working.hidden = false;
    working.classList.toggle("failed", job.status === "failed");
    working.classList.toggle("stopped", stopped);
    $("#stop-btn").hidden = !busy;
    $("#stop-btn").disabled = !!job.stopRequested;
    $("#stop-btn").textContent = job.stopRequested ? "Stopping…" : "Stop";
    working.classList.toggle("review", review);
    const p = Math.round((job.progress || 0) * 100);
    $("#bar").style.width = `${p}%`;
    if (review) {
      $("#pct").textContent = "";
      $("#log").innerHTML = `<div class="fail-title">Your script is ready</div><p>Read it through and change anything you like. The video is made from it when you're happy.</p><div class="fail-actions"><button type="button" class="btn tally" id="approve-big">Make the video <span class="arrow">→</span></button></div>`;
      $("#approve-big").onclick = rerender;
    } else if (stopped) {
      $("#pct").textContent = "";
      $("#log").innerHTML = `<div class="fail-title">Stopped</div><p>Nothing was made. Start it again, or change the settings first.</p><div class="fail-actions"><button type="button" class="btn tally" id="restart">Start again</button><button type="button" class="btn ghost-light" id="retry-edit">Change settings</button></div>`;
      $("#restart").onclick = () => restartJob(job);
      $("#retry-edit").onclick = () => { showCreate(); $("#url").value = job.url; $("#url").focus(); };
    } else if (job.status === "failed") {
      $("#pct").textContent = "";
      $("#log").innerHTML = `<div class="fail-title">Couldn't finish this one</div><p>${esc(job.error || "Something went wrong while making this video.")}</p><div class="fail-actions"><button type="button" class="btn tally" id="retry">Try again</button><button type="button" class="btn ghost-light" id="retry-edit">Change settings</button></div>`;
      $("#retry").onclick = () => retryJob(job);
      $("#retry-edit").onclick = () => { showCreate(); $("#url").value = job.url; $("#url").focus(); };
    } else {
      $("#pct").textContent = job.status === "queued" ? "Queued" : `${p}%`;
      $("#log").textContent = job.status === "queued" ? `Queued behind ${job.queuePos > 1 ? job.queuePos - 1 + " other video(s)" : "the current video"}` : job.logs?.at(-1)?.m || "Working…";
    }
    $("#eta").textContent = busy && job.eta != null ? fmtEta(job.eta) : "";
    $("#bg-note").hidden = !busy;
    document.title = busy ? `${job.status === "queued" ? "Queued" : `${Math.round((job.progress || 0) * 100)}%`} · ${job.brand?.name || "Making your video"} · Tourcut` : baseTitle;
    const have = new Set($$("#shots img").map((i) => i.dataset.f));
    for (const f of (job.shots || []).filter((f) => !/shot|logo/.test(f)).slice(0, 4)) {
      if (have.has(f)) continue;
      const img = document.createElement("img");
      img.dataset.f = f;
      img.src = `/output/${job.id}/${f}`;
      $("#shots").appendChild(img);
    }
    if (busy) {
      player.hidden = true;
      player.pause();
    }
  }
  // A finished run may have found a key at its daily limit: refresh the writer badge.
  if ((job.status === "done" || job.status === "failed") && finishedSeen !== job.id + job.status) {
    if (finishedSeen) reloadConfig().catch(() => {});
    finishedSeen = job.id + job.status;
  }
  $("#share").hidden = !(job.status === "done" && job.video);
  renderVersions(job);
  if (job.brand) renderBrand(job);
  renderShare(job.share);
  if (job.status === "done" && job.video) {
    working.hidden = true;
    const src = `/output/${job.id}/${job.video}`;
    if (!player.src.endsWith(src)) {
      player.poster = `/output/${job.id}/thumb.jpg?v=${job.version}`;
      player.src = src;
      if (prev && prev.status !== "done") player.play().catch(() => {});
    }
    player.hidden = false;
    $("#download").hidden = false;
  } else {
    $("#download").hidden = true;
    $("#dl-pop").hidden = true;
  }

  // script + timeline
  if (job.storyboard) {
    const key = JSON.stringify(job.storyboard.scenes.map((s) => [s.id, s.voiceover, s.headline, s.start, s.dur]));
    if (key !== renderedKey && !$$(".scene-card.dirty").length) {
      renderedKey = key;
      renderScenes(job.storyboard);
    }
    const words = job.storyboard.scenes.reduce((a, s) => a + (s.voiceover || "").split(/\s+/).filter(Boolean).length, 0);
    $("#script-meta").textContent = `${job.storyboard.scenes.length} scenes · ${job.duration && job.status === "done" ? fmtTime(job.duration) : `${words} words`}`;
  }
  $("#rerender-box").hidden = !(job.status === "done" || review || (job.status === "failed" && job.storyboard));
  $("#rerender-box").classList.toggle("approve", review);
  $("#style-note").textContent = review ? "Changes here are used when you make the video." : "Changes here are used when you make a new version.";
  $("#rerender").disabled = busy;
  if (!prev || prev.status !== job.status) updateRerenderLabel();
  if (job.options && (!prev || prev.status !== job.status)) {
    $("#rr-voice").innerHTML = voiceOptions();
    if (job.options.voice.startsWith("mix:") && !$(`#rr-voice option[value="${job.options.voice}"]`)) $("#rr-voice").insertAdjacentHTML("afterbegin", `<option value="${esc(job.options.voice)}">${esc(voiceName(job.options.voice))}</option>`);
    $("#rr-voice").value = job.options.voice;
    $("#rr-fx").value = job.options.voiceFx || "natural";
    $("#rr-format").value = job.options.format;
    syncFormatHint();
    $("#rr-style").value = job.options.style || "dynamic";
    $("#rr-music").value = job.options.music || "auto";
    $("#rr-tone").value = job.options.tone || "confident";
    $("#rr-resolution").value = Number(job.options.resolution) > 1440 ? "2160" : "1080";
    const sp = Number(job.options.speed) || 1;
    $("#rr-speed").value = sp < 0.95 ? "0.9" : sp > 1.05 ? "1.1" : "1";
    $("#rr-captions").value = job.options.captions === false ? "off" : job.options.captionStyle || "karaoke";
    $("#rr-sfx").value = String(job.options.sfx !== false);
  }
  if (prev && prev.status !== job.status) loadGallery();
}

function renderScenes(sb) {
  if (current && captureOf.id !== current) loadCapture(current).then(() => !$$(".scene-card.dirty").length && renderScenes(sb));
  $("#scenes").innerHTML = sb.scenes
    .map(
      (s, i) => `
    <div class="scene-card" data-id="${esc(s.id)}" data-type="${esc(s.type)}" data-start="${s.start ?? ""}" data-page="${esc(s.page || "")}" data-section="${s.section ?? 0}">
      <div class="scene-top">
        <span class="scene-num">${String(i + 1).padStart(2, "0")}</span>
        <span class="scene-type">${esc(TYPE_LABEL[s.type] || s.type)}</span>
        <span class="scene-time" title="Jump here">${s.start != null ? fmtTime(s.start) : ""}</span>
        <span class="scene-acts">
          <button type="button" class="icon-btn" data-act="edit" title="Edit this scene" aria-label="Edit scene ${i + 1}" aria-pressed="false">${ICON.edit}</button>
          <button type="button" class="icon-btn danger" data-act="delete" title="Remove this scene" aria-label="Remove scene ${i + 1}">${ICON.trash}</button>
        </span>
      </div>
      <input class="f-headline" value="${esc(s.headline)}" placeholder="On-screen headline (optional)" readonly>
      <textarea class="f-vo" rows="2" placeholder="Narration" readonly>${esc(s.voiceover)}</textarea>
      ${sceneMore(s)}
      <div class="scene-removed">Scene ${i + 1} will be left out of the next render. <button type="button" class="linkish" data-act="undo">Undo</button></div>
    </div>`,
    )
    .join("");
  updateRerenderLabel();
  $("#scenes").dataset.moved = "";
  $$("#scenes .scene-card").forEach(wireCard);
  // Timeline: one block per scene, sized by its length (or by its words before the video exists).
  const timed = sb.scenes.every((s) => s.dur);
  const size = (s) => (timed ? s.dur : Math.max(3, (s.voiceover || "").split(/\s+/).filter(Boolean).length / 2.6));
  const tl = $("#timeline");
  tl.hidden = !sb.scenes.length;
  tl.innerHTML = sb.scenes
    .map((s, i) => `<button type="button" data-i="${i}" data-start="${timed ? s.start : ""}" style="flex:${size(s)}" title="${esc(s.voiceover || s.headline || "")}"><b>${i + 1}</b> ${esc(TYPE_LABEL[s.type] || s.type)}</button>`)
    .join("");
  $$("#timeline button").forEach((d) => d.addEventListener("click", () => focusScene(Number(d.dataset.i))));
}
// Clicking a block in the timeline jumps the video there and shows that scene's script.
function focusScene(i) {
  const card = $$("#scenes .scene-card")[i];
  const t = Number(card?.dataset.start);
  if (card?.dataset.start !== "" && !$("#player").hidden) seek(t);
  showTab("script");
  if (!card) return;
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  $$("#scenes .scene-card").forEach((c) => c.classList.toggle("picked", c === card));
  $$("#timeline button").forEach((b, k) => b.classList.toggle("picked", k === i));
}
function wireCard(card) {
  card.addEventListener("input", () => {
    card.classList.add("dirty");
    card.dataset.edited = "1";
    updateRerenderLabel();
  });
  wireSceneMore(card);
  card.addEventListener("click", (e) => {
    const rw = e.target.closest("[data-rewrite]");
    if (rw) return rewriteLine(card, rw.dataset.rewrite, rw);
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    if (b.dataset.act === "edit") setEditing(card, !card.classList.contains("editing"));
    if (b.dataset.act === "up" || b.dataset.act === "down") moveScene(card, b.dataset.act === "up" ? -1 : 1);
    if (b.dataset.act === "dup") duplicateScene(card);
    if (b.dataset.act === "delete") {
      if ($$("#scenes .scene-card:not(.removed)").length <= 1) return toast("A video needs at least one scene", true);
      setEditing(card, false);
      card.classList.add("removed", "dirty");
      updateRerenderLabel();
    }
    if (b.dataset.act === "undo") {
      card.classList.remove("removed");
      if (!card.dataset.edited) card.classList.remove("dirty");
      updateRerenderLabel();
    }
  });
  // Double-click the text to start editing; Escape finishes.
  card.addEventListener("dblclick", (e) => e.target.matches(".f-vo, .f-headline") && !card.classList.contains("removed") && setEditing(card, true, e.target));
  card.addEventListener("keydown", (e) => e.key === "Escape" && card.classList.contains("editing") && setEditing(card, false));
  const ta = $(".f-vo", card);
  const fit = () => ((ta.style.height = "auto"), (ta.style.height = ta.scrollHeight + "px"));
  ta.addEventListener("input", fit);
  requestAnimationFrame(fit);
  $(".scene-time", card).addEventListener("click", () => seek(Number(card.dataset.start)));
}
// ---------- scene editor: type, page, part of the page, extra time, order, AI rewrite ----------
const TYPE_CHOICES = ["browser", "focus", "split", "montage", "statement", "phone"];
const WEB_TYPES = new Set(["browser", "focus", "split", "montage"]);
let captureOf = { id: "", pages: [], mobile: false };
// The captured pages and their parts, for the page pickers (loaded once per video).
async function loadCapture(id) {
  if (captureOf.id === id) return captureOf;
  const c = await api(`/output/${encodeURIComponent(id)}/capture.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const pages = (c?.pages || []).map((p) => {
    let name = p.title?.split(/\s[|·–—-]\s/)[0]?.trim() || "";
    try { const u = new URL(p.url); name = u.pathname === "/" ? "Home page" : name || u.pathname; } catch {}
    return { id: p.id, name, parts: p.sections.filter((x) => x.kind !== "header" && x.kind !== "footer").map((x, k) => (x.heading || `Part ${k + 1}`).slice(0, 60)) };
  });
  captureOf = { id, pages, mobile: !!c?.mobile };
  return captureOf;
}
const optionList = (list, cur) => list.map(([v, label]) => `<option value="${esc(v)}"${String(v) === String(cur) ? " selected" : ""}>${esc(label)}</option>`).join("");
function partOptions(pageId, cur) {
  const page = captureOf.pages.find((p) => p.id === pageId) || captureOf.pages[0];
  return optionList((page?.parts || []).map((name, k) => [k, name]), cur);
}
function sceneMore(s) {
  const pickType = TYPE_CHOICES.includes(s.type);
  const types = TYPE_CHOICES.filter((t) => t !== "phone" || captureOf.mobile).map((t) => [t, TYPE_LABEL[t]]);
  const web = WEB_TYPES.has(s.type) && captureOf.pages.length;
  return `<div class="scene-more">
    <div class="rw" role="group" aria-label="Rewrite the narration with AI"><span>Rewrite</span>
      <button type="button" class="chip" data-rewrite="shorter">Shorter</button><button type="button" class="chip" data-rewrite="punchier">Punchier</button><button type="button" class="chip" data-rewrite="plainer">Plainer</button>
    </div>
    <div class="sm-grid">
      ${pickType ? `<label class="field"><span class="label">Scene</span><select class="f-type">${optionList(types, s.type)}</select></label>` : ""}
      <label class="field f-page-wrap"${web ? "" : " hidden"}><span class="label">Page</span><select class="f-page">${optionList(captureOf.pages.map((p) => [p.id, p.name]), s.page)}</select></label>
      <label class="field f-part-wrap"${web ? "" : " hidden"}><span class="label">Part of the page</span><select class="f-part">${partOptions(s.page, s.section ?? 0)}</select></label>
      <label class="field"><span class="label">Extra time</span><select class="f-hold">${optionList([[0, "As narrated"], [1, "+1 second"], [2, "+2 seconds"], [3, "+3 seconds"]], s.hold || 0)}</select></label>
      ${s.type === "outro" ? `<label class="field"><span class="label">Button text</span><input class="f-cta" maxlength="30" value="${esc(s.cta || "")}" placeholder="For example: Try it free"></label>` : ""}
    </div>
    <div class="sm-acts">
      <button type="button" class="btn sm ghost" data-act="up">Move up</button>
      <button type="button" class="btn sm ghost" data-act="down">Move down</button>
      <button type="button" class="btn sm ghost" data-act="dup">Duplicate</button>
    </div>
  </div>`;
}
function wireSceneMore(card) {
  const type = $(".f-type", card), page = $(".f-page", card), part = $(".f-part", card);
  type?.addEventListener("change", () => {
    const web = WEB_TYPES.has(type.value) && captureOf.pages.length;
    $(".f-page-wrap", card).hidden = $(".f-part-wrap", card).hidden = !web;
    $(".scene-type", card).textContent = TYPE_LABEL[type.value] || type.value;
  });
  page?.addEventListener("change", () => (part.innerHTML = partOptions(page.value, 0)));
}
function renumber() {
  $$("#scenes .scene-card").forEach((c, i) => ($(".scene-num", c).textContent = String(i + 1).padStart(2, "0")));
}
function moveScene(card, dir) {
  const sib = dir < 0 ? card.previousElementSibling : card.nextElementSibling;
  if (!sib) return;
  dir < 0 ? sib.before(card) : sib.after(card);
  $("#scenes").dataset.moved = "1";
  card.classList.add("dirty");
  renumber();
  updateRerenderLabel();
  card.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
function duplicateScene(card) {
  const copy = card.cloneNode(true);
  copy.dataset.from = card.dataset.from || card.dataset.id;
  copy.dataset.new = "1";
  copy.dataset.id = `new-${Date.now()}`;
  copy.dataset.start = "";
  copy.classList.add("dirty");
  // cloned selects keep their markup but not their current choice
  $$("select", card).forEach((sel, k) => ($$("select", copy)[k].value = sel.value));
  card.after(copy);
  wireCard(copy);
  renumber();
  updateRerenderLabel();
  setEditing(copy, true);
}
// AI rewrite of one line; the result replaces the text and can be edited further.
async function rewriteLine(card, how, btn) {
  const ta = $(".f-vo", card);
  const text = ta.value.trim();
  if (!text) return toast("This scene has no narration to rewrite", true);
  $$("[data-rewrite]", card).forEach((b) => (b.disabled = true));
  btn.classList.add("loading");
  const r = await api(`/api/jobs/${current}/rewrite`, { method: "POST", body: JSON.stringify({ text, how, headline: $(".f-headline", card).value }) });
  const j = await r.json().catch(() => ({}));
  $$("[data-rewrite]", card).forEach((b) => (b.disabled = false));
  btn.classList.remove("loading");
  if (!r.ok) return toast(j.error || "Couldn't rewrite that line. Try again.", true);
  card.dataset.before = card.dataset.before || text;
  ta.value = j.text;
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  toast("Rewritten. Edit it further or press Undo with Ctrl/Cmd+Z.");
}

const ICON = {
  edit: '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M11.2 2.2a1.6 1.6 0 0 1 2.3 2.3L5.6 12.4 2.5 13.5l1.1-3.1z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M10 3.4l2.6 2.6" stroke="currentColor" stroke-width="1.4"/></svg>',
  done: '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  trash: '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M2.5 4.2h11M6.3 4.2V2.6h3.4v1.6M4 4.2l.7 9.2h6.6l.7-9.2M6.7 6.8v4.4M9.3 6.8v4.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
function setEditing(card, on, focusEl) {
  card.classList.toggle("editing", on);
  $$(".f-vo, .f-headline", card).forEach((f) => (f.readOnly = !on));
  const b = $('[data-act="edit"]', card);
  b.innerHTML = on ? ICON.done : ICON.edit;
  b.title = on ? "Done editing" : "Edit this scene";
  b.setAttribute("aria-pressed", String(on));
  if (on) {
    const f = focusEl || $(".f-vo", card);
    f.focus();
    f.setSelectionRange?.(f.value.length, f.value.length);
  }
}
function updateRerenderLabel() {
  syncPreviewBtn();
  const removed = $$("#scenes .scene-card.removed").length;
  const added = $$("#scenes .scene-card[data-new]:not(.removed)").length;
  const edited = $$("#scenes .scene-card[data-edited]:not(.removed):not([data-new])").length;
  const moved = $("#scenes")?.dataset.moved === "1";
  const branded = $("#scenes")?.dataset.brand === "1";
  const parts = [edited && `${edited} edited`, added && `${added} added`, removed && `${removed} removed`, moved && "reordered", branded && "new brand"].filter(Boolean);
  const review = lastJob?.status === "review";
  const b = $("#rerender");
  b.classList.toggle("tally", review);
  b.classList.toggle("ink", !review);
  b.innerHTML = review ? `Make the video${parts.length ? ` (${parts.join(", ")})` : ""} <span class="arrow">→</span>` : parts.length ? `Make a new version (${parts.join(", ")})` : "Make a new version";
}
function seek(t) {
  const p = $("#player");
  if (p.hidden || !isFinite(t)) return;
  p.currentTime = t + 0.05;
  p.play().catch(() => {});
}
function markScene() {
  const t = $("#player").currentTime;
  const cards = $$("#scenes .scene-card");
  const blocks = $$("#timeline button");
  let idx = -1;
  cards.forEach((c, i) => {
    if (Number(c.dataset.start) <= t) idx = i;
  });
  cards.forEach((c, i) => c.classList.toggle("now", i === idx));
  blocks.forEach((b, i) => b.classList.toggle("now", i === idx));
}
const fmtTime = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
// Rough, friendly time left. The server sends an estimate with each update;
// between updates the panel counts it down locally.
const baseTitle = document.title;
function fmtEta(s) {
  if (s == null) return "";
  if (s < 40) return "Almost done";
  if (s < 90) return "About 1 min left";
  return `About ${Math.round(s / 60)} min left`;
}
let etaMark = null; // { id, eta, at }
setInterval(() => {
  if (!lastJob || !(lastJob.status === "running" || lastJob.status === "queued") || lastJob.eta == null) return;
  if (!etaMark || etaMark.id !== lastJob.id) return;
  $("#eta").textContent = fmtEta(Math.max(0, etaMark.eta - (Date.now() - etaMark.at) / 1000));
}, 5000);

// Let people know when a video finishes while they're elsewhere.
function askToNotify() {
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
}
function notifyReady(j) {
  const name = j.brand?.name || j.title || "Your video";
  const msg = { done: [`${name} is ready`, "Your video has finished. Click to watch it."], review: [`The script for ${name} is ready`, "Read it, make any changes, then make the video."], failed: [`${name} couldn't be finished`, "Open Tourcut to see what happened."] }[j.status];
  if (!msg || j.stoppedAt) return; // the person stopped it themselves
  if (j.id !== current || document.hidden) {
    if ("Notification" in window && Notification.permission === "granted") {
      const n = new Notification(msg[0], { body: msg[1], tag: j.id });
      n.onclick = () => (window.focus(), openStudio(j.id), n.close());
    }
    if (j.id !== current) toast(msg[0], j.status === "failed");
  }
}

// The edited script and settings, as sent for a new version and for the preview.
const collectScenes = () =>
  $$("#scenes .scene-card:not(.removed)").map((c) => ({
    id: c.dataset.new ? undefined : c.dataset.id,
    from: c.dataset.from || undefined,
    type: $(".f-type", c)?.value || c.dataset.type,
    headline: $(".f-headline", c).value,
    voiceover: $(".f-vo", c).value,
    page: $(".f-page", c)?.value || c.dataset.page || undefined,
    section: $(".f-part", c) ? Number($(".f-part", c).value) : Number(c.dataset.section) || 0,
    hold: Number($(".f-hold", c)?.value || 0),
    ...($(".f-cta", c) ? { cta: $(".f-cta", c).value } : {}),
    ...(c.dataset.still ? { still: true } : {}),
    ...(c.dataset.noPointer ? { noPointer: true } : {}),
  }));
const collectOptions = () => ({
  voice: $("#rr-voice").value, voiceFx: $("#rr-fx").value, format: $("#rr-format").value, style: $("#rr-style").value, music: $("#rr-music").value, tone: $("#rr-tone").value,
  resolution: $("#rr-resolution").value, speed: Number($("#rr-speed").value), captions: $("#rr-captions").value !== "off",
  captionStyle: $("#rr-captions").value === "off" ? "pill" : $("#rr-captions").value, sfx: $("#rr-sfx").value === "true",
});

// ---------- ask AI ----------
// A change written in plain words ("shorter", "calmer voice", "square") is applied to the
// script cards and the Style settings, like hand edits: nothing is made until the person
// makes the new version, and Undo puts back what the AI changed.
const AI_FIELDS = { voice: "#rr-voice", voiceFx: "#rr-fx", tone: "#rr-tone", music: "#rr-music", style: "#rr-style", format: "#rr-format", speed: "#rr-speed", captions: "#rr-captions", sfx: "#rr-sfx", resolution: "#rr-resolution" };
document.getElementById("rr-format").addEventListener("change", syncFormatHint);
const AI_SETTING_NAME = { voice: "voice", voiceFx: "voice style", tone: "tone", music: "music", style: "editing", format: "format", speed: "voice pace", captions: "captions", sfx: "sound effects", resolution: "sharpness" };
let aiUndo = null;
function setCard(card, f) {
  // Picture changes: the kind of shot, which part of the site, still picture, no pointer.
  if (f.type != null && $(".f-type", card)) {
    $(".f-type", card).value = f.type;
    $(".f-type", card).dispatchEvent(new Event("change"));
  }
  if (f.page != null && $(".f-page", card)) {
    $(".f-page", card).value = f.page;
    $(".f-page", card).dispatchEvent(new Event("change"));
  }
  if (f.section != null && $(".f-part", card)) $(".f-part", card).value = String(f.section);
  for (const k of ["still", "noPointer"]) if (f[k] != null) f[k] ? (card.dataset[k] = "1") : delete card.dataset[k];
  if (f.voiceover != null) $(".f-vo", card).value = f.voiceover;
  if (f.headline != null) $(".f-headline", card).value = f.headline;
  if (f.hold != null) $(".f-hold", card).value = String(f.hold);
  if (f.removed != null) card.classList.toggle("removed", f.removed);
  const ta = $(".f-vo", card);
  ta.style.height = "auto";
  ta.style.height = ta.scrollHeight + "px";
}
async function askAI() {
  const request = $("#ai-ask").value.trim();
  if (!request || !current) return $("#ai-ask").focus();
  const cards = $$("#scenes .scene-card:not(.removed)");
  const btn = $("#ai-apply");
  btn.disabled = true;
  btn.textContent = "Working…";
  $("#ai-note").textContent = "";
  $("#ai-note").classList.remove("bad");
  const slow = setTimeout(() => ($("#ai-note").textContent = "The AI is busy right now, so this is taking a little longer…"), 10000);
  try {
    const settings = Object.fromEntries(Object.entries(AI_FIELDS).map(([k, sel]) => [k, $(sel).value]));
    // The moment the person is looking at in the player, so "this shot" can be found.
    const at = $("#player").src && $("#player").currentTime > 0 ? $("#player").currentTime : null;
    const r = await api(`/api/jobs/${current}/ai-edit`, { method: "POST", body: JSON.stringify({ request, scenes: collectScenes(), settings, at }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Couldn't do that. Try again.");
    clearTimeout(slow);
    if (!j.scenes.length && !Object.keys(j.settings).length) {
      $("#ai-note").textContent = j.cantDo || j.summary || "Nothing to change for that. Try saying it another way.";
      return;
    }
    // what to put back on Undo
    aiUndo = {
      cards: j.scenes.map((c) => {
        const card = cards[c.n - 1];
        return { card, was: { voiceover: $(".f-vo", card).value, headline: $(".f-headline", card).value, hold: $(".f-hold", card).value, removed: false, dirty: card.classList.contains("dirty"), edited: card.dataset.edited, type: $(".f-type", card)?.value, page: $(".f-page", card)?.value, section: $(".f-part", card)?.value, still: !!card.dataset.still, noPointer: !!card.dataset.noPointer } };
      }),
      settings: Object.fromEntries(Object.keys(j.settings).map((k) => [k, $(AI_FIELDS[k]).value])),
    };
    for (const c of j.scenes) {
      const card = cards[c.n - 1];
      if (!card) continue;
      setEditing(card, false);
      setCard(card, { ...c, removed: c.remove ? true : undefined });
      card.classList.add("dirty");
      if (!c.remove) card.dataset.edited = "1";
    }
    for (const [k, v] of Object.entries(j.settings)) $(AI_FIELDS[k]).value = v;
    updateRerenderLabel();
    const what = Object.keys(j.settings).map((k) => AI_SETTING_NAME[k]);
    $("#ai-note").innerHTML = `${esc(j.summary)}${what.length ? ` <span class="muted">(Changed ${esc(what.join(", "))} in Style.)</span>` : ""}${j.cantDo ? ` <span class="muted">${esc(j.cantDo)}</span>` : ""} <button type="button" class="linkish" id="ai-undo">Undo</button>`;
    $("#ai-undo").onclick = undoAI;
    $("#ai-ask").value = "";
    if (j.scenes.length) showTab("script");
    // Picture fixes can't be checked by reading the script: the new version is made right away.
    if (j.picture) {
      $("#ai-note").innerHTML = `${esc(j.summary)}. <span class="muted">Making a new version with the fix.</span>`;
      aiUndo = null;
      await rerender();
    }
  } catch (e) {
    $("#ai-note").textContent = e.message;
    $("#ai-note").classList.add("bad");
  } finally {
    clearTimeout(slow);
    btn.disabled = false;
    btn.textContent = "Apply";
  }
}
function undoAI() {
  if (!aiUndo) return;
  for (const { card, was } of aiUndo.cards) {
    if (!card.isConnected) continue;
    setCard(card, was);
    card.classList.toggle("dirty", was.dirty);
    if (was.edited) card.dataset.edited = was.edited;
    else card.removeAttribute("data-edited");
  }
  for (const [k, v] of Object.entries(aiUndo.settings)) $(AI_FIELDS[k]).value = v;
  aiUndo = null;
  updateRerenderLabel();
  $("#ai-note").textContent = "Put back as it was";
}
function initAI() {
  $("#ai-apply").addEventListener("click", askAI);
  $("#ai-ask").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) (e.preventDefault(), askAI());
  });
}

// ---------- brand kit ----------
// Name, accent colour and logo for this video (instead of what was read from the site),
// saved straight away so the preview shows them; used by the next version.
let brandJobId = "";
async function renderBrand(job) {
  if (brandJobId === job.id) return;
  brandJobId = job.id;
  const kit = job.brandKit || {};
  const site = job.brand || {};
  $("#bk-name").value = kit.name || "";
  $("#bk-name").placeholder = site.name || "";
  const accent = kit.accent || site.colors?.accent || "#ff488b";
  $("#bk-accent").value = /^#[0-9a-f]{6}$/i.test(accent) ? accent : "#ff488b";
  $("#bk-accent-hex").value = $("#bk-accent").value;
  showLogo(job.id, kit.logo || site.logo);
  $("#bk-logo-reset").hidden = !kit.logo;
  const saved = await api("/api/me/brand-kit").then((r) => r.json()).catch(() => ({}));
  $("#bk-fornew").checked = !!saved.kit;
}
function showLogo(id, file) {
  const img = $("#bk-logo-img");
  img.hidden = !file;
  $("#bk-logo-none").hidden = !!file;
  if (file) img.src = `/output/${encodeURIComponent(id)}/${encodeURIComponent(file)}`;
}
async function saveBrand(patch, boxChanged = false) {
  if (!current) return;
  // The saved kit is updated while the box is ticked, and removed only by unticking it.
  const forNew = $("#bk-fornew").checked || boxChanged ? { forNew: $("#bk-fornew").checked } : {};
  const r = await api(`/api/jobs/${current}/brand`, { method: "POST", body: JSON.stringify({ ...patch, ...forNew }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return toast(j.error || "Couldn't save that", true), null;
  if (lastJob) lastJob.brandKit = j.brandKit || undefined;
  $("#bk-logo-reset").hidden = !j.brandKit?.logo;
  $("#scenes").dataset.brand = "1";
  updateRerenderLabel();
  return j;
}
function initBrand() {
  let t;
  $("#bk-name").addEventListener("input", () => (clearTimeout(t), (t = setTimeout(() => saveBrand({ name: $("#bk-name").value }), 500))));
  const setAccent = (v) => {
    if (!/^#[0-9a-f]{6}$/i.test(v)) return;
    $("#bk-accent").value = $("#bk-accent-hex").value = v.toLowerCase();
    clearTimeout(t);
    t = setTimeout(() => saveBrand({ accent: v }), 300);
  };
  $("#bk-accent").addEventListener("input", (e) => setAccent(e.target.value));
  $("#bk-accent-hex").addEventListener("input", (e) => setAccent(e.target.value.startsWith("#") ? e.target.value : `#${e.target.value}`));
  $("#bk-logo-file").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    if (f.size > 1e6) return toast("That logo is too big. Use one under 1 MB.", true);
    const data = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(f); });
    const j = await saveBrand({ logo: data });
    if (j) showLogo(current, j.brandKit?.logo), toast("Logo updated. Preview it or make a new version.");
  });
  $("#bk-logo-reset").addEventListener("click", async () => {
    const j = await saveBrand({ logo: null });
    if (j) showLogo(current, lastJob?.brand?.logo);
  });
  $("#bk-fornew").addEventListener("change", (e) => {
    const want = e.target.checked;
    saveBrand({}, true).then((j) => {
      if (!j) return;
      $("#bk-fornew").checked = j.forNew;
      toast(j.forNew ? "New videos will use this colour and logo" : want ? "Pick a colour or upload a logo first" : "New videos will use each site's own look", want && !j.forNew);
    });
  });
}

// ---------- live preview of edits ----------
// Draws the edited script with the video's own engine, right in the player, before a new
// version is made. No sound; edited lines are timed from their length.
const preview = { on: false, raf: 0, t: 0, dur: 0, playing: false, win: null, last: 0 };
function previewable() {
  return !!lastJob && lastJob.status === "done" && ($$(".scene-card.dirty").length > 0 || $("#scenes").dataset.moved === "1" || $("#scenes").dataset.brand === "1");
}
function syncPreviewBtn() {
  const b = $("#pv-open");
  if (b) b.hidden = preview.on || !previewable();
}
async function openPreview() {
  if (!current) return;
  const btn = $("#pv-open");
  btn.disabled = true;
  btn.textContent = "Preparing preview…";
  const r = await api(`/api/jobs/${current}/preview`, { method: "POST", body: JSON.stringify({ scenes: collectScenes(), options: collectOptions() }) });
  const tl = await r.json().catch(() => ({}));
  btn.disabled = false;
  btn.innerHTML = PV_LABEL;
  if (!r.ok) return toast(tl.error || "Couldn't preview these changes", true);
  $("#player").pause();
  const box = $("#pv");
  box.hidden = false;
  preview.on = true;
  syncPreviewBtn();
  const frame = $("#pv-frame");
  frame.style.width = `${tl.width}px`;
  frame.style.height = `${tl.height}px`;
  fitPreview(tl);
  frame.onload = async () => {
    // An empty frame can report "loaded" first; wait for the engine itself.
    if (typeof frame.contentWindow?.__init !== "function") return;
    frame.onload = null;
    preview.win = frame.contentWindow;
    await preview.win.__init({ ...tl, base: `${location.origin}/output/${encodeURIComponent(current)}/` });
    preview.dur = tl.duration;
    preview.t = 0;
    $("#pv-seek").max = String(tl.duration);
    playPreviewLoop(true);
  };
  frame.src = `/app/compositor?ts=${Date.now()}`;
}
function fitPreview(tl) {
  const box = $("#pv-stage");
  const w = box.clientWidth, maxH = Math.min(innerHeight * 0.7, w * (tl.height / tl.width));
  const k = Math.min(w / tl.width, maxH / tl.height);
  box.style.height = `${tl.height * k}px`;
  $("#pv-frame").style.transform = `translate(${(w - tl.width * k) / 2}px, 0) scale(${k})`;
}
function playPreviewLoop(on) {
  preview.playing = on;
  $("#pv-play").setAttribute("aria-label", on ? "Pause" : "Play");
  $("#pv-play").innerHTML = on ? PV_PAUSE : PV_PLAY;
  cancelAnimationFrame(preview.raf);
  if (!on) return;
  preview.last = performance.now();
  const step = (now) => {
    preview.t += (now - preview.last) / 1000;
    preview.last = now;
    if (preview.t >= preview.dur) preview.t = 0;
    drawPreview();
    preview.raf = requestAnimationFrame(step);
  };
  preview.raf = requestAnimationFrame(step);
}
function drawPreview() {
  preview.win?.__seek?.(preview.t);
  $("#pv-seek").value = String(preview.t);
  $("#pv-time").textContent = `${fmtTime(preview.t)} / ${fmtTime(preview.dur)}`;
}
function closePreview() {
  cancelAnimationFrame(preview.raf);
  preview.on = false;
  preview.win = null;
  $("#pv").hidden = true;
  $("#pv-frame").src = "about:blank";
  syncPreviewBtn();
}
const PV_LABEL = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M5 3.5v9l7-4.5z"/></svg>Preview your changes';
const PV_PLAY = '<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M5 3.5v9l7-4.5z"/></svg>';
const PV_PAUSE = '<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="4" y="3.5" width="3" height="9" rx="1"/><rect x="9" y="3.5" width="3" height="9" rx="1"/></svg>';
function initPreview() {
  $("#pv-open").innerHTML = PV_LABEL;
  $("#pv-open").addEventListener("click", openPreview);
  $("#pv-close").addEventListener("click", closePreview);
  $("#pv-play").addEventListener("click", () => playPreviewLoop(!preview.playing));
  $("#pv-seek").addEventListener("input", (e) => {
    playPreviewLoop(false);
    preview.t = Number(e.target.value);
    drawPreview();
  });
  addEventListener("resize", () => preview.on && preview.win && fitPreview({ width: parseFloat($("#pv-frame").style.width), height: parseFloat($("#pv-frame").style.height) }));
}

async function rerender() {
  if (!current) return;
  const scenes = collectScenes();
  closePreview();
  const first = lastJob?.status === "review";
  $("#rerender").disabled = true;
  if ($("#approve-big")) $("#approve-big").disabled = true;
  const r = await api(`/api/jobs/${current}/render`, {
    method: "POST",
    body: JSON.stringify({ scenes, options: collectOptions() }),
  });
  const j = await r.json();
  if (!r.ok) {
    toast(j.error, true);
    $("#rerender").disabled = false;
    if ($("#approve-big")) $("#approve-big").disabled = false;
    return;
  }
  $$(".scene-card.dirty").forEach((c) => c.classList.remove("dirty"));
  renderedKey = "";
  $("#player").pause();
  $("#scenes").dataset.brand = "";
  aiUndo = null;
  $("#ai-note").textContent = "";
  if (first) askToNotify();
  toast(first ? "Making your video" : "Making a new version with your changes");
}

// ---------- versions ----------
// The last few versions are kept; going back makes one current again, script included.
function renderVersions(job) {
  const list = job.versions || [];
  $("#versions").hidden = !(job.status === "done" && list.length > 1);
  const fmtAt = (iso) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  $("#ver-list").innerHTML = list
    .map((v, i) => `<li><span>Version ${list.length - i}<small>${esc(fmtAt(v.at))} · ${fmtTime(v.duration || 0)}</small></span>${
      v.v === job.version ? `<span class="ver-now">Showing</span>` : `<button type="button" class="btn sm" data-restore="${v.v}">Go back to this</button>`
    }</li>`)
    .join("");
}
function initVersions() {
  const pop = $("#ver-pop"), btn = $("#ver-btn");
  const close = () => ((pop.hidden = true), btn.setAttribute("aria-expanded", "false"));
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
    btn.setAttribute("aria-expanded", String(!pop.hidden));
  });
  pop.addEventListener("click", async (e) => {
    e.stopPropagation();
    const b = e.target.closest("[data-restore]");
    if (!b || !current) return;
    if ($$(".scene-card.dirty").length && !confirm("Going back replaces the edits you haven't made into a version yet. Go back anyway?")) return;
    b.disabled = true;
    b.textContent = "Going back…";
    const r = await api(`/api/jobs/${current}/versions/${b.dataset.restore}/restore`, { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      b.disabled = false;
      b.textContent = "Go back to this";
      return toast(j.error || "Couldn't go back to that version", true);
    }
    close();
    $$(".scene-card.dirty").forEach((c) => c.classList.remove("dirty"));
    renderedKey = "";
    lastJob = null;
    update(j);
    toast("Back to the earlier version, with its script");
  });
  document.addEventListener("click", close);
  document.addEventListener("keydown", (e) => e.key === "Escape" && !pop.hidden && (close(), btn.focus()));
}

// ---------- library ----------
let galleryTimer = null;
// How much of this person's space their videos use.
const fmtGB = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
async function loadStorage() {
  const st = await (await api("/api/me/storage")).json().catch(() => null);
  if (!st || !st.limit) return ($("#lib-storage").hidden = true);
  const pct = Math.min(100, (st.used / st.limit) * 100);
  $("#lib-storage").hidden = false;
  $("#lib-storage").classList.toggle("full", pct >= 90);
  $("#lib-storage-text").textContent = `${fmtGB(st.used)} of ${fmtGB(st.limit)} used`;
  $("#lib-storage-bar").style.width = `${pct}%`;
}
// ---------- share ----------
function renderShare(share) {
  $("#share-on").checked = !!share;
  $("#share-links").hidden = !share;
  $("#share-off-note").hidden = !!share;
  $("#share-btn").classList.toggle("on", !!share);
  if (!share) return;
  $("#share-open").href = `${location.origin}/v/${share.token}`;
  const fmt = lastJob?.options?.format || "16:9";
  const ratio = { "9:16": "177.78%", "1:1": "100%" }[fmt] || "56.25%";
  $("#share-url").value = `${location.origin}/v/${share.token}`;
  $("#share-embed").value = `<div style="position:relative;padding-top:${ratio}"><iframe src="${location.origin}/embed/${share.token}" style="position:absolute;inset:0;width:100%;height:100%;border:0" allow="fullscreen" title="${esc(lastJob?.brand?.name || "Video")}"></iframe></div>`;
}
function initShare() {
  $("#share-btn").addEventListener("click", (e) => (e.stopPropagation(), ($("#share-pop").hidden = !$("#share-pop").hidden)));
  $("#share-pop").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => ($("#share-pop").hidden = true));
  $("#share-on").addEventListener("change", async (e) => {
    const on = e.target.checked;
    const r = await api(`/api/jobs/${current}/share`, { method: "POST", body: JSON.stringify({ on }) });
    const j = await r.json();
    if (!r.ok) {
      e.target.checked = !on;
      return toast(j.error, true);
    }
    if (lastJob) lastJob.share = j.share;
    renderShare(j.share);
    toast(on ? "Link ready to share" : "Sharing is off. The old link no longer works.");
  });
  $$("#share-pop [data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const f = $(`#${b.dataset.copy}`);
      try {
        await navigator.clipboard.writeText(f.value);
      } catch {
        f.select();
        document.execCommand("copy");
      }
      b.textContent = "Copied";
      setTimeout(() => (b.textContent = "Copy"), 1500);
    }),
  );
}
let seenStatus = null; // id -> status from the last refresh
async function loadGallery() {
  const list = await (await api("/api/jobs")).json();
  if (seenStatus) for (const j of list) if (/running|queued/.test(seenStatus.get(j.id) || "") && /done|failed|review/.test(j.status)) notifyReady(j);
  seenStatus = new Map(list.map((j) => [j.id, j.status]));
  loadStorage().catch(() => {});
  $("#empty").hidden = list.length > 0;
  $("#lib-count").textContent = list.length ? String(list.length) : "";
  $("#gallery").innerHTML = list
    .map((j) => {
      let host = j.url;
      try {
        host = new URL(j.url).hostname.replace(/^www\./, "");
      } catch {}
      const name = j.brand?.name || j.title || host;
      const thumb = j.video ? `/output/${j.id}/thumb.jpg?v=${j.version}` : j.shots?.[0] ? `/output/${j.id}/${j.shots[0]}` : "";
      const left = j.eta != null && j.eta >= 40 ? ` · ~${Math.max(1, Math.round(j.eta / 60))} min` : "";
      const state =
        j.status === "running" ? [`Making ${Math.round((j.progress || 0) * 100)}%${left}`, "busy"]
        : j.status === "queued" ? [`Up next${left}`, "busy"]
        : j.status === "review" ? ["Script ready to check", "review"]
        : j.status === "failed" ? ["Couldn't finish", "failed"]
        : j.status === "stopped" ? ["Stopped", "stopped"]
        : [`${j.duration ? fmtTime(j.duration) : ""} · ${j.options?.format || ""} · ${new Date(j.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`.replace(/^ · /, ""), ""];
      return `<a class="item ${state[1]}" href="/app/v/${j.id}" data-id="${j.id}">
        <span class="it-check" aria-hidden="true"></span>
        <span class="it-thumb" style="${thumb ? `background-image:url('${thumb}')` : ""}"></span>
        <span class="it-text"><b>${esc(name)}</b><small>${esc(state[0])}</small></span>
      </a>`;
    })
    .join("");
  $$("#gallery .item").forEach((c) =>
    c.addEventListener("click", (e) => {
      if (picking) return (e.preventDefault(), togglePick(c.dataset.id));
      if (e.metaKey || e.ctrlKey || e.shiftKey) return; // let people open it in a new tab
      e.preventDefault();
      openStudio(c.dataset.id);
    }),
  );
  // Selection survives the list refreshing; videos that are gone drop out of it.
  readyIds = new Set(list.filter((j) => j.video && !/running|queued/.test(j.status)).map((j) => j.id));
  const ids = new Set(list.map((j) => j.id));
  for (const id of [...picked]) if (!ids.has(id)) picked.delete(id);
  $("#lib-select").hidden = !list.length;
  if (!list.length && picking) setPicking(false);
  markActive();
  $("#lib-search-box").hidden = list.length < 6;
  filterLib();
  clearTimeout(galleryTimer);
  if (list.some((j) => j.status === "running" || j.status === "queued")) galleryTimer = setTimeout(loadGallery, 4000);
}

// Narrow the list of videos to the ones matching what was typed.
function filterLib() {
  const box = $("#lib-search-box");
  const q = box.hidden ? "" : $("#lib-search").value.trim().toLowerCase();
  let shown = 0;
  $$("#gallery .item").forEach((c) => {
    const hit = !q || c.textContent.toLowerCase().includes(q);
    c.hidden = !hit;
    if (hit) shown++;
  });
  $("#lib-none").hidden = !q || shown > 0;
  syncPicks();
}

// ---------- select mode: tick several videos, then download or delete them together ----------
let picking = false, readyIds = new Set();
const picked = new Set();
function setPicking(on) {
  picking = on;
  if (!on) picked.clear();
  $("#library").classList.toggle("picking", on);
  $("#lib-bar").hidden = !on;
  $("#lib-select").textContent = on ? "Done" : "Select";
  $("#lib-select").setAttribute("aria-pressed", String(on));
  syncPicks();
}
function togglePick(id) {
  picked.has(id) ? picked.delete(id) : picked.add(id);
  syncPicks();
}
function syncPicks() {
  const items = $$("#gallery .item");
  for (const c of items) {
    const on = picked.has(c.dataset.id);
    c.classList.toggle("picked", on);
    if (picking) (c.setAttribute("role", "checkbox"), c.setAttribute("aria-checked", String(on)));
    else (c.removeAttribute("role"), c.removeAttribute("aria-checked"));
  }
  if (!picking) return;
  const shown = items.filter((c) => !c.hidden);
  const n = picked.size;
  const all = $("#lib-all");
  all.checked = shown.length > 0 && shown.every((c) => picked.has(c.dataset.id));
  all.indeterminate = n > 0 && !all.checked;
  $("#lib-sel-count").textContent = n ? `${n} selected` : "Select all";
  const ready = [...picked].filter((id) => readyIds.has(id)).length;
  $("#lib-dl").disabled = !ready;
  $("#lib-del").disabled = !n;
  // How many of the selected can actually be downloaded, when that's not all of them.
  $("#lib-dl").title = ready < n ? `${ready} of ${n} are ready to download` : "Download the selected videos";
}
function initPicking() {
  $("#lib-select").addEventListener("click", () => setPicking(!picking));
  // "Select all" means every video in view (all of them, or the ones matching the search).
  $("#lib-all").addEventListener("change", (e) => {
    const shown = $$("#gallery .item").filter((c) => !c.hidden).map((c) => c.dataset.id);
    for (const id of shown) e.target.checked ? picked.add(id) : picked.delete(id);
    syncPicks();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && picking) setPicking(false); });
  $("#lib-dl").addEventListener("click", () => {
    const ids = [...picked].filter((id) => readyIds.has(id));
    if (!ids.length) return;
    const left = picked.size - ids.length;
    // The browser downloads it in the background; the page stays where it is.
    const a = document.createElement("a");
    a.href = ids.length === 1 ? `/api/jobs/${ids[0]}/export?kind=mp4` : `/api/jobs-batch/download?ids=${ids.join(",")}`;
    a.download = "";
    document.body.append(a);
    a.click();
    a.remove();
    toast(`${ids.length > 1 ? `Downloading ${ids.length} videos as one file` : "Downloading the video"}${left ? `. ${left} still being made ${left > 1 ? "were" : "was"} left out` : ""}.`);
  });
  $("#lib-del").addEventListener("click", async () => {
    const ids = [...picked];
    if (!ids.length) return;
    if (!confirm(ids.length > 1 ? `Delete ${ids.length} videos? This can't be undone.` : "Delete this video? This can't be undone.")) return;
    $("#lib-del").disabled = true;
    const r = await api("/api/jobs-batch/delete", { method: "POST", body: JSON.stringify({ ids }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return (toast(j.error || "Couldn't delete those videos.", true), syncPicks());
    if (ids.includes(current)) showCreate();
    setPicking(false);
    await loadGallery();
    toast(`${j.deleted} video${j.deleted === 1 ? "" : "s"} deleted${j.busy ? `. ${j.busy} still being made ${j.busy > 1 ? "were" : "was"} kept` : ""}.`, !!j.busy && !j.deleted);
  });
}

let toastTimer = null;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast ${bad ? "bad" : ""}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

init();

// ---------- feedback ----------
const fb = { shots: [], withVideo: false };
function openFeedback(withVideo) {
  fb.withVideo = !!(withVideo && current);
  fb.hasFrame = fb.withVideo && !!lastJob?.video;
  const t = $("#player").currentTime || 0;
  $("#fb-at").textContent = `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
  $("#fb-frame-row").hidden = !fb.hasFrame;
  $("#fb-status").textContent = "";
  $("#fb-status").classList.remove("bad");
  if (fb.withVideo) $("#player").pause();
  openDrawer("feedback-drawer");
  setTimeout(() => $("#fb-message").focus(), 250);
}
function initFeedback() {
  $("#fb-kind").addEventListener("click", (e) => {
    const b = e.target.closest("[data-v]");
    if (b) $$("#fb-kind [data-v]").forEach((x) => x.classList.toggle("on", x === b));
  });
  $("#fb-file").addEventListener("change", (e) => (addShots([...e.target.files]), (e.target.value = "")));
  $("#feedback-drawer").addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (files.length) (e.preventDefault(), addShots(files));
  });
  $("#fb-shots").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rm]");
    if (b) (fb.shots.splice(Number(b.dataset.rm), 1), drawShots());
  });
  $("#fb-form").addEventListener("submit", sendFeedback);
}
// Big screenshots are shrunk in the browser so they upload quickly.
function shrink(file) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1920 / img.width);
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL("image/jpeg", 0.88));
    };
    img.onerror = () => resolve(null);
    img.src = URL.createObjectURL(file);
  });
}
async function addShots(files) {
  for (const f of files) {
    if (fb.shots.length >= 3) return toast("You can add up to 3 screenshots", true);
    if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { toast("That isn't a picture we can use", true); continue; }
    const url = await shrink(f);
    if (url) fb.shots.push(url);
    drawShots();
  }
}
function drawShots() {
  $("#fb-shots").innerHTML = fb.shots.map((s, i) => `<span class="fb-shot"><img src="${s}" alt="Screenshot ${i + 1}"><button type="button" data-rm="${i}" aria-label="Remove screenshot ${i + 1}">×</button></span>`).join("");
  $("#fb-add").hidden = fb.shots.length >= 3;
}
async function sendFeedback(e) {
  e.preventDefault();
  const message = $("#fb-message").value.trim();
  const status = $("#fb-status");
  if (message.length < 3) return (status.textContent = "Tell us a little more first.", status.classList.add("bad"));
  const btn = $("#fb-send");
  btn.disabled = true;
  status.classList.remove("bad");
  status.textContent = "Sending…";
  try {
    await api("/api/feedback", {
      method: "POST",
      body: JSON.stringify({
        kind: $("#fb-kind .on")?.dataset.v || "other",
        message,
        shots: fb.shots,
        page: location.pathname,
        jobId: fb.withVideo ? current : undefined,
        attachFrame: fb.hasFrame && $("#fb-frame").checked,
        at: $("#player").currentTime || 0,
      }),
    });
    $("#fb-message").value = "";
    fb.shots = [];
    drawShots();
    closeDrawer();
    toast("Thanks! We read every message.");
  } catch (err) {
    status.textContent = err.message || "We couldn't send that. Please try again.";
    status.classList.add("bad");
  } finally {
    btn.disabled = false;
  }
}
