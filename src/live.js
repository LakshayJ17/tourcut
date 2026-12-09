// Live footage: re-opens the real site and films each shot frame by frame, so the
// video shows the page as it actually behaves: scroll-triggered reveals, sticky
// headers, hover states, carousels and background videos, instead of a static
// screenshot being panned.
//
// The scroll follows exactly the same curve the compositor uses for that shot,
// so overlays (cursor, focus spotlight, punch-in zooms) stay aligned. CSS
// animations and <video> elements are slowed down to match the capture speed,
// so they play at their real pace in the final video.
import { launchSiteBrowser, isBlank } from "./blank.js";
import { chromium, devices } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";
import { gotoAndSettle, dismissOverlays } from "./capture.js";
import { guardContext } from "./net-guard.js";

const T = 0.6; // transition overlap (must match the compositor)
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const range = (t, a, b) => clamp((t - a) / (b - a));
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeInOutSine = (t) => -(Math.cos(Math.PI * t) - 1) / 2;
const easeInOutQuart = (t) => (t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2);

// Same curves as compositor/index.html (scrollAt in each scene type).
export function scrollCurve(s, dyn) {
  const [s0, s1] = s.scroll || [0, 0];
  const d = s.dur;
  switch (s.type) {
    case "focus":
      return (lt) => lerp(s0, s1, easeInOutCubic(range(lt, 0, d * 0.35)));
    case "split":
      return (lt) => lerp(s0, s1, easeInOutSine(range(lt, 0.6, d)));
    case "phone":
      return (lt) => lerp(s0, s1, (dyn ? easeInOutQuart : easeInOutSine)(range(lt, 0.7, d)));
    case "browser": {
      const act = s.action && s.actionAt ? s.actionAt : null;
      const punch = dyn && !!s.focal && !act;
      const bt = s.beat || {};
      const end = bt.settle != null ? (act ? Math.min(bt.settle, Math.max(0.8, d * act - 0.3)) : bt.settle) : act ? Math.max(0.8, d * act - 0.45) : punch ? d * 0.56 : Math.max(1.2, d - 0.2);
      return (lt) => lerp(s0, s1, (dyn ? easeInOutQuart : easeInOutSine)(range(lt, 0.45, end)));
    }
  }
  return null;
}
// When the compositor's cursor clicks (so the real page can show the hover state).
function clickTime(s, dyn) {
  if (!s.cursor) return null;
  if (s.beat?.click != null && !s.action) return s.beat.click;
  if (s.type === "browser" && s.action && s.actionAt) return s.dur * s.actionAt;
  if (s.type === "focus") return s.dur * 0.7;
  if (s.type === "browser") return dyn && s.focal ? s.dur * 0.8 : s.dur * 0.86;
  return null;
}

// Find the control again on the live page (by its label, nearest to where it was
// captured) and return the centre of it in viewport coordinates.
async function locate(tab, action, scrollY) {
  return tab
    .evaluate(
      ({ label, y }) => {
        const norm = (t) => (t || "").replace(/\s+/g, " ").trim().toLowerCase();
        const want = norm(label);
        let best = null, bd = Infinity;
        for (const el of document.querySelectorAll("button, [role=button], [role=tab], summary, a[href], input, textarea")) {
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) continue;
          const text = norm(el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? el.getAttribute("placeholder") || el.getAttribute("aria-label") || el.getAttribute("name") : el.innerText || el.getAttribute("aria-label") || el.getAttribute("title"));
          if (text !== want) continue;
          const d = Math.abs(r.top + scrollY - y);
          if (d < bd) (bd = d), (best = { x: r.left + r.width / 2, y: r.top + r.height / 2 });
        }
        return best;
      },
      { label: action.label, y: action.y },
    )
    .catch(() => null);
}

// Above this, a 10-second shot would take over two minutes to film.
const SLOW_FRAME_MS = 450;

export const LIVE_TYPES = new Set(["browser", "focus", "split", "phone"]);

export async function recordLive(scenes, capture, dir, { style = "dynamic", fps: FPS = 30, scale = 1, log = () => {}, onProgress = () => {} } = {}) {
  // Film sharply enough for the output resolution AND for the camera's zoom on that shot:
  // the browser window is ~90% of a 1920-wide frame (1.2 px per page px at 1080p), and a
  // punch-in or focus zoom enlarges it further. Never below the 2x of the still screenshots.
  const zoomOf = (s) => (s.type === "focus" ? 2.2 : s.type === "browser" && (s.focal || s.action) ? (dyn ? 1.55 : 1.32) : 1.05);
  const dsfFor = (s) => clamp(Math.round(1.2 * scale * zoomOf(s) * 4) / 4, 2, 3);
  const mdsf = scale >= 1.9 ? 3 : 2;
  const dyn = style === "dynamic";
  // A shot marked "still" (by the AI box or an earlier check) uses the screenshot.
  const todo = scenes.filter((s) => LIVE_TYPES.has(s.type) && !s.still && (s.type !== "phone" || capture.mobile));
  if (!todo.length) return;
  // Pages with a 3D scene (marked when the site was captured) are filmed in a browser that
  // draws 3D in software; everything else in the normal, faster one.
  const browser = await chromium.launch();
  let browser3d = null;
  const totalFrames = todo.reduce((a, s) => a + Math.ceil((s.dur + T) * FPS), 0);
  let done = 0;
  try {
    for (const s of todo) {
      const page = capture.pages.find((p) => p.id === s.page) || capture.pages[0];
      const mobile = s.type === "phone";
      // A page with a 3D scene usually has it in one part only (the top): each shot is opened
      // in the normal, faster browser first and moves to the 3D one only if its own view
      // comes out blank there.
      const may3d = mobile ? capture.mobile?.needs3d : page.needs3d;
      // Scroll-story pages are pictured as distinct screens: a place in the picture maps back
      // to where that screen is on the real page.
      const screens = mobile ? null : page.screens;
      const toDoc = (y) => { if (!screens?.length) return y; let k = screens[0]; for (const x of screens) if (x.y <= y) k = x; return k.docY + (y - k.y); };
      const curve0 = scrollCurve(s, dyn);
      const curve = (t) => toDoc(curve0(t));
      const open = async (b) => {
        const ctx = await b.newContext(
          mobile
            ? { ...devices["iPhone 13"], deviceScaleFactor: mdsf, locale: "en-US" }
            : { viewport: { width: page.width || 1440, height: page.viewportHeight || 900 }, deviceScaleFactor: dsfFor(s), locale: "en-US", colorScheme: "light" },
        );
        await guardContext(ctx);
        const tab = await ctx.newPage();
        ctx.on("page", (p) => p !== tab && p.close().catch(() => {})); // no pop-ups or new tabs
        await gotoAndSettle(tab, mobile ? capture.pages[0].url : page.url);
        await dismissOverlays(tab);
        await tab.addStyleTag({ content: "html, body { scroll-behavior: auto !important; } ::-webkit-scrollbar { display: none; }" }).catch(() => {});
        await tab.mouse.move(mobile ? 1 : (page.width || 1440) - 10, mobile ? 1 : (page.viewportHeight || 900) - 10);
        return { ctx, tab };
      };
      // Returns where the page actually is (it can't scroll past the bottom).
      const scrollIn = (tab, y) => tab.evaluate((y) => (window.scrollTo({ top: y, left: 0, behavior: "instant" }), window.scrollY), Math.round(y));
      const viewBlank = async (tab) => { const p = await tab.screenshot({ type: "jpeg", quality: 50, scale: "css" }).catch(() => null); return !p || (await isBlank(p)); };
      const outDir = path.join(dir, "live", s.id);
      let ctx = null, tab = null;
      try {
      ({ ctx, tab } = await open(browser));
      if (may3d) {
        let blank = false;
        for (const y of [curve(0), curve(s.dur + T)]) {
          await scrollIn(tab, y);
          await tab.waitForTimeout(1500);
          if (await viewBlank(tab)) { blank = true; break; }
        }
        if (blank) {
          log(`[dev] ${s.id}: this part of the page has a 3D scene; filming it with 3D drawing`);
          await ctx.close().catch(() => {});
          browser3d ??= await launchSiteBrowser(chromium);
          ({ ctx, tab } = await open(browser3d));
        }
      }
        const { width: vw, height: vh } = tab.viewportSize();
        const scrollTo = (y) => scrollIn(tab, y);
        await scrollTo(curve(0));
        await tab.waitForTimeout(1200); // let the first view's images and reveals settle
        await dismissOverlays(tab);
        // Some views take longer to draw (3D scenes, late-loading pictures): wait up to ~6 s.
        for (let tries = 0; tries < 6; tries++) {
          if (!(await viewBlank(tab))) break;
          if (tries === 0) log(`[dev] ${s.id}: the page hasn't drawn yet, waiting`);
          await tab.waitForTimeout(1000);
        }

        const cdp = await ctx.newCDPSession(tab);
        await cdp.send("Animation.enable").catch(() => {});
        await fs.rm(outDir, { recursive: true, force: true });
        await fs.mkdir(outDir, { recursive: true });
        const n = Math.ceil((s.dur + T) * FPS);
        const click = clickTime(s, dyn);
        // Cards the line talks about: the real mouse passes over each as the compositor's cursor does.
        const hovers = s.type === "browser" && !s.action ? s.hovers || [] : [];
        const hovAt = s.beat?.hover || hovers.map((_, i) => (s.beat?.move ?? s.dur * 0.58) + 0.2 + i * 1.2);
        let hi = 0;
        let hovered = false, acted = false, target = null, typing = null;
        const t0 = Date.now();
        let rate = 1;
        for (let k = 0; k < n; k++) {
          const lt = k / FPS;
          const y = curve(lt);
          const atDoc = await scrollTo(y);
          const at = atDoc - y + curve0(lt); // in the picture's terms, as the planned positions are
          if (hi < hovers.length && lt >= hovAt[hi] - 0.3) {
            const h = hovers[hi++];
            await tab.mouse.move(h.x, h.y - at, { steps: 6 }).catch(() => {});
          }
          if (click != null && !hovered && lt >= click - 0.35) {
            hovered = true;
            target = s.action ? await locate(tab, s.action, at) : null;
            const tx = target ? target.x : s.cursor.x, ty = target ? target.y : s.cursor.y - at;
            await tab.mouse.move(tx, ty, { steps: 4 }).catch(() => {});
          }
          // The real interaction: click, or click and type, and keep filming the result.
          if (s.action && !acted && click != null && lt >= click) {
            acted = true;
            const tx = target ? target.x : s.cursor.x, ty = target ? target.y : s.cursor.y - at;
            await tab.mouse.click(tx, ty).catch(() => {});
            if (s.action.kind === "input" && s.action.text)
              typing = tab.keyboard.type(s.action.text, { delay: 85 }).then(() => tab.waitForTimeout(250)).then(() => tab.keyboard.press("Enter")).catch(() => {});
          }
          // An explicit clip with scale = device pixel ratio (without it CDP returns CSS-pixel size).
          // Clip coordinates are in the document, so the clip must follow the scroll position.
          const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 92, optimizeForSpeed: true, clip: { x: 0, y: atDoc, width: vw, height: vh, scale: mobile ? mdsf : dsfFor(s) } });
          await fs.writeFile(path.join(outDir, `f${String(k).padStart(4, "0")}.jpg`), Buffer.from(shot.data, "base64"));
          // After a few frames we know how slow capture is: slow the page's own
          // animations and videos by the same factor so they play at real speed.
          if (k === 6 || k % 60 === 0) {
            const perFrame = (Date.now() - t0) / (k + 1);
            // Too slow to film smoothly (a heavy 3D page drawn without a graphics card): the
            // shot uses the still picture of the page instead, which the camera still moves over.
            if (k === 6 && perFrame > SLOW_FRAME_MS) throw new Error(`too slow to film (${Math.round(perFrame)} ms a frame)`);
            const r = clamp(1000 / FPS / perFrame, 0.05, 1);
            if (Math.abs(r - rate) > 0.05) {
              rate = r;
              await cdp.send("Animation.setPlaybackRate", { playbackRate: rate }).catch(() => {});
              await tab.evaluate((r) => document.querySelectorAll("video").forEach((v) => (v.playbackRate = Math.max(0.0625, r))), rate).catch(() => {});
            }
          }
          if (++done % 15 === 0) onProgress(done / totalFrames);
        }
        if (typing) await typing;
        // Nobody watches the footage before it's used: check it. If most of it is blank
        // (the site never drew, or went blank mid-shot), the shot uses the screenshot instead.
        // Checked every ~0.4 s: a page can go blank for a moment (a scroll story between its
        // steps), and a second of empty screen in a video looks broken.
        const every = Math.max(1, Math.round(FPS * 0.4));
        const idx = [];
        for (let k = 0; k < n; k += every) idx.push(k);
        const blank = await Promise.all(idx.map((k) => isBlank(path.join(outDir, `f${String(k).padStart(4, "0")}.jpg`))));
        const blanks = blank.filter(Boolean).length;
        const run = blank.some((b, i) => b && blank[i + 1]);
        if (run || blanks >= Math.max(2, blank.length / 3)) {
          log(`[dev] Live footage for ${s.id} goes blank (${blanks}/${blank.length} checks); using a screenshot instead`);
          delete s.live;
          await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        s.live = { dir: `live/${s.id}`, frames: n, fps: FPS };
        log(`[dev] Filmed ${s.id} (${(n / FPS).toFixed(1)}s) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      } catch (e) {
        log(`[dev] Live footage for ${s.id} failed, using a screenshot instead (${e.message.split("\n")[0].slice(0, 120)})`);
        delete s.live;
      } finally {
        await ctx?.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
    await browser3d?.close().catch(() => {});
  }
  onProgress(1);
}
