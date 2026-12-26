const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../../js/dining-queen.js"), "utf8");
const yesterday = "2026-12-22";
const today = "2026-12-23";
const prior = {
  id: 40, business_date: yesterday, total: 11.30, paid: 11.30,
  parties: [{ id: 11, tables: ["A"], remaining: 0 }, { id: 12, tables: ["B","C"], remaining: 0 }]
};
const pending = {
  id: 40, status: "OPEN", business_date: yesterday, target_date: today,
  can_manage: true, can_seat: false, can_open: true, previous_days: [prior]
};
const closed = {
  status: "CLOSED", business_date: yesterday, target_date: today, last_closed_date: yesterday,
  can_manage: true, can_open: true, previous_days: []
};

function queen(day) {
  const elements = {
    businessDayButton: { dataset: {}, addEventListener(type, fn) { this[type] = fn; } },
    businessDayStatus: {}, businessDayAction: {}
  };
  const ctx = vm.createContext({
    state: { businessDate: yesterday, orderHistoryDate: "2026-10-01",
      servedOrderHistoryDate: yesterday, selectedPartyTableCodes: new Set() },
    day, writes: [], prompts: [], confirm: true, floorReads: 0,
    QR_STORE: "uptown", branchLabel: "Uptown", staffLocked: false,
    guestDialog: { open: false }, elements,
    document: { getElementById: id => elements[id] },
    formatRequestMoney: amount => "$" + amount.toFixed(2),
    renderPastOrderHistory() {}, renderServedOrderHistory() {},
    async refreshDiningRequests() { ctx.floorReads++; },
    async queenMessage(title, message, action, fields) {
      ctx.prompts.push({ title, message, action, fields });
      return ctx.confirm;
    },
    async callQueenDiningRpc(name, args) {
      if (name === "get_current_dining_business_day" || name === "review_dining_business_day") return ctx.day;
      ctx.writes.push({ name, args: { ...args } });
      if (ctx.failure) throw new Error(ctx.failure);
      ctx.day = { ...pending, id: 41, business_date: today, can_seat: true, can_open: false, previous_days: [] };
      return ctx.day;
    }
  });
  vm.runInContext(source.slice(source.indexOf("const businessDayButton ="),
    source.indexOf("function createPaymentIdempotencyKey(")), ctx);
  return ctx;
}

test("one confirmation reviews every previous table and opens today with one request", async () => {
  const q = queen(pending);
  const button = q.elements.businessDayButton;
  await q.refreshBusinessDay();
  assert.equal(button.dataset.state, "ready");
  assert.equal(q.elements.businessDayAction.textContent, "Open day");
  assert.match(q.elements.businessDayStatus.textContent, /Not open · 2026-12-23/);
  q.confirm = false;
  await button.click();
  assert.match(q.prompts[0].message, /Uptown · Wednesday, 2026-12-23/);
  assert.match(q.prompts[0].message, /2026-12-22\nTable A · No balance\nTable B \+ C · No balance/);
  assert.equal(q.prompts[0].action, "Open " + today);
  assert.equal(q.writes.length, 0);
  q.confirm = true;
  await Promise.all([button.click(), button.click()]);
  assert.deepEqual(q.writes, [{ name: "open_dining_business_day", args: {
    p_branch: "uptown", p_business_date: today, p_previous_days: [prior]
  } }]);
  assert.equal(button.dataset.state, "open");
  assert.equal(q.elements.businessDayAction.hidden, true);
  assert.equal(q.floorReads, 1);
  assert.equal(q.state.servedOrderHistoryDate, today);
  assert.equal(q.state.orderHistoryDate, "2026-10-01");
  await button.click();
  assert.match(q.prompts.at(-1).message, /already open/);
  assert.equal(q.writes.length, 1);
});

test("opening sends one explicit answer per prior shortage and cancel saves neither change", async () => {
  const items = [{ id: 7, name_ko: "치킨" }, { id: 9, name_ko: "김치전" }];
  const q = queen({ ...pending, sold_out: items });
  const fields = { querySelectorAll(selector) {
    assert.equal(selector, "input:checked");
    return [{ name: "7", value: "yes" }, { name: "9", value: "no" }];
  } };
  q.queenMenuNotes = { openingReview(rows) { assert.equal(rows, items); return fields; } };
  let refreshes = 0;
  q.loadDiningStaffMenu = ({ force }) => { if (force) refreshes++; };
  q.confirm = false;
  await q.manageBusinessDay();
  assert.equal(q.prompts[0].fields, fields);
  assert.equal(q.writes.length, 0);
  assert.equal(refreshes, 0);
  q.confirm = true;
  await q.manageBusinessDay();
  assert.equal(q.writes.length, 1);
  assert.equal(q.writes[0].name, "open_dining_business_day");
  assert.deepEqual({ ...q.writes[0].args.p_menu_available }, { 7: true, 9: false });
  assert.equal(refreshes, 1);
});

test("only an actionable opening can show the menu review, and stale answers require a new review", async () => {
  const sold_out = [{ id: 4 }];
  for (const day of [{ ...pending, sold_out, can_manage: false }, { ...pending, sold_out: [{ id: -2 }] },
    { ...pending, sold_out, previous_days: [{ ...prior, paid: 0 }] }]) {
    const q = queen(day);
    await q.manageBusinessDay();
    assert.equal(q.prompts[0].fields, null);
    assert.equal(q.writes.length, 0);
  }
  const q = queen({ ...pending, sold_out: [] });
  q.failure = "BUSINESS_DAY_MENU_CHANGED";
  await q.manageBusinessDay();
  assert.match(q.prompts.at(-1).message, /sold-out menu changed/);
  assert.equal(q.floorReads, 0);
});

test("a previously closed day or an empty floor still requires date confirmation", async () => {
  for (const day of [closed, { ...pending, previous_days: [{ ...prior, parties: [] }] }]) {
    const q = queen(day);
    await q.manageBusinessDay();
    assert.match(q.prompts[0].message, /No open tables/);
    assert.equal(q.prompts[0].action, "Open " + today);
    assert.equal(q.writes.length, 1);
    assert.deepEqual(q.writes[0].args.p_previous_days, day.previous_days);
  }
});

test("an unpaid group, mismatched totals, staff permissions and same-day closure block writes", async () => {
  for (const [day, message] of [
    [{ ...pending, previous_days: [{ ...prior, paid: 5, parties: [
      prior.parties[0], { ...prior.parties[1], remaining: 6.30 }
    ] }] }, /Table A · No balance\nTable B \+ C · \$6.30 due/],
    [{ ...pending, previous_days: [{ ...prior, paid: 2 }] }, /Payments still need to be reconciled/],
    [{ ...pending, previous_days: undefined }, /Could not verify/],
    [{ ...pending, can_manage: false }, /manager/],
    [{ ...closed, business_date: today, can_open: false }, /already closed|is closed/]
  ]) {
    const q = queen(day);
    await q.manageBusinessDay();
    assert.match(q.prompts[0].message, message);
    assert.doesNotMatch(q.prompts[0].message, /Orders · \$|Paid · \$/);
    assert.equal(q.prompts[0].action, undefined);
    assert.equal(q.writes.length, 0);
  }
});

test("a new bill or seating change during confirmation leaves the day open for review", async () => {
  for (const failure of ["BUSINESS_DAY_BALANCE_REMAINING", "BUSINESS_DAY_TABLES_CHANGED"]) {
    const q = queen(pending);
    q.failure = failure;
    await q.manageBusinessDay();
    assert.equal(q.prompts.at(-1).title, "Business day not confirmed");
    assert.equal(q.elements.businessDayButton.disabled, false);
    assert.equal(q.state.businessDay.status, "OPEN");
    assert.equal(q.floorReads, 0);
    assert.equal(q.writes.length, 1);
  }
});
