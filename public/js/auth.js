// Login and sign-up forms.
const $ = (s) => document.querySelector(s);
const form = $("#auth-form");
const mode = form.dataset.mode; // "login" | "signup"
const err = $("#auth-error");

// Only same-site paths are allowed as a destination after logging in.
function nextUrl() {
  const n = new URLSearchParams(location.search).get("next") || "";
  return n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/\\") ? n : "/app";
}
// Keep ?next= when switching between the two pages.
const qs = location.search;
if (qs) document.querySelectorAll('a[href="/login"], a[href="/signup"]').forEach((a) => (a.href += qs));

// Arrived with a link typed on the landing page: say the video is waiting for them.
try {
  const pending = new URL(nextUrl(), location.origin).searchParams.get("url");
  const h1 = document.querySelector("h1");
  if (pending && h1) {
    let host = pending.trim();
    try {
      host = new URL(/^https?:\/\//i.test(host) ? host : `https://${host}`).hostname.replace(/^www\./, "");
    } catch {}
    const span = document.createElement("span");
    span.className = "host";
    // Let a long address wrap after a dot rather than mid-word.
    host.split(/(?<=\.)/).forEach((part, i) => span.append(...(i ? [document.createElement("wbr"), part] : [part])));
    h1.replaceChildren(...(mode === "signup" ? ["Your video of ", span, " is one step away."] : ["Log in to make your video of ", span, "."]));
  }
} catch {}


function fail(msg) {
  err.textContent = msg;
  err.hidden = false;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  err.hidden = true;
  const email = $("#email").value.trim();
  const password = $("#password").value;
  if (!email) return fail("Enter your email address.");
  if (!password) return fail("Enter your password.");
  if (mode === "signup" && password.length < 8) return fail("Use at least 8 characters for the password.");
  const btn = $("#auth-go");
  btn.disabled = true;
  try {
    const r = await fetch(`/api/auth/${mode}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Something went wrong. Try again.");
    location.href = nextUrl();
  } catch (ex) {
    fail(ex.message);
    btn.disabled = false;
  }
});
