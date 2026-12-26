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
    "isRequestInCurrentDiningSession",
    "escapeHtml", "queenMenuName", "orderItemType", "formatRequestMoney", "formatRequestClock", "renderOrderItemCustomizations",
    "formatOrderItemCustomizations", "groupBoardItems", "canUndoServe", "correctionButton",
    "renderOrderTicket", "renderCompletedNote", "renderTableOrigin"
  ]) {
    const start = source.indexOf("function " + name + "(");
    assert.notEqual(start, -1, name);
    vm.runInContext(source.slice(start, source.indexOf("\n}", start) + 2), ctx);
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
  assert.deepEqual(undoTargets(html), [[11, 101], [12, 102]]);
  assert.match(html, /Undo Serve · #11/);
  assert.doesNotMatch(html, /data-correction="delete"/);
  q.state.requestTransitionCooldownIds.add(12);
  assert.match(q.renderOrderTicket(tickets[0]), /data-correct-item="102"[^>]+disabled/);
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
