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
export async function guardContext(ctx) {
  if (privateAllowed()) return;
  await ctx.route("**/*", async (route) => {
    let u;
    try { u = new URL(route.request().url()); } catch { return route.continue(); }
    if (!/^https?:$/.test(u.protocol) || (await isPublicHost(u.hostname))) return route.continue();
    return route.abort("blockedbyclient");
  });
}
