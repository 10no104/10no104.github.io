const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const DiningBill = require("../js/dining-bill.js");

const source = fs.readFileSync(require.resolve("../js/dining-queen.js"), "utf8");

// Run the production map and checkout renderers without the staff login or browser timers.
function queen() {
  const state = {
    partyQrPoolAvailable: true, selectedPartyTableCodes: new Set(),
    diningRequests: [{ party_id: 1, kind: "order", items: [{ quantity: 1 }] }],
    adjustmentSavingIds: new Set(), staffOrderDrafts: new Map(), staffManualCart: {}, staffManualNote: ""
  };
  const context = vm.createContext({
    state, DiningBill, requestCurrency: new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" })
  });
  for (const name of [
    "normalizeDiningPartySnapshot", "getTableMapPreviewStatus", "getDiningPartyTables",
    "getDiningTableRecord", "getDiningParty", "getDiningPartyQrs", "getDiningPartyToneClass",
    "getServiceItems", "getCurrentTableSessionRequests", "isOpenRequest", "countOutstanding",
    "servedCount", "renderFloorTable", "escapeHtml", "renderBillControls", "buildSimpleBillData",
    "receivedRounding", "displayCents", "formatRequestMoney",
    "renderTableSummary", "renderVoidRows", "renderOrderItemCustomizations",
    "staffCartItems", "staffCartPreviewRows", "hasStaffOrderDraft", "staffOrderLabel",
    "staffMenuRows", "refreshStaffMenuSearchResults",
    "openTableOrderHistoryModal", "dismissTableOrderHistoryModal", "closeTableOrderHistoryModal",
    "billColor", "renderSplitItems", "renderSplitControls",
    "normalizeDiningRequest", "mergeDiningRequestRows", "submitDiningStaffOrder", "reconcileDiningRequests",
    "refreshDiningPartySnapshot", "loadTableOrderBalance",
    "recordSelectedPartyPayment", "recordDiningPayment", "endSelectedTableSession", "closeDiningParty",
    "handleDiningRealtimeChange",
    "startTableSeating", "openGuestStep", "renderGuestStep", "submitGuestStep",
    "formatDiningQrList", "getSelectedPartyTableLabel"
  ]) {
    const start = source.indexOf("function " + name + "(");
    assert.notEqual(start, -1, name);
    vm.runInContext(source.slice(source.lastIndexOf("\n", start) + 1, source.indexOf("\n}", start) + 2), context);
  }
  state.partySnapshot = context.normalizeDiningPartySnapshot({
    parties: [{ id: 1, expected_guest_count: 6 }],
    tables: [{ id: 9, table_code: "C1", current_party_id: 1 }],
    party_tables: [{ party_id: 1, table_id: 9 }, { party_id: 1, table_id: 10, left_at: "earlier" }]
  });
  return context;
}

test("the live cart shows quantities and line totals even outside the current menu filter", () => {
  const ctx = queen();
  Object.assign(ctx.state, {
    staffManualCart: { 1: 2, 2: 1, 3: 0 }, staffMenuQuery: "치킨", staffMenuCategory: "Chicken",
    staffMenuItems: [
      { id: 1, name_ko: "치킨", price: 15.55 },
      { id: 2, name_en: "Rice & <Soup>", price: 6 },
      { id: 3, name_en: "Tea", price: 2 }
    ]
  });
  const html = ctx.staffCartPreviewRows(ctx.staffCartItems());
  assert.match(html, /2×.*치킨\s*<\/span>\s*<strong>\$31\.10/);
  assert.match(html, /1×.*Rice &amp; &lt;Soup&gt;/);
  assert.match(html, /data-show-cart-item="2"/);
  assert.doesNotMatch(html, /data-staff-menu-(increment|decrement)/);
  assert.doesNotMatch(html, /Tea/);
});

test("jumping from the cart exposes the exact menu item once without changing the current filter", () => {
  const ctx = queen();
  const rows = {};
  const items = [
    { id: 7, category: "Food", name_ko: "치킨", price: 18 },
    { id: 8, category: "Special", name_ko: "치킨", price: 21 }
  ];
  Object.assign(ctx, {
    document: { getElementById: () => rows }, DiningMenuSearch: require("../js/dining-menu-search.js"),
    previousStaffMenuItems: () => [], orderItemType: () => "food"
  });
  Object.assign(ctx.state, {
    staffManualCart: { 8: 2 }, staffMenuItems: items, staffMenuQuery: "치킨", staffMenuCategory: "Food"
  });
  ctx.refreshStaffMenuSearchResults(items[1]);
  assert.match(rows.innerHTML, /From cart[\s\S]*data-staff-menu-row="8"[\s\S]*data-staff-menu-row="7"/);
  assert.match(rows.innerHTML, /data-staff-menu-decrement="8"[\s\S]*<span>2<\/span>/);
  assert.equal(ctx.state.staffMenuQuery, "치킨");
  assert.equal(ctx.state.staffMenuCategory, "Food");
  assert.deepEqual(ctx.state.staffManualCart, { 8: 2 });
  ctx.refreshStaffMenuSearchResults();
  assert.doesNotMatch(rows.innerHTML, /data-staff-menu-row="8"/);
  ctx.state.staffMenuCategory = "All";
  ctx.refreshStaffMenuSearchResults(items[1]);
  assert.doesNotMatch(rows.innerHTML, /From cart/);
  assert.equal(rows.innerHTML.match(/data-staff-menu-row="8"/g).length, 1);
});

test("dismissed drafts stay with one party, retain retry keys and expire when the party leaves", async () => {
  const ctx = queen();
  const { state } = ctx;
  const element = { focus() {}, replaceChildren() {}, setAttribute() {}, classList: { add() {}, remove() {} } };
  Object.assign(ctx, {
    document: { getElementById: () => element, querySelector: () => element },
    paymentDialog: {}, guestDialog: {}, shareDialog: {}, correctionDialog: {},
    tableMinuteTimer: null, clearTimeout() {}, renderTableOrderHistoryModal() {}, loadTableOrderBalance() {},
    partyReadId: 0, appliedPartyRead: 0
  });
  const table = state.partySnapshot.tables[0];
  state.partySnapshot.parties.push({ id: 2, status: "ACTIVE" });
  ctx.openTableOrderHistoryModal("C1");
  state.staffManualCart = { 7: 2 };
  state.staffManualNote = "덜 맵게";
  state.staffOrderAttempt = { key: "retry" };
  ctx.dismissTableOrderHistoryModal();
  table.current_party_id = 2;
  ctx.openTableOrderHistoryModal("C1");
  assert.equal(ctx.hasStaffOrderDraft(), false);
  assert.equal(state.staffOrderAttempt, null);
  ctx.dismissTableOrderHistoryModal();
  table.current_party_id = 1;
  ctx.openTableOrderHistoryModal("C1");
  assert.equal(state.staffManualCart[7], 2);
  assert.equal(state.staffManualNote, "덜 맵게");
  assert.equal(state.staffOrderAttempt.key, "retry");
  ctx.closeTableOrderHistoryModal();
  ctx.openTableOrderHistoryModal("C1");
  assert.equal(ctx.hasStaffOrderDraft(), false);
  state.staffManualCart = { 7: 1 };
  ctx.dismissTableOrderHistoryModal();
  assert.equal(state.staffOrderDrafts.size, 1);
  ctx.fetchDiningAdminSnapshot = async () => ctx.normalizeDiningPartySnapshot({ parties: [{ id: 1, status: "CLOSED" }] });
  await ctx.refreshDiningPartySnapshot();
  assert.equal(state.staffOrderDrafts.size, 0);
});

test("staff orders go to the matching ticket for manual confirmation only on success", async () => {
  const ctx = queen();
  const { state } = ctx;
  const actions = [];
  Object.assign(state, {
    diningRequests: [], dismissedFullscreenRequestIds: new Set(),
    tableOrderHistoryPartyId: 1, tableOrderHistoryTableCode: "C1", staffManualCart: { 7: 1 }
  });
  Object.assign(ctx, {
    window: {}, branchLabel: "Uptown", balanceLoadId: 0,
    renderTableOrderHistoryModal() {}, renderDiningRequests() {}, refreshBusinessDay() {},
    createPaymentIdempotencyKey: () => "test",
    closeTableOrderHistoryModal() {
      assert.equal(state.staffManualOrderSaving, false);
      actions.push("closed");
    },
    openRequestQueue(id) { actions.push(id); },
    callQueenDiningRpc: async () => { throw new Error("offline"); }
  });
  await ctx.submitDiningStaffOrder();
  assert.deepEqual(actions, []);
  assert.equal(state.staffManualCart[7], 1);
  assert.equal(state.staffManualOrderSaving, false);
  assert.ok(state.partyActionError);

  const ticket = { id: 42, party_id: 1, table_code: "C1", kind: "order", status: "new" };
  ctx.callQueenDiningRpc = async name => {
    actions.push(name);
    return { request: ticket };
  };
  let finishIndex;
  ctx.fetchDiningRequestIndex = () => new Promise(resolve => { finishIndex = resolve; });
  const staleRead = ctx.reconcileDiningRequests();
  await ctx.submitDiningStaffOrder();
  finishIndex([]);
  await staleRead;
  assert.deepEqual(actions, ["submit_dining_staff_order", "closed", 42]);
  assert.deepEqual([...state.dismissedFullscreenRequestIds], [42]);
  assert.equal(state.diningRequests[0].id, 42);
  assert.equal(state.diningRequests[0].status, "new");
});

test("lost staff order receipts retry the same draft once and allow a deliberate repeat", async () => {
  const ctx = queen();
  const keys = [];
  let attempts = 0, finish;
  Object.assign(ctx.state, {
    tableOrderHistoryPartyId: 1, tableOrderHistoryTableCode: "C1", staffManualCart: { 7: 1 },
    diningRequests: [], dismissedFullscreenRequestIds: new Set()
  });
  Object.assign(ctx, {
    window: {}, branchLabel: "Uptown", balanceLoadId: 0,
    renderTableOrderHistoryModal() {}, renderDiningRequests() {}, refreshBusinessDay() {},
    closeTableOrderHistoryModal() {}, openRequestQueue() {},
    createPaymentIdempotencyKey: () => ++attempts,
    callQueenDiningRpc: async (name, args) => {
      keys.push(args.p_idempotency_key);
      if (keys.length === 1) return new Promise((_, reject) => { finish = reject; });
      return { request: { id: 40 + attempts, party_id: 1, table_code: "C1", kind: "order" } };
    }
  });
  const first = ctx.submitDiningStaffOrder();
  await ctx.submitDiningStaffOrder();
  assert.deepEqual(keys, [1]);
  finish(new Error("lost receipt"));
  await first;
  await ctx.submitDiningStaffOrder();
  await ctx.submitDiningStaffOrder();
  assert.deepEqual(keys, [1, 1, 2]);
  assert.equal(ctx.state.diningRequests.length, 2);
  ctx.callQueenDiningRpc = async (name, args) => {
    keys.push(args.p_idempotency_key);
    throw new Error("offline");
  };
  await ctx.submitDiningStaffOrder();
  ctx.state.staffManualCart[7] = 2;
  await ctx.submitDiningStaffOrder();
  assert.deepEqual(keys.slice(-2), [3, 4]);
});

test("a slow floor read cannot revert a newer seating update", async () => {
  const ctx = queen();
  let finish;
  Object.assign(ctx, { partyReadId: 0, appliedPartyRead: 0,
    fetchDiningAdminSnapshot: () => new Promise(resolve => { finish = resolve; })
  });
  const earlier = ctx.refreshDiningPartySnapshot();
  const latest = { tables: [{ table_code: "A2", current_party_id: 5 }], qrPoolAvailable: true };
  ctx.fetchDiningAdminSnapshot = async () => latest;
  await ctx.refreshDiningPartySnapshot();
  finish({ tables: [], qrPoolAvailable: false });
  await earlier;
  assert.equal(ctx.state.partySnapshot, latest);
  assert.equal(ctx.state.partyQrPoolAvailable, true);
});

test("superseded, incomplete and unrelated balances cannot authorize checkout", async () => {
  const ctx = queen();
  let finish;
  ctx.state.tableOrderHistoryPartyId = 1;
  Object.assign(ctx, { branchLabel: "Uptown", balanceLoadId: 0, renderTableOrderHistoryModal() {},
    callQueenDiningRpc: () => new Promise(resolve => { finish = resolve; })
  });
  const stale = ctx.loadTableOrderBalance(1);
  const latest = { party_id: 1, remaining: 12, items: [] };
  ctx.callQueenDiningRpc = async () => latest;
  await ctx.loadTableOrderBalance(1);
  finish({ party_id: 1, remaining: 0, items: [] });
  assert.equal(await stale, null);
  assert.equal(ctx.state.tableOrderBalance, latest);
  for (const result of [{ party_id: 2, remaining: 0, items: [] }, { party_id: 1, items: [] }]) {
    ctx.callQueenDiningRpc = async () => result;
    assert.equal(await ctx.loadTableOrderBalance(1), null);
    assert.equal(ctx.state.tableOrderBalance, null);
    assert.equal(ctx.state.tableOrderBalanceBusy, false);
  }
});

// Hold the final balance read open so the payment broadcast arrives during close.
function checkout() {
  const ctx = queen();
  const { state } = ctx;
  const calls = [], errors = [];
  const due = { party_id: 1, ledger_enabled: true, remaining: 8,
    items: [{ order_item_id: 7, quantity: 1, total: 8, remaining: 8 }] };
  const paid = { ...due, remaining: 0, items: [] };
  let started, finish;
  const checking = new Promise(resolve => { started = resolve; });
  Object.assign(state, {
    diningRequests: [], partyArchitectureAvailable: true, tableView: "payment",
    tableOrderHistoryPartyId: 1, tableOrderHistoryTableCode: "C1", tableOrderHistoryPartyTableCodes: ["C1"],
    tableOrderBalance: due, tableSplit: null
  });
  Object.assign(ctx, {
    window: { ehwaReportError: (op, error) => errors.push([op, error.message]) },
    branchLabel: "Uptown", staffLocked: false, balanceLoadId: 0,
    DINING_REQUESTS_TABLE: "requests", DINING_QR_SESSIONS_TABLE: "sessions", DINING_TABLE_LAYOUTS_TABLE: "layouts",
    renderTableOrderHistoryModal() {}, renderDiningRequests() {}, scheduleDiningRealtimeRefresh() {},
    async refreshBusinessDay() {}, async refreshPartyOperationData() {},
    closeTableOrderHistoryModal() { state.tableOrderHistoryPartyId = null; },
    choosePayment: async () => "card", billPaymentKey: async () => "test",
    async callQueenDiningRpc(name) {
      calls.push(name);
      if (name === "record_dining_payment") return { balance: paid };
      if (name === "close_dining_party") return true;
      assert.equal(name, "get_dining_party_balance");
      if (!state.tableSessionEnding) return calls.length === 1 ? due : paid;
      if (finish) return paid;
      return new Promise(resolve => { finish = resolve; started(); });
    }
  });
  const done = ctx.recordSelectedPartyPayment();
  const broadcast = () => ctx.handleDiningRealtimeChange({
    branch: "uptown", entity: "dining_payments", party_id: 1
  });
  return { ctx, calls, errors, checking, broadcast, done, finish: (balance = paid) => finish(balance) };
}

test("payment broadcasts during Pay & close cannot supersede the final balance check", async () => {
  const flow = checkout();
  await flow.checking;
  flow.broadcast();
  flow.broadcast();
  await flow.ctx.recordSelectedPartyPayment();
  flow.finish();
  await flow.done;
  assert.deepEqual(flow.errors, []);
  assert.deepEqual(flow.calls, ["get_dining_party_balance", "record_dining_payment",
    "get_dining_party_balance", "close_dining_party"]);
  assert.equal(flow.ctx.state.tableOrderHistoryPartyId, null);
  assert.equal(flow.ctx.state.tableSessionEnding, false);
  assert.equal(flow.ctx.state.diningRealtimeNeedsPartyRefresh, true);
});

test("an unavailable balance still blocks close and deferred broadcasts refresh only once", async () => {
  const flow = checkout();
  await flow.checking;
  flow.broadcast();
  flow.broadcast();
  flow.finish(null);
  await flow.done;
  assert.deepEqual(flow.errors, [["payment", "BALANCE_UNAVAILABLE"]]);
  assert.deepEqual(flow.calls, ["get_dining_party_balance", "record_dining_payment",
    "get_dining_party_balance", "get_dining_party_balance"]);
  assert.equal(flow.ctx.state.tableOrderHistoryPartyId, 1);
  assert.equal(flow.ctx.state.tableOrderBalance.remaining, 0);
  assert.match(flow.ctx.state.partyActionError, /Payment recorded/);
  assert.equal(flow.ctx.state.tableSessionEnding, false);
});

test("remaining charges or new pending requests during verification prevent automatic close", async () => {
  for (const remaining of [2, 0]) {
    const flow = checkout();
    await flow.checking;
    if (!remaining) flow.ctx.state.diningRequests.push({ party_id: 1, kind: "call", status: "new" });
    flow.finish({ party_id: 1, remaining, items: [] });
    await flow.done;
    assert.equal(flow.calls.includes("close_dining_party"), false);
    assert.equal(flow.ctx.state.tableOrderHistoryPartyId, 1);
    assert.equal(flow.ctx.state.tableSessionEnding, false);
  }
});

test("both seating routes require a new count, while editing starts at the saved count", () => {
  const ctx = queen();
  const input = {
    value: "7",
    get valueAsNumber() { return this.value === "" ? NaN : Number(this.value); },
    get validity() { return { valid: this.value !== "" }; }
  };
  const location = {};
  Object.assign(ctx, {
    DINING_QR_COUNT: 40, getActiveDiningPartyQr: () => null,
    guestDialog: { querySelectorAll: () => [], showModal() {} },
    guestInput: input, guestError: {}, guestSubmit: {}, seatAndOrder: {},
    document: { getElementById: id => id === "guestCountLocation" ? location : {} }
  });
  ctx.state.selectedPartyTableCodes.add("C1");
  for (const qr of [null, 7]) {
    ctx.startTableSeating(qr);
    assert.equal(location.textContent, qr ? "Table C1 · QR 07" : "Table C1 · No QR");
    assert.equal(input.value, "");
    assert.equal(ctx.guestSubmit.disabled, true);
    assert.equal(ctx.seatAndOrder.hidden, false);
    assert.equal(ctx.seatAndOrder.disabled, true);
    input.value = "4";
    ctx.renderGuestStep();
    assert.equal(ctx.guestSubmit.disabled, false);
    assert.equal(ctx.seatAndOrder.disabled, false);
  }
  ctx.openGuestStep({ partyId: 1, tables: ["C1"], qrs: [], original: 6 });
  assert.equal(input.valueAsNumber, 6);
  assert.equal(ctx.guestSubmit.disabled, true);
  input.value = "5";
  ctx.renderGuestStep();
  assert.equal(ctx.guestSubmit.disabled, false);
  assert.equal(ctx.seatAndOrder.hidden, true);
  assert.equal(ctx.seatAndOrder.disabled, true);
});

test("Open & order enters the saved table only after seating succeeds", async () => {
  const ctx = queen();
  const actions = [];
  Object.assign(ctx, {
    guestStep: { tables: ["A2", "A3"], qrs: [{ qr_number: 7 }] },
    guestDialog: { open: true, querySelectorAll: () => [], close() { this.open = false; } },
    guestInput: { valueAsNumber: 5, validity: { valid: true } },
    guestError: {}, guestSubmit: {}, seatAndOrder: {},
    renderDiningRequests() {},
    closeQrAssignmentModal() { actions.push("map"); },
    openTableOrderHistoryModal(code) { actions.push(code); },
    openStaffOrder() { actions.push("menu"); },
    savePartySetup: async () => { throw new Error("unavailable"); }
  });
  const event = { preventDefault() {}, submitter: ctx.seatAndOrder };
  await ctx.submitGuestStep(event);
  assert.deepEqual(actions, []);
  assert.equal(ctx.guestDialog.open, true);
  ctx.savePartySetup = async (codes, qrs, count) => {
    assert.deepEqual([...codes], ["A2", "A3"]);
    assert.deepEqual([...qrs], [7]);
    assert.equal(count, 5);
    assert.equal(ctx.seatAndOrder.disabled, true);
    return "A3";
  };
  await ctx.submitGuestStep(event);
  assert.deepEqual(actions, ["map", "A3", "menu"]);
  ctx.guestDialog.open = true;
  ctx.renderGuestStep();
  await ctx.submitGuestStep({ ...event, submitter: ctx.guestSubmit });
  assert.deepEqual(actions, ["map", "A3", "menu", "map"]);
});

test("the extra Add order button only appears on an empty table summary", () => {
  const { renderTableSummary } = queen();
  const balance = { ledger_enabled: true, items: [], total: 0 };
  assert.match(renderTableSummary([], balance, true).html, /data-open-staff-order/);
  assert.doesNotMatch(renderTableSummary([], balance, false).html, /data-open-staff-order/);
  const item = { order_item_id: 1, name_en: "Sprite", quantity: 1, unit_price: 3.99 };
  balance.items.push(item);
  balance.total = 4.51;
  const receipt = renderTableSummary([], balance, true);
  assert.equal(receipt.total, 4.51);
  assert.match(receipt.html, /Sprite/);
  assert.doesNotMatch(receipt.html, /data-open-staff-order/);
  Object.assign(item, { quantity: 0, voided_quantity: 1 });
  balance.total = 0;
  const voided = renderTableSummary([], balance, true);
  assert.match(voided.html, /Void[\s\S]*Sprite[\s\S]*\$0\.00/);
  assert.doesNotMatch(voided.html, /No orders yet/);
});

test("split pieces keep the bill number and color when the active bill changes", () => {
  const { renderSplitItems, renderSplitControls } = queen();
  const balance = { remaining: 12, items: [
    { order_item_id: 7, name_en: "Soup", quantity: 1, total: 12, remaining: 12 }
  ] };
  const plan = DiningBill.create(balance, true);
  assert.match(renderSplitItems(plan, balance, []), /aria-label="SPLIT ITEM · Soup">SPLIT ITEM<\/button>/);
  DiningBill.divide(plan.groups[0], 3);
  DiningBill.assign(plan, 0, 0);
  plan.active = 1;
  DiningBill.assign(plan, 0, 1);
  const items = renderSplitItems(plan, balance, []);
  const tabs = renderSplitControls(plan, balance, "", 0);
  assert.match(items, /aria-label="Edit split · Soup">Edit split<\/button>/);
  assert.match(tabs, /data-even[^>]*>Split evenly<\/button>/);
  assert.match(items, /data-bill-color="1"[^>]*aria-pressed="false"[^>]*>[\s\S]*?>Bill 1</);
  assert.match(items, /data-bill-color="2"[^>]*aria-pressed="true"[^>]*>[\s\S]*?>✓ Bill 2</);
  assert.match(items, /data-bill-color="none"/);
  assert.match(tabs, /data-bill-index="1" data-bill-color="2" aria-pressed="true"/);
  plan.groups[0].owners[0] = -1;
  assert.doesNotMatch(renderSplitItems(plan, balance, []), /data-share-unit/);
  assert.match(renderSplitItems(plan, balance, []), /data-bill-color="paid"[^>]*disabled>[\s\S]*?Paid · Bill 1/);
});

test("staff and numbered QR tables use the same single/group rules, independent of headcount", () => {
  const { state, renderFloorTable } = queen();
  const table = () => renderFloorTable({ tableCode: "C1", shape: "square", x: 0, y: 0, w: 10, h: 10 });
  assert.match(table(), /is-single/);
  assert.match(table(), /No QR/);
  assert.doesNotMatch(table(), /PARTY|is-group/);
  state.partySnapshot.partyQrs.push({ party_id: 1, table_id: 9, qr_number: 7 });
  assert.match(table(), /QR 07/);
  assert.match(table(), /is-single/);
  state.partySnapshot.partyTables[1].left_at = null;
  assert.match(table(), /is-group/);
  state.partySnapshot.partyQrs = [];
  assert.match(table(), /is-group/);
  state.diningRequests = [];
  assert.match(table(), /is-no-orders/);
});

test("checkout opens as one bill even for six guests, and only offers close when settled", () => {
  const { state, renderBillControls } = queen();
  const party = state.partySnapshot.parties[0];
  const balance = { ledger_enabled: true, total: 10, remaining: 10, items: [] };
  const render = () => renderBillControls(balance, [], 0, party, null);
  assert.equal(party.expected_guest_count, 6);
  assert.match(render(), /1 bill/);
  assert.match(render(), /data-start-split/);
  assert.match(render(), /Pay & close/);
  balance.paid = 10;
  balance.remaining = 0;
  assert.match(render(), /data-close-table/);
  assert.doesNotMatch(render(), /data-record-party-payment|data-start-split/);
});
