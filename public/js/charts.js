// Small SVG charts shared by the user and admin dashboards.
// Marks: thin columns with rounded data-ends on a flat baseline, 2px lines,
// recessive grid, hover tooltips, direct end labels. Colours come from CSS
// (--series-1/2), validated for colour-blind separation and contrast.
const NS = "http://www.w3.org/2000/svg";
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const fmtDate = (d, opts = { month: "short", day: "numeric" }) => new Date(d + (d.length === 10 ? "T00:00:00Z" : "")).toLocaleDateString(undefined, { ...opts, timeZone: "UTC" });

// ---------- tooltip ----------
let tip = null;
export function showTip(html, x, y) {
  tip ||= document.getElementById("tip");
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let left = x + 14, top = y - r.height - 10;
  if (left + r.width > innerWidth - 8) left = x - r.width - 14;
  if (top < 8) top = y + 16;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}
const hideTip = () => tip && (tip.hidden = true);

// ---------- chart helpers ----------
const svgEl = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};
// Whole-number axis with at most 4 steps.
export function niceMax(max) {
  if (max <= 4) return { top: Math.max(1, max), step: 1 };
  const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  return { top: Math.ceil(max / step) * step, step };
}
export function frame(el, maxVal) {
  el.innerHTML = "";
  const W = el.clientWidth, H = el.clientHeight;
  const pad = { l: 34, r: 12, t: 10, b: 24 };
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" }, el);
  const { top, step } = niceMax(maxVal);
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const y = (v) => pad.t + ph - (v / top) * ph;
  for (let v = 0; v <= top; v += step) {
    svgEl("line", { class: "gridline", x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }, svg);
    svgEl("text", { class: "axis-label", x: pad.l - 8, y: y(v) + 3.5, "text-anchor": "end" }, svg).textContent = v;
  }
  return { svg, W, H, pad, pw, ph, y };
}
function xLabels(f, n, xAt, dates) {
  const idx = n <= 1 ? [0] : [0, Math.floor((n - 1) / 2), n - 1];
  for (const i of idx) svgEl("text", { class: "axis-label", x: xAt(i), y: f.H - 6, "text-anchor": i === 0 ? "start" : i === n - 1 ? "end" : "middle" }, f.svg).textContent = fmtDate(dates[i]);
}

// Columns, one per day. Rounded data-end, flat on the baseline, 2px+ gaps.
export function columns(el, rows, key, label, unit = ["video", "videos"]) {
  const max = Math.max(0, ...rows.map((r) => r[key]));
  const f = frame(el, max);
  const n = rows.length, band = f.pw / n;
  const gap = Math.max(2, band * 0.28), bw = Math.max(1, band - gap);
  const x = (i) => f.pad.l + i * band + gap / 2;
  f.svg.setAttribute("aria-label", `${label}, last ${n} days`);
  const bars = rows.map((r, i) => {
    const v = r[key];
    if (!v) return null;
    const top = f.y(v), base = f.y(0), rad = Math.min(4, bw / 2, base - top);
    const d = `M${x(i)},${base} V${top + rad} Q${x(i)},${top} ${x(i) + rad},${top} H${x(i) + bw - rad} Q${x(i) + bw},${top} ${x(i) + bw},${top + rad} V${base} Z`;
    return svgEl("path", { class: "bar", d }, f.svg);
  });
  // Hit targets: the whole column, wider than the bar.
  rows.forEach((r, i) => {
    const hit = svgEl("rect", { class: "hit", x: f.pad.l + i * band, y: f.pad.t, width: band, height: f.ph }, f.svg);
    hit.addEventListener("mousemove", (e) => {
      bars.forEach((b, k) => b && b.classList.toggle("dim", k !== i));
      showTip(`<b>${fmtDate(r.date, { weekday: "short", month: "short", day: "numeric" })}</b><br>${r[key]} ${r[key] === 1 ? unit[0] : unit[1]}`, e.clientX, e.clientY);
    });
    hit.addEventListener("mouseleave", () => {
      bars.forEach((b) => b && b.classList.remove("dim"));
      hideTip();
    });
  });
  xLabels(f, n, (i) => x(i) + bw / 2, rows.map((r) => r.date));
}

// Lines for several series, with end labels, a crosshair and a tooltip.
export function lines(el, rows, series, emptyNote) {
  const max = Math.max(0, ...rows.flatMap((r) => series.map((s) => r[s.key])));
  const f = frame(el, max);
  const n = rows.length;
  const x = (i) => f.pad.l + (n === 1 ? f.pw / 2 : (i / (n - 1)) * (f.pw - 70));
  f.svg.setAttribute("aria-label", `${series.map((s) => s.label).join(" and ")}, last ${n} days`);
  if (max === 0) {
    svgEl("text", { class: "zero-note", x: f.pad.l + f.pw / 2, y: f.pad.t + f.ph / 2, "text-anchor": "middle" }, f.svg).textContent = emptyNote;
    xLabels(f, n, x, rows.map((r) => r.date));
    return;
  }
  for (const s of series) svgEl("path", { class: "line", stroke: s.color, d: rows.map((r, i) => `${i ? "L" : "M"}${x(i)},${f.y(r[s.key])}`).join(" ") }, f.svg);
  // Direct labels at the line ends, nudged apart if they'd collide.
  const ends = series.map((s) => ({ s, y: f.y(rows[n - 1][s.key]) })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 14) ends[k].y = ends[k - 1].y + 14;
  for (const e of ends) svgEl("text", { class: "end-label", x: x(n - 1) + 8, y: e.y + 4 }, f.svg).textContent = `${e.s.label} ${rows[n - 1][e.s.key]}`;
  // Crosshair.
  const cross = svgEl("line", { class: "cross", y1: f.pad.t, y2: f.pad.t + f.ph, visibility: "hidden" }, f.svg);
  const dots = series.map((s) => svgEl("circle", { class: "dot", r: 4.5, fill: s.color, visibility: "hidden" }, f.svg));
  const hit = svgEl("rect", { class: "hit", x: f.pad.l, y: f.pad.t, width: f.pw, height: f.ph }, f.svg);
  hit.addEventListener("mousemove", (e) => {
    const box = f.svg.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * f.W;
    let i = 0;
    for (let k = 1; k < n; k++) if (Math.abs(x(k) - px) < Math.abs(x(i) - px)) i = k;
    cross.setAttribute("x1", x(i));
    cross.setAttribute("x2", x(i));
    cross.setAttribute("visibility", "visible");
    series.forEach((s, k) => {
      dots[k].setAttribute("cx", x(i));
      dots[k].setAttribute("cy", f.y(rows[i][s.key]));
      dots[k].setAttribute("visibility", "visible");
    });
    showTip(`<b>${fmtDate(rows[i].date, { weekday: "short", month: "short", day: "numeric" })}</b><br>` + series.map((s) => `<span class="k" style="background:${s.color}"></span>${s.label}: ${rows[i][s.key]}`).join("<br>"), e.clientX, e.clientY);
  });
  hit.addEventListener("mouseleave", () => {
    cross.setAttribute("visibility", "hidden");
    dots.forEach((d) => d.setAttribute("visibility", "hidden"));
    hideTip();
  });
  xLabels(f, n, x, rows.map((r) => r.date));
}

export function table(rows, cols) {
  return `<table><thead><tr>${cols.map((c) => `<th>${c.label}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td>${c.fmt ? c.fmt(r[c.key]) : r[c.key]}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
export function ranks(items, total) {
  if (!items.length) return `<p class="small muted">Nothing yet.</p>`;
  const max = Math.max(...items.map((i) => i.count));
  return `<ul class="ranks">${items.map((i) => `<li><span>${esc(i.key)}</span><span class="track"><span class="fill" style="width:${(i.count / max) * 100}%"></span></span><span class="n" title="${Math.round((i.count / total) * 100)}% of videos">${i.count}</span></li>`).join("")}</ul>`;
}

