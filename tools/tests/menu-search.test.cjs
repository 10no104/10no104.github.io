const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const MenuSearch = require("../../js/menu-search");
const source = fs.readFileSync(require.resolve("../../js/menu-search"), "utf8");

test("both guest menus at both branches share one search field before the tabs", () => {
  for (const branch of ["uptown", "downtown"]) {
    for (const route of ["menu", "order"]) {
      const page = fs.readFileSync(require.resolve(`../../${branch}/${route}/index.html`), "utf8");
      assert.equal(page.match(/id="menuSearch"/g)?.length, 1);
      assert.match(page, /id="menuStore"[\s\S]*role="search"[\s\S]*aria-controls="menuList"[\s\S]*id="tabs"/);
      assert.match(page, /menu-search\.css/);
      assert.match(page, /menu-aliases\.js[\s\S]*menu-search\.js[\s\S]*dining-order\.js/);
    }
  }
});

test("search covers Korean, existing English, displayed spelling, translations and aliases", () => {
  const item = { nameKo: "지꾸바 치킨", nameEn: "G-quva Chicken",
    romanizedName: "Jikkuba Chicken", translationEn: "Spicy Grilled Chicken" };
  const rows = [item, { nameEn: "Soup" }];
  const window = { menuAliases: { "지꾸바 치킨": ["지쿠바", "Chicken with Udon"] } };
  vm.runInNewContext(source, { window });
  for (const word of ["지꾸바치킨", "지쿠바", "GQUVA", "Jikkuba", "grilled spicy", "udon"]) {
    assert.deepEqual(window.MenuSearch.filter(rows, word), [item], word);
  }
  assert.equal(window.MenuSearch.filter(rows, "udon soup").length, 0);
  assert.equal(window.MenuSearch.filter(rows, "--").length, 0);
  assert.equal(window.MenuSearch.filter(rows, "   "), rows);
});

test("a family match keeps the gallery and individual matches expose only matching flavors", () => {
  const group = { id: "rice", nameKo: "떡볶이", nameEn: "Tteokbokki",
    romanizedName: "Tteok-bokki", translationEn: "Korean Rice Cakes" };
  const rows = ["Original", "Rosé", "Mala Rosé"].map((nameEn, i) => ({
    id: i + 1, nameEn, flavor_group: group, soldOut: i === 2
  }));
  const before = structuredClone(rows);
  for (const word of ["떡볶이", "tteokbokki", "korean rice"]) {
    assert.deepEqual(MenuSearch.filter(rows, word), rows, word);
  }
  assert.deepEqual(MenuSearch.filter(rows, "rose tteokbokki"),
    rows.slice(1).map(row => ({ ...row, flavor_group: null })));
  assert.deepEqual(MenuSearch.filter(rows, "MALA"), [{ ...rows[2], flavor_group: null }]);
  assert.deepEqual(rows, before);
});

test("clearing, submitting and the compact shortcut retain the guest menu context", () => {
  const node = () => ({
    addEventListener(type, fn) { this[type] = fn; },
    setAttribute() {}, append() {}, cloneNode: node
  });
  const output = node();
  const button = node();
  const form = { ...node(), querySelector: tag => ({ button, output, svg: node() })[tag] };
  let focused, active, shortcut;
  const input = { ...node(), form, value: "", getAttribute: () => "Search",
    focus() { focused = true; }, blur() { focused = false; } };
  const document = {
    createElement: node, getElementById: () => input,
    querySelector: () => ({ after(el) { shortcut = el; } }),
    body: { classList: { toggle(name, value) { if (name === "is-searching") active = value; } } }
  };
  const window = { scrollTo() {} };
  vm.runInNewContext(source, { document, window });
  const search = window.MenuSearch;
  const changes = [];
  search.attach({ onChange: word => changes.push(word) });
  input.value = "  삼겹살 ";
  input.input();
  search.updateCount(1);
  assert.equal(search.query, "삼겹살");
  assert.equal(output.value, "1 result");
  assert.equal(active, true);
  let prevented = false;
  form.submit({ preventDefault() { prevented = true; } });
  assert.ok(prevented && !focused);
  shortcut.click();
  assert.equal(focused, true);
  input.keydown({ key: "Escape", isComposing: true });
  assert.equal(search.query, "삼겹살");
  button.click();
  assert.equal(active, false);
  assert.equal(output.value, "");
  assert.equal(button.hidden, true);
  input.value = "unknown dish";
  input.input();
  search.updateCount(0);
  assert.equal(output.value, "0 results");
  input.keydown({ key: "Escape", preventDefault() {} });
  assert.deepEqual(changes, ["삼겹살", "", "unknown dish", ""]);
});
