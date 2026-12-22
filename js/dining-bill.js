// Work only with the ledger's tax-inclusive outstanding amounts, in cents.
const DiningBill = (() => {
  const cents = value => Math.round(Number(value) * 100);
  const outstanding = balance => balance.items.filter(item => cents(item.remaining) > 0);
  const fingerprint = balance => JSON.stringify([
    balance.party_id, cents(balance.remaining),
    outstanding(balance).map(item => [item.order_item_id, item.quantity, cents(item.remaining)])
  ]);

  function units(balance) {
    return outstanding(balance).flatMap(item => {
      const id = Number(item.order_item_id);
      const quantity = Number(item.quantity);
      const total = cents(item.total);
      const base = Math.floor(total / quantity);
      const extra = total % quantity;
      let paid = total - cents(item.remaining);
      // A line can have two tax-inclusive unit prices a cent apart. Match whole
      // units of either price before applying a partial payment to a unit.
      const whole = Math.round(paid * quantity / total);
      const high = paid - whole * base;
      const low = whole - high;
      const exact = high >= 0 && high <= extra && low >= 0 && low <= quantity - extra;
      if (exact) paid = 0;
      return Array.from({ length: quantity }, (_, index) => {
        const settled = index < extra ? index < high : index - extra < low;
        const price = exact && settled ? 0 : base + Number(index < extra);
        const amount = Math.max(0, price - paid);
        paid = Math.max(0, paid - price);
        return { id, key: `${id}-${index}`, item, index, amount };
      }).filter(unit => unit.amount > 0);
    });
  }

  function create(balance, mode = "single", count = 2) {
    return {
      mode, count, active: 0, owners: new Map(), units: units(balance),
      fingerprint: fingerprint(balance), locked: null
    };
  }

  // Mixed assignments belong to a single unit. "all" follows changes in party size.
  function recipients(plan, key) {
    const assignment = plan.owners.get(key);
    if (plan.mode === "equal" || assignment === "all") {
      return Array.from({ length: plan.count }, (_, index) => index);
    }
    if (assignment === undefined) return [];
    return Array.isArray(assignment) ? assignment : [assignment];
  }

  function assign(plan, key, selection) {
    if (plan.mode !== "mixed" || plan.locked) return;
    if (selection === "all") return plan.owners.set(key, "all");
    const bills = [...new Set(selection)].sort((a, b) => a - b);
    if (bills.some(index => !Number.isInteger(index) || index < 0 || index >= plan.count)) {
      throw new RangeError("Unknown bill");
    }
    if (bills.length) plan.owners.set(key, bills);
    else plan.owners.delete(key);
  }

  function resize(plan, count) {
    if (plan.locked || !Number.isInteger(count) || count < 2 || count > 100) return;
    plan.count = count;
    plan.active = Math.min(plan.active, count - 1);
    if (plan.mode !== "mixed") return;
    for (const [key, selection] of plan.owners) {
      if (selection !== "all") assign(plan, key, recipients(plan, key).filter(index => index < count));
    }
  }

  function unassigned(plan) {
    if (plan.mode !== "mixed" || plan.locked) return 0;
    return plan.units.reduce((sum, unit) => sum + (plan.owners.has(unit.key) ? 0 : unit.amount), 0);
  }

  function shares(plan) {
    if (plan.locked) return plan.locked;
    const divided = plan.mode === "equal" || plan.mode === "mixed";
    const count = divided ? plan.count : 1;
    const bills = Array.from({ length: count }, () => ({
      total: 0, allocations: new Map(), parts: [], paid: false
    }));
    function add(bill, unit, amount) {
      if (amount <= 0) return;
      bill.total += amount;
      bill.allocations.set(unit.id, (bill.allocations.get(unit.id) || 0) + amount);
      bill.parts.push({ unit, amount });
    }

    const nextCent = new Map();
    for (const unit of plan.units) {
      if (!divided) {
        if (plan.mode === "single" || plan.owners.get(unit.key) === 0) add(bills[0], unit, unit.amount);
        continue;
      }
      const selected = recipients(plan, unit.key);
      if (!selected.length) continue;
      // Rotate odd cents within each set of recipients, without charging other bills.
      const group = selected.join(",");
      const offset = nextCent.get(group) || 0;
      const portion = Math.floor(unit.amount / selected.length);
      const extra = unit.amount % selected.length;
      selected.forEach((index, position) => {
        const rank = (position - offset + selected.length) % selected.length;
        add(bills[index], unit, portion + Number(rank < extra));
      });
      nextCent.set(group, (offset + extra) % selected.length);
    }
    return bills;
  }

  function payment(bill) {
    return Array.from(bill.allocations, ([orderItemId, amount]) => ({ orderItemId, amount: amount / 100 }));
  }

  // Preserve the displayed shares between payments only if every item still matches.
  function afterPayment(plan, bills, balance) {
    if (cents(balance.remaining) === 0) return null;
    const expected = new Map();
    for (const unit of plan.units) {
      expected.set(unit.id, (expected.get(unit.id) || 0) + unit.amount);
    }
    bills.forEach((bill, index) => {
      if (index !== plan.active && !bill.paid) return;
      for (const [id, amount] of bill.allocations) expected.set(id, expected.get(id) - amount);
    });
    for (const item of outstanding(balance)) {
      const id = Number(item.order_item_id);
      if (expected.get(id) !== cents(item.remaining)) return null;
      expected.delete(id);
    }
    if ([...expected.values()].some(amount => amount !== 0)) return null;
    if (plan.mode === "items") return create(balance, "items");
    bills[plan.active].paid = true;
    const active = bills.findIndex(bill => !bill.paid && bill.total > 0);
    if (active < 0) return null;
    return { ...plan, active, locked: bills, fingerprint: fingerprint(balance) };
  }

  return { cents, fingerprint, create, recipients, assign, resize, unassigned, shares, payment, afterPayment };
})();

if (typeof module !== "undefined") module.exports = DiningBill;
