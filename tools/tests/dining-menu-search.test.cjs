const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { filter, secondary } = require("../../js/dining-menu-search.js");

const menu = [
  { id: 1, category: "Drink", name_ko: "망고 칵테일 소주", name_en: "Mango Cocktail Soju", tags: "fruit" },
  { id: 2, category: "Drink", name_ko: "소주", name_en: "Soju" },
  { id: 3, category: "Mains", name_ko: "양념 치킨", name_en: "Yangnyeom Chicken", translation_en: "Spicy Chicken" },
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

test("guest names and group labels resolve to real flavors without changing their identities", () => {
  const family = { id: "set", nameKo: "한상", nameEn: "Hansang", translationEn: "Korean Set Meals" };
  const beef = { id: 44, name_ko: "불고기", name_en: "Bulgogi",
    translation_en: "Soy Marinated Beef", flavor_group: family };
  const pork = { id: 37, name_ko: "삼겹살", name_en: "Pork Belly", flavor_group: family, sold_out: true };
  const rows = [pork, beef];
  const before = structuredClone(rows);
  for (const query of ["한상", "ㅎㅅ", "Hansang", "korean set meals"]) {
    assert.deepEqual(filter(rows, query), rows, query);
  }
  for (const query of ["불고기", "Bulgogi", "soy marinated", "Hansang beef"]) {
    assert.equal(filter(rows, query)[0], beef, query);
  }
  assert.equal(filter(rows, "korean meals 삼겹살")[0], pork);
  assert.deepEqual(rows, before);
  const exact = { id: 71, name_en: "Hansang" };
  assert.deepEqual(filter([...rows, exact], "Hansang"), [exact, pork, beef]);
  assert.equal(secondary(beef, "Bulgogi", "set meals", "en"),
    "Soy Marinated Beef · Group · Korean Set Meals");
  assert.equal(secondary(beef, "불고기", "set meals", "ko"),
    "Bulgogi · Soy Marinated Beef · 묶음 · Korean Set Meals");
  assert.equal(secondary(pork, "삼겹살", "", "ko", true), "Pork Belly · 묶음 · 한상");
});

test("menu labels ignore absent options and duplicate spellings", () => {
  const item = { name_en: "Rosé", name_ko: "로제", translation_en: "Rose" };
  assert.equal(secondary(item, "Rosé", "", "en"), "");
  assert.equal(secondary(item, "로제", "", "ko", true), "Rosé");
});

test("retired menu and group names are searchable but never become picker labels", () => {
  const source = fs.readFileSync(require.resolve("../../js/dining-menu-search.js"), "utf8");
  const window = { menuAliases: { 한상: ["Dinner Combos"], 불고기: ["BBQ Beef"] } };
  const search = vm.runInNewContext(source + "\nDiningMenuSearch", { window });
  const family = { nameKo: "한상", nameEn: "Hansang" };
  const beef = { name_ko: "불고기", name_en: "Bulgogi", flavor_group: family };
  const pork = { name_ko: "삼겹살", name_en: "Pork Belly", flavor_group: family };
  assert.deepEqual(search.filter([pork, beef], "Dinner Combos"), [pork, beef]);
  assert.deepEqual(search.filter([pork, beef], "Dinner BBQ"), [beef]);
  assert.equal(search.secondary(beef, "Bulgogi", "Dinner Combos", "en"), "Group · Hansang");
  assert.equal(search.secondary(beef, "불고기", "BBQ Beef", "ko"), "Bulgogi · 묶음 · 한상");
});
