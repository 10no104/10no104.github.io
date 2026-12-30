// Production only. Load the error SDK on the first report, never on the critical path.
(() => {
  "use strict";
  if (!["www.ehwa.ca", "ehwa.ca"].includes(location.hostname) || window.ehwaReportError) return;

  const route = location.pathname.replace(/(?:\/index\.html|\.html|\/)$/, "") || "/home";
  const match = route.match(/^\/(?:(uptown|downtown)\/)?(home|loading|menu|order|reservation|modify|cashier|qr|qr-poster|queen|duke|king|noble|table)$/);
  if (!match) return;
  const [, branch = "shared", page] = match;
  const operations = new Set([
    "uncaught", "unhandled-rejection", "menu-load", "qr-refresh", "order-submit", "server-call",
    "menu-unavailable", "qr-render", "qr-notifications", "order-init", "order-ui",
    "reservation-guest", "reservation-dashboard", "reservation-staff", "bill-load",
    "staff-order", "item-adjust", "payment", "party-close", "dashboard-load", "order-update",
    "table-save", "table-load", "menu-save", "schedule-save", "staff-load", "realtime", "king-status"
  ]);
  const scripts = new Set([
    "dining-branch", "dining-cashier", "dining-legacy-links", "dining-order", "dining-queen",
    "dining-staff", "dining-duke", "duke-orders", "dining-menu-search", "dining-bill",
    "king-access", "king-status", "king-catalog", "king-common", "queen-menu", "queen-receipts",
    "menu-aliases", "menu-categories", "menu-search", "menu-thumbnails", "reservation-create",
    "dining-qr", "dining-qr-cards", "dining-qr-posters", "dining-qr-print", "dining-table",
    "king-admin", "king-flavors", "king-menu", "menu-flavors", "menu-navigation", "menu-loader", "qr-poster-front",
    "qrcode.min", "queen-reservations", "reservation-api", "reservation-dates", "reservation-ui", "uptown-specials"
  ].map(name => "/js/" + name + ".js"));
  const expected = new Set([
    "duplicate", "past_booking", "invalid_booking", "rate_limit", "changed", "Session changed",
    "This QR is not active", "The table session changed", "No active guest for this QR",
    "Guest session is unavailable"
  ]);
  const expectedRpc = /GUEST_ALREADY_PAID|GUEST_PARTY_CONFLICT|PARTY_HAS_REMAINING_BALANCE|not assigned to an active (?:party|table)|Dining Party is not active|Active Guest not found/i;

  // Coarse browser/OS families only. Never attach the raw user agent or a guest/device ID.
  const ua = navigator.userAgent || "";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox"
    : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "other";
  const os = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows" : /Macintosh/.test(ua) ? "macOS" : "other";
  const recent = new Map();
  const rpcCodes = new Set([
    "PGRST202", "PGRST301", "PGRST302", "PGRST303", "42501", "P0001", "23505", "22023",
    "ORDER_PROGRESS_CHANGED", "INACTIVE_ORDER", "PARTY_CHANGED", "BUSINESS_DAY_NOT_OPEN",
    "BUSINESS_DAY_MENU_CHANGED", "BUSINESS_DAY_TABLES_CHANGED", "BUSINESS_DATE_CHANGED"
  ]);
  // Read the version from our own static page bundle. Never copy a page URL.
  function clientBuild() {
    const file = { king: "king-admin", queen: "dining-queen", duke: "dining-duke",
      menu: "menu-loader", order: "menu-loader" }[page];
    if (!file) return;
    const prefix = location.origin + "/js/" + file + ".js?v=";
    const src = Array.from(document.scripts || []).find(script => script.src?.startsWith(prefix))?.src;
    const build = src?.slice(prefix.length);
    if (/^20\d{6}-[a-z0-9-]{1,20}$/.test(build)) return build;
  }
  const qrStates = new Set(["missing", "checking", "active", "inactive", "unavailable", "conflict"]);
  let sdk;

  // Rebuild from approved fields. Never forward raw messages, form data, RPC bodies,
  // query strings, breadcrumbs, function names, identities or local variables.
  function safeFrame(frame) {
    if (!frame.filename) return null;
    let url;
    try { url = new URL(frame.filename, location.origin); } catch { return null; }
    if (url.origin !== location.origin) return null;
    const path = url.pathname;
    if (path !== location.pathname && !scripts.has(path)) return null;
    const result = { filename: path, in_app: true };
    if (Number.isInteger(frame.lineno)) result.lineno = frame.lineno;
    if (Number.isInteger(frame.colno)) result.colno = frame.colno;
    return result;
  }

  function beforeSend(event) {
    const operation = event.tags?.operation;
    if (!operations.has(operation)) return null;
    const cause = event.exception?.values?.[0];
    const frames = (cause?.stacktrace?.frames || []).map(safeFrame).filter(Boolean).slice(-10);
    const type = /^(?:Type|Range|Reference|Syntax|URI|Timeout|Network)?Error$/.test(cause?.type)
      ? cause.type : "Error";
    const tags = { branch, page, operation, browser, os };
    const build = clientBuild();
    if (build) tags.client_build = build;
    if (rpcCodes.has(event.tags.rpc_code)) tags.rpc_code = event.tags.rpc_code;
    if (page === "order" && qrStates.has(event.tags.qr_state)) tags.qr_state = event.tags.qr_state;
    if (["visible", "hidden"].includes(event.tags.visibility)) tags.visibility = event.tags.visibility;
    if (/^[45]\d\d$/.test(event.tags.status)) tags.status = String(event.tags.status);
    const exception = { type, value: "EHWA " + operation };
    if (frames.length) exception.stacktrace = { frames };
    return {
      event_id: event.event_id, timestamp: event.timestamp, platform: "javascript",
      environment: "production", level: "error", tags, exception: { values: [exception] },
      fingerprint: ["{{ default }}", operation, page]
    };
  }

  function loadSdk() {
    return new Promise((resolve) => {
      // Pinned error-only bundle and public DSN from the project's loader. A dashboard
      // toggle must not silently turn on replay, tracing, logs or session collection.
      const script = document.createElement("script");
      script.src = "https://browser.sentry-cdn.com/11.28.0/bundle.min.js";
      script.integrity = "sha384-OmmbY0nBQwYqgYO57W0pUc1yLQVvBfDvateznAdIyDHQoP+WZCJu5SpqgS9T6weB";
      script.crossOrigin = "anonymous";
      script.referrerPolicy = "no-referrer";
      const timeout = setTimeout(() => resolve(null), 15000);
      script.onerror = () => { clearTimeout(timeout); resolve(null); };
      script.onload = () => {
        clearTimeout(timeout);
        try {
          window.Sentry.init({
            dsn: "https://ad9a63156144bde2bc8d4cbb5fcc6b79@o4512621302775808.ingest.us.sentry.io/4512621309788160",
            defaultIntegrations: false, sendClientReports: false,
            dataCollection: {
              userInfo: false, cookies: false, httpHeaders: false, httpBodies: [],
              urlQueryParams: false, stackFrameVariables: false, frameContextLines: 0
            },
            transportOptions: { fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer" } },
            beforeSend
          });
          resolve(window.Sentry);
        } catch { resolve(null); }
      };
      document.head.appendChild(script);
    });
  }

  function report(operation, error) {
    try {
      if (!operations.has(operation) || navigator.onLine === false || error?.name === "AbortError"
        || expected.has(error?.message) || expectedRpc.test(error?.message || "")) return;
      const now = Date.now();
      for (const [key, time] of recent) if (now - time >= 300000) recent.delete(key);
      // One report per operation per five minutes per tab, even for repeated polling failures.
      if (recent.has(operation)) return;
      recent.set(operation, now);
      const tags = { operation, visibility: document.visibilityState };
      const code = rpcCodes.has(error?.rpcReason) ? error.rpcReason : error?.code;
      if (rpcCodes.has(code)) tags.rpc_code = code;
      const qrState = document.body?.dataset?.qrState;
      if (page === "order" && qrStates.has(qrState)) tags.qr_state = qrState;
      if (Number.isInteger(error?.status)) tags.status = error.status;
      sdk ||= loadSdk();
      sdk.then(client => client?.captureException(error, { tags })).catch(() => {});
    } catch { /* Monitoring must never affect an order or an existing error handler. */ }
  }

  window.ehwaReportError = report;
  window.addEventListener("error", event => {
    if (event.error && !event.filename?.startsWith("https://browser.sentry-cdn.com/")) {
      report("uncaught", event.error);
    }
  });
  window.addEventListener("unhandledrejection", event => report("unhandled-rejection", event.reason));
})();
