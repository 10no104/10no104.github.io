const { test } = require("node:test");
const assert = require("node:assert/strict");
const menu = require("../../js/king-menu.js");
const flavors = require("../../js/menu-flavors.js");

const family = { id: "wings", nameKo: "치킨 윙", nameEn: "Chicken Wings", description: "Choose a sauce", sort: "manual" };
const plain = { id: 81, branches: "both", category: "Fried Chicken", name_ko: "기본", price: 18,
  is_available: true, sort_order: 40, all_sort_order: 60, updated_at: "before",
  flavor_group: { ...flavors.membership(family, 1), cover: true } };
const hidden = { ...plain, id: 82, branches: "downtown", name_ko: "매운맛", name_en: "Hot Wings",
  translation_en: "Spicy Wings", label: "Specials", description: "Red pepper", tags: "Spicy", ingredient: "Garlic",
  is_available: false, sort_order: 5, all_sort_order: 10, flavor_group: flavors.membership(family, 4) };
const single = { ...plain, id: 83, name_ko: "간장", sort_order: 80, all_sort_order: 20, flavor_group: null };
const other = { ...hidden, id: 84, branches: "uptown", name_ko: "허니", flavor_group: flavors.membership(family, 8) };
const items = [other, single, hidden, plain].filter(item => menu.includes(item, "downtown"));
const rows = menu.orderRows(items, "all", flavors);
const numbers = menu.menuNumbers(items, ["Fried Chicken"], flavors);
const [standalone, grouped] = rows;

test("a match in group metadata or a hidden flavor keeps the full card within the branch", () => {
  for (const query of ["치킨윙", "chicken WINGS", "choose a sauce", "매 운 맛", "hotwings",
    "SPICY  wings", "specials", "red\tpepper", "SPICY", "garlic"]) {
    assert.deepEqual(menu.filterRows(rows, query, numbers), [grouped], query);
  }
  assert.deepEqual(grouped.members, [plain, hidden]);
  assert.deepEqual(menu.filterRows(rows, "허니", numbers), []);
  assert.deepEqual(menu.filterRows(rows, "friedchicken", numbers), rows);
  assert.deepEqual(menu.filterRows(rows, "  ", numbers), rows);
});

test("number searches use the branch category numbers including hidden members, never rank or row ID", () => {
  assert.deepEqual(menu.filterRows(rows, "1002", numbers), [grouped]);
  assert.deepEqual(menu.filterRows(rows, "1003", numbers), [standalone]);
  assert.deepEqual(menu.filterRows(rows, "100", numbers), rows);
  for (const query of ["002", "82", "60"]) assert.deepEqual(menu.filterRows(rows, query, numbers), []);
});

test("joining appends after the last local position and inherits only the visible card ranks", () => {
  const change = menu.membershipChange(single, grouped.group, flavors);
  assert.deepEqual(change, { id: single.id, updated_at: single.updated_at, fields: {
    flavor_group: flavors.membership(family, 5), sort_order: 40, all_sort_order: 60
  } });
  assert.equal(single.flavor_group, null);
  assert.equal(menu.membershipChange(plain, grouped.group, flavors), null);
});

test("detaching only clears membership and a missing destination never detaches a dish", () => {
  assert.deepEqual(menu.membershipChange(plain, null, flavors),
    { id: plain.id, updated_at: plain.updated_at, fields: { flavor_group: null } });
  assert.equal(menu.membershipChange(single, null, flavors), null);
  assert.throws(() => menu.membershipChange(plain, undefined, flavors), /묶음/);
  assert.throws(() => menu.membershipChange({ ...single, category: "Soup" }, grouped.group, flavors), /카테고리/);
});
