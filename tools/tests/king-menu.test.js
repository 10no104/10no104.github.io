const { test } = require("node:test");
const assert = require("node:assert/strict");
const menu = require("../../js/king-menu.js");

const common = { id: 1, branches: "both", category: "Drink", name_ko: "자몽", name_en: "Grapefruit",
  label: "Soju", price: 23.99, description: "Original", image_url: "photo", updated_at: "2026-12-17" };

test("each shared item appears once and is paired with itself", () => {
  const rows = menu.compare([common, { ...common, id: 2, label: "Highball" }]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.downtown === row.uptown));
});

test("match split rows across normalized Korean or English names, including hidden items", () => {
  const downtown = { ...common, branches: "downtown" };
  const uptown = { ...common, id: 3, branches: "uptown", name_ko: "다른 이름", name_en: " grapefruit  ", is_available: false };
  assert.deepEqual(menu.compare([downtown, uptown]), [{ downtown, uptown }]);
  const ko = { ...uptown, name_ko: " 자몽 ", name_en: "" };
  assert.deepEqual(menu.compare([downtown, ko]), [{ downtown, uptown: ko }]);
});

test("distinguish soju and highball with identical names after splitting one or both", () => {
  const down = { ...common, branches: "downtown" };
  const up = { ...common, branches: "uptown", id: 2 };
  const highball = { ...common, label: "Highball", id: 3 };
  assert.equal(menu.compare([down, highball, up])[0].uptown, up);
  const rows = menu.compare([down, { ...highball, branches: "uptown" }, up,
    { ...highball, branches: "downtown", id: 4 }]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.downtown.label === row.uptown.label));
});

test("unresolved duplicates stay unpaired and missing items stay branch-specific", () => {
  const down = { ...common, branches: "downtown" };
  const up = { ...common, id: 2, branches: "uptown" };
  const rows = menu.compare([down, up, { ...up, id: 3 }]);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.ambiguous && !(row.downtown && row.uptown)));
  assert.equal(menu.compare([up])[0].ambiguous, false);
  assert.ok(!menu.includes(down, "uptown"));
});

test("photos and ordering are independent from menu information", () => {
  const other = { ...common, image_url: "new", sort_order: 80 };
  assert.deepEqual(menu.differences(common, other), []);
  assert.deepEqual(menu.differences(common, { ...other, price: 12, description: null }), ["price", "description"]);
  assert.equal(menu.change(common, { price: common.price }), null);
  assert.deepEqual(menu.change(common, { price: 12, image_url: common.image_url }), {
    id: common.id, updated_at: common.updated_at, fields: { price: 12 }
  });
});
