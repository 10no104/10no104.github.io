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
