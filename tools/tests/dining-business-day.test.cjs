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
    businessDayStatus: {}, businessDayAction: {}, shiftStartGate: { hidden: true, dataset: {} }
  };
  const dialog = {
    classList: { add() {} }, primary: {}, dismiss: {},
    addEventListener(type, fn) { this[type] = fn; },
    querySelector(selector) { return selector === ".is-primary" ? this.primary : this.dismiss; }
  };
  const ctx = vm.createContext({
    state: { businessDate: yesterday, orderHistoryDate: "2026-10-01",
      servedOrderHistoryDate: yesterday, selectedPartyTableCodes: new Set() },
    day, writes: [], prompts: [], confirm: true, floorReads: 0, closing: [], dialog, methods: {},
    QueenClosing: { show(day) { ctx.closing.push(day.id); } }, startQueenShift() {},
    QR_STORE: "uptown", branchLabel: "Uptown", staffLocked: false,
    guestDialog: { open: false }, elements,
    navigator: { onLine: true },
    document: {
      getElementById: id => elements[id], querySelector: () => null,
      createElement: () => ({
        addEventListener() {}, append(menu) { this.menu = menu; },
        closest() { return dialog; },
        querySelector(selector) { return { value: ctx.methods[selector.match(/\d+/)[0]] || "" }; },
        querySelectorAll(selector) { return this.menu.querySelectorAll(selector); }
      })
    },
    formatRequestMoney: amount => "$" + amount.toFixed(2),
    renderPastOrderHistory() {}, renderServedOrderHistory() {},
    async refreshDiningRequests() { ctx.floorReads++; },
    async queenMessage(title, message, action, fields) {
      ctx.prompts.push({ title, message, action, fields });
      return Array.isArray(ctx.confirm) ? ctx.confirm.shift() : ctx.confirm;
    },
    async callQueenDiningRpc(name, args) {
      if (name === "get_current_dining_business_day" || name === "review_dining_business_day") return ctx.day;
      ctx.writes.push({ name, args: { ...args } });
      if (ctx.failure) throw new Error(ctx.failure);
      ctx.day = { ...pending, id: 41, business_date: today, can_seat: true, can_open: false, previous_days: [] };
      return ctx.day;
    }
  });
  vm.runInContext(source.slice(source.indexOf("const torontoClock ="), source.indexOf("const state =")), ctx);
  vm.runInContext(source.slice(source.indexOf("function escapeHtml("),
    source.indexOf("\n}", source.indexOf("function escapeHtml(")) + 2), ctx);
  vm.runInContext(source.slice(source.indexOf("const businessDayButton ="),
    source.indexOf("function createPaymentIdempotencyKey(")), ctx);
  vm.runInContext("floorReady = true;", ctx);
  return ctx;
}

test("one confirmation reviews every previous table and opens today with one request", async () => {
  const q = queen(pending);
  const button = q.elements.businessDayButton;
  await q.refreshBusinessDay();
  assert.equal(button.dataset.state, "ready");
  assert.match(q.elements.businessDayAction.textContent, /^오픈$/);
  assert.match(q.elements.businessDayStatus.textContent, /오픈 전 · 2026-12-23/);
  q.confirm = false;
  await button.click();
  assert.match(q.prompts[0].message, /업타운 · 2026-12-23 \(수\)/);
  assert.match(q.prompts[0].fields.innerHTML, /2026-12-22.*테이블 A.*잔액 없음.*테이블 B \+ C.*잔액 없음/s);
  assert.match(q.prompts[0].fields.innerHTML, /<b>3<\/b>/);
  assert.match(q.prompts[0].action, /전날 테이블 모두 닫고 오픈/);
  assert.equal(q.writes.length, 0);
  q.confirm = true;
  await Promise.all([button.click(), button.click()]);
  assert.deepEqual(q.writes, [{ name: "open_dining_business_day", args: {
    p_branch: "uptown", p_business_date: today, p_previous_days: [prior]
  } }]);
  assert.equal(button.dataset.state, "open");
  assert.match(q.elements.businessDayAction.textContent, /마감 준비/);
  assert.equal(q.floorReads, 1);
  assert.equal(q.state.servedOrderHistoryDate, today);
  assert.equal(q.state.orderHistoryDate, "2026-10-01");
  await button.click();
  assert.deepEqual(q.closing, [41]);
  assert.equal(q.writes.length, 1);
});

test("opening sends one explicit answer per prior shortage and cancel saves neither change", async () => {
  const items = [{ id: 7, name_ko: "치킨" }, { id: 9, name_ko: "김치전" }];
  const q = queen({ ...pending, sold_out: items });
  const fields = { querySelectorAll(selector) {
    assert.equal(selector, ".opening-menu input:checked");
    return [{ name: "7", value: "yes" }, { name: "9", value: "no" }];
  } };
  q.queenMenuNotes = { openingReview(rows) { assert.equal(rows, items); return fields; } };
  let refreshes = 0;
  q.loadDiningStaffMenu = ({ force }) => { if (force) refreshes++; };
  q.confirm = false;
  await q.manageBusinessDay();
  assert.equal(q.prompts[0].fields.menu, fields);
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
    assert.equal(q.prompts[0].fields?.menu, undefined);
    assert.equal(q.writes.length, 0);
  }
  const q = queen({ ...pending, sold_out: [] });
  q.failure = "BUSINESS_DAY_MENU_CHANGED";
  await q.manageBusinessDay();
  assert.match(q.prompts.at(-1).message, /품절 목록이 바뀌었습니다/);
  assert.equal(q.floorReads, 0);
});

test("a previously closed day or an empty floor still requires date confirmation", async () => {
  for (const day of [closed, { ...pending, previous_days: [{ ...prior, parties: [] }] }]) {
    const q = queen(day);
    await q.manageBusinessDay();
    assert.match(q.prompts[0].fields.innerHTML, /열린 테이블 없음/);
    assert.match(q.prompts[0].action, /^오픈$/);
    assert.equal(q.writes.length, 1);
    assert.deepEqual(q.writes[0].args.p_previous_days, day.previous_days);
  }
});

test("an unpaid group, mismatched totals, staff permissions and same-day closure block writes", async () => {
  for (const [day, message] of [
    [{ ...pending, previous_days: [{ ...prior, paid: 5, parties: [
      prior.parties[0], { ...prior.parties[1], remaining: 6.30 }
    ] }] }, /테이블 A.*잔액 없음.*테이블 B \+ C.*잔액 \$6.30/s],
    [{ ...pending, previous_days: [{ ...prior, paid: 2 }] }, /결제 금액이 맞지 않습니다/],
    [{ ...pending, previous_days: undefined }, /확인 실패/],
    [{ ...pending, can_manage: false }, /매니저/],
    [{ ...closed, business_date: today, can_open: false }, /마감했습니다/]
  ]) {
    const q = queen(day);
    await q.manageBusinessDay();
    const content = q.prompts[0].message + (q.prompts[0].fields?.innerHTML || "");
    assert.match(content, message);
    assert.doesNotMatch(content, /매출|결제 총액|Orders · \$|Paid · \$/);
    if (q.prompts[0].action) assert.equal(q.dialog.primary.disabled, true);
    assert.equal(q.writes.length, 0);
  }
});

test("a new bill or seating change during confirmation leaves the day open for review", async () => {
  for (const failure of ["BUSINESS_DAY_BALANCE_REMAINING", "BUSINESS_DAY_TABLES_CHANGED"]) {
    const q = queen(pending);
    q.failure = failure;
    await q.manageBusinessDay();
    assert.equal(q.prompts.at(-1).title, "영업 상태 확인 필요");
    assert.equal(q.elements.businessDayButton.disabled, false);
    assert.equal(q.state.businessDay.status, "OPEN");
    assert.equal(q.floorReads, 0);
    assert.equal(q.writes.length, 1);
  }
});

test("Toronto opening review appears at 5 PM on the shift screen, once without a write", async () => {
  const q = queen(pending);
  q.confirm = false;
  await q.refreshBusinessDay();
  const atFive = new Date("2026-12-23T22:00:00Z");
  await q.offerBusinessDayOpening(new Date(atFive - 1));
  assert.equal(q.prompts.length, 0);
  q.elements.shiftStartGate.hidden = false;
  q.document.hidden = true;
  await q.offerBusinessDayOpening(atFive);
  q.document.hidden = false;
  assert.equal(q.prompts.length, 0);
  await Promise.all([q.offerBusinessDayOpening(atFive), q.offerBusinessDayOpening(atFive)]);
  assert.equal(q.dialog.click, q.startQueenShift);
  q.elements.shiftStartGate.hidden = true;
  await q.offerBusinessDayOpening(new Date("2026-12-24T06:30:00Z"));
  assert.equal(q.prompts.length, 1);
  assert.match(q.prompts[0].action, /전날 테이블 모두 닫고 오픈/);
  assert.equal(q.writes.length, 0);
  await q.elements.businessDayButton.click();
  assert.equal(q.prompts.length, 2);
  q.day = { ...pending, target_date: "2026-12-24" };
  await q.refreshBusinessDay();
  await q.offerBusinessDayOpening(new Date("2026-12-24T22:00:00Z"));
  assert.equal(q.prompts.length, 3);
});

test("summer Toronto time, after-midnight first visit, and the morning cutoff use the server date", async () => {
  for (const [time, count] of [
    ["2026-07-04T20:59:59Z", 0], ["2026-07-04T21:00:00Z", 1],
    ["2026-07-05T05:30:00Z", 1], ["2026-07-05T10:00:00Z", 0],
    ["2026-07-05T21:00:00Z", 0]
  ]) {
    const q = queen({ ...closed, target_date: "2026-07-04" });
    q.confirm = false;
    await q.refreshBusinessDay();
    await q.offerBusinessDayOpening(new Date(time));
    assert.equal(q.prompts.length, count, time);
    assert.equal(q.writes.length, 0);
  }
});

test("a manager opening on another tablet, a lock, or an active dialog prevents an automatic review", async () => {
  for (const adjust of [
    q => { q.day = { ...pending, can_open: false, can_seat: true, business_date: today }; },
    q => { q.day = { ...pending, can_manage: false }; },
    q => { q.staffLocked = true; },
    q => { q.document.querySelector = () => ({}); },
    q => { q.navigator.onLine = false; }
  ]) {
    const q = queen(pending);
    await q.refreshBusinessDay();
    adjust(q);
    await q.offerBusinessDayOpening(new Date("2026-12-23T22:00:00Z"));
    assert.equal(q.prompts.length, 0);
    assert.equal(q.writes.length, 0);
  }
});

test("a missing table balance never enables batch close and table labels are escaped", async () => {
  const q = queen({ ...pending, previous_days: [{ ...prior, parties: [{ id: 19, tables: ["<A>"] }] }] });
  await q.manageBusinessDay();
  assert.equal(q.writes.length, 0);
  assert.match(q.prompts[0].message, /확인 실패/);
  q.day.previous_days[0].parties[0].remaining = 0;
  q.confirm = false;
  await q.manageBusinessDay();
  assert.match(q.prompts[1].fields.innerHTML, /테이블 &lt;A&gt;/);
});

const withBills = { ...pending, previous_days: [{ ...prior, paid: 0, parties: [
  { id: 11, tables: ["A"], remaining: 8.20 }, { id: 12, tables: ["B", "C"], remaining: 3.10 }
] }] };

test("opening requires a method for each full payment and a separate itemized confirmation", async () => {
  const q = queen(withBills);
  await q.manageBusinessDay();
  assert.match(q.prompts[0].fields.innerHTML, /data-review-payment="11".*value="card".*value="cash".*data-review-payment="12"/s);
  assert.doesNotMatch(q.prompts[0].fields.innerHTML, /<input[^>]+checked/);
  assert.equal(q.dialog.primary.disabled, true);
  for (const method of ["", "unknown", "card"]) {
    q.methods[11] = method;
    q.dialog.change();
    assert.equal(q.dialog.primary.disabled, true);
  }
  q.methods[12] = "cash";
  q.dialog.change();
  assert.equal(q.dialog.primary.disabled, false);
  assert.match(q.dialog.primary.textContent, /결제 기록/);
  q.confirm = [true, false, false]; // Reject the detailed confirmation and leave the review.
  await q.manageBusinessDay();
  assert.match(q.prompts.at(-2).message, /테이블 A.*\$8.20 .*카드.*테이블 B \+ C.*\$3.10.*현금/s);
  assert.equal(q.writes.length, 0);
  q.confirm = [true, true];
  await q.manageBusinessDay();
  assert.equal(q.writes.length, 1);
  assert.equal(q.writes[0].name, "open_dining_day_with_payments");
  assert.deepEqual({ ...q.writes[0].args.p_payments }, { 11: "card", 12: "cash" });
  assert.deepEqual({ ...q.writes[0].args.p_menu_available }, {});
  assert.deepEqual(q.writes[0].args.p_previous_days, withBills.previous_days);
});

test("never batch close today's parties, inconsistent amounts, or a negative balance", async () => {
  for (const changes of [
    { business_date: today }, { total: 13.2 }, { total: 0, paid: 2, parties: [{ ...prior.parties[0], remaining: -2 }] }
  ]) {
    const q = queen({ ...withBills, previous_days: [{ ...withBills.previous_days[0], ...changes }] });
    q.methods = { 11: "card", 12: "card" };
    await q.manageBusinessDay();
    assert.equal(q.writes.length, 0);
    assert.doesNotMatch(q.prompts[0].fields?.innerHTML || "", /data-review-payment/);
  }
});

test("previous notes are escaped and only authorized operators can resume a close draft", async () => {
  const q = queen({ ...closed, handover: { business_date: yesterday, needs: "Bottles\nTea", notes: "<img>",
    missing: "<fork>", restocked: "콜라", void_notes: "private void" } });
  q.confirm = false;
  await q.manageBusinessDay();
  assert.match(q.prompts[0].fields.innerHTML, /없는 것.*&lt;fork&gt;.*채운 것.*콜라.*더 있으면 좋은 것.*Bottles\nTea\n&lt;img&gt;/s);
  assert.doesNotMatch(q.prompts[0].fields.innerHTML, /private void|특이사항/);
  q.day = { ...pending, can_seat: true, can_open: false, business_date: today, has_draft: true };
  // A stale open button becomes a close button but never launches that other action.
  await q.elements.businessDayButton.click();
  assert.equal(q.elements.businessDayAction.textContent, "마감 준비");
  assert.deepEqual(q.closing, []);
  await q.elements.businessDayButton.click();
  assert.deepEqual(q.closing, [40]);
  q.day = { ...q.day, can_manage: false };
  await q.elements.businessDayButton.click();
  assert.deepEqual(q.closing, [40]);
  assert.equal(q.elements.businessDayAction.textContent, "영업 정보");
});
