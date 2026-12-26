// Extra controls for comparing list and detail layouts.
(() => {
  const list = document.getElementById("menuList");
  const special = document.querySelector(".specials-dialog");
  document.title = "Menu preview | EHWA Uptown";
  document.querySelector(".specials-trigger").addEventListener("click", () => special.showModal());
  special.addEventListener("click", event => {
    if (event.target === special) special.close();
  });

  // The comparison link docks the same detail sheet alongside the list on wide screens.
  const params = new URLSearchParams(location.search);
  let example = params.get("dish");
  if (example === "budae-jjigae") example = "budaejjigae"; // Keep the original preview link working.
  if (params.has("compare")) {
    document.body.classList.add("compare-names");
    const desktop = matchMedia("(min-width: 1024px)");
    const dialog = document.querySelector(".menu-detail-sheet");
    const setMode = () => dialog.setAttribute("aria-modal", String(!desktop.matches));
    desktop.addEventListener("change", setMode);
    setMode();
    list.addEventListener("click", event => {
      const card = event.target.closest("button")?.closest(".menu-card");
      if (!card) return;
      list.querySelector(".is-compared")?.classList.remove("is-compared");
      card.classList.add("is-compared");
    });
  }

  // Use the same renderer and live King edits as the public menu.
  if (!example) return;
  function openExample() {
    for (const title of list.querySelectorAll(".menu-content .menu-title")) {
      if (slugify(title.textContent) !== example) continue;
      observer.disconnect();
      const card = title.closest(".menu-card");
      card.querySelector(".menu-add-btn").click();
      card.scrollIntoView({ block: "center", behavior: "instant" });
      break;
    }
  }
  const observer = new MutationObserver(openExample);
  observer.observe(list, { childList: true });
  openExample();
})();
