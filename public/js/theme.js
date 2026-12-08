// Light or dark. Follows the device until the person picks one; the choice is remembered.
// Loaded in <head> (not deferred) so the page never flashes the wrong theme.
(() => {
  const KEY = "tourcut:theme";
  const mq = matchMedia("(prefers-color-scheme: dark)");
  const saved = () => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  };
  const apply = () => {
    const s = saved();
    const t = s === "light" || s === "dark" ? s : mq.matches ? "dark" : "light";
    const el = document.documentElement;
    if (el.dataset.theme === t) return;
    el.dataset.theme = t;
    window.dispatchEvent(new Event("themechange"));
  };
  apply();
  mq.addEventListener("change", apply);
  addEventListener("storage", (e) => e.key === KEY && apply());
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-theme-toggle]");
    if (!b) return;
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(KEY, next);
    } catch {}
    apply();
  });
})();
