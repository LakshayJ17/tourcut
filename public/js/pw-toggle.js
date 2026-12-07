// Show / hide button for every password field on the page (passwords and AI keys).
for (const input of document.querySelectorAll('input[type="password"]')) {
  const wrap = document.createElement("span");
  wrap.className = "pw-wrap";
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pw-toggle";
  btn.textContent = "Show";
  btn.setAttribute("aria-label", "Show password");
  btn.setAttribute("aria-pressed", "false");
  btn.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.textContent = show ? "Hide" : "Show";
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    btn.setAttribute("aria-pressed", String(show));
    input.focus({ preventScroll: true });
  });
  wrap.appendChild(btn);
  // Hide it again when the form is sent, so the browser never saves a visible field.
  input.form?.addEventListener("submit", () => {
    input.type = "password";
    btn.textContent = "Show";
    btn.setAttribute("aria-pressed", "false");
  });
}
