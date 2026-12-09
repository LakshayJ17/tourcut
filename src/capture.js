// Captures a real website: high-resolution desktop + mobile screenshots,
// page structure (sections, headings, CTAs), brand colors, fonts and logo.
import { launchSiteBrowser, draws3d, hasBigCanvas, canvasOnScreen, tinyGray, grayDiff, isBlank, flatShare, VIEW_MIDDLE } from "./blank.js";
import { chromium, devices } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";
import { guardContext, isPublicHost, privateAllowed } from "./net-guard.js";

const DESKTOP = { width: 1440, height: 900 };
// The browser size a site is captured and filmed at, per video shape. Tall and square
// videos show the site at a narrower width so a responsive site lays itself out for the
// frame (readable text, no empty space) instead of a shrunken desktop page. The shapes
// match the browser window the video engine draws for that format.
export const VIEWPORTS = {
  "16:9": DESKTOP,
  "9:16": { width: 640, height: 708 },
  "1:1": { width: 900, height: 648 },
};
export const viewportFor = (format) => VIEWPORTS[format] || DESKTOP;
const MAX_DESKTOP_HEIGHT = 7000; // css px (x2 DSF = 14000px image, under Chromium's 16384 limit)
const MAX_MOBILE_HEIGHT = 5000; // css px (x3 DSF = 15000px)
const MAX_STORY_SCREENS = 14; // a scroll-story page is kept as at most this many distinct screens

export async function captureSite(url, outDir, { maxPages = 3, viewport = DESKTOP, log = () => {}, onShot = () => {} } = {}) {
  await fs.mkdir(outDir, { recursive: true });
  const browser = await chromium.launch();
  let browser3d = null;
  const desktopPage = async (b) => {
    const ctx = await b.newContext({ viewport, deviceScaleFactor: 2, locale: "en-US", colorScheme: "light" });
    await guardContext(ctx);
    return ctx.newPage();
  };
  try {
    const page = await desktopPage(browser);
    let page3d = null;
    // A page with a 3D scene is captured again in a browser that can draw it.
    // A page that is opened in the 3D browser just for a few of its screens.
    const get3d = async (url) => {
      browser3d ??= await launchSiteBrowser(chromium);
      page3d ??= await desktopPage(browser3d);
      await gotoAndSettle(page3d, url);
      await dismissOverlays(page3d);
      return page3d;
    };
    const capturePage = async (_p, url, id, outDir, log) => {
      try {
        return await capturePageWith(page, url, id, outDir, log, { get3d, have: pages.map((p) => p.url) });
      } catch (e) {
        if (!e.needs3d) throw e;
        log(`[dev] ${url} has a 3D scene; capturing it with 3D drawing`);
        browser3d ??= await launchSiteBrowser(chromium);
        page3d ??= await desktopPage(browser3d);
        return { ...(await capturePageWith(page3d, url, id, outDir, log, { have: pages.map((p) => p.url) })), needs3d: true };
      }
    };

    log("Visiting your website");
    const pages = [];
    const home = await capturePage(page, url, "p0", outDir, log);
    onShot(home.image);
    const fontFiles = await saveBrandFonts(page, home.fonts, outDir, log).catch(() => []);

    // Visit a couple of key internal pages (features, pricing, ...) for richer footage.
    pages.push(home);
    const candidates = rankInternalLinks(home.navLinks, home.url);
    for (const link of candidates) {
      if (pages.length >= maxPages) break;
      try {
        log(`Looking at the ${String(link.text || "next").slice(0, 40)} page`);
        const p = await capturePage(page, link.href, `p${pages.length}`, outDir, log);
        // A menu link that lands back on a page we already have (a redirect) adds nothing.
        if (pages.some((q) => samePage(q.url, p.url))) { log(`[dev] ${link.href} lands on ${p.url}, already captured; skipped`); continue; }
        p.label = link.text;
        pages.push(p);
        onShot(p.image);
      } catch (e) {
        log(`[dev] Skipped ${link.href}: ${e.message.split("\n")[0]}`);
      }
    }
    // Open one example item from a feed (a post, product, listing...): that's
    // usually where features like summaries, previews or filters actually live,
    // so the video can show them being used. Kept only if there's something to use.
    try {
      const origin = new URL(home.url).origin;
      const item = pages
        .flatMap((p) => p.sections.filter((x) => x.kind === "feed").flatMap((x) => x.items || []))
        .map((it) => it.href)
        .find((h) => { try { return h && new URL(h, origin).origin === origin && !pages.some((p) => p.url === new URL(h, origin).href); } catch { return false; } });
      if (item) {
        log("Opening an example from your site");
        const p = await capturePage(page, new URL(item, origin).href, `p${pages.length}`, outDir, log);
        if (p.sections.some((x) => (x.controls || []).length)) {
          p.kind = "item";
          p.label = "an example item";
          pages.push(p);
          onShot(p.image);
        } else log(`[dev] Example item ${item} has nothing to interact with; not used`);
      }
    } catch (e) {
      log(`[dev] Example item skipped: ${e.message.split("\n")[0]}`);
    }
    await page.context().close();

    // Mobile capture of the home page.
    let mobile = null;
    try {
      log("Checking how it looks on a phone");
      const iphone = devices["iPhone 13"];
      const mctx = await (home.needs3d ? browser3d : browser).newContext({ ...iphone, deviceScaleFactor: 3, locale: "en-US" });
      await guardContext(mctx);
      const mpage = await mctx.newPage();
      await gotoAndSettle(mpage, home.url);
      await dismissOverlays(mpage);
      await autoScroll(mpage, MAX_MOBILE_HEIGHT);
      const h = Math.min(await mpage.evaluate(() => document.documentElement.scrollHeight), MAX_MOBILE_HEIGHT);
      const file = "mobile.jpg";
      try {
        await mpage.screenshot({
          path: path.join(outDir, file),
          type: "jpeg",
          quality: 88,
          fullPage: true,
          clip: { x: 0, y: 0, width: iphone.viewport.width, height: h },
        });
      } catch {
        log("[dev] Phone screenshot in one piece failed; capturing screen by screen");
        await gotoAndSettle(mpage, home.url);
        await dismissOverlays(mpage);
        await screenByScreen(mpage, path.join(outDir, file), h);
      }
      mobile = { image: file, width: iphone.viewport.width, height: h, viewportHeight: iphone.viewport.height, ...(home.needs3d ? { needs3d: true } : {}) };
      onShot(file);
      await mctx.close();
    } catch (e) {
      log(`[dev] Mobile capture skipped: ${e.message.split("\n")[0]}`);
    }

    for (const p of pages) for (const sec of p.sections || []) sec.bullets = (sec.bullets || []).map(dropIconLetters);
    const brand = { ...deriveBrand(home), fontFiles };
    const capture = { url: home.url, capturedAt: new Date().toISOString(), brand, pages, mobile };
    await fs.writeFile(path.join(outDir, "capture.json"), JSON.stringify(capture, null, 2));
    return capture;
  } finally {
    await browser.close();
    await browser3d?.close().catch(() => {});
  }
}

export async function gotoAndSettle(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
  await page.waitForTimeout(800);
}

// The page a screen at a time, joined into one tall picture. Fixed and sticky parts are
// hidden once photographed so they don't repeat: small ones (headers, chat buttons) after
// the first screen, big pinned panels (scroll-story pages) after the screen that shows them whole.
async function screenByScreen(page, file, height) {
  const vh = page.viewportSize()?.height || DESKTOP.height;
  const tmp = await fs.mkdtemp(path.join(path.dirname(file), ".tiles-"));
  const tiles = [];
  try {
    for (let y = 0, i = 0; y < height; y += vh, i++) {
      const top = Math.min(y, Math.max(0, height - vh));
      await page.evaluate((t) => window.scrollTo(0, t), top);
      await page.waitForTimeout(350);
      const f = path.join(tmp, `t${i}.jpg`);
      await page.screenshot({ path: f, type: "jpeg", quality: 92 });
      tiles.push({ f, cut: y - top, keep: Math.min(vh - (y - top), height - y) });
      // After each screen: small pinned parts go (they'd repeat on every screen); a big pinned
      // panel goes once it has been photographed whole, so it appears once, not on every screen.
      await page.evaluate(() => {
        for (const el of document.querySelectorAll("body *")) {
          if (el.dataset.tcHidden) continue;
          const p = getComputedStyle(el).position;
          if (p !== "fixed" && p !== "sticky") continue;
          const r = el.getBoundingClientRect();
          if (r.height >= innerHeight * 0.5) {
            // A pinned background (3D scene, video, picture) is behind the page all the way down: it stays.
            if (el.matches("canvas, video, img, picture") || (el.querySelector("canvas, video") && !el.querySelector("h1, h2, h3, p"))) continue;
            if (!(r.top >= -2 && r.bottom <= innerHeight + 2)) continue;
          }
          (el.dataset.tcHidden = "1"), el.style.setProperty("visibility", "hidden", "important");
        }
      });
    }
    // Join with ffmpeg: each tile trimmed to the part not already covered by the one before.
    const dpr = await page.evaluate(() => window.devicePixelRatio || 1);
    const parts = tiles.map((t, i) => `[${i}:v]crop=iw:${Math.round(t.keep * dpr)}:0:${Math.round(t.cut * dpr)}[c${i}]`).join(";");
    const graph = tiles.length > 1 ? `${parts};${tiles.map((_, i) => `[c${i}]`).join("")}vstack=inputs=${tiles.length}[out]` : `${parts};[c0]null[out]`;
    const { spawn } = await import("node:child_process");
    await new Promise((resolve, reject) => {
      const ff = spawn("ffmpeg", ["-v", "error", "-y", ...tiles.flatMap((t) => ["-i", t.f]), "-filter_complex", graph, "-map", "[out]", "-frames:v", "1", "-q:v", "3", file]);
      let err = "";
      ff.stderr.on("data", (d) => (err += d));
      ff.on("close", (c) => (c === 0 ? resolve() : reject(new Error(`joining screens failed: ${err.slice(0, 200)}`))));
      ff.on("error", reject);
    });
  } finally {
    await page.evaluate(() => document.querySelectorAll("[data-tc-hidden]").forEach((el) => (el.style.removeProperty("visibility"), delete el.dataset.tcHidden))).catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// Pages told as a scroll story: big panels stay pinned while a long stretch of page scrolls
// past, and what they show changes as you scroll (steps light up, words swap, a demo plays).
// A picture of the page's layout shows none of that, so these pages are taken the way a
// visitor sees them: one screen per scroll position, repeats dropped.
const isScrollStory = (page) =>
  page.evaluate(() => [...document.querySelectorAll("body *")].some((e) => {
    if (getComputedStyle(e).position !== "sticky") return false;
    const r = e.getBoundingClientRect(), c = e.parentElement?.getBoundingClientRect();
    return r.height >= innerHeight * 0.5 && !!c && c.height >= r.height * 1.8;
  })).catch(() => false);

// What a visitor reads on the current screen: its main heading, sentences and short items.
function readScreen() {
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    if (r.bottom < 40 || r.top > innerHeight - 20 || r.width < 2 || r.height < 2) return false;
    let o = 1;
    for (let a = e; a; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.visibility === "hidden" || cs.display === "none") return false;
      o *= +cs.opacity;
    }
    return o >= 0.5;
  };
  const skip = (e) => {
    if (e.closest("nav, [role=dialog], [aria-modal=true], [class*=cookie i], [id*=cookie i], [class*=consent i]")) return true;
    const edge = e.closest("header, footer");
    return !!edge && !edge.parentElement?.closest("section, article");
  };
  const txt = (e) => (e.innerText || "").replace(/\s+/g, " ").trim();
  const heads = [...document.querySelectorAll("h1, h2, h3")]
    .filter((e) => vis(e) && !skip(e) && txt(e).length > 1)
    .map((e) => ({ e, t: txt(e), fs: parseFloat(getComputedStyle(e).fontSize) || 0, r: e.getBoundingClientRect() }))
    .sort((a, b) => b.fs - a.fs || a.r.top - b.r.top);
  const h = heads[0];
  const paras = [...document.querySelectorAll("p")].filter((e) => vis(e) && !skip(e)).map(txt).filter((t) => t.length > 25 && t.length < 400);
  const bullets = [...new Set([...document.querySelectorAll("li, h4, h3")].filter((e) => vis(e) && !skip(e)).map(txt).filter((t) => t.length > 3 && t.length < 70 && t !== h?.t))].slice(0, 8);
  return {
    heading: h ? h.t.slice(0, 140) : "",
    headingTag: h ? h.e.tagName.toLowerCase() : "",
    headingBox: h ? { x: Math.round(h.r.left), y: Math.round(h.r.top), w: Math.round(h.r.width), h: Math.round(h.r.height) } : null,
    text: paras.slice(0, 4).map((t) => (/[.!?:]$/.test(t) ? t : t + ".")).join(" ").slice(0, 600),
    bullets,
    sig: [h?.t || "", ...paras.slice(0, 3), ...bullets].join("|"),
  };
}

// Returns the sections (one per distinct screen, a pinned panel's screens grouped under its
// heading) and the map from the joined picture back to the real page ({ y, docY } per screen).
async function storyByScreen(page, file, docHeight, { outDir, id, retake3d = null, log = () => {} }) {
  const vh = page.viewportSize()?.height || DESKTOP.height;
  const vw = page.viewportSize()?.width || DESKTOP.width;
  const tmp = await fs.mkdtemp(path.join(path.dirname(file), ".story-"));
  const kept = [];
  try {
    for (let y = 0, i = 0; y < docHeight && kept.length < MAX_STORY_SCREENS; y += vh, i++) {
      const top = Math.min(y, Math.max(0, docHeight - vh));
      await page.evaluate((t) => window.scrollTo(0, t), top);
      // Words often fade in as they arrive: wait until what the screen says stops changing.
      await page.waitForTimeout(500);
      let view = await page.evaluate(readScreen);
      for (let tries = 0; tries < 4; tries++) {
        await page.waitForTimeout(450);
        const again = await page.evaluate(readScreen);
        const settled = again.sig === view.sig;
        view = again;
        if (settled && view.sig) break;
      }
      const f = path.join(tmp, `t${i}.jpg`);
      await page.screenshot({ path: f, type: "jpeg", quality: 90 });
      // This screen shows the 3D scene, which this browser can't draw: take it in one that can.
      if (retake3d && (await canvasOnScreen(page))) {
        try {
          const p3 = (retake3d.page ??= await retake3d());
          await p3.evaluate((t) => window.scrollTo(0, t), top);
          await p3.waitForTimeout(1500);
          for (let tries = 0; tries < 5 && (await isBlank(await p3.screenshot({ type: "jpeg", quality: 50, scale: "css" }))); tries++) await p3.waitForTimeout(1000);
          if (i > 0) await p3.evaluate(() => { for (const el of document.querySelectorAll("body *")) { const p = getComputedStyle(el).position; if ((p === "fixed" || p === "sticky") && el.getBoundingClientRect().height < innerHeight * 0.5) el.style.setProperty("visibility", "hidden", "important"); } });
          const f3 = f.replace(/\.jpg$/, "-3d.jpg");
          await p3.screenshot({ path: f3, type: "jpeg", quality: 90 });
          // Kept only when it clearly shows more (the scene drawn, not a page still catching up).
          const [plain, drawn] = await Promise.all([flatShare(f, VIEW_MIDDLE), flatShare(f3, VIEW_MIDDLE)]);
          if (drawn < plain - 0.05) {
            await fs.rename(f3, f);
            log(`[dev] Screen at ${top}px shows a 3D scene; taken with 3D drawing`);
          }
        } catch (e) {
          log(`[dev] 3D retake at ${top}px failed: ${String(e.message).split("\n")[0].slice(0, 80)}`);
        }
      }
      const gray = await tinyGray(f);
      const last = kept.at(-1);
      // Dropped: a screen that looks and reads like the one before it, an empty screen, and a
      // pinned panel's fourth screen onwards (three are enough to show it change).
      const same = last && view.sig === last.view.sig && grayDiff(gray, last.gray) < 6;
      const run = view.heading ? kept.slice(-3).filter((k) => k.view.heading === view.heading).length : 0;
      const empty = !view.heading && !view.text && (await isBlank(f));
      if (!same && run < 3 && !empty) kept.push({ f, docY: top, view, gray });
      if (i === 0)
        await page.evaluate(() => {
          for (const el of document.querySelectorAll("body *")) {
            const p = getComputedStyle(el).position;
            if ((p === "fixed" || p === "sticky") && el.getBoundingClientRect().height < innerHeight * 0.5) (el.dataset.tcHidden = "1"), el.style.setProperty("visibility", "hidden", "important");
          }
        });
      if (top + vh >= docHeight) break;
    }
    // Joined at 1.5x (not 2x): a story page is tall, and the picture is held in memory while the video renders.
    const W = Math.round(vw * 1.5);
    const parts = kept.map((k, i) => `[${i}:v]scale=${W}:-2[c${i}]`).join(";");
    const graph = kept.length > 1 ? `${parts};${kept.map((_, i) => `[c${i}]`).join("")}vstack=inputs=${kept.length}[out]` : `${parts};[c0]null[out]`;
    const { spawn } = await import("node:child_process");
    const ff = (args) => new Promise((resolve, reject) => {
      const p = spawn("ffmpeg", ["-v", "error", "-y", ...args]);
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (c) => (c === 0 ? resolve() : reject(new Error(`joining screens failed: ${err.slice(0, 200)}`))));
      p.on("error", reject);
    });
    await ff([...kept.flatMap((k) => ["-i", k.f]), "-filter_complex", graph, "-map", "[out]", "-frames:v", "1", "-q:v", "3", file]);
    // Screen-sized pictures for a script writer that looks at the site.
    const shots = [];
    for (const [n, k] of kept.slice(0, 6).entries()) {
      const f = `${id}-shot${n}.jpg`;
      await ff(["-i", k.f, "-vf", `scale=${vw}:-2`, "-q:v", "5", path.join(outDir, f)]);
      shots.push({ file: f, y: n * vh });
    }
    // Sections: consecutive screens with the same heading are one section.
    const sections = [];
    kept.forEach((k, i) => {
      const prev = sections.at(-1);
      if (prev && k.view.heading && prev.heading === k.view.heading) {
        prev.h += vh;
        prev.bullets = [...new Set([...prev.bullets, ...k.view.bullets])].slice(0, 8);
        if (!prev.text) prev.text = k.view.text;
        return;
      }
      const { sig, ...v } = k.view;
      sections.push({ y: i * vh, h: vh, x: 0, w: vw, kind: i === 0 ? "hero" : "content", ...v,
        headingBox: v.headingBox ? { ...v.headingBox, y: v.headingBox.y + i * vh } : null, items: [], controls: [], itemNoun: "", hint: "story" });
    });
    // A screen with nothing to read (a logo wall, the very bottom) stays in the picture but isn't a section to show.
    return { sections: sections.filter((x, i) => i === 0 || x.heading || x.text), screens: kept.map((k, i) => ({ y: i * vh, docY: k.docY })), height: kept.length * vh, shots };
  } finally {
    await page.evaluate(() => document.querySelectorAll("[data-tc-hidden]").forEach((el) => (el.style.removeProperty("visibility"), delete el.dataset.tcHidden))).catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

async function capturePageWith(page, url, id, outDir, log, { get3d = null, have = [] } = {}) {
  const view = page.viewportSize() || DESKTOP;
  await gotoAndSettle(page, url);
  // A link that lands on a page already taken (a redirect) is dropped before any work.
  if (have.some((u) => samePage(u, page.url()))) throw Object.assign(new Error(`lands on ${page.url()}, already captured`), { duplicate: true });
  // A 3D scene this browser can't draw: the page is taken again in one that can. A scroll
  // story is the exception: it stays here (fast), and only its screens showing the scene
  // are retaken with 3D drawing.
  const missing3d = !draws3d(page.context().browser()) && (await hasBigCanvas(page));
  const story = await isScrollStory(page);
  if (missing3d && !(story && get3d)) throw Object.assign(new Error("needs 3D drawing"), { needs3d: true });
  await dismissOverlays(page);
  await autoScroll(page, MAX_DESKTOP_HEIGHT);
  await dismissOverlays(page);

  const info = await page.evaluate(extractPageInfo);
  const image = `${id}-desktop.jpg`;
  if (story) {
    log("[dev] Page is a scroll story; capturing it screen by screen as a visitor sees it");
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(400);
    await dismissOverlays(page); // banners that arrived late
    const st = await storyByScreen(page, path.join(outDir, image), info.pageHeight, { outDir, id, retake3d: missing3d ? () => get3d(url) : null, log });
    await page.evaluate(() => window.scrollTo(0, 0));
    let logo = null;
    if (id === "p0" && info.logoBox) {
      const b = info.logoBox;
      logo = await page.screenshot({ path: path.join(outDir, "logo.png"), omitBackground: true, clip: { x: Math.max(0, b.x - 4), y: Math.max(0, b.y - 4), width: b.w + 8, height: b.h + 8 } }).then(() => "logo.png", () => null);
    }
    // Positions on the page itself only hold for the first screen (it's the same in the picture).
    const first = (arr) => arr.filter((x) => x.y + (x.h || 0) <= view.height);
    return {
      id, url: page.url(), image, width: view.width, height: st.height, viewportHeight: view.height, shots: st.shots, logo,
      ...info, headings: first(info.headings), sections: st.sections, ctas: first(info.ctas), screens: st.screens,
      ...(missing3d ? { needs3d: true } : {}),
    };
  }
  const height = Math.min(info.pageHeight, MAX_DESKTOP_HEIGHT);
  // A big 3D canvas (WebGL hero) stops drawing when the page is stretched for a one-piece
  // screenshot, so those pages are taken a screen at a time from the start.
  const big3d = await page.evaluate(() => [...document.querySelectorAll("canvas")].some((c) => { const r = c.getBoundingClientRect(); return r.width * r.height > innerWidth * innerHeight * 0.4; })).catch(() => false);
  if (big3d) {
    log("[dev] Page has a large animated canvas; capturing screen by screen");
    await screenByScreen(page, path.join(outDir, image), height);
    await page.evaluate(() => window.scrollTo(0, 0));
  } else try {
    await page.screenshot({
      path: path.join(outDir, image),
      type: "jpeg",
      quality: 88,
      fullPage: true,
      clip: { x: 0, y: 0, width: view.width, height },
    });
  } catch (e) {
    // Pages with 3D graphics can't always be captured in one piece: take it a screen at a time.
    log(`[dev] Full-page screenshot failed (${String(e.message).split("\n")[0].slice(0, 80)}); capturing screen by screen`);
    // The failed attempt can leave the page broken (stretched, 3D scene lost): load it fresh.
    await gotoAndSettle(page, url);
    await dismissOverlays(page);
    await screenByScreen(page, path.join(outDir, image), height);
    await page.evaluate(() => window.scrollTo(0, 0));
  }

  // Viewport-sized slices at CSS scale, used when a vision model writes the script.
  const shots = [];
  for (let y = 0, n = 0; y < height && n < 6; y += view.height, n++) {
    const file = `${id}-shot${n}.jpg`;
    await page.screenshot({
      path: path.join(outDir, file),
      type: "jpeg",
      quality: 70,
      scale: "css",
      fullPage: true,
      clip: { x: 0, y, width: view.width, height: Math.min(view.height, height - y) },
    });
    shots.push({ file, y });
  }

  // Logo: screenshot the header logo element if we can find one.
  let logo = null;
  if (id === "p0" && info.logoBox) {
    try {
      const b = info.logoBox;
      logo = "logo.png";
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(200);
      await page.screenshot({
        path: path.join(outDir, logo),
        omitBackground: true,
        clip: { x: Math.max(0, b.x - 4), y: Math.max(0, b.y - 4), width: b.w + 8, height: b.h + 8 },
      });
    } catch {
      logo = null;
    }
  }

  const clip = (arr) => arr.filter((s) => s.y < height);
  return {
    id,
    url: page.url(),
    image,
    width: view.width,
    height,
    viewportHeight: view.height,
    shots,
    logo,
    ...info,
    sections: clip(info.sections),
    ctas: clip(info.ctas),
  };
}

export async function dismissOverlays(page) {
  // Click obvious consent buttons, then remove leftover fixed banners/modals.
  const labels = /^(accept( all)?( cookies)?|allow all|agree|i agree|got it|ok(ay)?|i understand|continue|close)$/i;
  try {
    const buttons = await page.$$("button, a[role=button], [role=button]");
    for (const b of buttons.slice(0, 200)) {
      const t = ((await b.innerText().catch(() => "")) || "").trim();
      if (t && t.length < 30 && labels.test(t) && (await b.isVisible().catch(() => false))) {
        const inBanner = await b.evaluate((el) => {
          for (let n = el; n && n !== document.body; n = n.parentElement) {
            const s = (n.id + " " + n.className).toString().toLowerCase();
            if (/cookie|consent|gdpr|privacy|banner|onetrust|cc-|cmp/.test(s)) return true;
            const pos = getComputedStyle(n).position;
            if (pos === "fixed" || pos === "sticky") return true;
          }
          return false;
        });
        if (inBanner) await b.click({ timeout: 1500 }).catch(() => {});
      }
    }
  } catch {}
  await page
    .evaluate(() => {
      const re = /cookie|consent|gdpr|onetrust|cc-banner|cmp|newsletter-popup|modal-backdrop|intercom|drift|crisp|hubspot-messages|chat-widget/i;
      for (const el of document.querySelectorAll("body *")) {
        const cs = getComputedStyle(el);
        if (cs.position !== "fixed") continue;
        const id = (el.id + " " + el.className).toString();
        const r = el.getBoundingClientRect();
        const big = r.width * r.height > window.innerWidth * window.innerHeight * 0.5;
        const isHeader = r.top <= 1 && r.height < 140 && r.width > window.innerWidth * 0.8;
        // A full-screen fixed layer can also be the page's own background (a 3D scene, a
        // video, a picture behind the content): those stay. Only layers on top are removed.
        const backdrop = el.matches("canvas, video, img, picture, svg") || el.querySelector("canvas, video") || cs.pointerEvents === "none" || (parseInt(cs.zIndex) || 0) <= 0;
        // A layer holding the page's own headline is the page (a pinned hero), not a pop-up.
        const content = !!el.querySelector("h1") || el.querySelectorAll("h2").length >= 2;
        // A small pinned box that talks about cookies is a consent banner, whatever it's called.
        const consent = r.height < window.innerHeight * 0.5 && /\bcookies?\b/i.test(el.innerText || "") && !el.querySelector("h1");
        if (re.test(id) || consent || (big && !isHeader && !backdrop && !content) || (el.tagName === "IFRAME" && r.top > window.innerHeight * 0.5)) {
          el.style.setProperty("display", "none", "important");
        }
      }
      document.documentElement.style.overflow = "";
      document.body.style.overflow = "";
    })
    .catch(() => {});
  await page.waitForTimeout(200);
}

async function autoScroll(page, maxHeight) {
  // Scroll through the page to trigger lazy loading and scroll-reveal animations.
  await page.evaluate(async (maxH) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const step = Math.round(window.innerHeight * 0.6);
    for (let y = 0; y < Math.min(document.documentElement.scrollHeight, maxH); y += step) {
      window.scrollTo(0, y);
      await sleep(140);
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
    await sleep(400);
    window.scrollTo(0, 0);
    await sleep(300);
    // Force-reveal elements still hidden by scroll animations.
    for (const el of document.querySelectorAll("[data-aos], .aos-init, .wow, .reveal, [class*=fade], [style*='opacity: 0']")) {
      const cs = getComputedStyle(el);
      if (parseFloat(cs.opacity) < 0.1) {
        el.style.setProperty("opacity", "1", "important");
        el.style.setProperty("transform", "none", "important");
        el.style.setProperty("visibility", "visible", "important");
      }
    }
    // Wait for images.
    await Promise.race([
      Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => (i.onload = i.onerror = r)))),
      sleep(4000),
    ]);
  }, maxHeight);
  await page.waitForTimeout(500);
}

// Runs in the browser.
function extractPageInfo() {
  const clean = (s) => {
    s = (s || "").replace(/\s+/g, " ").trim();
    const m = s.match(/^(.{6,}?)\s*\1$/); // "Title Title" from hidden a11y duplicates
    return m ? m[1] : s;
  };
  const meta = (sel) => document.querySelector(sel)?.getAttribute("content") || "";
  const scrollY = window.scrollY;
  const boxOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const visible = (el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.visibility !== "hidden" && cs.display !== "none" && parseFloat(cs.opacity) > 0.05 && r.width > 2 && r.height > 2;
  };
  const parseColor = (c) => {
    const m = (c || "").match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    if (a < 0.5) return null;
    return { r, g, b };
  };
  const hex = ({ r, g, b }) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  const sat = ({ r, g, b }) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    return mx === 0 ? 0 : (mx - mn) / mx;
  };

  // Heading text = visible, heading-sized text only (skips widgets/badges embedded in headings).
  const headingText = (h) => {
    const parts = [];
    let max = 0;
    const walker = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode()); ) {
      const p = n.parentElement;
      if (!p || !n.textContent.trim() || p.closest("[aria-hidden='true'], svg, button, [role=img]")) continue;
      const cs = getComputedStyle(p);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) < 0.1) continue;
      const fs = parseFloat(cs.fontSize);
      max = Math.max(max, fs);
      parts.push({ t: n.textContent, fs, inline: cs.display === "inline" });
    }
    let out = "";
    for (const p of parts.filter((p) => p.fs >= max * 0.7)) out += out && !p.inline && !/\s$/.test(out) && !/^\s/.test(p.t) ? " " + p.t : p.t;
    return clean(out) || clean(h.innerText);
  };
  // Paragraph text: line breaks inside an element are sentence boundaries.
  const paraText = (el) =>
    el.innerText
      .split(/\n+/)
      .map((l) => clean(l))
      .filter(Boolean)
      .map((l) => (/[.!?:,;]$/.test(l) ? l : l + "."))
      .join(" ");

  // Headings
  const headings = [...document.querySelectorAll("h1, h2, h3")]
    .filter(visible)
    .map((h) => ({ tag: h.tagName.toLowerCase(), text: headingText(h).slice(0, 160), ...boxOf(h) }))
    .filter((h) => h.text.length > 1);

  // Sections: large horizontal blocks with a heading.
  const vw = window.innerWidth;
  const blocks = [...document.querySelectorAll("section, header, footer, main > *, body > div > *, [class*=section], [class*=Section], article")]
    .filter(visible)
    .map((el) => ({ el, ...boxOf(el) }))
    .filter((b) => b.h > 160 && b.w > vw * 0.55 && b.h < 2600);
  // Pages told as one long scroll story keep their content in blocks many screens tall, which
  // the rule above skips. Every heading not inside a usable block still marks a part of the
  // page worth showing: it gets a block of its own, from its nearest container that fits.
  for (const h of [...document.querySelectorAll("h1, h2, h3")].filter(visible)) {
    // Skip the site's own header and footer, not the header of a section.
    const edge = h.closest("header, footer");
    if (h.closest("nav") || (edge && !edge.parentElement?.closest("section, article"))) continue;
    const hb = boxOf(h);
    if (hb.h < 8 || blocks.some((b) => hb.y >= b.y - 4 && hb.y + hb.h <= b.y + b.h + 4)) continue;
    let el = h, box = hb;
    for (let p = h.parentElement; p && p !== document.body; p = p.parentElement) {
      const pb = boxOf(p);
      if (pb.h > 1400) break;
      el = p; box = pb;
    }
    const y = box.h < 160 ? Math.max(0, hb.y - 260) : box.y;
    blocks.push({ el, head: h, x: 0, w: vw, y, h: Math.max(box.h, 160 + hb.y - y) });
  }
  // Repeated cards inside a section (posts, products, topics, features...).
  const findItems = (root) => {
    let best = null;
    const parents = [root, ...root.querySelectorAll("div, ul, ol, section, nav, main, article")].slice(0, 600);
    for (const parent of parents) {
      const kids = [...parent.children].filter(visible);
      if (kids.length < 3) continue;
      const groups = {};
      for (const k of kids) (groups[k.tagName + "." + (k.classList[0] || "")] ??= []).push(k);
      for (const g of Object.values(groups)) {
        if (g.length < 3) continue;
        // Only items really on the page: not scrolled off the side (carousels, marquees),
        // and big enough to show something as a card.
        const pageW = document.documentElement.clientWidth || innerWidth;
        // and standing alone: a card that sits on top of (or under) another one of its group
        // can't be cut out without taking a slice of the neighbour with it.
        const all = g.map((k) => ({ k, b: boxOf(k) }));
        const hit = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 4 && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 4;
        const onPage = all.filter(({ k, b }) => b.w > 110 && b.h >= 90 && b.w < 1000 && b.h < 900 && b.x >= 0 && b.x + b.w <= pageW + 2 && !all.some((o) => o.k !== k && hit(b, o.b))).map(({ k }) => k);
        const boxes = onPage.map(boxOf);
        if (boxes.length < 3) continue;
        const linked = g.filter((k) => k.matches("a[href]") || k.querySelector("a[href]")).length;
        const score = boxes.length + (linked >= 3 ? 2 : 0) + Math.min(boxes[0].w * boxes[0].h, 200000) / 100000;
        if (!best || score > best.score) best = { els: onPage, score };
      }
    }
    if (!best) return [];
    return best.els.slice(0, 8).map((el) => {
      const a = el.matches("a[href]") ? el : el.querySelector("a[href]");
      const t = el.querySelector("h1, h2, h3, h4, h5, strong, [class*=title]");
      return { ...boxOf(el), title: clean(t ? t.innerText : el.innerText.split("\n")[0]).slice(0, 90), href: a ? a.href : "", text: clean(el.innerText).slice(0, 240) };
    });
  };
  // Is this section a feed of user/editorial content (blog posts, articles, products...)?
  // Those should be described as a feature ("new posts land here"), never read out item by item.
  const MONTH = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? \d{1,2}\b|\b\d{1,2} (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\b\d{4}-\d{2}-\d{2}\b|\b\d+ (days?|hours?|weeks?|months?) ago\b|\byesterday\b/i;
  const feedScore = (heading, items, text) => {
    let sc = 0;
    if (/^(new|latest|recent|fresh|trending|popular|featured|top|editor'?s? picks?|most (read|popular|viewed))\b|\b(on the blog|from the blog|latest (posts|articles|stories|news)|recent (posts|articles|stories)|blog posts?|articles|stories|news|updates|what'?s new)\b/i.test(heading)) sc += 2;
    if (items.length >= 3) {
      const slugs = items.filter((i) => { try { const p = new URL(i.href).pathname; return /(post|blog|article|story|news|p|read|product|item|listing|watch|video)s?\//i.test(p) || (p.split("/").pop().match(/-/g) || []).length >= 3; } catch { return false; } }).length;
      if (slugs >= 2) sc += 2;
      if (items.filter((i) => MONTH.test(i.text) || /\b\d+ ?min(ute)?s? read\b/i.test(i.text)).length >= 2) sc += 2;
      if (items.filter((i) => /\bby [A-Z][a-z]+/.test(i.text)).length >= 2) sc += 1;
      if (items.every((i) => i.title.split(" ").length <= 3)) sc -= 2; // category tiles, not posts
    } else if (MONTH.test(text) && /\bread\b/i.test(text)) sc += 1;
    return sc;
  };
  const nounFor = (items, heading) => {
    const s = (heading + " " + items.map((i) => i.href).join(" ")).toLowerCase();
    if (/product|shop|store|item|collection/.test(s)) return "products";
    if (/job|career|listing/.test(s)) return "listings";
    if (/video|watch|episode/.test(s)) return "videos";
    if (/news/.test(s)) return "stories";
    if (/recipe/.test(s)) return "recipes";
    if (/event/.test(s)) return "events";
    if (/podcast/.test(s)) return "episodes";
    return "posts";
  };

  // Things a viewer could see being used in the video: in-page buttons, tabs and
  // search/text boxes. Never anything that signs in, buys, submits personal data
  // or leaves the page.
  const UNSAFE = /sign ?in|sign ?up|log ?in|log ?out|register|subscribe|newsletter|buy|checkout|\bpay|cart|order|delete|remove|download|install|contact|book|join|account|password|email|get started|start (writing|free|now)|try (it )?free|publish|submit|send|upload|talk to|speak to|demo|enquir|inquir|schedule|request|quote|call (us|me)|get in touch|reach out/i;
  // Personal details: typing into these shows a contact form being filled in, never the product.
  const PERSONAL = /\bname\b|phone|mobile|whats ?app|company|organi[sz]ation|business name|job|\brole\b|title|message|comment|address|city|country|zip|pin ?code|budget|website|url of your/i;
  const controlsIn = (root) => {
    const out = [];
    for (const el of root.querySelectorAll("button, [role=button], [role=tab], summary, a[href], input, textarea")) {
      if (out.length >= 24 || !visible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      let kind = "button";
      if (tag === "input" || tag === "textarea") {
        if (!["", "text", "search"].includes(type)) continue;
        // A form that asks for contact details (an email or phone box, or several boxes
        // that aren't a search) is a lead form: none of its boxes are product features.
        const f = el.closest("form");
        if (f && (f.querySelector("input[type=email], input[type=tel]") || f.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select").length >= 3)) continue;
        kind = "input";
      } else if (tag === "a") {
        // Only links that stay on this page (anchors, JS toggles).
        const href = el.getAttribute("href") || "";
        if (!(href === "#" || href.startsWith("#") || href.startsWith("javascript:"))) continue;
      } else if (tag === "button" && el.closest("form") && (type === "submit" || type === "")) {
        // A plain button in a form usually submits it; only search forms are fine.
        const f = el.closest("form");
        if (!(f.getAttribute("role") === "search" || f.querySelector("input[type=search]"))) continue;
      }
      const label = clean(kind === "input" ? el.getAttribute("placeholder") || el.getAttribute("aria-label") || el.getAttribute("name") || "" : el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "").slice(0, 50);
      if (label.length < 2 || UNSAFE.test(label) || UNSAFE.test(el.getAttribute("href") || "")) continue;
      if (kind === "input" && PERSONAL.test(label + " " + (el.getAttribute("name") || "") + " " + (el.getAttribute("autocomplete") || ""))) continue;
      if (/^[\d\s.,k+]+$/i.test(label) || /^(share|more|more actions|menu|close|open menu|skip|back|next|previous|prev|toggle)/i.test(label)) continue;
      if (el.closest("header, nav, footer")) continue;
      const box = boxOf(el);
      if (box.w < 16 || box.h < 14 || box.w > 900) continue;
      if (out.some((o) => o.label === label)) continue;
      const sub = kind === "input" ? "input"
        : el.getAttribute("role") === "tab" || el.closest("[role=tablist]") ? "tab"
        : tag === "summary" || el.closest("details") ? "expand"
        : el.hasAttribute("aria-expanded") || el.hasAttribute("aria-controls") || /accordion|faq|collaps|expand|toggle|switch/i.test(el.className + " " + (el.parentElement?.className || "")) ? "toggle"
        : "button";
      out.push({ label, kind, sub, ...box });
    }
    return out;
  };

  // Keep the most specific non-overlapping blocks.
  blocks.sort((a, b) => a.y - b.y || a.h - b.h);
  const sections = [];
  for (const b of blocks) {
    const overlap = sections.find((s) => b.y < s.y + s.h - 40 && b.y + b.h > s.y + 40);
    if (overlap) continue;
    const head = b.head || [...b.el.querySelectorAll("h1, h2, h3")].find((x) => visible(x) && clean(x.innerText).length > 1) || null;
    const paras = [...b.el.querySelectorAll("p, li")]
      .filter(visible)
      .map((p) => paraText(p))
      .filter((t) => t.length > 25 && t.length < 400);
    const bullets = [...b.el.querySelectorAll("li, h4, h3")]
      .filter(visible)
      .map((p) => clean(p.innerText))
      .filter((t) => t.length > 3 && t.length < 70)
      .slice(0, 8);
    const tag = b.el.tagName.toLowerCase();
    const idc = (b.el.id + " " + b.el.className).toString().toLowerCase();
    const items = findItems(b.el);
    const headText = head ? headingText(head) : "";
    const fscore = feedScore(headText, items, clean(b.el.innerText).slice(0, 2000));
    sections.push({
      y: b.y,
      h: b.h,
      x: b.x,
      w: b.w,
      kind: tag === "footer" || /footer/.test(idc) ? "footer" : tag === "header" || /(^| )(nav|header)/.test(idc) ? "header" : fscore >= 2 ? "feed" : "content",
      // A number card keeps its words, so a number on screen can say what it counts.
      items: items.map(({ text, ...i }) => (/\d/.test(i.title) && i.title.length < 20 ? { ...i, text } : i)),
      itemNoun: fscore >= 2 ? nounFor(items, headText) : "",
      heading: head ? headingText(head).slice(0, 140) : "",
      headingBox: head ? boxOf(head) : null,
      text: paras.slice(0, 4).map((t) => (/[.!?:]$/.test(t) ? t : t + ".")).join(" ").slice(0, 600),
      headingTag: head ? head.tagName.toLowerCase() : "",
      bullets,
      hint: idc.slice(0, 80),
    });
  }

  // Always have a hero section covering the top of the page.
  const h1El = [...document.querySelectorAll("h1")].find(visible);
  const firstContent = sections.find((s) => s.kind !== "header" && s.y > 200);
  if (!sections.some((s) => s.kind !== "header" && s.y < 400 && s.heading)) {
    const heroParas = [...document.querySelectorAll("p")]
      .filter(visible)
      .map((p) => ({ t: paraText(p), y: boxOf(p).y }))
      .filter((p) => p.y < 1100 && p.t.length > 20 && p.t.length < 300);
    sections.unshift({
      y: 0,
      h: Math.min(firstContent ? firstContent.y : 1200, 1500),
      x: 0,
      w: vw,
      kind: "hero",
      heading: h1El ? headingText(h1El).slice(0, 140) : "",
      headingBox: h1El ? boxOf(h1El) : null,
      text: heroParas.map((p) => p.t).slice(0, 2).join(" "),
      bullets: [],
      items: [],
      hint: "hero",
    });
  } else {
    const first = sections.find((s) => s.kind !== "header");
    if (first) first.kind = "hero";
  }

  // Usable controls, attached to the section they sit in.
  const pageControls = controlsIn(document.body);
  for (const sec of sections) sec.controls = pageControls.filter((c) => c.y >= sec.y && c.y < sec.y + sec.h);

  // CTAs / buttons
  // Not page buttons: those in cookie/consent banners, and in pinned layers other than the
  // top header (chat widgets, bottom banners), which aren't part of the page itself.
  const notPage = (el) => {
    if (el.closest("[class*=cookie i], [id*=cookie i], [class*=consent i], [id*=consent i], [aria-modal=true], [role=dialog]")) return true;
    if (/cookie|consent/i.test(el.innerText || "")) return true;
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const p = getComputedStyle(n).position;
      if (p === "fixed" || p === "sticky") { const r = n.getBoundingClientRect(); return r.top > 120 && r.height < innerHeight * 0.5; }
    }
    return false;
  };
  const ctas = [...document.querySelectorAll("a, button")]
    .filter((el) => visible(el) && !notPage(el))
    .map((el) => {
      const cs = getComputedStyle(el);
      const bg = parseColor(cs.backgroundColor);
      return { text: clean(el.innerText).slice(0, 40), bg, ...boxOf(el), radius: cs.borderRadius };
    })
    .filter((c) => c.text.length >= 2 && c.w < 500 && c.h > 20 && c.h < 120)
    .map((c) => ({ ...c, button: !!c.bg && sat(c.bg) > 0.0 && !(c.bg.r > 245 && c.bg.g > 245 && c.bg.b > 245) }))
    .slice(0, 300);
  const buttonCtas = ctas.filter((c) => c.button);

  // Colors
  const bodyBg = parseColor(getComputedStyle(document.body).backgroundColor) || parseColor(getComputedStyle(document.documentElement).backgroundColor) || { r: 255, g: 255, b: 255 };
  const textColor = parseColor(getComputedStyle(document.body).color) || { r: 20, g: 20, b: 20 };
  const accentCandidates = buttonCtas.map((c) => c.bg).filter((c) => sat(c) > 0.25);
  const linkColors = [...document.querySelectorAll("a")].slice(0, 80).map((a) => parseColor(getComputedStyle(a).color)).filter((c) => c && sat(c) > 0.35);
  const themeColor = meta('meta[name="theme-color"]');
  // Coloured text (an accent word in the headline, numerals, labels): weighted by size and how often it appears.
  const textAccent = (() => {
    const tally = new Map();
    for (const el of [...document.querySelectorAll("h1, h2, h3, h1 *, h2 *, h3 *, em, strong, b, span, i, p > a, li > a")].slice(0, 1500)) {
      if (!visible(el) || !clean(el.innerText)) continue;
      const cs = getComputedStyle(el);
      const c = parseColor(cs.color);
      if (!c || sat(c) < 0.3) continue;
      const key = `${c.r},${c.g},${c.b}`;
      tally.set(key, (tally.get(key) || 0) + Math.min(parseFloat(cs.fontSize) || 16, 72));
    }
    const best = [...tally.entries()].sort((x, y) => y[1] - x[1])[0];
    if (!best || best[1] < 40) return null;
    const [r, g, b] = best[0].split(",").map(Number);
    return { r, g, b };
  })();
  const fromHex = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h || "").trim()); return m ? { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4), 16) } : parseColor(h); };
  const metaTheme = themeColor ? fromHex(themeColor) : null;
  const accent = accentCandidates[0] || textAccent || (metaTheme && sat(metaTheme) > 0.25 ? metaTheme : null) || linkColors[0] || null;

  // Fonts
  const h1 = document.querySelector("h1");
  const headingFont = h1 ? getComputedStyle(h1).fontFamily : getComputedStyle(document.body).fontFamily;
  const bodyFont = getComputedStyle(document.body).fontFamily;

  // Logo
  let logoBox = null;
  const logoEl =
    document.querySelector("header [class*=logo] img, header [class*=logo] svg, header a[href='/'] img, header a[href='/'] svg, [class*=logo] img, [class*=logo] svg, a[aria-label*=home i] svg, header img, nav img") ||
    document.querySelector("img[alt*=logo i], svg[class*=logo i]");
  if (logoEl && visible(logoEl)) {
    const r = logoEl.getBoundingClientRect();
    if (r.width > 16 && r.width < 420 && r.height > 12 && r.height < 160 && r.top + scrollY < 200)
      logoBox = { x: Math.round(r.left), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  }
  const icon = [...document.querySelectorAll("link[rel*=icon]")].map((l) => l.href).sort((a, b) => (b.includes("apple") ? 1 : 0) - (a.includes("apple") ? 1 : 0))[0] || "";

  // Nav links
  const navLinks = [...document.querySelectorAll("header a, nav a")]
    .filter(visible)
    .map((a) => ({ text: clean(a.innerText).slice(0, 40), href: a.href }))
    .filter((l) => l.text && l.href.startsWith("http"));

  const bodyText = clean((document.querySelector("main") || document.body).innerText).slice(0, 14000);

  return {
    title: clean(document.title),
    description: clean(meta('meta[name="description"]') || meta('meta[property="og:description"]')),
    ogTitle: clean(meta('meta[property="og:title"]')),
    siteName: clean(meta('meta[property="og:site_name"]') || meta('meta[name="application-name"]')),
    ogImage: meta('meta[property="og:image"]'),
    themeColor,
    headings: headings.slice(0, 60),
    sections: sections.slice(0, 40),
    ctas: (buttonCtas.length ? buttonCtas : ctas).slice(0, 40).map(({ bg, ...c }) => ({ ...c, bg: bg ? hex(bg) : null })),
    colors: { background: hex(bodyBg), text: hex(textColor), accent: accent ? hex(accent) : null },
    fonts: { heading: headingFont, body: bodyFont },
    logoBox,
    icon,
    navLinks: navLinks.slice(0, 40),
    bodyText,
    pageHeight: document.documentElement.scrollHeight,
  };
}

// The site's own fonts, so the video's words are set in the brand's typeface. Read from the
// page's @font-face rules (same-origin sheets in the page, others fetched), Latin files only.
const GENERIC_FONT = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-\w+|-apple-system|blinkmacsystemfont|arial|helvetica|helvetica neue|segoe ui|roboto|times new roman|georgia|inherit|initial)$/i;
const firstFamily = (stack) => String(stack || "").split(",")[0].replace(/["']/g, "").trim();
async function saveBrandFonts(page, fonts, outDir, log) {
  const roles = { head: firstFamily(fonts?.heading), body: firstFamily(fonts?.body) };
  const want = new Set(Object.values(roles).filter((f) => f && !GENERIC_FONT.test(f)).map((f) => f.toLowerCase()));
  if (!want.size) return [];
  const sheets = await page.evaluate(() => {
    const out = [];
    for (const sh of document.styleSheets) {
      try { out.push({ href: sh.href || location.href, css: [...sh.cssRules].map((r) => r.cssText).join("\n") }); }
      catch { if (sh.href) out.push({ href: sh.href, css: null }); }
    }
    return out;
  }).catch(() => []);
  const okUrl = async (u) => { try { const x = new URL(u); return x.protocol === "data:" || (/^https?:$/.test(x.protocol) && (privateAllowed() || (await isPublicHost(x.hostname)))); } catch { return false; } };
  const get = async (u, max) => {
    if (!(await okUrl(u))) return null;
    if (u.startsWith("data:")) { const m = /^data:[^,]*;base64,(.*)$/.exec(u); return m ? Buffer.from(m[1], "base64") : null; }
    const r = await page.request.get(u, { timeout: 15000 }).catch(() => null);
    if (!r || !r.ok()) return null;
    const b = await r.body().catch(() => null);
    return b && b.length <= max ? b : null;
  };
  for (const sh of sheets) if (sh.css == null) sh.css = String((await get(sh.href, 3e6)) || "");
  const faces = [];
  for (const sh of sheets) {
    for (const m of sh.css.matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
      const body = m[1];
      const fam = (/font-family:\s*([^;]+)/i.exec(body)?.[1] || "").replace(/["']/g, "").trim();
      if (!want.has(fam.toLowerCase())) continue;
      const range = /unicode-range:\s*([^;]+)/i.exec(body)?.[1] || "";
      if (range && !/U\+0{0,2}(00|20)/i.test(range)) continue; // not the Latin part of a split family
      const urls = [...body.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)\s*(?:format\(\s*["']?([\w-]+)["']?\s*\))?/g)].map((u) => { try { return { url: new URL(u[1], sh.href).href, fmt: (u[2] || "") + " " + u[1] }; } catch { return null; } }).filter(Boolean);
      const pick = urls.find((u) => /woff2/i.test(u.fmt)) || urls.find((u) => /woff/i.test(u.fmt)) || urls.find((u) => /ttf|truetype|otf|opentype/i.test(u.fmt));
      if (!pick) continue;
      const weight = (/font-weight:\s*([^;]+)/i.exec(body)?.[1] || "400").trim();
      const style = (/font-style:\s*([^;]+)/i.exec(body)?.[1] || "normal").trim();
      if (!faces.some((f) => f.url === pick.url && f.fam === fam)) faces.push({ fam, weight, style, url: pick.url, ext: /woff2/i.test(pick.fmt) ? "woff2" : /woff/i.test(pick.fmt) ? "woff" : /otf|opentype/i.test(pick.fmt) ? "otf" : "ttf" });
    }
  }
  const out = [];
  if (faces.length) await fs.mkdir(path.join(outDir, "fonts"), { recursive: true });
  for (const f of faces.slice(0, 12)) {
    const buf = await get(f.url, 2e6);
    if (!buf) continue;
    const file = `fonts/f${out.length}.${f.ext}`;
    await fs.writeFile(path.join(outDir, file), buf);
    for (const [role, name] of Object.entries(roles)) if (name.toLowerCase() === f.fam.toLowerCase()) out.push({ role, family: f.fam, weight: f.weight, style: f.style, file });
  }
  log(`[dev] Brand fonts: ${out.length ? [...new Set(out.map((f) => `${f.family} (${f.role})`))].join(", ") : "none found, using the built-in font"}`);
  return out;
}

// Lists of logos often have a letter badge in front of each name ("GA Google Ads"): those
// letters are a picture, not words. Dropped when they're just the initials of what follows.
export function dropIconLetters(t) {
  const m = /^([A-Z]{1,3})\s+(\S.*)$/.exec(String(t || ""));
  if (!m || m[2][0].toUpperCase() !== m[1][0]) return t;
  let i = 0;
  for (const ch of m[2].toUpperCase()) if (ch === m[1][i]) i++;
  return i === m[1].length ? m[2] : t;
}

function samePage(a, b) {
  try {
    const k = (u) => { const x = new URL(u); return x.hostname.replace(/^www\./, "") + x.pathname.replace(/\/$/, ""); };
    return k(a) === k(b);
  } catch { return false; }
}

function rankInternalLinks(links, baseUrl) {
  const base = new URL(baseUrl);
  const seen = new Set([base.origin + base.pathname.replace(/\/$/, "")]);
  const scored = [];
  for (const l of links) {
    let u;
    try {
      u = new URL(l.href);
    } catch {
      continue;
    }
    if (u.hostname.replace(/^www\./, "") !== base.hostname.replace(/^www\./, "")) continue;
    const key = u.origin + u.pathname.replace(/\/$/, "");
    if (seen.has(key) || u.hash && u.pathname === base.pathname) continue;
    if (/login|signin|sign-in|signup|sign-up|register|account|legal|privacy|terms|careers|jobs|blog\/.|docs\/.|status|contact/i.test(u.pathname + l.text)) continue;
    seen.add(key);
    let score = 0;
    if (/feature|product|platform|how|solution|tour|overview|why/i.test(u.pathname + " " + l.text)) score += 3;
    if (/pricing|plans/i.test(u.pathname + " " + l.text)) score += 2;
    if (/about|customers|integrations|use-case/i.test(u.pathname + " " + l.text)) score += 1;
    score -= u.pathname.split("/").filter(Boolean).length * 0.3;
    scored.push({ ...l, href: u.origin + u.pathname, score });
  }
  return scored.sort((a, b) => b.score - a.score).filter((l) => l.score > 0);
}

function deriveBrand(home) {
  const host = new URL(home.url).hostname.replace(/^www\./, "");
  const fromHost = host.split(".")[0];
  const pretty = (s) => s.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  let name = home.siteName;
  if (!name) {
    const parts = (home.ogTitle || home.title).split(/\s[|–—·:-]\s/).map((s) => s.trim()).filter(Boolean);
    const match = parts.find((p) => p.toLowerCase().replace(/\s/g, "").includes(fromHost.toLowerCase())) || parts.find((p) => p.split(" ").length <= 3);
    name = match || pretty(fromHost);
  }
  if (name.length > 32) name = pretty(fromHost);
  return {
    name,
    domain: host,
    logo: home.logo,
    icon: home.icon,
    colors: home.colors,
    themeColor: home.themeColor,
    fonts: home.fonts,
  };
}
