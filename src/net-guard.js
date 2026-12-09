// Keeps Tourcut to public websites. An address on this machine or a private network
// (router pages, cloud metadata, internal tools) is refused, so nobody can use the
// server to look inside its network: checked when a video is started and again for
// every request the capture browsers make (a public page may redirect or link inward).
// ALLOW_PRIVATE_URLS=1 lifts this for local testing (e.g. filming localhost).
import dns from "node:dns/promises";
import net from "node:net";

export const privateAllowed = () => process.env.ALLOW_PRIVATE_URLS === "1";

export function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

const cache = new Map(); // host -> Promise<boolean public>
export function isPublicHost(host) {
  host = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!cache.has(host)) {
    const p = (net.isIP(host) ? Promise.resolve([host]) : dns.lookup(host, { all: true }).then((r) => r.map((x) => x.address)))
      .then((ips) => ips.length > 0 && !ips.some(privateIp))
      .catch(() => false);
    cache.set(host, p);
    setTimeout(() => cache.delete(host), 10 * 60 * 1000).unref?.();
  }
  return cache.get(host);
}

// For the address someone typed: a plain-words error when it isn't a public website.
export async function assertPublicUrl(href) {
  if (privateAllowed()) return;
  const host = new URL(href).hostname;
  if (!net.isIP(host.replace(/^\[|\]$/g, ""))) {
    try { await dns.lookup(host); } catch { throw new Error("We couldn't find that website. Check the address and try again."); }
  }
  if (!(await isPublicHost(host))) throw new Error("Tourcut can only film public websites.");
}

// Every request a capture browser context makes goes through this check.
// Runs inside every page Tourcut opens. Sites often pop up a "book a demo" / newsletter
// form after a few seconds or some scrolling; it would cover the product in screenshots
// and footage, so any pop-up that asks for contact details is hidden as soon as it shows.
function hideLeadPopups() {
  const sweep = () => {
    const forms = document.querySelectorAll("form, [role=dialog], dialog[open], [aria-modal=true]");
    for (const el of forms) {
      const asks = el.querySelector("input[type=email], input[type=tel], input[autocomplete*=email], input[autocomplete*=tel], input[name*=phone i], input[name*=email i]");
      if (!asks) continue;
      // The pop-up itself: the outermost fixed (or dialog) box around the form.
      let box = null;
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        const p = getComputedStyle(n).position;
        if (p === "fixed" || n.matches("[role=dialog], dialog, [aria-modal=true]")) box = n;
      }
      if (box && box.style.display !== "none") {
        box.style.setProperty("display", "none", "important");
        document.documentElement.style.overflow = "";
        document.body.style.overflow = "";
      }
    }
  };
  const start = () => setInterval(sweep, 250);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}

export async function guardContext(ctx) {
  await ctx.addInitScript(hideLeadPopups).catch(() => {});
  if (privateAllowed()) return;
  await ctx.route("**/*", async (route) => {
    let u;
    try { u = new URL(route.request().url()); } catch { return route.continue(); }
    if (!/^https?:$/.test(u.protocol) || (await isPublicHost(u.hostname))) return route.continue();
    return route.abort("blockedbyclient");
  });
}
