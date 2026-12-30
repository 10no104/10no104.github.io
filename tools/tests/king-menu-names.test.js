const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const menu = require("../../js/king-menu");
const flavors = require("../../js/menu-flavors");
const common = require("../../js/king-common");
const read = file => fs.readFileSync(path.resolve(__dirname, "../..", file), "utf8");
const html = read("king.html");
const dish = { id: 1, updated_at: "v1", is_available: true, price: 18, branches: "downtown",
  category: "Soups", name_ko: "부대찌개", name_en: "Budae Jjigae",
  translation_en: "Korean Army Stew" };
const peer = { ...dish, id: 2, updated_at: "v2", branches: "uptown", translation_en: "Army Pot" };

test("King loads a single English name and optional translation without duplicate lines", () => {
  for (const file of ["menu-flavors", "king-menu", "king-common", "king-flavors", "king-catalog", "king-admin"]) {
    const version = html.split('src="js/' + file + '.js?v=')[1]?.split('"')[0];
    assert.match(version || "", /^\d{8}-[a-z0-9-]+$/, file);
    assert.ok(version >= "20261226-names2", file + " must include the name editor update");
  }
  assert.equal(menu.guestSummary(dish), "Budae Jjigae · Korean Army Stew");
  assert.equal(menu.guestSummary({ ...dish, name_en: " ", translation_en: null }), "");
  assert.equal(menu.guestNames({ ...dish, name_en: null }).display, "");
  assert.equal(menu.guestNames({ nameKo: "찌개", nameEn: "", translationEn: "Stew" }).display, "");
  assert.equal(html.match(/손님용 영문명/g).length, 3);
  assert.deepEqual(menu.guestNames({ nameEn: "Rosé", translationEn: "rose.", description: "Rosé!" }),
    { display: "Rosé", translation: "", description: "" });
});

test("common catalog searches peer translations and compares the actual group names", () => {
  const group = { id: "soup", nameKo: "찌개", nameEn: "Jjigae",
    translationEn: "House Stews" };
  const dishes = [dish, peer, { ...dish, id: 3, name_ko: "김치찌개", name_en: "Kimchi Stew" },
    { ...peer, id: 4, name_ko: "김치찌개", name_en: "Kimchi Stew" }].map(item => ({
    ...item, flavor_group: flavors.membership(item.branches === "downtown" ? group :
      { ...group, translationEn: "Hot Pots" }, Math.ceil(item.id / 2))
  }));
  const view = common.create(dishes, menu, flavors);
  const rows = menu.orderRows(view.items, "all", flavors);
  for (const term of ["Army Pot", "budae-jjigae", "hot pots", "HouseStews"]) {
    assert.deepEqual(menu.filterRows(rows, term), rows);
  }
  const [card] = menu.comparisonCards(dishes, dishes, flavors);
  assert.equal(menu.guestSummary(card.uptown[0]), "Jjigae · Hot Pots");
  assert.deepEqual(menu.differences(card.downtown[0], card.uptown[0]), ["translation_en"]);
  const original = rows[0].group;
  const edits = (fields) => view.changes(flavors.edits(original, { ...original, ...fields })
    .map(({ item, value }) => menu.change(item, { flavor_group: value })));
  const renamed = edits({ nameEn: "New Jjigae" });
  assert.equal(renamed.length, 4);
  for (const edit of renamed) {
    assert.equal(edit.fields.flavor_group.nameEn, "New Jjigae");
    assert.equal(edit.fields.flavor_group.translationEn, edit.branches === "downtown" ? "House Stews" : "Hot Pots");
  }
  assert.ok(edits({ translationEn: "" }).every(edit => !("translationEn" in edit.fields.flavor_group)));
});

// Exercise the actual editor handlers with in-memory controls and an offline RPC recorder.
function editor() {
  const controls = {};
  const el = id => controls[id] ??= {
    value: "", parentElement: {}, classList: { add() {}, remove() {} },
    addEventListener(type, handler) { this[type] = handler; },
    querySelectorAll: () => [], querySelector: selector => el(id + selector),
    reset() {}, showModal() {}, close() {}, focus() {}, setAttribute() {}
  };
  const calls = [];
  const client = { rpc: async (method, data) => {
    calls.push(structuredClone({ method, ...data }));
    return { data: [dish, peer] };
  } };
  const window = { location: { pathname: "/king.html" }, supabase: { createClient: () => client },
    ReservationUI: { escapeHtml: value => String(value ?? ""), formatInputDate: () => "", businessDate: () => "" } };
  const ctx = vm.createContext({ window, document: { getElementById: el }, ReservationAPI: { dashboard() {} }, ReservationUI: window.ReservationUI,
    KingAccess: { start(config, open) { open({ config, viewer: client, supabaseClient: client }); } },
    KingStatus: { create: () => ({}) },
    KingMenu: menu, KingCommon: common, MenuFlavors: flavors, MenuCategories: require("../../js/menu-categories") });
  for (const name of ["king-catalog", "king-flavors", "king-admin"]) {
    vm.runInContext(read("js/" + name + ".js").replace("  bootstrap();", `
      cacheRefs();
      renderMenu = () => {};
      state.menuSession = { access_token: "fixture" };
      Object.assign(window, { setMenuItems, state, openMenuEditor, saveMenuEditor, menuCatalog, flavorPanel });
    `), ctx);
  }
  window.setMenuItems([dish, peer]);
  return { el, calls, ...window };
}

test("the full editor clears only the chosen branch's translation and keeps its name", async () => {
  const ui = editor();
  ui.openMenuEditor(ui.state.menuItems[1], "uptown");
  assert.equal(ui.el("menuEditNameEn").value, "Budae Jjigae");
  assert.equal(ui.el("menuEditTranslationEn").value, "Army Pot");
  assert.match(ui.el("menuEditorPreview").innerHTML, /Army Pot/);
  ui.el("menuEditTranslationEn").value = " ";
  await ui.saveMenuEditor({ preventDefault() {} });
  assert.deepEqual(ui.calls, [{ method: "king_save_branch_menu", p_branch: "uptown",
    p_changes: [{ id: 2, updated_at: "v2", fields: { translation_en: null } }] }]);
});

test("clearing the English name saves null without copying the translation into it", async () => {
  const ui = editor();
  ui.openMenuEditor(ui.state.menuItems[0], "downtown");
  ui.el("menuEditNameEn").value = "  ";
  await ui.saveMenuEditor({ preventDefault() {} });
  assert.deepEqual(ui.calls[0].p_changes, [{ id: 1, updated_at: "v1", fields: { name_en: null } }]);
});

test("quick edits update only the intended name across split locations", async () => {
  const ui = editor();
  const items = ui.state.commonMenu.items;
  ui.menuCatalog.render(menu.orderRows(items, "all", flavors), "both", items, new Map());
  const button = { dataset: { quickEdit: "name" }, hasAttribute: () => false,
    closest: () => ({ dataset: { catalogItem: "1" } }) };
  ui.el("menuCatalog").click({ target: { closest: () => button } });
  assert.equal(ui.el("quickMenuTranslationEn").value, dish.translation_en);
  ui.el("quickMenuNameEn").value = " Budae-jjigae ";
  await ui.el("menuQuickForm").submit({ preventDefault() {} });
  assert.deepEqual(ui.calls[0].p_changes, [dish, peer].map(({ id, updated_at, branches }) =>
    ({ id, updated_at, branches, fields: { name_en: "Budae-jjigae" } })));
});

test("the bundle editor saves the group label and clears its translation without touching option names", async () => {
  const ui = editor();
  const original = { id: "soup", nameKo: "찌개", nameEn: "Jjigae",
    translationEn: "Korean Stews", description: "Choose a stew" };
  const items = [dish, { ...dish, id: 3, name_ko: "김치찌개", name_en: "Kimchi Soup" }]
    .map((item, index) => ({ ...item, flavor_group: flavors.membership(original, index + 1) }));
  ui.setMenuItems(items);
  ui.flavorPanel.openForMenu("downtown", items, new Map(), { groupId: "soup" });
  assert.equal(ui.el("flavorTranslationEn").value, "Korean Stews");
  ui.el("flavorTranslationEn").value = "";
  ui.el("flavorEn").value = "House Jjigae";
  ui.el("flavorEn").input();
  assert.match(ui.el("flavorNamePreview").innerHTML, /House Jjigae/);
  assert.doesNotMatch(ui.el("flavorNamePreview").innerHTML, /Korean Stews/);
  ui.el("flavorForm").submit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ui.calls[0].p_changes, items.map(({ id, updated_at }, index) => ({
    id, updated_at, fields: { flavor_group: flavors.membership({ ...original,
      nameEn: "House Jjigae", translationEn: "" }, index + 1) }
  })));
});
