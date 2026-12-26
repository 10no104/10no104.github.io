// Printed cards and bookmarks still use /test/. The first Downtown cards
// predate the store parameter. A branch menu always keeps its own location.
(() => {
  const menu = /^\/(test|uptown|downtown)\/menu(?:\/(?:index\.html)?)?$/.exec(location.pathname);
  const page = /^\/test\/(cashier|queen|table|qr|qr-poster)(?:\.html)?$/.exec(location.pathname);
  if (!menu && !page) return;

  const params = new URLSearchParams(location.search);
  const hasQr = params.has("qr") || params.has("q");
  let branch = menu?.[1] ?? "test";
  if (branch === "test") {
    const stores = [...params.getAll("store"), ...params.getAll("branch")]
      .map(value => value.trim().toLowerCase());
    branch = stores[0] ?? "downtown";
    // Leave the location chooser visible for invalid or conflicting links.
    if (!["uptown", "downtown"].includes(branch) || stores.some(value => value !== branch)) return;
  } else if (!hasQr) {
    return;
  }

  const destination = page ? `${page[1]}.html` : hasQr ? "order/" : "menu/";
  location.replace(`/${branch}/${destination}${location.search}${location.hash}`);
})();
