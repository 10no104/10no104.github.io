const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function setup() {
  const reports = [];
  const elements = {};
  const element = () => ({
    classList: { toggle() {}, contains: () => false }, dataset: {},
    querySelector() { return this.span ??= {}; }
  });
  const document = {
    body: element(), documentElement: { dataset: { branch: "downtown" } },
    getElementById: id => elements[id] ??= element(),
    querySelectorAll: () => []
  };
  const context = vm.createContext({
    document, console,
    window: { clearTimeout, clearInterval, ehwaReportError: name => reports.push(name) }
  });
  const run = code => vm.runInContext(code, context);
  run(fs.readFileSync(require.resolve("../js/dining-branch"), "utf8"));
  const source = fs.readFileSync(require.resolve("../js/dining-order"), "utf8");
  run(source.slice(0, source.indexOf("async function bootstrap()")));
  run("currentQrNumber = 1; renderGuestOrderHistory = () => {};");
  return { context, elements, reports, run };
}

test("an unassigned QR shows a menu notice until it becomes active", async () => {
  const { context, elements, reports, run } = setup();
  for (const target of ["party", "table"]) {
    context.resolveDiningGuest = async () => { throw new Error("Not assigned to an active " + target); };
    await context.refreshQrSession();
    assert.equal(context.hasActiveDiningSession(), false);
    assert.equal(elements.qrNotice.hidden, false);
    assert.match(elements.qrNotice.span.textContent, /start this table/);
    assert.equal(elements.checkQr.disabled, false);
  }
  run(`
    resolveDiningGuest = async () => {
      currentQrSession = { table_code: "A" };
      return currentGuest = { guest_id: "test", party_id: 1 };
    };
    fetchPartySessionRequests = async () => [];
    showAndReadGuestNotifications = async () => {};
  `);
  await context.refreshQrSession({ manual: true });
  assert.equal(context.hasActiveDiningSession(), true);
  assert.equal(elements.qrNotice.hidden, true);
  assert.deepEqual(reports, []);
});

test("rejected realtime cleanup and QR render failure are handled independently", async () => {
  const { context, reports, elements, run } = setup();
  run(`
    diningRealtimeClient = { async removeChannel() { throw new TypeError(); } };
    diningRealtimeChannel = {};
    resolveDiningGuest = async () => { throw new Error("Not assigned to an active party"); };
    renderGuestOrderHistory = () => { throw new TypeError(); };
  `);
  await context.refreshQrSession();
  assert.deepEqual(reports, ["realtime", "qr-render"]);
  assert.match(elements.qrNotice.span.textContent, /Could not update/);
  assert.equal(elements.checkQr.disabled, false);
});

test("a render failure after confirmation keeps the order sent and clears the cart", async () => {
  const { context, reports, elements, run } = setup();
  let sends = 0;
  context.submitDiningRequest = async () => { sends++; return { id: 9 }; };
  context.FormData = class { entries() { return []; } };
  const form = context.document.getElementById("orderForm");
  form.addEventListener = (name, callback) => { form[name] = callback; };
  run(`
    currentQrSession = {};
    cartItems = [{}];
    buildOrderPayload = () => ({});
    renderOrderSummary = () => { throw new TypeError(); };
    syncQrSessionUi = () => {};
    setupOrderForm();
  `);
  form.submit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 1);
  assert.equal(run("cartItems.length"), 0);
  assert.equal(elements.orderStatus.textContent, "Order #9 sent.");
  assert.deepEqual(reports, ["order-ui"]);
});
