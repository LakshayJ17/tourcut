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
// Sent back here after a Google sign-in that didn't work: say why, once.
const GOOGLE_ERRORS = {
  google_unavailable: "Google sign-in isn't available right now. Use your email and password instead.",
  google_cancelled: "Google sign-in was cancelled.",
  google_failed: "We couldn't sign you in with Google. Please try again.",
  google_unverified: "That Google account's email isn't verified.",
  account_disabled: "This account has been turned off. Ask your Tourcut admin.",
  signups_closed: "New sign-ups are closed right now.",
};
{
  const p = new URLSearchParams(location.search);
  const code = p.get("error");
  if (code) {
    if (GOOGLE_ERRORS[code] && err) fail(GOOGLE_ERRORS[code]);
    p.delete("error");
    const rest = p.toString();
    history.replaceState(null, "", location.pathname + (rest ? `?${rest}` : ""));
  }
}
// Show the Google button only when Google sign-in is set up.
fetch("/api/auth/state")
  .then((r) => r.json())
  .then((s) => {
    if (!s.google) return;
    const next = new URLSearchParams(location.search).has("next") ? `?next=${encodeURIComponent(nextUrl())}` : "";
    document.querySelectorAll("[data-google]").forEach((a) => {
      a.href = `/auth/google${next}`;
      a.hidden = false;
    });
  })
  .catch(() => {});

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
