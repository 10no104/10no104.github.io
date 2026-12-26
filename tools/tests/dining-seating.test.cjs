const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const DiningBill = require("../../js/dining-bill.js");

const source = fs.readFileSync(require.resolve("../../js/dining-queen.js"), "utf8");

// Run the production map and checkout renderers without the staff login or browser timers.
function queen() {
  const state = {
    partyQrPoolAvailable: true, selectedPartyTableCodes: new Set(),
    diningRequests: [{ party_id: 1, kind: "order", items: [{ quantity: 1 }] }],
    adjustmentSavingIds: new Set(), staffOrderDrafts: new Map(), staffManualCart: {}, staffItemNotes: {}, staffManualNote: ""
  };
  const context = vm.createContext({
    state, DiningBill, DiningMenuSearch: require("../../js/dining-menu-search.js"),
    requestCurrency: new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" })
  });
  for (const name of [
    "normalizeDiningPartySnapshot", "getTableMapPreviewStatus", "getDiningPartyTables",
    "openTableMove", "seatingMatches", "isTableAvailableForPartySelection", "getActiveTableSession",
    "canChooseSeat", "canSubmitSeating", "toggleTableSeat", "confirmTableMerge",
    "getDiningTableRecord", "getDiningParty", "getDiningPartyQrs", "getDiningTableQrs", "getDiningPartyToneClass",
    "getServiceItems", "getCurrentTableSessionRequests", "isOpenRequest", "countOutstanding",
    "servedCount", "renderFloorTable", "renderFallbackTableCards", "tableMapMinutes", "renderTableMetrics",
    "escapeHtml", "renderBillControls", "buildSimpleBillData",
    "receivedRounding", "displayCents", "formatRequestMoney", "queenMenuName",
    "renderTableSummary", "renderTableSummaryAmounts", "renderVoidRows", "renderOrderItemCustomizations",
    "renderTableOrigin", "billItemSources", "renderTableDetails", "formatRequestClock",
    "staffCartItems", "staffCartPreviewRows", "hasStaffOrderDraft", "staffOrderLabel",
    "staffMenuRows", "refreshStaffMenuSearchResults",
    "loadPastOrderArchive", "pastOrderRequests", "getPastOrderHistorySessions", "findOrderHistoryQrSession",
    "getServedOrderHistoryRequests", "getRequestBusinessDate", "renderServedOrderHistory",
    "getOrderHistorySessionItems", "formatOrderItemCustomizations", "orderItemType",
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

test("Group retains all current seats, selects the entire other group and rechecks vacancies", async () => {
  const q = queen();
  q.renderTableOrderHistoryModal = () => {};
  Object.assign(q.state, {
    tableOrderHistoryPartyId: 1, tableOrderHistoryTableCode: "A2", qrSessions: [], partyArchitectureAvailable: true,
    partySnapshot: q.normalizeDiningPartySnapshot({
      parties: [{ id: 1 }, { id: 2 }],
      tables: [1, 1, 2, 2, null].map((party, i) => ({ id: i+1, table_code: "A"+(i+1), current_party_id: party })),
      party_tables: [1, 1, 2, 2].map((party, i) => ({ id: 20+i, party_id: party, table_code: "A"+(i+1), table_id: i+1 }))
    })
  });
  q.openTableMove("group");
  const group = q.state.tableMove;
  q.toggleTableSeat(group, "A1");
  assert.deepEqual([...group.selected], ["A1", "A2"]);
  assert.equal(q.canSubmitSeating(group), false);
  q.toggleTableSeat(group, "A3");
  assert.deepEqual([...group.selected], ["A1", "A2", "A3", "A4"]);
  assert.equal(q.canSubmitSeating(group), true);
  assert.equal(q.canChooseSeat(group, "A5"), false);
  q.state.staffOrderDrafts.set(2, { cart: { 8: 2 } });
  await assert.rejects(q.confirmTableMerge(group, 1), /MERGE_DRAFT/);
  q.toggleTableSeat(group, "A4");
  q.toggleTableSeat(group, "A5");
  assert.equal(q.canSubmitSeating(group), true);
  assert.equal(q.canChooseSeat(group, "A3"), false);
  q.getDiningTableRecord("A5").current_party_id = 2;
  assert.equal(q.canSubmitSeating(group), false);
  q.toggleTableSeat(group, "A5");
  assert.deepEqual([...group.selected], ["A1", "A2"]);
  q.getDiningTableRecord("A5").current_party_id = null;
  q.openTableMove("merge");
  const consolidate = q.state.tableMove;
  assert.equal(consolidate.destination, "A2");
  assert.equal(q.canSubmitSeating(consolidate), false);
  assert.equal(q.canChooseSeat(consolidate, "A5"), false);
  q.toggleTableSeat(consolidate, "A4");
  assert.deepEqual([...consolidate.selected], ["A1", "A2", "A3", "A4"]);
  assert.equal(q.canSubmitSeating(consolidate), true);
  q.openTableMove();
  assert.equal(q.state.tableMove.selected.size, 0);
  assert.equal(q.canChooseSeat(q.state.tableMove, "A3"), false);
});

test("a merged bill distinguishes identical orders by their original table across summary, split and history", () => {
  const q = queen();
  q.state.tableOrderHistoryPartyId = 1;
  q.state.partySnapshot.partyTables[0].table_code = "A2";
  q.state.menuCategories = new Map();
  const requests = ["A2", "A10"].map((code, i) => ({
    id: i + 1, party_id: 1, table_code: code, kind: "order", status: "preparing", created_at: "2026-08-01T12:00:00Z",
    items: [{ orderItemId: i + 11, nameEn: "Soup", note: "Mild", quantity: 1, unitPrice: 5 }]
  }));
  const balance = {
    total: 11.30, ledger_enabled: true,
    items: requests.map(r => ({
      order_item_id: r.items[0].orderItemId, request_id: r.id, name_en: "Soup", quantity: 1, total: 5.65
    }))
  };
  for (const html of [
    q.renderTableSummary(requests, balance, false).html,
    q.renderTableSummary(requests, null, false).html,
    q.renderTableDetails(requests, balance),
    q.renderSplitItems({ active: 0, groups: [11, 12].map(id => ({ id, cents: 565, owners: [0] })) }, balance, requests)
  ]) {
    assert.equal((html.match(/From A10/g) || []).length, 1);
    assert.doesNotMatch(html, /From A2/);
    assert.equal((html.match(/Mild/g) || []).length, 2);
  }
  assert.deepEqual(Array.from(q.getOrderHistorySessionItems(requests), item => item.tableCode), ["A2", "A10"]);
  q.state.partySnapshot.tables.push({ id: 42, table_code: "A10", current_party_id: 99 });
  balance.items[1].table_id = 42;
  assert.match(q.renderTableSummary(requests.slice(0, 1), balance, false).html, /From A10/);
});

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

test("a shortage is visible in the staff menu and cart without removing order controls", () => {
  const ctx = queen();
  const menu = { id: 5, category: "Food", name_en: "Chicken", price: 18, sold_out: true };
  ctx.state.staffManualCart[5] = 1;
  const row = ctx.staffMenuRows([menu]);
  assert.match(row, /품절 · Sold out/);
  assert.doesNotMatch(row, /data-staff-menu-increment="5"[^>]*disabled/);
  assert.match(ctx.staffCartPreviewRows([menu]), /품절 · Chicken/);
  assert.doesNotMatch(ctx.staffMenuRows([{ ...menu, sold_out: false }]), /품절/);
});

test("guest labels identify selectable flavors without renaming receipts or changing prices", () => {
  const ctx = queen();
  const item = { id: 82, category: "Food", name_en: "G-quva Chicken", name_ko: "치킨", price: 13.75,
    translation_en: "Spicy <Chicken> & Udon",
    flavor_group: { id: "grill", nameKo: "구이", nameEn: "Grilled Dishes" } };
  Object.assign(ctx.state, { staffManualCart: { 82: 2 }, staffMenuQuery: "G-quva", menuLanguage: "en" });
  const html = ctx.staffMenuRows([item]);
  assert.match(html, /<strong>G-quva Chicken <b>\$13\.75<\/b>/);
  assert.match(html, /<small>Spicy &lt;Chicken&gt; &amp; Udon · Group · Grilled Dishes/);
  assert.match(html, /data-staff-menu-increment="82"/);
  assert.match(ctx.staffCartPreviewRows([item]), /G-quva Chicken<\/span>\s*<strong>\$27\.50/);
  assert.equal(ctx.queenMenuName(item), "G-quva Chicken");
  const oldLine = { menuId: "menu-82", nameEn: "Kitchen Chicken", nameKo: "치킨", quantity: 1 };
  const newLine = { ...oldLine, nameEn: item.name_en };
  ctx.state.staffMenuItems = [item];
  const receipt = ctx.buildSimpleBillData([{ kind: "order", items: [oldLine, newLine] }]);
  assert.deepEqual(Array.from(receipt.rows, row => row.name), ["Kitchen Chicken", "G-quva Chicken"]);
  ctx.state.menuLanguage = "ko";
  assert.match(ctx.staffMenuRows([item]), /<strong>치킨 .+\$13\.75/);
  assert.match(ctx.staffMenuRows([item]), /<small>G-quva Chicken · Spicy &lt;Chicken&gt; &amp; Udon · 묶음 · 구이/);
  assert.equal(ctx.queenMenuName(item), "치킨");
});

test("the device language changes labels without changing menu search, cart notes or receipt groups", () => {
  const ctx = queen();
  const menu = { id: 7, category: "Food", name_ko: "치킨", name_en: "Chicken", price: 18 };
  const line = { menuId: "menu-7", category: "Food", nameKo: "치킨", nameEn: "Chicken", quantity: 1 };
  const requests = [{ kind: "order", items: [line, { ...line, menuId: "menu-8", nameEn: "Spicy chicken" }] }];
  const results = {};
  Object.assign(ctx, {
    document: { getElementById: () => results },
    previousStaffMenuItems: () => []
  });
  Object.assign(ctx.state, { staffMenuItems: [menu], staffManualCart: { 7: 2 },
    staffItemNotes: { 7: "No salt" }, staffMenuCategory: "Food" });
  assert.match(ctx.staffMenuRows([menu]), /<strong>Chicken /);
  assert.equal(ctx.queenMenuName(line), "Chicken");
  for (const [language, first, second] of [["en", "Chicken", "치킨"], ["ko", "치킨", "Chicken"]]) {
    Object.assign(ctx.state, { menuLanguage: language, staffMenuQuery: second });
    ctx.refreshStaffMenuSearchResults();
    assert.ok(results.innerHTML.includes("<strong>" + first + " "));
    assert.equal(results.innerHTML.includes(second), language === "ko", "Korean mode includes the guest's English name");
    assert.match(results.innerHTML, /value="No salt"/);
    assert.ok(ctx.staffCartPreviewRows([menu]).includes("2×</b><span>" + first));
    const history = ctx.getOrderHistorySessionItems(requests);
    assert.equal(history.length, 2);
    assert.equal(history[0].name, first);
    assert.equal(ctx.buildSimpleBillData(requests).rows.length, 2);
    assert.equal(ctx.queenMenuName({ name_ko: "맥주" }), "맥주");
  }
});

test("jumping from the cart exposes the exact menu item once without changing the current filter", () => {
  const ctx = queen();
  const rows = {};
  const items = [
    { id: 7, category: "Food", name_ko: "치킨", price: 18 },
    { id: 8, category: "Special", name_ko: "치킨", price: 21 }
  ];
  Object.assign(ctx, {
    document: { getElementById: () => rows },
    previousStaffMenuItems: () => [], orderItemType: () => "food"
  });
  Object.assign(ctx.state, {
    staffManualCart: { 8: 2 }, staffMenuItems: items, staffMenuQuery: "", staffMenuCategory: "Food"
  });
  ctx.refreshStaffMenuSearchResults(items[1]);
  assert.match(rows.innerHTML, /From cart[\s\S]*data-staff-menu-row="8"[\s\S]*data-staff-menu-row="7"/);
  assert.match(rows.innerHTML, /data-staff-menu-decrement="8"[\s\S]*<span>2<\/span>/);
  assert.equal(ctx.state.staffMenuQuery, "");
  assert.equal(ctx.state.staffMenuCategory, "Food");
  assert.deepEqual(ctx.state.staffManualCart, { 8: 2 });
  ctx.refreshStaffMenuSearchResults();
  assert.doesNotMatch(rows.innerHTML, /data-staff-menu-row="8"/);
  ctx.state.staffMenuQuery = "치킨";
  ctx.refreshStaffMenuSearchResults(items[1]);
  assert.doesNotMatch(rows.innerHTML, /From cart/);
  assert.match(rows.innerHTML, /All menus · 2/);
  assert.equal(rows.innerHTML.match(/data-staff-menu-row="8"/g).length, 1);
  ctx.state.staffMenuCategory = "Ordered here";
  ctx.refreshStaffMenuSearchResults();
  assert.match(rows.innerHTML, /All menus · 2/);
  ctx.state.staffMenuQuery = "";
  ctx.refreshStaffMenuSearchResults();
  assert.doesNotMatch(rows.innerHTML, /data-staff-menu-row/);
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
  state.staffItemNotes = { 7: "양파 빼기" };
  state.staffManualNote = "덜 맵게";
  state.staffOrderAttempt = { key: "retry" };
  ctx.dismissTableOrderHistoryModal();
  table.current_party_id = 2;
  ctx.openTableOrderHistoryModal("C1");
  assert.equal(ctx.hasStaffOrderDraft(), false);
  assert.equal(state.staffItemNotes[7], undefined);
  assert.equal(state.staffOrderAttempt, null);
  ctx.dismissTableOrderHistoryModal();
  table.current_party_id = 1;
  ctx.openTableOrderHistoryModal("C1");
  assert.equal(state.staffManualCart[7], 2);
  assert.equal(state.staffItemNotes[7], "양파 빼기");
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
    tableOrderHistoryPartyId: 1, tableOrderHistoryTableCode: "C1", staffManualCart: { 7: 1, 8: 2 },
    staffMenuItems: [{ id: 7, name_en: "Bulgogi", translation_en: "Marinated Beef",
      flavor_group: { id: "group" } }, { id: 8, name_en: "Rice" }],
    staffItemNotes: { 7: "  양파 빼기 ", 8: "  " }, staffManualNote: "Serve together"
  });
  Object.assign(ctx, {
    window: {}, branchLabel: "Uptown", balanceLoadId: 0,
    renderTableOrderHistoryModal() {}, renderDiningRequests() {}, queueDiningDayRefresh() {},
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
  ctx.callQueenDiningRpc = async (name, payload) => {
    assert.equal(payload.p_note, "Serve together");
    assert.deepEqual(JSON.parse(JSON.stringify(payload.p_items)), [
      { menuId: "menu-7", quantity: 1, note: "양파 빼기" }, { menuId: "menu-8", quantity: 2 }
    ]);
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
    renderTableOrderHistoryModal() {}, renderDiningRequests() {}, queueDiningDayRefresh() {},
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

test("past orders fetch only missing tickets by date and never overwrite a reused live table", async () => {
  const q = queen();
  const day = "2026-12-01";
  const request = (id, party_id = 2) => ({
    id, party_id, kind: "order", table_code: "C1", status: "completed", business_date: day,
    created_at: "2026-12-02T01:00:00Z", total: 1, items: [{ quantity: 1, nameEn: "Rice", category: "Food" }]
  });
  const live = [request(1, 1), request(2)];
  const calls = [];
  Object.assign(q.state, { diningRequests: live, orderHistoryDate: day, orderHistoryTableCode: "",
    qrSessions: [{ id: 1, table_code: "C1", status: "active", started_at: "2026-12-01T22:00:00Z" }] });
  Object.assign(q, {
    branchLabel: "Uptown", staffLocked: false, renderPastOrderHistory() {}, getBusinessDateValue: () => day,
    fetchQueenBoardIndex: async () => null,
    callQueenDiningRpc: async (name, args) => {
      assert.equal(name, "get_queen_past_order_index");
      assert.equal(args.p_branch, "uptown");
      assert.equal(args.p_business_date, day);
      return Array.from({ length: 1002 }, (_, i) => ({ id: 2+i, party_id: 2, closed_at: "2026-12-02T01:30:00Z" }));
    },
    fetchDiningRequests: async ({ ids }) => {
      calls.push(ids.length);
      return ids.map(id => request(id));
    }
  });
  await q.loadPastOrderArchive();
  assert.deepEqual(calls, [500, 500, 1]);
  assert.equal(q.state.diningRequests, live);
  const sessions = q.getPastOrderHistorySessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].partyId, 2);
  assert.equal(sessions[0].total, 1002);
  assert.equal(sessions[0].closedAt, "2026-12-02T01:30:00Z");
});

test("a late archive response cannot replace another date or hide a failed read", async () => {
  const q = queen();
  let resolveOld;
  Object.assign(q, { branchLabel: "Downtown", staffLocked: false, renderPastOrderHistory() {},
    fetchQueenBoardIndex: () => new Promise(resolve => { resolveOld = resolve; }) });
  q.state.orderHistoryDate = "2026-12-01";
  const old = q.loadPastOrderArchive();
  q.state.orderHistoryDate = "2026-12-02";
  q.fetchQueenBoardIndex = async () => { throw new Error("offline"); };
  await q.loadPastOrderArchive();
  resolveOld({ requests: [], sessions: [] });
  await old;
  assert.equal(q.state.pastOrderArchive.date, "2026-12-02");
  assert.equal(q.state.pastOrderArchive.unavailable, true);
  assert.equal(q.pastOrderRequests(), q.state.diningRequests);
});

test("a past date groups legacy orders by their old QR visits without changing live sessions", async () => {
  const q = queen();
  const day = "2026-11-01";
  const sessions = [1, 2].map(id => ({
    id, table_code: "C1", status: "closed",
    started_at: `${day}T1${id}:00:00.000Z`, ended_at: `${day}T1${id}:59:00.000Z`
  }));
  const live = [{ id: 3, table_code: "C1", status: "active", started_at: "2026-12-23T22:00:00Z" }];
  Object.assign(q.state, { orderHistoryDate: day, orderHistoryTableCode: "", diningRequests: [], qrSessions: live });
  Object.assign(q, {
    staffLocked: false, renderPastOrderHistory() {}, getBusinessDateValue: () => day,
    fetchQueenBoardIndex: async date => ({
      sessions, requests: [1, 2, 3].map(id => ({ id, party_id: null, active: id === 3, business_date: date }))
    }),
    fetchDiningRequests: async ({ ids }) => ids.map(id => ({
      id, party_id: null, status: "completed", kind: "order", business_date: null,
      table_code: "C1", created_at: `${day}T1${id}:30:00Z`, item_count: 1
    }))
  });
  await q.loadPastOrderArchive();
  const visits = q.getPastOrderHistorySessions();
  assert.equal(visits.length, 2);
  assert.equal(visits[0].closedAt, sessions[1].ended_at);
  assert.equal(visits[1].closedAt, sessions[0].ended_at);
  assert.equal(q.state.qrSessions, live);
  assert.equal(q.state.diningRequests.length, 0);
});

test("Completed reads only older dates, never reinstating a reopened ticket or replacing a live one", async () => {
  const q = queen();
  const day = "2026-11-01";
  const calls = [];
  const order = id => ({ id, party_id: 1, kind: "order", status: "completed", business_date: day });
  const live = [order(1)];
  Object.assign(q.state, { boardDate: "2026-12-01", diningRequests: live });
  Object.assign(q, {
    staffLocked: false, renderServedOrderHistory() {},
    fetchQueenBoardIndex: async date => {
      calls.push(date);
      return { requests: [order(1), order(2), { ...order(3), status: "canceled" }], sessions: [] };
    },
    fetchDiningRequests: async ({ ids }) => {
      calls.push(...ids);
      return ids.map(order);
    }
  });
  for (const date of ["2026-12-01", "2026-11-30", day]) {
    q.state.servedOrderHistoryDate = date;
    await q.loadPastOrderArchive({ completed: true });
  }
  assert.deepEqual(calls, [day, 2]);
  const rows = q.getServedOrderHistoryRequests();
  assert.equal(rows.length, 2);
  assert.equal(rows[0], live[0]);
  assert.equal(rows[1].visit.id, 2);
  live.push({ ...order(2), status: "preparing" });
  assert.equal(q.getServedOrderHistoryRequests().length, 1);
  assert.equal(q.state.pastOrderArchive, undefined);
});

test("Completed shows retry on a partial date and discards a late response after a date switch", async () => {
  const q = queen();
  const list = {};
  let finish;
  Object.assign(q.state, { servedOrderHistoryDate: "2026-11-01", diningRequests: [], boardDate: "2026-12-01" });
  Object.assign(q, {
    staffLocked: false, document: { getElementById: id => id === "servedOrderHistoryList" ? list : {} },
    fetchQueenBoardIndex: async () => ({ requests: [{ id: 9, status: "served" }], sessions: [] }),
    fetchDiningRequests: async () => []
  });
  await q.loadPastOrderArchive({ completed: true });
  assert.match(list.innerHTML, /data-retry-completed/);
  q.fetchQueenBoardIndex = () => new Promise(resolve => { finish = resolve; });
  const pending = q.loadPastOrderArchive({ completed: true });
  assert.match(list.innerHTML, /Loading history/);
  q.state.servedOrderHistoryDate = q.state.boardDate;
  await q.loadPastOrderArchive({ completed: true });
  finish({ requests: [], sessions: [] });
  await pending;
  assert.equal(q.state.servedOrderArchive, null);
  assert.match(list.innerHTML, /No completed orders/);
});

test("a selected Completed date is fetched once when it leaves the two-day window", async () => {
  const q = queen();
  const dates = [];
  const selected = "2026-12-22";
  Object.assign(q.state, { servedOrderHistoryDate: selected, diningRequests: [], boardDate: "2026-12-23" });
  Object.assign(q, {
    staffLocked: false, document: { getElementById: () => ({}) },
    fetchQueenBoardIndex: async date => { dates.push(date); return { requests: [], sessions: [] }; }
  });
  q.renderServedOrderHistory();
  assert.equal(dates.length, 0);
  q.state.boardDate = "2026-12-24";
  q.renderServedOrderHistory();
  await new Promise(resolve => setImmediate(resolve));
  q.renderServedOrderHistory();
  assert.deepEqual(dates, [selected]);
  assert.equal(q.state.servedOrderArchive.loading, false);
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
    diningRequests: [], diningRealtimePendingRequestChanges: new Map(), partyArchitectureAvailable: true, tableView: "payment",
    tableOrderHistoryPartyId: 1, tableOrderHistoryTableCode: "C1", tableOrderHistoryPartyTableCodes: ["C1"],
    tableOrderBalance: due, tableSplit: null
  });
  Object.assign(ctx, {
    window: { ehwaReportError: (op, error) => errors.push([op, error.message]) },
    branchLabel: "Uptown", staffLocked: false, balanceLoadId: 0,
    DINING_REQUESTS_TABLE: "requests", DINING_QR_SESSIONS_TABLE: "sessions", DINING_TABLE_LAYOUTS_TABLE: "layouts",
    renderTableOrderHistoryModal() {}, renderDiningRequests() {}, scheduleDiningRealtimeRefresh() {},
    queueDiningDayRefresh() {}, async refreshPartyOperationData() {},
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

test("a payment for the same party just before saving requires review before recording another payment", async () => {
  const flow = checkout();
  flow.ctx.billPaymentKey = async () => {
    flow.broadcast();
    return "test";
  };
  await flow.done;
  assert.deepEqual(flow.calls, ["get_dining_party_balance", "get_dining_party_balance"]);
  assert.match(flow.ctx.state.partyActionError, /Check the balance before paying/);
  assert.equal(flow.ctx.state.deferredPaymentRefreshPartyId, null);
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

test("a late insert blocks closing only for the party being paid", async () => {
  for (const partyId of [1, 2]) {
    const flow = checkout();
    await flow.checking;
    flow.ctx.handleDiningRealtimeChange({
      branch: "uptown", entity: "requests", operation: "INSERT", id: 42, party_id: partyId
    });
    flow.finish();
    await flow.done;
    assert.equal(flow.calls.includes("close_dining_party"), partyId === 2);
    assert.deepEqual(flow.errors, []);
    if (partyId === 1) assert.match(flow.ctx.state.partyActionError, /Payment recorded/);
  }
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

test("both branches put Open & order before the default Open table action", () => {
  for (const branch of ["downtown", "uptown"]) {
    const html = fs.readFileSync(require.resolve(`../../${branch}/queen.html`), "utf8");
    const dialog = html.match(/<dialog id="guestCountDialog"[^>]*>[\s\S]*?<\/dialog>/)[0];
    assert.match(dialog, /<button type="button" id="seatAndOrder"[^>]*>Open &amp; order<\/button>\s*<button type="submit"[^>]*>Open table<\/button>/);
  }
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
  const event = { preventDefault() {}, currentTarget: ctx.seatAndOrder };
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
  await ctx.submitGuestStep({ ...event, currentTarget: ctx.guestDialog, submitter: ctx.guestSubmit });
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

test("table receipt keeps paid, partially paid and new orders of the same dish separate", () => {
  const { renderTableSummary } = queen();
  const dish = { menu_id: 9, name_en: "Soup", unit_price: 10, quantity: 1, total: "11.30" };
  const balance = { ledger_enabled: true, total: 56.50, items: [
    { ...dish, order_item_id: 1, paid: "11.30", remaining: 0 },
    { ...dish, order_item_id: 2, paid: 11.30, remaining: "0.00" },
    { ...dish, order_item_id: 3, quantity: 2, total: 22.60, paid: 5.65, remaining: 16.95 },
    { ...dish, order_item_id: 4, paid: 0, remaining: 11.30 },
    { ...dish, order_item_id: 5, status: "canceled", paid: 11.30, remaining: 0 }
  ] };
  const receipt = renderTableSummary([], balance, true);
  const lines = receipt.html.split('class="table-current-order-item"').slice(1);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /2×[\s\S]*is-paid">Paid<[\s\S]*\$22\.60/);
  assert.match(lines[1], /2×[\s\S]*is-partial">Paid \$5\.65 · \$16\.95 left[\s\S]*\$22\.60/);
  assert.match(lines[2], /1×[\s\S]*\$11\.30/);
  assert.doesNotMatch(lines[2], /item-payment/);
});

test("table totals show ledger credit and remaining separately from split rounding", () => {
  const { renderTableSummaryAmounts, state } = queen();
  const balance = {
    ledger_enabled: true, total: 10, paid: 6.67, remaining: 3.33, payments: [{ rounding_cents: 1 }],
    items: [{ order_item_id: 7, quantity: 1, total: 10, paid: 6.67, remaining: 3.33 }],
    split_plan: { count: 3, active: 1, groups: [{ id: 7, index: 0, cents: 1000, owners: [-1, 2, 3] }] }
  };
  const html = renderTableSummaryAmounts(10, balance, true);
  assert.match(html, /tableSummaryTotal">\$10\.00/);
  assert.match(html, /tableSummaryPaid">\$6\.67/);
  assert.match(html, /tableSummaryRemaining">\$3\.33/);
  assert.match(html, /Received \$6\.68 \(\+\$0\.01 rounding\)/);
  assert.match(html, /To collect \$3\.34 \(\+\$0\.01 rounding\)/);
  assert.match(renderTableSummaryAmounts(10, { ...balance, paid: 10, remaining: 0 }, true), /tableSummaryRemaining">\$0\.00/);
  assert.doesNotMatch(renderTableSummaryAmounts(10, { ...balance, paid: 0 }, true), /Paid|Remaining/);
  assert.doesNotMatch(renderTableSummaryAmounts(10, { ...balance, ledger_enabled: false }, true), /Paid|Remaining/);
  assert.match(renderTableSummaryAmounts(10, null, true), /data-bill-retry/);
  state.tableOrderBalanceBusy = true;
  assert.match(renderTableSummaryAmounts(10, null, true), /Checking payments/);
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

test("map, expanded floor and list use the active party's tax-inclusive total before payments", () => {
  const q = queen();
  const now = Date.now();
  const opened = now - 125 * 60000 - 5000;
  q.state.partySnapshot.parties[0].created_at = new Date(opened).toISOString();
  const table = { tableCode: "C1", shape: "rectangle", x: 0, y: 0, w: 12, h: 10 };
  const ticket = { kind: "order", party_id: 1, table_code: "C1", items: [{ quantity: 1 }], status: "completed", total: 11.30 };
  q.state.diningRequests = [
    { ...ticket, paid: 5, remaining: 6.30 },
    { ...ticket, table_code: "C9", status: "preparing", total: 10.71 },
    { ...ticket, status: "canceled" },
    { ...ticket, kind: "service" },
    { ...ticket, party_id: 2 },
    { ...ticket, party_id: null, qr_session_id: 42 }
  ];
  for (const html of [q.renderFloorTable(table), q.renderFloorTable(table, true), q.renderFallbackTableCards(["C1"])]) {
    assert.match(html, /125 min/);
    assert.match(html, /table-map-amount">\$22\.01</);
    assert.equal(html.match(/\$/g).length, 1);
  }
  assert.equal(q.tableMapMinutes(opened, opened - 1), 0);
  assert.equal(q.tableMapMinutes(opened, opened + 59999), 0);
  assert.equal(q.tableMapMinutes(opened, opened + 60000), 1);
  q.state.diningRequests = [];
  assert.match(q.renderFloorTable(table), /\$0\.00/);
  q.state.requestLoadError = true;
  assert.match(q.renderFloorTable(table), /table-map-amount">—</);
  q.state.partySnapshot.tables[0].current_party_id = null;
  assert.doesNotMatch(q.renderFloorTable(table), /data-table-opened|table-map-amount/);
});

test("legacy QR tables use only tickets and start time from the current session", () => {
  const q = queen();
  q.state.partyQrPoolAvailable = false;
  q.state.partySnapshot.tables[0].current_party_id = null;
  q.state.qrSessions = [{ id: 8, table_code: "C1", status: "active", started_at: new Date(Date.now() - 91000).toISOString() }];
  q.state.diningRequests = [7, 8].map(id => ({
    table_code: "C1", kind: "order", status: "completed", items: [], qr_session_id: id, total: id
  }));
  assert.match(q.renderFallbackTableCards(["C1"]), /1 min[\s\S]*\$8\.00/);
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
