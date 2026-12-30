const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const read = file => fs.readFileSync(path.resolve(__dirname, "..", "..", file), "utf8");

function setup(url = "https://www.ehwa.ca/downtown/order/?qr=PRIVATE", blocked = false) {
  const listeners = {};
  const scripts = [];
  const sent = [];
  let options;
  let now = 0;
  const window = {
    addEventListener(name, cb) { listeners[name] = cb; },
    Sentry: {
      init(config) { options = config; },
      captureException(error, context) { sent.push(context.tags); }
    }
  };
  const document = {
    createElement: () => ({}),
    head: { appendChild(script) {
      scripts.push(script);
      if (blocked) script.onerror();
      else script.onload();
    } }
  };
  const context = vm.createContext({
    window, document, location: new URL(url), navigator: { onLine: true },
    Date: { now: () => now }, URL, setTimeout, clearTimeout, AbortSignal
  });
  vm.runInContext(read("js/error-monitor.js"), context);
  return { window, context, scripts, sent, listeners, options: () => options, advance: ms => { now += ms; } };
}

test("only production pages install the monitor and the SDK stays unloaded until an error", () => {
  for (const url of ["http://localhost/uptown/order/", "https://www.ehwa.ca/test/queen.html", "https://www.ehwa.ca/404.html",
    "https://example.com/king.html"]) assert.equal(setup(url).window.ehwaReportError, undefined);
  for (const folder of [".", "uptown", "downtown"]) {
    for (const name of fs.readdirSync(path.resolve(__dirname, "..", "..", folder), { recursive: folder !== "." })) {
      if (!name.endsWith(".html")) continue;
      const file = path.join(folder, name);
      if (file === "404.html") {
        assert.doesNotMatch(read(file), /js\/error-monitor\.js/);
        continue;
      }
      assert.equal(read(file).split("js/error-monitor.js").length, 2, file);
      const { window, scripts } = setup("https://ehwa.ca/" + file);
      assert.equal(typeof window.ehwaReportError, "function", file);
      assert.equal(scripts.length, 0);
    }
  }
});

test("beforeSend discards free text, IDs, URLs, credentials, third party frames and context", () => {
  const { window, options } = setup();
  window.ehwaReportError("order-submit", new Error("PRIVATE"));
  const config = options();
  assert.equal(config.defaultIntegrations, false);
  assert.equal(config.dataCollection.userInfo, false);
  assert.equal(config.transportOptions.fetchOptions.referrerPolicy, "no-referrer");
  assert.equal(config.beforeSend({ tags: { operation: "PRIVATE" } }), null);
  const event = config.beforeSend({
    tags: { operation: "order-submit", status: 503, guest: "PRIVATE" }, user: { id: "PRIVATE" },
    breadcrumbs: ["PRIVATE"], request: { headers: { authorization: "PRIVATE" } },
    exception: { values: [{ type: "PRIVATE", value: "PRIVATE", stacktrace: { frames: [
      { filename: "https://example.net/PRIVATE" }, { filename: "/js/dining-private.js" },
      { filename: "https://www.ehwa.ca/js/dining-order.js?qr=PRIVATE", lineno: 23, vars: "PRIVATE" }
    ] } }] }
  });
  assert.doesNotMatch(JSON.stringify(event), /private/i);
  assert.equal(event.tags.branch, "downtown");
  assert.equal(event.tags.status, "503");
  assert.equal(event.exception.values[0].stacktrace.frames.length, 1);
  assert.equal(event.exception.values[0].stacktrace.frames[0].lineno, 23);
});

test("expected failures stay local and polling is limited independently per operation", async () => {
  const { window, listeners, scripts, sent, advance } = setup();
  for (const reason of ["duplicate", "This QR is not active", "GUEST_ALREADY_PAID", "GUEST_PARTY_CONFLICT"]) {
    window.ehwaReportError("order-submit", new Error(reason));
  }
  assert.equal(scripts.length, 0);
  for (let i = 0; i < 20; i++) window.ehwaReportError("order-submit", new Error());
  listeners.error({ error: new Error() });
  listeners.unhandledrejection({ reason: new Error() });
  advance(300000);
  window.ehwaReportError("order-submit", new Error());
  await Promise.resolve();
  assert.equal(scripts.length, 1);
  assert.deepEqual(sent.map(t => t.operation), ["order-submit", "uncaught", "unhandled-rejection", "order-submit"]);
});

test("QR diagnostics keep only the known session state and page visibility", async () => {
  const { context, sent, options, window } = setup();
  context.document.body = { dataset: { qrState: "inactive", guest: "PRIVATE" } };
  context.document.visibilityState = "hidden";
  window.ehwaReportError("qr-render", new TypeError("PRIVATE"));
  await Promise.resolve();
  const event = options().beforeSend({ tags: sent[0] });
  assert.equal(event.tags.qr_state, "inactive");
  assert.equal(event.tags.visibility, "hidden");
  const unsafe = options().beforeSend({
    tags: { operation: "order-ui", qr_state: "PRIVATE", visibility: "PRIVATE" }
  });
  assert.doesNotMatch(JSON.stringify([event, unsafe]), /PRIVATE/);
});

test("reservation logic preserves successful responses and errors when Sentry is blocked", async () => {
  const { window, context, scripts } = setup("https://ehwa.ca/uptown/reservation/", true);
  vm.runInContext(read("js/reservation-api.js"), context);
  const call = () => window.ReservationAPI.guest("create", "PRIVATE");
  context.fetch = async () => Response.json({ duplicate: true });
  await assert.rejects(call(), /duplicate/);
  assert.equal(scripts.length, 0);
  context.fetch = async () => Response.json({ error: "PRIVATE" }, { status: 503 });
  await assert.rejects(call(), /PRIVATE/);
  assert.equal(scripts.length, 1);
  context.fetch = async () => Response.json({ saved: true });
  assert.equal((await call()).saved, true);
});

test("King and Queen diagnostics allow only known RPC codes, build versions and app frames", async () => {
  const { window, context, sent, options } = setup("https://www.ehwa.ca/king.html");
  context.document.scripts = [{ src: "https://www.ehwa.ca/js/king-admin.js?v=20261230-sync1" }];
  window.ehwaReportError("king-status", { code: "42501", message: "PRIVATE" });
  window.ehwaReportError("order-update", { code: "P0001", rpcReason: "ORDER_PROGRESS_CHANGED" });
  window.ehwaReportError("payment", { code: "PRIVATE", rpcReason: "PRIVATE" });
  await Promise.resolve();
  assert.equal(sent[1].rpc_code, "ORDER_PROGRESS_CHANGED");
  assert.equal(sent[2].rpc_code, undefined);
  const event = options().beforeSend({ tags: sent[0], exception: { values: [
    { stacktrace: { frames: [{ filename: "/js/king-status.js?user=PRIVATE", lineno: 15 }] } }
  ] } });
  assert.equal(event.tags.client_build, "20261230-sync1");
  assert.equal(event.tags.rpc_code, "42501");
  assert.equal(event.exception.values[0].stacktrace.frames[0].filename, "/js/king-status.js");
  context.document.scripts[0].src += "&token=PRIVATE";
  const unsafe = options().beforeSend({ tags: { operation: "payment", rpc_code: "PRIVATE", client_build: "PRIVATE" } });
  assert.doesNotMatch(JSON.stringify([event, sent, unsafe]), /PRIVATE/);
});
