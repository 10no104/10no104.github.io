const { test } = require("node:test");
const assert = require("node:assert/strict");
const searchUptownMenu = require("../../test/uptown-menu/search.js");
const names = require("../../test/uptown-menu/names.js");

const group = { id: "rice", nameKo: "떡볶이", nameEn: "Tteokbokki" };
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
  for (const query of ["떡볶이", "tteokbokki", "korean rice cakes"]) {
    assert.deepEqual(search(query), [classic, rose, seafood], query);
  }
});

test("use descriptive family translations and omit redundant English subtitles", () => {
  assert.equal(names["순살 치킨"][1], "Boneless Fried Chicken");
  assert.equal(names["떡볶이"][1], "Korean Rice Cakes");
  assert.equal(names["한상"][1], "Korean Set Meals");
  for (const key of ["치킨윙", "허니 갈릭 치킨윙", "파스타", "콘치즈"]) {
    assert.equal(names[key][1], "", key);
  }
});

test("retain Uptown spellings and search both Korean spellings of G-quva", () => {
  const item = { nameKo: "지꾸바 치킨", nameEn: "G-quva Chicken" };
  for (const query of ["지쿠바", "지꾸바", "Gquva", "grilled chicken"]) {
    assert.deepEqual(searchUptownMenu([item], query, names), [item], query);
  }
  for (const name of ["지꾸바 치킨", "치즈 불닭", "로제 떡볶이", "이화 정식"]) {
    assert.equal(names[name][0], "", name);
  }
  assert.equal(names["순살 치킨"][0], "Sunsal Chicken");
  assert.equal(names["치즈 뿌링클"][0], "Cheese Ppurinkle");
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
