const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../js/dining-queen.js"), "utf8");
const yesterday = "2026-12-22";
const today = "2026-12-23";
const opened = {
  id: 40, status: "OPEN", business_date: yesterday, target_date: today,
  can_manage: true, can_seat: false, table_count: 3, party_ids: [11, 12],
  unpaid: [], total: 11.30, paid: 11.30
};
const closed = {
  status: "CLOSED", business_date: yesterday, target_date: today, last_closed_date: yesterday,
  can_manage: true, can_open: true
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
    async queenMessage(title, message, action) {
      ctx.prompts.push({ title, message, action });
      return ctx.confirm;
    },
    async callQueenDiningRpc(name, args) {
      if (name === "get_current_dining_business_day" || name === "review_dining_business_day") return ctx.day;
      ctx.writes.push({ name, args: { ...args } });
      if (ctx.failure) throw new Error(ctx.failure);
      ctx.day = name === "close_dining_business_day" ? closed
        : { ...opened, id: 41, business_date: today, can_seat: true, party_ids: [], table_count: 0 };
      return ctx.day;
    }
  });
  vm.runInContext(source.slice(source.indexOf("const businessDayButton ="),
    source.indexOf("function createPaymentIdempotencyKey(")), ctx);
  return ctx;
}

test("a missed close and the next opening each require their own location and date confirmation", async () => {
  const q = queen(opened);
  const button = q.elements.businessDayButton;
  await q.refreshBusinessDay();
  assert.equal(button.dataset.state, "overdue");
  q.confirm = false;
  await button.click();
  assert.match(q.prompts[0].message, /Uptown · Tuesday, 2026-12-22\n3 active tables/);
  assert.equal(q.prompts[0].action, "Close " + yesterday);
  assert.equal(q.writes.length, 0);
  q.confirm = true;
  await Promise.all([button.click(), button.click()]);
  assert.deepEqual(q.writes, [{ name: "close_dining_business_day", args: {
    p_branch: "uptown", p_business_day_id: 40, p_business_date: yesterday, p_party_ids: [11, 12]
  } }]);
  assert.equal(button.dataset.state, "ready");
  assert.match(q.elements.businessDayStatus.textContent, /Ready · 2026-12-23/);
  q.confirm = false;
  await button.click();
  assert.equal(q.writes.length, 1);
  assert.match(q.prompts.at(-1).message, /Wednesday, 2026-12-23\nLast closed · 2026-12-22/);
  assert.equal(q.prompts.at(-1).action, "Open " + today);
  q.confirm = true;
  await button.click();
  assert.deepEqual(q.writes[1], { name: "open_dining_business_day",
    args: { p_branch: "uptown", p_business_date: today } });
  assert.equal(button.dataset.state, "open");
  assert.equal(q.floorReads, 2);
  assert.equal(q.state.servedOrderHistoryDate, today);
  assert.equal(q.state.orderHistoryDate, "2026-10-01");
});

test("an unpaid group, mismatched totals, staff permissions and same-day closure block writes", async () => {
  for (const [day, message] of [
    [{ ...opened, paid: 5, unpaid: [{ tables: ["B","C"], remaining: 6.3 }] }, /B \+ C · \$6.30 due/],
    [{ ...opened, paid: 2 }, /must match/],
    [{ ...opened, can_manage: false }, /manager/],
    [{ ...closed, business_date: today, can_open: false }, /already closed|is closed/]
  ]) {
    const q = queen(day);
    await q.manageBusinessDay();
    assert.match(q.prompts[0].message, message);
    assert.equal(q.prompts[0].action, undefined);
    assert.equal(q.writes.length, 0);
  }
});

test("a new bill or seating change during confirmation leaves the day open for review", async () => {
  for (const failure of ["BUSINESS_DAY_BALANCE_REMAINING", "BUSINESS_DAY_TABLES_CHANGED"]) {
    const q = queen(opened);
    q.failure = failure;
    await q.manageBusinessDay();
    assert.equal(q.prompts.at(-1).title, "Business day not confirmed");
    assert.equal(q.elements.businessDayButton.disabled, false);
    assert.equal(q.state.businessDay.status, "OPEN");
    assert.equal(q.floorReads, 0);
    assert.equal(q.writes.length, 1);
  }
});
