// GitHub Pages serves 404.html for missing printed-card and bookmark URLs.
// The first Downtown cards predate the store parameter.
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
    // Never pass a guest or QR identifier to an ambiguous location.
    if (!["uptown", "downtown"].includes(branch) || stores.some(value => value !== branch)) {
      document.addEventListener("DOMContentLoaded", () => {
        document.querySelector("h1").textContent = "Location unclear";
        for (const store of ["downtown", "uptown"]) {
          document.getElementById(store).href = `/${store}/${page ? page[1] + ".html" : "menu/"}`;
        }
      }, { once: true });
      return;
    }
  } else if (!hasQr) {
    return;
  }

  const destination = page ? `${page[1]}.html` : hasQr ? "order/" : "menu/";
  location.replace(`/${branch}/${destination}${location.search}${location.hash}`);
})();
