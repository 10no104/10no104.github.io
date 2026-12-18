// Both Uptown menus use this one poster. Use a new filename for each promotion.
(() => {
  const poster = "../../assets/promotions/uptown-year-end-2026.webp";
  const storageKey = "ehwa:uptown:specials:" + poster;
  const cooldown = 10 * 60 * 60 * 1000;
  const bar = document.querySelector(".menu-homebar");
  if (!bar || !window.HTMLDialogElement) return;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "specials-trigger";
  button.setAttribute("aria-haspopup", "dialog");
  button.textContent = "Specials";

  const dialog = document.createElement("dialog");
  dialog.className = "specials-dialog";
  dialog.setAttribute("aria-label", "EHWA Uptown year-end specials");
  const close = document.createElement("button");
  close.type = "button";
  close.className = "specials-close";
  close.setAttribute("aria-label", "Close specials");
  close.textContent = "×";

  const image = new Image();
  image.alt = "Happy Hour Set, $49.99, Sunday to Thursday, 5:00–8:30 PM. "
    + "Ehwa Jeongsik, Cheongyang Pasta and two glasses of wine. "
    + "Sulsang, $49.99, limited quantity starting Friday, Dec 18 with any alcoholic drink order. "
    + "Includes Suyuk, Butter-Grilled Scallops, Padak and Shrimp & Scallion Pancake.";

  function recentlyClosed() {
    try {
      const last = Number(localStorage.getItem(storageKey));
      const elapsed = Date.now() - last;
      return last > 0 && elapsed >= 0 && elapsed < cooldown;
    } catch {
      return false;
    }
  }

  function open() {
    dialog.showModal();
    document.documentElement.classList.add("specials-open");
  }

  button.addEventListener("click", open);
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    document.documentElement.classList.remove("specials-open");
    try {
      localStorage.setItem(storageKey, String(Date.now()));
    } catch {
      // Browsers that block storage must still be able to dismiss the poster.
    }
  });

  // Never interrupt someone who has started browsing while the image loads.
  let autoOpen = !recentlyClosed();
  const cancelAutoOpen = () => { autoOpen = false; };
  const events = ["pointerdown", "keydown", "wheel"];
  if (autoOpen) events.forEach(type => window.addEventListener(type, cancelAutoOpen, { passive: true }));
  function stopListening() {
    events.forEach(type => window.removeEventListener(type, cancelAutoOpen));
  }

  // A missing poster must never block menu loading or leave a dead button.
  image.onerror = stopListening;
  image.onload = () => {
    stopListening();
    dialog.append(close, image);
    document.body.append(dialog);
    bar.append(button);
    if (autoOpen && !document.querySelector("dialog[open]")) {
      open();
    }
  };
  image.src = poster;
})();
