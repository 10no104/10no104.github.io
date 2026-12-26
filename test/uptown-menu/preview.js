// Use the Uptown menu's read-only data, including both ends of a looping gallery.
(() => {
  const list = document.getElementById("menuList");
  const gallery = document.getElementById("menuDetailGallery");
  const detailTitle = document.getElementById("menuDetailName");
  const detailKo = document.getElementById("menuDetailNameKo");
  const detailDescription = document.getElementById("menuDetailDescription");
  const special = document.querySelector(".specials-dialog");
  document.title = "Menu preview | EHWA Uptown";
  document.querySelector(".specials-trigger").addEventListener("click", () => special.showModal());
  special.addEventListener("click", event => {
    if (event.target === special) special.close();
  });

  function normalized(text) {
    return text.trim().toLowerCase().replace(/[.!]$/, "");
  }

  function showNames(title, korean, description) {
    if (!title || !korean) return;
    const key = korean.textContent.trim();
    // The shared detail sheet is reused when the guest opens another dish.
    let line = title.closest(".dish-heading");
    if (!Object.hasOwn(uptownNames, key)) {
      if (line) {
        line.nextElementSibling.remove();
        line.replaceWith(title, korean);
      }
      return;
    }
    const [pronunciation, translation] = uptownNames[key];
    if (!line) {
      line = document.createElement(title.tagName === "STRONG" ? "span" : "div");
      line.className = "dish-heading";
      title.before(line);
      line.append(title, korean);
      const meaning = document.createElement("span");
      meaning.lang = "en";
      meaning.className = "dish-meaning";
      line.after(meaning);
    }
    title.lang = "ko-Latn";
    title.textContent = pronunciation;
    line.nextElementSibling.textContent = translation;
    const card = title.closest(".menu-card");
    const control = card?.querySelector(".menu-preview-gallery") || title.closest(".menu-detail-slide");
    if (control) {
      const label = control.getAttribute("aria-label");
      if (!label.includes(pronunciation)) control.setAttribute("aria-label", pronunciation + " · " + label);
    }
    if (description) {
      description.hidden = normalized(description.textContent) === normalized(translation);
    }
  }

  // The comparison link docks the same detail sheet alongside the list on wide screens.
  const params = new URLSearchParams(location.search);
  let example = params.get("dish");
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

  function styleList() {
    for (const content of list.querySelectorAll(".menu-content")) {
      const title = content.querySelector(".menu-title");
      showNames(title, content.querySelector(".menu-title-alt"), content.querySelector(".menu-desc"));
      if (example && title && slugify(title.textContent) === example) {
        example = null;
        const card = content.closest(".menu-card");
        card.querySelector(".menu-add-btn").click();
        card.scrollIntoView({ block: "center", behavior: "instant" });
      }
    }
  }

  function styleSlides() {
    for (const heading of gallery.querySelectorAll(".menu-detail-slide-heading")) {
      const description = heading.closest(".menu-detail-slide-body").querySelector(".menu-detail-slide-description");
      showNames(heading.querySelector("strong"), heading.querySelector("small"), description);
    }
  }

  // Observe direct children only. Category changes replace the cards and
  // gallery, while the detail renderer writes into the same Korean title.
  new MutationObserver(styleList).observe(list, { childList: true });
  new MutationObserver(styleSlides).observe(gallery, { childList: true });
  new MutationObserver(() => {
    detailDescription.hidden = false;
    showNames(detailTitle, detailKo, detailDescription);
  }).observe(detailKo, { childList: true });
  styleList();
})();
