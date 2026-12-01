/* Quickscri.pt - every page: the language switcher. No cookies, no accounts, no tracking. */
const sel = document.querySelector("#langSwitch");
const KEY = "qs.lang";
if (sel) {
  let chosen = null;
  try { chosen = localStorage.getItem(KEY); } catch (e) {}
  if (!chosen) sel.value = "auto";
  sel.addEventListener("change", () => {
    if (sel.value === "auto") { try { localStorage.removeItem(KEY); } catch (e) {} location.reload(); return; }
    try { localStorage.setItem(KEY, sel.value); } catch (e) {}
    location.href = sel.selectedOptions[0].dataset.href + location.search + location.hash;
  });
}
