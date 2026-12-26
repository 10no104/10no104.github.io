const test = require("node:test");
const assert = require("node:assert/strict");
const { cents, cashCents, cashPresets, create, shares, payment, assign, resize, divide, amounts, splitEvenly, resume, payload } = require("../../js/dining-bill.js");

test("cash tender accepts cents and rejects invalid or over-precise amounts", () => {
  for (const [input, expected] of [["0", 0], ["20", 2000], ["20.1", 2010], ["12,05", 1205], [".07", 7], [" 10.00 ", 1000]]) {
    assert.equal(cashCents(input), expected);
  }
  for (const invalid of ["", " ", "-1", "1.234", "1,00.00", "1e4", "NaN", "Infinity", ".", "1 0"]) {
    assert.equal(cashCents(invalid), null);
  }
});

test("cash change uses the rounded share, not its unrounded ledger credit", () => {
  const plan = create(balance([2711]), true);
  divide(plan.groups[0], 2);
  assign(plan, 0, 1);
  const [bill] = shares(plan);
  assert.equal(bill.credit, 1355);
  assert.equal(cashCents("20") - bill.total, 644);
  assert.deepEqual(cashPresets(bill.total), [1356, 1500, 2000, 5000]);
  assert.deepEqual(cashPresets(2000), [2000, 2500, 3000, 4000]);
});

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
  assert.equal(selected.credit, [...selected.allocations.values()].reduce((a,b) => a+b, 0));
  ledger.split_plan = plan.count > 1 ? JSON.parse(JSON.stringify(payload(plan))) : null;
  const next = resume(ledger);
  if (ledger.remaining) assert.ok(next);
  if (next) assert.equal(amounts(next).credit, cents(ledger.remaining));
  return next;
}

test("single payment ignores fully voided or deleted items and partially paid cents", () => {
  const ledger = balance([1001, 2], [2259], [0, 0]);
  ledger.items[2].voided_quantity = 1;
  ledger.items[1].remaining = 10;
  ledger.remaining = 20.01;
  const plan = create(ledger);
  assert.deepEqual(payment(shares(plan)[0]), [
    { orderItemId: 1, amount: 10.01 }, { orderItemId: 2, amount: 10 }
  ]);
  assert.equal(collect(ledger, plan), null);
  assert.equal(ledger.remaining, 0);
});

test("either unit can be collected when two units have different tax cents", () => {
  for (const index of [0, 1]) {
    const ledger = balance([1001, 2]);
    const plan = create(ledger, true);
    assert.deepEqual(shares(plan).map(b => b.total), [0, 0]);
    assign(plan, index, 0);
    const next = collect(ledger, plan);
    assert.equal(amounts(next).unassigned, 500 + index);
    assert.equal(shares(create(ledger))[0].total, cents(ledger.remaining));
    assert.equal(create(ledger).groups.length, 1);
  }
});

test("split any menu unit, move two of its pieces to the same bill and undo", () => {
  const ledger = balance([1000], [451]);
  const plan = create(ledger, true);
  divide(plan.groups[0], 3);
  assert.deepEqual(amounts(plan), { gross: 1453, credit: 1451, rounding: 2, unassigned: 1453 });
  assign(plan, 0, 0);
  assign(plan, 0, 1);
  plan.active = 1;
  assign(plan, 0, 2);
  assign(plan, 1, 0);
  assert.deepEqual(shares(plan).map(b => b.total), [668, 785]);
  assign(plan, 0, 1);
  assert.deepEqual(shares(plan).map(b => b.total), [334, 1119]);
  assign(plan, 0, 1);
  assert.equal(amounts(plan).unassigned, 334);
  divide(plan.groups[0], 1);
  assert.equal(amounts(plan).unassigned, 1000);
  assert.equal(amounts(plan).rounding, 0);
  divide(plan.groups[1], 2);
  assert.equal(amounts(plan).rounding, 1);
});

test("3 shares each collect $3.34 in any payment order, settling $10.00 exactly", () => {
  for (const order of [[2, 1, 0], [0, 1, 2], [1, 0, 2]]) {
    const ledger = balance([1000]);
    let plan = create(ledger, true);
    resize(plan, 3);
    divide(plan.groups[0], 3);
    for (let i = 0; i < 3; i++) {
      plan.active = i;
      assign(plan, 0, i);
    }
    let extra = 0;
    for (const i of order) {
      plan.active = i;
      assert.deepEqual(shares(plan).map(b => b.total), [334, 334, 334]);
      extra += shares(plan)[i].rounding;
      plan = collect(ledger, plan);
      if (!plan) continue;
      assert.ok(shares(plan)[i].paid);
      assign(plan, 0, i);
      divide(plan.groups[0], 2);
      assert.equal(plan.groups[0].owners[i], -(i + 1));
    }
    assert.equal(extra, 2);
    assert.equal(ledger.remaining, 0);
    assert.equal(plan, null);
  }
});

test("whole-bill split rounds the total once and allocates every cent", () => {
  for (const count of [2, 3, 4, 7, 12, 33, 100]) {
    const ledger = balance([1001, 2], [2211], [471, 3], [1], [2]);
    let plan = create(ledger, true);
    resize(plan, count);
    splitEvenly(plan, ledger);
    const each = Math.ceil(3686 / count);
    for (let i = count - 1; i >= 0; i--) {
      plan.active = i;
      assert.equal(shares(plan)[i].total, each);
      assert.equal(amounts(plan).gross, (i + 1) * each);
      plan = collect(ledger, plan);
    }
    assert.equal(plan, null);
    assert.ok(ledger.items.every(item => !item.remaining));
  }
});

test("a revised line invalidates a stale split, new orders can be assigned independently", () => {
  const ledger = balance([2601, 2]);
  const plan = create(ledger, true);
  splitEvenly(plan, ledger);
  collect(ledger, plan);
  ledger.items.push({ order_item_id: 22, quantity: 1, total: 1, remaining: 1 });
  ledger.remaining += 1;
  const next = resume(ledger);
  assert.equal(amounts(next).unassigned, 100);
  assert.equal(amounts(next).gross, 1401);
  ledger.items[0].remaining -= 1;
  ledger.remaining -= 1;
  assert.equal(resume(ledger), null);
});

test("changing bill count preserves paid bills and returns removed pieces to the list", () => {
  const ledger = balance([1000], [333], [444], [78]);
  let plan = create(ledger, true);
  resize(plan, 4);
  for (let i = 0; i < 4; i++) {
    plan.active = i;
    assign(plan, i, 0);
  }
  plan.active = 1;
  plan = collect(ledger, plan);
  plan.active = 3;
  resize(plan, 2);
  assert.equal(plan.active, 0);
  assert.equal(amounts(plan).unassigned, 522);
  assert.deepEqual(shares(plan).map(b => b.total), [1000, 333]);
  assign(plan, 2, 0);
  plan = collect(ledger, plan);
  assert.equal(plan.active, 2);
  resize(plan, 2);
  assert.equal(plan.count, 3);
  assign(plan, 3, 0);
  assert.equal(collect(ledger, plan), null);
});

test("mixed units and fractions keep the same gross after every partial payment", () => {
  for (let k = 1; k <= 80; k++) {
    const ledger = balance([2711 + k, 3], [1129, 2], [645 + k], [1003]);
    let plan = create(ledger, true);
    resize(plan, 2 + k % 8);
    plan.groups.forEach((group, g) => {
      divide(group, 1 + (k * (g + 3) % 6));
      for (let j = 0; j < group.owners.length; j++) {
        plan.active = (k + j + g) % plan.count;
        assign(plan, g, j);
      }
    });
    let left = amounts(plan).gross;
    while (plan) {
      assert.equal(amounts(plan).gross, left);
      assert.equal(amounts(plan).unassigned, 0);
      left -= shares(plan)[plan.active].total;
      plan = collect(ledger, plan);
    }
    assert.equal(left, 0);
    assert.equal(ledger.remaining, 0);
  }
});

test("voiding a separate unpaid item preserves the pending rounded shares", () => {
  const ledger = balance([1000], [451]);
  let plan = create(ledger, true);
  resize(plan, 3);
  divide(plan.groups[0], 3);
  for (let i = 0; i < 3; i++) {
    plan.active = i;
    assign(plan, 0, i);
  }
  plan.active = 0;
  collect(ledger, plan);
  Object.assign(ledger.items[1], {
    quantity: 0, voided_quantity: 1, quantity_adjustment: -1, total: 0, remaining: 0
  });
  ledger.remaining = 6.66;
  plan = resume(ledger);
  assert.deepEqual(amounts(plan), { gross: 668, credit: 666, rounding: 2, unassigned: 0 });
  assert.equal(plan.groups.length, 1);
  plan = collect(ledger, plan);
  assert.equal(shares(plan)[plan.active].total, 334);
  assert.equal(collect(ledger, plan), null);
});
