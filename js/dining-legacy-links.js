// Old printed cards use /test/menu/?qr=…&store=…, and older Downtown
// cards have no store. A branch-specific menu always keeps its own location.
(() => {
  const params = new URLSearchParams(location.search);
  const [, folder, page] = location.pathname.split("/");
  const legacy = folder === "test";
  const branch = legacy
    ? (params.get("store") || params.get("branch") || "downtown").trim().toLowerCase()
    : folder;
  if (!["uptown", "downtown"].includes(branch)) return;
  let destination;
  if (page === "menu" && (params.has("qr") || params.has("q"))) {
    destination = "order/";
  } else if (legacy && /^cashier(?:\.html)?$/.test(page)) {
    destination = "cashier.html";
  } else if (legacy && /^queen(?:\.html)?$/.test(page) && params.has("guest")) {
    destination = "queen.html";
  }
  if (destination) location.replace(`/${branch}/${destination}${location.search}${location.hash}`);
})();
