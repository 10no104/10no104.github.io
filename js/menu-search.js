// Customer menu search. A query spans all categories without changing the
// selected tabs, so clearing it restores the guest's previous selection.
const MenuSearch = (() => {
  let query = "";
  let count;

  function normalize(value) {
    return String(value ?? "").normalize("NFKD").toLowerCase()
      .replace(/\p{M}/gu, "").normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }

  function fields(item) {
    const ko = (item.nameKo || "").trim();
    const aliases = globalThis.window?.menuAliases?.[ko];
    const names = [ko, item.nameEn, item.romanizedName, item.translationEn];
    if (Array.isArray(aliases)) names.push(...aliases);
    return names.filter(Boolean).map(name => normalize(name).replaceAll(" ", ""));
  }

  function filter(items, value) {
    if (!value.trim()) return items;
    const terms = normalize(value).split(" ");
    if (!terms[0]) return [];
    return items.flatMap(item => {
      // Matching the family preserves its full swipe gallery. A query like
      // "peach soju" can also match one word on the group and one on a flavor.
      const family = item.flavor_group;
      const groupNames = family ? fields(family) : [];
      const remaining = terms.filter(term => !groupNames.some(name => name.includes(term)));
      if (!remaining.length) return [item];
      const names = fields(item);
      if (!remaining.every(term => names.some(name => name.includes(term)))) return [];
      // Prevent matching siblings from collapsing back into a generic card.
      return [family ? { ...item, flavor_group: null } : item];
    });
  }

  function updateCount(total) {
    if (count) count.value = query ? `${total} result${total === 1 ? "" : "s"}` : "";
  }

  function attach({ onChange }) {
    const input = document.getElementById("menuSearch");
    if (!input?.form || count) return;
    const form = input.form;
    const clear = form.querySelector("button");
    count = form.querySelector("output");
    const shortcut = document.createElement("button");
    const shortcutText = document.createElement("span");
    shortcut.type = "button";
    shortcut.className = "menu-search-shortcut";
    shortcut.setAttribute("aria-label", input.getAttribute("aria-label"));
    shortcut.append(form.querySelector("svg").cloneNode(true), shortcutText);
    shortcut.addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: "instant" });
      input.focus({ preventScroll: true });
    });
    // menu-navigation.js builds the compact bar in a deferred script.
    function addShortcut() {
      document.querySelector(".menu-compact .tabs")?.after(shortcut);
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", addShortcut, { once: true });
    } else {
      addShortcut();
    }

    function update() {
      clear.hidden = !input.value;
      const next = input.value.trim();
      if (query === next) return;
      query = next;
      document.body.classList.toggle("is-searching", Boolean(query));
      shortcutText.textContent = query;
      if (!query) count.value = "";
      onChange(query);
    }

    function reset() {
      input.value = "";
      update();
      input.focus();
    }

    input.addEventListener("input", update);
    input.addEventListener("keydown", event => {
      if (event.key === "Escape" && !event.isComposing && input.value) {
        event.preventDefault();
        reset();
      }
    });
    clear.addEventListener("click", reset);
    form.addEventListener("submit", event => {
      event.preventDefault();
      input.blur();
    });
    update();
  }

  return { attach, filter, updateCount, get query() { return query; } };
})();

if (typeof window !== "undefined") window.MenuSearch = MenuSearch;
if (typeof module !== "undefined") module.exports = MenuSearch;
