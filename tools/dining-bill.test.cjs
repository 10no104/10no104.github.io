const test = require("node:test");
const assert = require("node:assert/strict");
const { cents, create, shares, payment, afterPayment, assign, resize, unassigned } = require("../js/dining-bill.js");

function balance(...lines) {
  return {
    party_id: 1,
    items: lines.map(([total, quantity = 1], i) => ({
      order_item_id: i + 1, quantity, total: total / 100, remaining: total / 100
    })),
    remaining: lines.reduce((sum, [total]) => sum + total, 0) / 100
  };
}

function collect(ledger, plan) {
  const bills = shares(plan);
  const selected = bills[plan.active];
  for (const { orderItemId, amount } of payment(selected)) {
    const item = ledger.items[orderItemId - 1];
    assert.ok(amount > 0 && amount <= item.remaining);
    item.remaining = (cents(item.remaining) - cents(amount)) / 100;
    ledger.remaining = (cents(ledger.remaining) - cents(amount)) / 100;
  }
  return afterPayment(plan, bills, ledger);
}

test("one bill collects the exact unpaid balance with one allocation per order line", () => {
  const ledger = balance([1001, 2], [2259], [0, 0]);
  const plan = create(ledger);
  assert.deepEqual(payment(shares(plan)[0]), [
    { orderItemId: 1, amount: 10.01 }, { orderItemId: 2, amount: 22.59 }
  ]);
  assert.equal(collect(ledger, plan), null);
  assert.equal(ledger.remaining, 0);
});

test("item payments can collect either unit when tax differs by one cent", () => {
  for (const index of [0, 1]) {
    const ledger = balance([1001, 2]);
    const plan = create(ledger, "items");
    assert.equal(shares(plan)[0].total, 0);
    plan.owners.set(plan.units[index].key, 0);
    const next = collect(ledger, plan);
    assert.equal(next.units.length, 1);
    assert.equal(next.units[0].amount, 500 + index);
    assert.equal(shares(create(ledger))[0].total, cents(ledger.remaining));
  }
});

test("equal shares distribute tax cents across lines and keep unpaid totals in any order", () => {
  for (const count of [2, 3, 4, 7, 12]) {
    const ledger = balance([1001, 2], [2211], [471, 3]);
    let plan = create(ledger, "equal", count);
    const amounts = shares(plan).map(b => b.total);
    assert.equal(amounts.reduce((a, b) => a + b), 3683);
    assert.ok(Math.max(...amounts) - Math.min(...amounts) <= 1);
    for (let i = count - 1; i >= 0; i--) {
      plan.active = i;
      assert.equal(shares(plan)[i].total, amounts[i]);
      plan = collect(ledger, plan);
    }
    assert.equal(plan, null);
    assert.equal(ledger.remaining, 0);
  }
});

test("mixed bills start at zero and split explicitly assigned units only", () => {
  const ledger = balance([2260, 2], [1130], [1130]);
  let plan = create(ledger, "mixed", 3);
  assert.deepEqual(shares(plan).map(b => b.total), [0, 0, 0]);
  assert.equal(unassigned(plan), 4520);
  assign(plan, "1-0", [0]);
  assign(plan, "2-0", [1]);
  assert.equal(unassigned(plan), 2260);
  assign(plan, "1-1", "all");
  assign(plan, "3-0", "all");
  assert.equal(unassigned(plan), 0);
  assert.deepEqual(shares(plan).map(b => b.total), [1884, 1883, 753]);
  plan.active = 1;
  plan = collect(ledger, plan);
  assert.equal(shares(plan)[1].paid, true);
  plan = collect(ledger, plan);
  assert.equal(plan.active, 2);
  assert.equal(ledger.remaining, 7.53);
  assert.equal(collect(ledger, plan), null);
  assert.equal(ledger.remaining, 0);
});

test("an unrelated ledger change invalidates the unpaid shares", () => {
  const ledger = balance([2600, 2]);
  const plan = create(ledger, "equal", 2);
  ledger.items[0].remaining -= 1;
  ledger.remaining -= 1;
  assert.equal(collect(ledger, plan), null);
});

test("mixed subsets are independent of menu type and other units on the same line", () => {
  const ledger = balance([2002, 2], [1001], [303]);
  let plan = create(ledger, "mixed", 4);
  assign(plan, "1-0", [1, 3]);
  assign(plan, "1-1", [0]);
  assign(plan, "2-0", [3, 1, 3]);
  assign(plan, "3-0", [0, 1, 2]);
  assert.deepEqual(shares(plan).map(b => b.total), [1102, 1102, 101, 1001]);
  for (const index of [3, 1, 0, 2]) {
    plan.active = index;
    plan = collect(ledger, plan);
  }
  assert.equal(plan, null);
  assert.equal(ledger.remaining, 0);
});

test("mixed resize, reassignment and removal never lose or duplicate cents", () => {
  const ledger = balance([1001], [101], [999]);
  const plan = create(ledger, "mixed", 3);
  assign(plan, "1-0", "all");
  assign(plan, "2-0", [0, 2]);
  assign(plan, "3-0", [2]);
  resize(plan, 2);
  assert.deepEqual(shares(plan).map(b => b.total), [602, 500]);
  assert.equal(unassigned(plan), 999);
  resize(plan, 4);
  assert.deepEqual(shares(plan).map(b => b.total), [352, 250, 250, 250]);
  assign(plan, "1-0", []);
  assign(plan, "2-0", [3]);
  assert.deepEqual(shares(plan).map(b => b.total), [0, 0, 0, 101]);
  assert.equal(unassigned(plan), 2000);
});
