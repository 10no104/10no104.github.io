const { test } = require("node:test");
const assert = require("node:assert/strict");
const { filter } = require("../../js/dining-menu-search.js");

const menu = [
  { id: 1, category: "Drink", name_ko: "망고 칵테일 소주", name_en: "Mango Cocktail Soju", tags: "fruit" },
  { id: 2, category: "Drink", name_ko: "소주", name_en: "Soju" },
  { id: 3, category: "Mains", name_ko: "양념 치킨", name_en: "Spicy Chicken", romanized_name: "Yangnyeom" },
  { id: 4, category: "Mains", name_ko: "로제 떡볶이", name_en: "Rosé Tteokbokki" },
  { id: 5, category: "Drink", name_en: "Chiken" }
];
const ids = (query, category) => filter(menu, query, category).map(item => item.id);

test("rank exact names above substring and typo matches", () => {
  assert.deepEqual(ids("soju"), [2, 1]);
  assert.deepEqual(ids("chiken"), [5, 3]);
  assert.deepEqual(ids("chikcen"), [3, 5]);
  assert.deepEqual(ids("spicy chiken"), [3]);
});
test("support Hangul initials, typos, romanization, spaces and accents", () => {
  assert.deepEqual(ids("ㅊㅋ"), [3]);
  assert.deepEqual(ids("소쥬"), [1, 2]);
  assert.deepEqual(ids("떡볶기"), [4]);
  assert.deepEqual(ids("로제떡볶이"), [4]);
  assert.deepEqual(ids("rose tteokboki"), [4]);
  assert.deepEqual(ids("yangnyeom"), [3]);
});
test("keep category filters, tags and short searches precise", () => {
  assert.deepEqual(ids("chiken", "Mains"), [3]);
  assert.deepEqual(ids("fruit 소주"), [1]);
  assert.deepEqual(ids("zz"), []);
  assert.deepEqual(ids("", "Drink"), [1, 2, 5]);
  const fullMenu = Array.from({ length: 210 }, (_, id) => ({ id, name_en: "Combo " + id }));
  assert.equal(filter(fullMenu, "combo").length, 210);
});
