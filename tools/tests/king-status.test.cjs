const test = require("node:test");
const assert = require("node:assert/strict");
const { summarize } = require("../../js/king-status");

const branches = [{ key: "downtown" }, { key: "uptown" }];
const downtown = {
  branch: "downtown", business_date: "2026-12-26", status: "OPEN",
  active_tables: 2, active_guests: 3, total: 80.58, paid: 51.49,
  parties: [{ tables: ["A1", "A2"], guests: 3 }]
};
const uptown = {
  branch: "uptown", business_date: "2026-12-26", status: "CLOSED",
  active_tables: 0, active_guests: 0, total: 100.29, paid: 100.29, parties: []
};
const splitDowntown = { ...downtown, guest_count: 12, drink_total: 20.12, food_total: 60.46, unclassified_total: 0 };
const splitUptown = { ...uptown, guest_count: 45, drink_total: 51.10, food_total: 48.08, unclassified_total: 1.11 };

test("live guests and cumulative visits are separate, with tax-inclusive category amounts in cents", () => {
  const result = summarize([splitUptown, splitDowntown], branches);
  assert.deepEqual(result.locations.map(row => [row.guests, row.cumulative]), [[3, 12], [0, 45]]);
  assert.equal(result.guests, 3);
  assert.equal(result.cumulative, 57);
  assert.deepEqual(result.locations.map(row => [row.drink, row.food, row.unclassified]),
    [[2012, 6046, 0], [5110, 4808, 111]]);
  assert.deepEqual([result.drink, result.food, result.unclassified], [7122, 10854, 111]);
  assert.equal(result.sales, result.drink + result.food + result.unclassified);
});

test("yesterday's lingering guests count only on the live floor, and previous dates keep the sales split", () => {
  const ready = { ...splitDowntown, status: "READY", guest_count: 0, total: 0, paid: 0, drink_total: 0, food_total: 0 };
  const result = summarize([ready, splitUptown], branches);
  assert.equal(result.cumulative, 45);
  assert.equal(result.guests, 3);
  const history = summarize([splitDowntown, splitUptown].map(row => ({
    ...row, today: "2026-12-27", status: "HISTORY", party_count: 8
  })), branches);
  assert.equal(history.guests, 57);
  assert.equal(history.cumulative, 57);
  assert.equal(history.drink, 7122);
  assert.equal(history.food, 10854);
});

test("old snapshots cannot supply live attendance or partial totals", () => {
  const result = summarize([{ ...downtown, guest_count: 0 }, splitUptown], branches);
  assert.equal(result.sales, 18087);
  assert.equal(result.locations[1].cumulative, 45);
  assert.equal(result.cumulative, null);
  for (const field of ["drink", "food", "unclassified"]) assert.equal(result[field], null);
});

test("reject invalid counts and sales splits that do not reconcile with the ledger", () => {
  for (const invalid of [
    { guest_count: -1 }, { guest_count: 3.2 }, { guest_count: undefined }, { drink_total: null },
    { food_total: undefined }, { unclassified_total: 0.01 }, { drink_total: -1, food_total: 81.58 }
  ]) assert.throws(() => summarize([{ ...splitDowntown, ...invalid }, splitUptown], branches));
});

test("King matches sales to the correct Queen link and sums both stores in cents", () => {
  const result = summarize([uptown, downtown], branches);
  assert.equal(result.tables, 2);
  assert.equal(result.guests, 3);
  assert.equal(result.sales, 18087);
  assert.equal(result.locations[0].row, downtown);
  assert.deepEqual(result.locations.map(item => item.due), [2909, 0]);
});

test("an earlier party can still be seated before today's first sale", () => {
  const ready = { ...downtown, status: "READY", total: 0, paid: 0 };
  const result = summarize([ready, uptown], branches);
  assert.equal(result.guests, 3);
  assert.equal(result.sales, 10029);
  assert.equal(result.locations[0].due, 0);
});

test("do not display a partial or mixed-day snapshot as a combined total", () => {
  for (const data of [
    [], [downtown], [uptown, uptown],
    [downtown, { ...uptown, business_date: "2026-12-25" }],
    [downtown, { ...uptown, total: null }],
    [downtown, { ...uptown, status: "UNKNOWN" }]
  ]) assert.throws(() => summarize(data, branches));
});

test("past dates show visits instead of the current floor, with an empty branch", () => {
  const today = "2026-12-27";
  const history = { ...downtown, today, status: "HISTORY", party_count: 15, guest_count: 45 };
  const empty = { ...uptown, today, status: "EMPTY", party_count: 0, guest_count: 0, total: 0, paid: 0 };
  const result = summarize([history, empty], branches);
  assert.equal(result.past, true);
  assert.equal(result.tables, 15);
  assert.equal(result.guests, 45);
  assert.equal(result.sales, 8058);
  assert.throws(() => summarize([history, uptown], branches));
});

test("partial voids are counted as actions, and already-adjusted sales are left intact", () => {
  const items = [{ amount: 1.05, quantity: 1 }, { amount: 7.02, quantity: 2 }];
  const result = summarize([{ ...downtown, voids: items }, { ...uptown, voids: [{ amount: 0.50, quantity: 1 }] }], branches);
  assert.equal(result.voidCount, 3);
  assert.equal(result.voidCents, 857);
  assert.equal(result.locations[0].voidCents, 807);
  assert.equal(result.sales, 18087);
  assert.equal(result.locations[0].due, 2909);
  assert.throws(() => summarize([{ ...downtown, voids: [{ amount: -5, quantity: 1 }] }, uptown], branches));
});

test("day navigation uses calendar dates through DST, leap days and year boundaries", () => {
  const { stepDate } = require("../../js/king-status");
  assert.equal(stepDate("2026-03-08", 1), "2026-03-09");
  assert.equal(stepDate("2026-11-01", 1), "2026-11-02");
  assert.equal(stepDate("2024-03-01", -1), "2024-02-29");
  assert.equal(stepDate("2027-01-01", -1), "2026-12-31");
});

test("branch details keep bottles, shots, other drinks and food separate after adjustments", () => {
  const { productGroups } = require("../../js/king-status");
  const products = [
    { name: "제로 콜라", category: "Drink", unit: "개", quantity: 1, amount: 2.26 },
    { name: "제임슨", category: "Drink", unit: "샷", quantity: 7, amount: 55.37 },
    { name: "제임슨 375ml", category: "Drink", unit: "병", quantity: 1, amount: 45.2 },
    { name: "참이슬", category: "Beverages", unit: "병", quantity: 4, amount: 67.8 },
    { name: "맥주 피처", category: "Drink", unit: "피처", quantity: 2, amount: 50.85 },
    { name: "파전", category: "Mains", unit: "개", quantity: 2, amount: 29.38 },
    { name: "미분류", category: "Unassigned", unit: "개", quantity: 1, amount: 1.13 }
  ];
  const groups = productGroups(products);
  assert.deepEqual(groups.map(g => [g.title, g.quantity, g.cents]), [
    ["병 단위 주류", 5, 11300], ["샷", 7, 5537], ["기타 주류·음료", 3, 5311], ["음식", 2, 2938], ["미분류", 1, 113]
  ]);
  assert.deepEqual(groups[0].items.map(item => item.name), ["참이슬", "제임슨 375ml"]);
  assert.deepEqual(groups[2].items.map(item => item.unit), ["피처", "개"]);
  assert.deepEqual(productGroups([]), []);
});

test("Toronto shifts distinguish an overnight close, daylight saving and a partial draft", () => {
  const { shiftTime } = require("../../js/king-status");
  assert.equal(shiftTime("2026-12-31T22:00:00Z", "2026-12-31"), "17:00");
  assert.equal(shiftTime("2027-01-01T05:15:00Z", "2026-12-31"), "익일 00:15");
  assert.equal(shiftTime("2026-03-08T07:30:00Z", "2026-03-07"), "익일 03:30");
  assert.equal(shiftTime(null, "2027-01-01"), "미입력");
});
