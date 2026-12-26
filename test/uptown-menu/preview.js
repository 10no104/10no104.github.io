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

  const search = document.getElementById("menuSearch");
  const clear = search.form.querySelector("button");
  const count = search.form.querySelector("output");
  const shortcut = document.createElement("button");
  const shortcutText = document.createElement("span");
  shortcut.type = "button";
  shortcut.className = "menu-search-shortcut";
  shortcut.setAttribute("aria-label", "Search menu");
  shortcut.append(search.form.querySelector("svg").cloneNode(true), shortcutText);
  document.addEventListener("DOMContentLoaded", () => {
    // The shared navigation creates its compact bar in a deferred script.
    document.querySelector(".menu-compact .tabs")?.after(shortcut);
  });
  shortcut.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: "instant" });
    search.focus({ preventScroll: true });
  });

  // Only this preview overrides the shared renderer's category selection.
  // Searching all rows leaves the previous category and subcategory intact.
  const filterByCategory = window.filterMenus;
  window.filterMenus = items => search.value.trim()
    ? searchUptownMenu(items, search.value, uptownNames)
    : filterByCategory(items);

  function updateSearch() {
    const query = search.value.trim();
    document.body.classList.toggle("is-searching", Boolean(query));
    shortcutText.textContent = query;
    clear.hidden = !search.value;
    if (selectedMenuDetailId) closeMenuDetail();
    if (menuRows.length) renderMenu();
  }

  function clearSearch() {
    search.value = "";
    updateSearch();
    search.focus();
  }

  search.addEventListener("input", updateSearch);
  search.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.isComposing && search.value) {
      event.preventDefault();
      clearSearch();
    }
  });
  clear.addEventListener("click", clearSearch);
  search.form.addEventListener("submit", event => {
    event.preventDefault();
    search.blur();
  });

  function normalized(text) {
    // Punctuation, accents and "&" versus "and" do not warrant a second line.
    return text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
      .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }

  function showNames(title, korean, description) {
    if (!title || !korean) return;
    const key = korean.textContent.trim();
    // Use the same translation slot for new menu items and individual drinks.
    const [override, translation = ""] = Object.hasOwn(uptownNames, key) ? uptownNames[key] : [];
    // The shared detail sheet is reused when the guest opens another dish.
    let line = title.closest(".dish-heading");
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
    if (override) {
      title.lang = "ko-Latn";
      title.textContent = override;
      const card = title.closest(".menu-card");
      const control = card?.querySelector(".menu-preview-gallery") || title.closest(".menu-detail-slide");
      const label = control?.getAttribute("aria-label");
      if (label && !label.includes(override)) control.setAttribute("aria-label", override + " · " + label);
    }
    const name = normalized(title.textContent);
    const meaning = normalized(translation);
    line.nextElementSibling.textContent = meaning && meaning !== name ? translation : "";
    if (description) {
      const text = normalized(description.textContent);
      description.hidden = !text || text === name || text === meaning;
    }
  }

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

  function styleList() {
    const searching = search.value.trim() && menuRows.length;
    count.value = searching ? `${menuCards.length} result${menuCards.length === 1 ? "" : "s"}` : "";
    const empty = list.querySelector(".empty");
    if (searching && empty && !menuStatus) empty.textContent = "No matches. Try another menu name.";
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
