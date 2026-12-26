const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const read = file => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
const window = {};
for (const file of ["js/menu-aliases.js", "js/menu-search.js"]) {
  vm.runInNewContext(read(file), { window });
}

const group = { id: "rice", nameKo: "떡볶이", nameEn: "Tteokbokki", translationEn: "Korean Rice Cakes" };
const stew = { id: 1, nameKo: "부대찌개", nameEn: "Army Soup", romanizedName: "Budaejjigae", translationEn: "Korean Army Stew" };
const classic = { id: 2, nameKo: "오리지날 떡볶이", nameEn: "Original", flavor_group: group };
const rose = { id: 3, nameKo: "로제 떡볶이", nameEn: "Rosé Tteokbokki", translationEn: "Korean Rice Cakes in Creamy Rosé Sauce", flavor_group: group };
const seafood = { id: 4, nameKo: "해물 마라 로제 떡볶이", nameEn: "Seafood Mala Rosé Tteokbokki", flavor_group: group };
const menu = [stew, classic, rose, seafood];
const search = query => structuredClone(window.MenuSearch.filter(menu, query));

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
  for (const query of ["떡볶이", "tteokbokki", "korean rice cakes"]) {
    assert.deepEqual(search(query), [classic, rose, seafood], query);
  }
});

test("the Uptown comparison page uses live King data and the guest search scripts", () => {
  const page = read("test/uptown-menu/index.html");
  for (const file of ["menu-loader", "menu-search", "menu-aliases", "dining-order"]) {
    assert.ok(page.includes("../../js/" + file + ".js?v=20261226-names1"));
  }
  assert.doesNotMatch(page, /src="\.\/(names|search)\.js/);
});

test("retain Uptown spelling and find both Korean spellings of G-quva", () => {
  const item = { nameKo: "지꾸바 치킨", nameEn: "G-quva Chicken", translationEn: "Spicy Grilled Chicken with Udon" };
  for (const query of ["지쿠바", "지꾸바", "Gquva", "grilled chicken"]) {
    assert.equal(window.MenuSearch.filter([item], query)[0], item, query);
  }
  const cleared = { ...item, translationEn: "" };
  assert.equal(window.MenuSearch.filter([cleared], "grilled chicken").length, 0);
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
