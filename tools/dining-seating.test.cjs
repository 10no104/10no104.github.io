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
    adjustmentSavingIds: new Set()
  };
  const context = vm.createContext({
    state, DiningBill, requestCurrency: new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" })
  });
  for (const name of [
    "normalizeDiningPartySnapshot", "getTableMapPreviewStatus", "getDiningPartyTables",
    "getDiningTableRecord", "getDiningParty", "getDiningPartyQrs", "getDiningPartyToneClass",
    "getServiceItems", "getCurrentTableSessionRequests", "isOpenRequest", "countOutstanding",
    "servedCount", "renderFloorTable", "escapeHtml", "renderBillControls", "buildSimpleBillData",
    "receivedRounding", "displayCents", "formatRequestMoney"
  ]) {
    const start = source.indexOf("function " + name + "(");
    assert.notEqual(start, -1, name);
    vm.runInContext(source.slice(start, source.indexOf("\n}", start) + 2), context);
  }
  state.partySnapshot = context.normalizeDiningPartySnapshot({
    parties: [{ id: 1, expected_guest_count: 6 }],
    tables: [{ id: 9, table_code: "C1", current_party_id: 1 }],
    party_tables: [{ party_id: 1, table_id: 9 }, { party_id: 1, table_id: 10, left_at: "earlier" }]
  });
  return context;
}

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
