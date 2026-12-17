// The full menu stays in normal flow. Only the compact bar moves, so switching
// between them never changes the document height or the current scroll offset.
(() => {
  const header = document.querySelector(".menu-sticky-shell");
  if (!header || !("IntersectionObserver" in window)) return;

  const bar = document.createElement("nav");
  bar.className = "menu-compact";
  bar.setAttribute("aria-label", "Menu");
  bar.append(header.querySelector(".menu-home-link").cloneNode(true));
  header.after(bar);

  function revealActive(row) {
    const active = row.querySelector(".active");
    if (!active) {
      row.scrollLeft = 0;
      return;
    }
    const left = active.offsetLeft;
    const right = left + active.offsetWidth;
    if (left < row.scrollLeft || right > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = left - (row.clientWidth - active.offsetWidth) / 2;
    }
  }

  // Both menus replace their button lists after loading and filtering.
  // Forward selections to the originals to keep all filter logic in one place.
  for (const source of header.querySelectorAll(".tabs, .subtabs")) {
    const row = source.cloneNode(false);
    row.removeAttribute("id");
    bar.append(row);
    const sync = () => {
      row.replaceChildren(...Array.from(source.children, button => {
        const copy = button.cloneNode(true);
        copy.addEventListener("click", () => button.click());
        return copy;
      }));
      revealActive(row);
    };
    sync();
    new MutationObserver(sync).observe(source, { childList: true });
    if ("ResizeObserver" in window) {
      new ResizeObserver(() => revealActive(row)).observe(row);
    }
  }

  // Switch as the last row leaves, without polling layout during a swipe.
  new IntersectionObserver(entries => {
    bar.classList.toggle("is-visible", !entries[entries.length - 1].isIntersecting);
  }, { rootMargin: "-56px 0px 0px" }).observe(header);
})();
