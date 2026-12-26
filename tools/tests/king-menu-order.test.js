const { test } = require("node:test");
const assert = require("node:assert/strict");
const menu = require("../../js/king-menu.js");
const flavors = require("../../js/menu-flavors.js");

function dish(id, all_sort_order, sort_order, extra = {}) {
  return { id, all_sort_order, sort_order, category: "Drinks", branches: "downtown",
    updated_at: "revision-" + id, is_available: true, price: 20, ...extra };
}

const family = { id: "soju", nameKo: "소주", sort: "manual" };
const apple = dish(1, 40, 1010, { price: 23, flavor_group: flavors.membership(family, 1) });
const peach = dish(2, 30, 1030, { flavor_group: flavors.membership(family, 2) });
const hidden = dish(3, 5, 1005, { is_available: false, flavor_group: flavors.membership(family, 3) });
const beer = dish(4, 20, 1020);

test("each view places the group at its first visible flavor without changing manual order", () => {
  const items = [peach, hidden, beer, apple, dish(5, 50, 2010, { category: "Soups" })];
  const all = menu.orderRows(items, "all", flavors);
  const drinks = menu.orderRows(items, "Drinks", flavors);
  assert.deepEqual(all.map(row => row.item), [beer, peach, items[4]]);
  assert.deepEqual(drinks.map(row => row.item), [apple, beer]);
  assert.equal(all[1].group.id, family.id);
  assert.deepEqual(all[1].members, [apple, peach, hidden]);
  assert.deepEqual(menu.groupOrder(all[1].members), { all_sort_order: 30, sort_order: 1010 });
});

test("moving a group saves one slot for all flavors and survives a reload in either view", () => {
  for (const [view, field, base] of [["all", "all_sort_order", 0], ["Drinks", "sort_order", 1000]]) {
    const items = [peach, hidden, beer, apple, dish(5, 30, 1030)];
    const rows = menu.orderRows(items, view, flavors);
    const moved = [rows[1], rows[0], rows[2]];
    const changes = menu.orderChanges(moved, field, base);
    const slot = view === "all" ? 10 : 1020;
    const expected = [apple, peach, hidden].map(item => menu.change(item, { [field]: slot }));
    if (view === "Drinks") expected.push(menu.change(beer, { sort_order: 1010 }));
    assert.deepEqual(changes.sort((a, b) => a.id - b.id), expected);
    const saved = items.map(item => ({ ...item, ...changes.find(c => c.id === item.id)?.fields }));
    const reloaded = menu.orderRows(saved, view, flavors);
    assert.deepEqual(reloaded.map(row => row.members.map(m => m.id)),
      view === "all" ? [[1, 2, 3], [4], [5]] : [[4], [1, 2, 3], [5]]);
    assert.deepEqual(menu.orderChanges(reloaded, field, base), []);
  }
});

test("a shared flavor is a single at one branch and part of a price-sorted group at the other", () => {
  const shared = { ...apple, branches: "both", flavor_group: { ...apple.flavor_group, sort: "price" } };
  const local = { ...peach, flavor_group: { ...peach.flavor_group, sort: "price" } };
  const items = [shared, local];
  const rows = branch => menu.orderRows(items.filter(item => menu.includes(item, branch)), "all", flavors);
  assert.deepEqual(rows("downtown")[0].members, [local, shared]);
  const [single] = rows("uptown");
  assert.ok(!single.group);
  assert.deepEqual(single.members, [shared]);
});

test("fully hidden groups remain sortable and a missing all rank falls back to category rank", () => {
  const other = { ...apple, is_available: false };
  const fallback = { ...hidden, all_sort_order: null, sort_order: 2 };
  const [row] = menu.orderRows([other, fallback, beer], "all", flavors);
  assert.equal(row.item, fallback);
  assert.deepEqual(row.members, [other, fallback]);
  assert.deepEqual(menu.groupOrder(row.members), { all_sort_order: 2, sort_order: 2 });
  assert.deepEqual(menu.orderChanges([row], "sort_order", 1000),
    [menu.change(fallback, { all_sort_order: 2, sort_order: 1010 })]);
});

test("category order assigns thousands, and a single slot reserves one number per flavor", () => {
  const soup = dish(5, 1, 20, { category: "Soups" });
  const items = [beer, hidden, soup, peach, apple];
  const numbers = menu.menuNumbers(items, ["Drinks", "Soups"], flavors);
  assert.deepEqual([apple, peach, hidden, beer, soup].map(item => numbers.get(item.id).number),
    [1001, 1002, 1003, 1004, 2001]);
  assert.equal(numbers.get(peach.id).range, "1001–1003");
  assert.equal(numbers.get(beer.id).range, "1004");
  const swapped = menu.menuNumbers(items, ["Soups", "Drinks"], flavors);
  assert.equal(swapped.get(soup.id).number, 1001);
  assert.equal(swapped.get(apple.id).range, "2001–2003");
  assert.equal(swapped.get(beer.id).number, 2004);
});

test("category move preview matches saved numbering while an All move preserves every number", () => {
  const items = [apple, peach, hidden, beer];
  const numbers = rows => menu.menuNumbers(rows, ["Drinks"], flavors);
  for (const view of ["all", "Drinks"]) {
    const moved = menu.orderRows(items, view, flavors).reverse();
    const changes = view === "all" ? menu.orderChanges(moved, "all_sort_order")
      : menu.orderChanges(moved, "sort_order");
    const saved = items.map(item => ({ ...item, ...changes.find(edit => edit.id === item.id)?.fields }));
    const preview = view === "all" ? numbers(items) : menu.numberRows(moved, 0);
    assert.deepEqual(numbers(saved), preview);
    assert.equal(preview.get(apple.id).range, view === "all" ? "1001–1003" : "1002–1004");
  }
});

test("reordering an older category keeps its place relative to other tabs", () => {
  const rows = menu.orderRows([dish(1, null, 40), dish(2, 50, 70)], "Drinks", flavors);
  const changes = menu.orderChanges(rows.reverse(), "sort_order");
  assert.deepEqual(changes.map(({ id, fields }) => [id, fields]), [
    [2, { sort_order: 40 }], [1, { sort_order: 50, all_sort_order: 40 }]
  ]);
});
