const { test } = require("node:test");
const assert = require("node:assert/strict");
const menu = require("../../js/king-menu.js");
const flavors = require("../../js/menu-flavors.js");
const common = require("../../js/king-common.js");

const dish = (id, branches, name_ko, rank, fields = {}) => ({
  id, branches, name_ko, category: "Chicken", is_available: true,
  sort_order: 1000 + rank, all_sort_order: rank, updated_at: "r" + id, ...fields
});
const shared = dish(1, "both", "간장", 10);
const down = dish(2, "downtown", "양념", 20, { price: 14, description: "Down" });
const up = dish(3, "uptown", "양념", 5, { price: 18, description: "Up", is_available: false });
const local = dish(4, "uptown", "치즈", 15);
const dishes = [shared, down, up, local];
const group = { id: "wings", nameKo: "윙", sort: "manual" };
const grouped = (item, position) => ({ ...item, flavor_group: flavors.membership(group, position) });
const create = items => common.create(items, menu, flavors);
const apply = (items, changes) => items.map(item => ({
  ...item, ...changes.find(change => change.id === item.id)?.fields
}));

test("common includes shared IDs once and unambiguous pairs including hidden copies", () => {
  assert.deepEqual(create(dishes).items.map(item => item.id), [1, 2]);
  const duplicate = { ...up, id: 5 };
  assert.deepEqual(create([...dishes, duplicate]).items.map(item => item.id), [1]);
  assert.equal(create([{ ...down, label: "Soju" }, { ...up, label: "Highball" }]).items.length, 0);
  assert.equal(create([down, { ...up, category: "Other" }]).items.length, 0);
});

test("a common edit sends only the selected fields with the revision of each actual row", () => {
  const view = create(dishes);
  const edits = view.changes([menu.change(view.items[1], { description: "공통" })]);
  assert.deepEqual(edits, [down, up].map(({ id, updated_at, branches }) => ({
    id, updated_at, branches, fields: { description: "공통" }
  })));
  assert.deepEqual(view.changes([menu.change(shared, { price: 8 })]),
    [{ id: 1, updated_at: "r1", branches: "both", fields: { price: 8 } }]);
  assert.deepEqual(view.changes([{ fields: { name_ko: "신메뉴" } }]), [{ branches: "both", fields: { name_ko: "신메뉴" } }]);
  assert.deepEqual(view.changes([{ id: 2, updated_at: "r2", remove: true }]).map(c => c.id), [2, 3]);
  assert.throws(() => view.changes([menu.change(local, { price: 0 })]), /새로고침/);
  assert.throws(() => view.changes([{ id: 2, updated_at: "old", fields: {} }]), /새로고침/);
});

test("common order realigns the two branches without overwriting a standalone local card", () => {
  for (const scope of ["all", "Chicken"]) {
    const view = create(dishes);
    assert.ok(view.needsSync(scope));
    const order = menu.orderRows(view.items, scope, flavors);
    for (const rows of [order, [...order].reverse()]) {
      const edits = view.orderChanges(rows, scope);
      assert.ok(!edits.some(c => c.id === local.id));
      assert.equal(new Set(edits.map(c => c.id)).size, edits.length);
      const after = apply(dishes, edits);
      assert.ok(!create(after).needsSync(scope));
      for (const branch of menu.branches) {
        const branchItems = after.filter(item => item.id !== local.id && menu.includes(item, branch));
        assert.deepEqual(menu.orderRows(branchItems, scope, flavors).map(r => r.item.name_ko),
          rows.map(r => r.item.name_ko));
      }
    }
  }
});

test("partial groups respect local positions and move as one card with local siblings", () => {
  const items = [grouped(down, 1), grouped(up, 1), grouped(local, 3), shared];
  const view = create(items);
  assert.ok(view.items[0].commonGroupPartial);
  const dest = flavors.groups(view.items)[0];
  const add = view.changes([menu.membershipChange(shared, dest, flavors)]);
  assert.equal(add[0].fields.flavor_group.position, 4);
  const inserted = view.changes([{ fields: { flavor_group: flavors.membership(group, 2) } }]);
  assert.equal(inserted[0].fields.flavor_group.position, 4);
  const edits = view.orderChanges(menu.orderRows(view.items, "all", flavors).reverse(), "all");
  const after = apply(items, edits);
  assert.deepEqual(after.slice(0, 3).map(r => r.all_sort_order), [10, 10, 10]);
  assert.equal(after[2].flavor_group, items[2].flavor_group);
});

test("a one-sided bundle moves together without copying synthetic memberships", () => {
  const items = [down, grouped(up, 1), dish(6, "downtown", "소금", 30),
    grouped(dish(7, "uptown", "소금", 30), 2), shared];
  const view = create(items);
  const rows = menu.orderRows(view.items, "all", flavors);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].members.length, 2);
  assert.ok(rows[1].members.every(item => item.commonGroupConflict));
  assert.throws(() => view.changes([menu.change(down, { flavor_group: {} })]), /묶음/);
  const edits = view.orderChanges(rows.reverse(), "all");
  assert.ok(edits.every(edit => !("flavor_group" in edit.fields)));
  assert.ok(!create(apply(items, edits)).needsSync("all"));
});

test("moving a category preserves fallback All ranks and the local menu's relative position", () => {
  const items = dishes.map(item => ({ ...item, all_sort_order: null }));
  const view = create(items);
  const edits = view.orderChanges(menu.orderRows(view.items, "Chicken", flavors), "Chicken", 3000);
  const after = apply(items, edits);
  assert.deepEqual(after.map(r => r.sort_order), [3010, 3030, 3030, 3020]);
  assert.deepEqual(after.map(r => r.all_sort_order), items.map(r => r.sort_order));
  assert.deepEqual(after.map(r => r.price), items.map(r => r.price));
});
