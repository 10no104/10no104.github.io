const { test } = require("node:test");
const assert = require("node:assert/strict");
const searchUptownMenu = require("../../test/uptown-menu/search.js");

const names = {
  "부대찌개": ["Budae Jjigae", "Korean Army Stew"],
  "떡볶이": ["Tteokbokki", "Korean Rice Cakes"],
  "로제 떡볶이": ["Roje Tteokbokki", "Creamy Rosé Rice Cakes"],
  "해물 마라 로제 떡볶이": ["Haemul Mara Roje Tteokbokki", "Seafood Rice Cakes in Mala Rosé Sauce"]
};
const group = { id: "rice", nameKo: "떡볶이", nameEn: "Spicy Rice Cakes" };
const stew = { id: 1, nameKo: "부대찌개", nameEn: "Army Soup" };
const classic = { id: 2, nameKo: "오리지날 떡볶이", nameEn: "Original", flavor_group: group };
const rose = { id: 3, nameKo: "로제 떡볶이", nameEn: "Cream Sauce", flavor_group: group };
const seafood = { id: 4, nameKo: "해물 마라 로제 떡볶이", nameEn: "Seafood", flavor_group: group };
const menu = [stew, classic, rose, seafood];
const search = query => searchUptownMenu(menu, query, names);

test("blank searches restore the menu and unknown terms return no rows", () => {
  assert.deepEqual(search("   \t"), menu);
  assert.deepEqual(search("waffles"), []);
});

test("search Korean, original English, pronunciation and translated names", () => {
  for (const query of ["부대 찌개", "ARMYsoup", "BuDae-jjigae", "stew korean"]) {
    assert.deepEqual(search(query), [stew], query);
  }
  assert.deepEqual(search("army seafood"), []);
});

test("a family name keeps all choices grouped, including untranslated rows", () => {
  for (const query of ["떡볶이", "spicy rice", "tteokbokki", "korean rice cakes"]) {
    assert.deepEqual(search(query), [classic, rose, seafood], query);
  }
});

test("specific flavors appear separately without changing the original group", () => {
  const before = structuredClone(menu);
  assert.deepEqual(search("creamy rose"), [{ ...rose, flavor_group: null }]);
  assert.deepEqual(search("rose"), [
    { ...rose, flavor_group: null },
    { ...seafood, flavor_group: null }
  ]);
  assert.deepEqual(menu, before);
});
