const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../../js/dining-queen.js"), "utf8");

function board() {
  const state = {
    orderEditMode: false, businessDay: { status: "OPEN" }, partyArchitectureAvailable: true,
    partySnapshot: { parties: [{ id: 2, status: "ACTIVE" }, { id: 3, status: "CLOSED" }], partyTables: [] },
    requestUpdatingIds: new Set(), requestTransitionCooldownIds: new Set(), menuCategories: new Map(), soldOutMenuIds: new Set()
  };
  const ctx = vm.createContext({
    state, REQUEST_STATUS_LABELS: {}, requestCurrency: new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" })
  });
  vm.runInContext(source.match(/^const correctionLabels = .*$/m)[0], ctx);
  for (const name of [
    "isPreparingOrder", "getServiceItems", "servedCount", "isOpenRequest", "getDiningParty",
    "getDiningPartyTables", "getDiningPartyToneClass", "isUnassignedCall", "getRequestLocationLabel",
    "isRequestInCurrentDiningSession", "getOrderCustomizationKind", "stripOrderEmoji",
    "escapeHtml", "queenMenuName", "orderItemType", "formatRequestMoney", "formatRequestClock", "renderOrderItemCustomizations",
    "formatOrderItemCustomizations", "groupBoardItems", "canUndoServe", "correctionButton",
    "renderOrderTicket", "renderCompletedNote", "renderTableOrigin", "normalizeDiningRequest",
    "bindServiceQueue", "updateDiningRequestStatus"
  ]) {
    const start = source.indexOf("function " + name + "(");
    assert.notEqual(start, -1, name);
    vm.runInContext(source.slice(source.lastIndexOf("\n", start) + 1, source.indexOf("\n}", start) + 2), ctx);
  }
  return ctx;
}

const line = (id, served, quantity = 2) => ({
  orderItemId: id, menuId: 4, nameEn: "Tea", servedQuantity: served, quantity,
  status: served === quantity ? "completed" : "preparing"
});
const order = (id, items, status = "preparing", party_id = 2) => ({
  id, items, status, kind: "order", party_id, table_code: "A1", total: 20
});
const undoTargets = html => [...html.matchAll(/data-correction="undo" data-request-id="(\d+)"\s+data-correct-item="(\d+)"/g)]
  .map(([, request, item]) => [Number(request), Number(item)]);
const batches = html => [...html.matchAll(/data-serve-all="([^"]+)"/g)]
  .map(([, json]) => JSON.parse(json.replaceAll("&quot;", '"')));

test("live tickets show current shortages on unserved items only, with either menu id format", () => {
  const q = board();
  q.state.soldOutMenuIds.add(4);
  for (const menuId of [4, "menu-4"]) {
    const item = { ...line(101, 0), menuId };
    assert.match(q.renderOrderTicket(order(1, [item])), /품절 · Sold out/);
    assert.doesNotMatch(q.renderOrderTicket(order(1, [{ ...item, menuId: 40 }])), /Sold out/);
    assert.doesNotMatch(q.renderOrderTicket(order(1, [line(101, 2)])), /Sold out/);
    assert.doesNotMatch(q.renderCompletedNote(order(1, [item], "completed")), /Sold out/);
  }
});

test("tickets on a merged table keep their original seat and Serve targets distinct", () => {
  const q = board();
  q.state.partySnapshot.partyTables = [{ party_id: 2, table_code: "A1" }];
  const other = { ...order(11, [line(101, 1)]), table_code: "A10" };
  const tickets = q.groupBoardItems([order(10, [line(100, 1)]), other]);
  assert.equal(tickets.length, 2);
  assert.doesNotMatch(q.renderOrderTicket(tickets[0]), /table-origin/);
  const html = q.renderOrderTicket(tickets[1]);
  assert.match(html, /From A10/);
  assert.match(html, /data-serve-item="101"/);
  assert.deepEqual(undoTargets(html), [[11, 101]]);
  assert.match(q.renderCompletedNote({ ...other, status: "completed" }), /From A10/);
});

test("a merged row keeps each Undo Serve source and the oldest Serve target distinct", () => {
  const q = board();
  const tickets = q.groupBoardItems([
    order(10, [line(100, 0)]), order(11, [line(101, 2)]), order(12, [line(102, 1)])
  ]);
  assert.equal(tickets.length, 1);
  const html = q.renderOrderTicket(tickets[0]);
  assert.match(html, /3\/6 served · 3 left/);
  assert.match(html, /data-request-id="10" data-serve-item="100" data-served="0"/);
  assert.match(html, /Hold for all 3/);
  assert.deepEqual(batches(html), [[
    { request_id: 10, order_item_id: 100, expected_served: 0, expected_quantity: 2 },
    { request_id: 12, order_item_id: 102, expected_served: 1, expected_quantity: 2 }
  ]]);
  assert.deepEqual(undoTargets(html), [[11, 101], [12, 102]]);
  assert.match(html, /Undo Serve · #11/);
  assert.doesNotMatch(html, /data-correction="delete"/);
  q.state.requestTransitionCooldownIds.add(12);
  assert.match(q.renderOrderTicket(tickets[0]), /data-correct-item="102"[^>]+disabled/);
  assert.match(q.renderOrderTicket(tickets[0]), /data-serve-item="100"[^>]+disabled/);
});

test("hold targets stay within one seat, party, customization and note, and require two outstanding units", () => {
  const q = board();
  const tickets = q.groupBoardItems([
    order(1, [line(10, 2, 10), line(11, 1), { ...line(12, 0), status: "canceled" }]),
    order(2, [{ ...line(20, 0), note: "no ice" }, { ...line(21, 0), customizations: [{ label: "lemon" }] }]),
    { ...order(3, [line(30, 0)]), note: "later" },
    { ...order(4, [line(40, 0)]), table_code: "A2" },
    order(5, [line(50, 0)], "preparing", 7)
  ]);
  const html = tickets.map(q.renderOrderTicket).join("");
  assert.match(html, /Hold for all 9/);
  assert.deepEqual(batches(html).map(rows => rows.map(row => row.order_item_id)),
    [[10, 11], [20], [21], [30], [40], [50]]);
  assert.deepEqual(batches(q.renderOrderTicket(order(1, [line(10, 9, 10)]))), []);
  assert.deepEqual(batches(q.renderOrderTicket(order(1, [line(10, 0, 10)], "new"))), []);
  q.state.orderEditMode = true;
  assert.deepEqual(batches(q.renderOrderTicket(tickets[0])), []);
});

test("a hold submits one batch, locks all touched tickets and reloads them together on stale progress", async () => {
  const q = board();
  const [ticket] = q.groupBoardItems([order(1, [line(10, 2, 10)]), order(2, [line(20, 1)])]);
  const [batch] = batches(q.renderOrderTicket(ticket));
  const tap = { requestId: "1", serveItem: "10", served: "2" };
  const calls = [];
  Object.assign(q, {
    QR_STORE: "uptown", staffLocked: false, renderDiningRequests() {},
    window: { setTimeout(callback) { q.expire = callback; } },
    async callQueenDiningRpc(name, args) {
      calls.push([name, { ...args }]);
      if (q.stale) throw new Error("ORDER_PROGRESS_CHANGED");
      return [1, 2].map(id => ({ id, branch: "uptown", status: "completed" }));
    },
    mergeDiningRequestRows(rows) { q.merged = rows.map(row => row.id); },
    async refreshDiningRequestIds(changes) { q.reloaded = [...changes.keys()]; }
  });
  const save = q.updateDiningRequestStatus(tap, batch);
  assert.deepEqual([...q.state.requestUpdatingIds], [1, 2]);
  await q.updateDiningRequestStatus({ requestId: "2", serveItem: "20", served: "1" });
  await save;
  assert.deepEqual(calls, [["serve_dining_order_items", { p_branch: "uptown", p_items: batch }]]);
  assert.deepEqual(q.merged, [1, 2]);
  assert.deepEqual([...q.state.requestTransitionCooldownIds], [1, 2]);
  q.expire();
  q.stale = true;
  await q.updateDiningRequestStatus(tap, batch);
  assert.deepEqual(q.reloaded, [1, 2]);
  assert.match(q.state.requestActionError, /latest count/);
  assert.equal(q.state.requestUpdatingIds.size, 0);
  assert.equal(q.state.requestTransitionCooldownIds.size, 0);
  await q.updateDiningRequestStatus(tap);
  assert.deepEqual(calls.at(-1), ["serve_dining_order_item", {
    p_branch: "uptown", p_request_id: 1, p_order_item_id: 10, p_expected_served: 2
  }]);
});

test("quick tap, hold, scrolling, interrupted presses and live row replacement stay distinct", () => {
  const q = board();
  const events = {};
  const actions = [];
  const button = { dataset: { serveAll: "[1]" }, closest: () => button, classList: { add() {}, remove() {} } };
  const pointer = { isPrimary: true, button: 0, target: button, pointerId: 1, clientX: 5, clientY: 5 };
  const listen = (type, fn) => { events[type] = fn; };
  let timer;
  Object.assign(q, {
    document: { addEventListener: listen, elementFromPoint: () => button },
    window: { addEventListener: listen, setTimeout(fn) { timer = fn; }, clearTimeout() { timer = null; } },
    updateDiningRequestStatus(data, batch) { actions.push(...batch); },
    handleServiceAction() { actions.push("tap"); }
  });
  q.bindServiceQueue({ addEventListener: listen, contains: () => true });
  const release = (target = button) => {
    events.pointerup(pointer);
    events.click({ target, detail: 1, preventDefault() {} });
  };
  events.pointerdown(pointer);
  release();
  assert.equal(timer, null);
  events.pointerdown(pointer);
  timer();
  release();
  for (const event of ["scroll", "visibilitychange", "blur", "pointercancel", "pointermove"]) {
    events.pointerdown(pointer);
    events[event]({ ...pointer, clientY: 55 });
    assert.equal(timer, null);
    release();
  }
  events.pointerdown(pointer);
  button.dataset.serveAll = "[2]";
  timer();
  release();
  // A different Serve button moves under a short tap before Chrome fires click.
  events.pointerdown(pointer);
  release({ closest: () => ({ dataset: { serveAll: "[3]" } }) });
  events.click({ target: button, detail: 0 }); // keyboard activation
  events.pointerdown(pointer);
  release({ closest: () => ({ dataset: { ...button.dataset } }) });
  assert.deepEqual(actions, ["tap", 1, "tap", "tap"]);
});

test("Undo Serve is direct in progress and requires Edit orders on completed tickets", () => {
  const q = board();
  const ticket = order(9, [line(91, 1), line(92, 2), line(93, 0)]);
  const html = q.renderOrderTicket(ticket);
  assert.deepEqual(undoTargets(html), [[9, 91], [9, 92]]);
  assert.doesNotMatch(html, /data-correction="delete"/);
  assert.match(html, /data-serve-item="91"/);
  const done = order(8, [line(81, 1, 1), line(82, 2)], "completed");
  assert.deepEqual(undoTargets(q.renderCompletedNote(done)), []);
  assert.equal(q.canUndoServe(done, done.items[0]), false);
  assert.doesNotMatch(q.renderCompletedNote(done), /data-correction="reopen"/);
  q.state.orderEditMode = true;
  assert.deepEqual(undoTargets(q.renderCompletedNote(done)), [[8, 81], [8, 82]]);
  assert.match(q.renderCompletedNote(done), /data-correction="reopen"/);
  assert.doesNotMatch(q.renderCompletedNote({ ...done, visit: { id: done.id } }), /data-correction/);
  assert.match(q.renderOrderTicket(ticket), /data-correction="delete"/);
  assert.deepEqual(undoTargets(q.renderOrderTicket(ticket)), [[9, 91], [9, 92]]);
  q.state.orderEditMode = false;
  assert.deepEqual(undoTargets(q.renderCompletedNote(done)), []);
  assert.deepEqual(undoTargets(q.renderOrderTicket(ticket)), [[9, 91], [9, 92]]);
});

test("kitchen notes distinguish the same menu item and stay escaped on active and completed tickets", () => {
  const q = board();
  const items = [{ ...line(81, 1), note: "덜 맵게 <test>" }, { ...line(82, 1), note: "양파 빼기" }];
  const tickets = q.groupBoardItems([order(8, items)]);
  for (const html of [q.renderOrderTicket(tickets[0]), q.renderCompletedNote(order(8, items, "completed"))]) {
    assert.match(html, /덜 맵게 &lt;test&gt;/);
    assert.match(html, /양파 빼기/);
    assert.doesNotMatch(html, /<test>/);
  }
});

test("a reused table does not grant access to an old party or legacy ticket", () => {
  const q = board();
  q.state.orderEditMode = true;
  for (const party of [3, 99, null]) {
    assert.deepEqual(undoTargets(q.renderCompletedNote(order(7, [line(71, 2)], "completed", party))), []);
  }
  for (const status of ["served", "new", "canceled"]) {
    assert.equal(q.canUndoServe(order(7, [], status), line(71, 2)), false);
  }
  for (const status of ["preparing", "acknowledged", "ready", "completed"]) {
    assert.equal(q.canUndoServe(order(7, [], status), line(71, 1)), true);
  }
  const malformed = order(7, [line(null, 2), { ...line(71, 2), status: "canceled" }, line(72, 0, 0)], "completed");
  assert.deepEqual(undoTargets(q.renderCompletedNote(malformed)), []);
  q.state.businessDay.status = "CLOSED";
  assert.deepEqual(undoTargets(q.renderCompletedNote(order(7, [line(71, 2)], "completed"))), []);
});
