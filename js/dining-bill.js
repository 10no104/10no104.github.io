// Work only with the ledger's tax-inclusive outstanding amounts, in cents.
const DiningBill = (() => {
  const cents = value => Math.round(Number(value) * 100);
  const outstanding = balance => balance.items.filter(item => cents(item.remaining) > 0);
  const fingerprint = balance => JSON.stringify([
    balance.party_id, cents(balance.remaining),
    outstanding(balance).map(item => [item.order_item_id, item.quantity, cents(item.remaining)])
  ]);

  // Parse the two decimal places directly, including a decimal comma on mobile.
  function cashCents(input) {
    const text = String(input).trim().replace(",", ".");
    if (!/^(?:\d{1,8}(?:\.\d{0,2})?|\.\d{1,2})$/.test(text)) return null;
    const [dollars, fraction = ""] = text.split(".");
    return Number(dollars) * 100 + Number(fraction.padEnd(2, "0"));
  }

  function cashPresets(total) {
    const choices = new Set([total]);
    for (const step of [500, 1000, 2000, 5000, 10000]) {
      choices.add((Math.floor(total / step) + 1) * step);
      if (choices.size === 4) break;
    }
    return [...choices].sort((a, b) => a - b);
  }

  function itemGroups(balance) {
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
        return { id, index, cents: amount, owners: [0] };
      }).filter(unit => unit.cents > 0);
    });
  }

  // One group per menu unit. Owners are bill numbers, 0 = unassigned,
  // negative = settled. The ledger always receives the original number of cents.
  function create(balance, split = false) {
    const groups = itemGroups(balance);
    if (!split) groups.forEach(group => { group.owners[0] = 1; });
    return { count: split ? 2 : 1, active: 0, groups, fingerprint: fingerprint(balance) };
  }

  function resize(plan, count) {
    if (!Number.isInteger(count) || count < 2 || count > 100) return;
    const paid = new Set(plan.groups.flatMap(g => g.owners.filter(o => o < 0).map(o => -o)));
    if (paid.size >= count || [...paid].some(bill => bill > count)) return;
    plan.count = count;
    plan.active = Math.min(plan.active, count - 1);
    if (paid.has(plan.active + 1)) {
      plan.active = 0;
      while (paid.has(plan.active + 1)) plan.active++;
    }
    for (const group of plan.groups) {
      group.owners = group.owners.map(owner => owner > count ? 0 : owner);
    }
  }

  function divide(group, count) {
    if (!Number.isInteger(count) || count < 1 || count > Math.min(100, group.cents)
        || group.owners.some(owner => owner < 0)) return;
    group.owners = Array(count).fill(0);
  }

  function splitEvenly(plan, balance) {
    const total = cents(balance.remaining);
    if (plan.count > total || plan.groups.some(group => group.owners.some(owner => owner < 0))) return;
    const lines = outstanding(balance).map(item => ({ id: Number(item.order_item_id), cents: cents(item.remaining) }));
    if (lines.length > 100) return;
    plan.groups = [{ id: 0, index: 0, cents: total, lines, owners: Array.from({length: plan.count}, (_, i) => i + 1) }];
    plan.active = 0;
  }

  function assign(plan, groupIndex, piece) {
    const group = plan.groups[groupIndex];
    if (!group || !Number.isInteger(group.owners[piece]) || group.owners[piece] < 0) return;
    const bill = plan.active + 1;
    if (plan.groups.some(g => g.owners.includes(-bill))) return;
    group.owners[piece] = group.owners[piece] === bill ? 0 : bill;
  }

  // For an equal split of the entire check, carry the remainder across lines.
  // Rounding is applied once to the chosen group, never to internal allocations.
  function shares(plan) {
    const bills = Array.from({ length: plan.count }, () => ({
      total: 0, credit: 0, rounding: 0, allocations: new Map(), paid: false
    }));
    for (const group of plan.groups) {
      const count = group.owners.length;
      const amount = Math.ceil(group.cents / count);
      group.owners.forEach((owner, piece) => {
        if (!owner) return;
        const bill = bills[Math.abs(owner) - 1];
        const credit = Math.floor(group.cents / count) + Number(piece < group.cents % count);
        bill.paid ||= owner < 0;
        bill.total += amount;
        bill.credit += credit;
        bill.rounding += amount - credit;
        let offset = 0;
        for (const line of group.lines || [group]) {
          const rank = (piece - offset + count) % count;
          const net = Math.floor(line.cents / count) + Number(rank < line.cents % count);
          if (net) bill.allocations.set(line.id, (bill.allocations.get(line.id) || 0) + net);
          offset = (offset + line.cents) % count;
        }
      });
    }
    return bills;
  }

  function amounts(plan) {
    let unassigned = 0, gross = 0, credit = 0;
    for (const group of plan.groups) {
      const n = group.owners.length;
      const amount = Math.ceil(group.cents / n);
      group.owners.forEach((owner, piece) => {
        if (owner < 0) return;
        if (!owner) unassigned += amount;
        gross += amount;
        credit += Math.floor(group.cents / n) + Number(piece < group.cents % n);
      });
    }
    return { gross, credit, rounding: gross - credit, unassigned };
  }

  function payment(bill) {
    return Array.from(bill.allocations, ([orderItemId, amount]) => ({ orderItemId, amount: amount / 100 }));
  }

  function payload({ count, active, groups }) {
    return { count, active, groups };
  }

  // The server saves the last split before payment. Resume only if the outstanding
  // cents of each order line still match. New orders can be added independently.
  function resume(balance) {
    const saved = balance?.split_plan;
    if (!saved || !cents(balance.remaining)) return null;
    const { count, active } = saved;
    let groups = saved.groups.map(g => ({
      ...g, owners: g.owners.map(owner => owner === active + 1 ? -owner : owner)
    }));
    if (groups.every(g => g.owners.every(o => o < 0))) return null;
    const expected = new Map();
    const all = groups.map(g => ({ ...g, owners: g.owners.map(o => o < 0 ? 0 : 1) }));
    const outstandingAmounts = shares({ count: 1, groups: all })[0].allocations;
    for (const group of groups) {
      for (const line of group.lines || [group]) expected.set(line.id, outstandingAmounts.get(line.id) || 0);
    }
    const added = new Set();
    for (const item of balance.items) {
      const id = Number(item.order_item_id);
      if (!expected.has(id)) {
        if (cents(item.remaining)) added.add(id);
      } else if (expected.get(id) !== cents(item.remaining)) {
        // An unpaid, independent line can be voided or deleted after another
        // bill pays. Rebuild just that line, retaining partially paid shares.
        if (!Number(item.quantity_adjustment) || Number(item.paid)
            || groups.some(g => g.lines?.some(line => line.id === id)
              || (g.id === id && g.owners.some(o => o < 0)))) return null;
        groups = groups.filter(g => g.id !== id);
        added.add(id);
      }
      expected.delete(id);
    }
    if ([...expected.values()].some(Boolean)) return null;
    if (added.size) groups.push(...itemGroups(balance).filter(group => added.has(group.id)));
    const plan = { count, groups, active: 0, fingerprint: fingerprint(balance) };
    const bills = shares(plan);
    plan.active = bills.findIndex(bill => !bill.paid && bill.total);
    if (plan.active < 0) plan.active = bills.findIndex(bill => !bill.paid);
    if (plan.active < 0) {
      if (count === 100) return null;
      plan.active = plan.count++;
    }
    return plan;
  }

  return { cents, cashCents, cashPresets, fingerprint, create, resize, divide, assign, splitEvenly, shares, amounts, payment, payload, resume };
})();

if (typeof module !== "undefined") module.exports = DiningBill;
