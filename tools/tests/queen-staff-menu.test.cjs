const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { filter } = require("../../js/dining-menu-search");

const source = fs.readFileSync(require.resolve("../../js/dining-queen"), "utf8");
const menu = { branch: "uptown", revision: "A", unchanged: false,
  items: [{ id: 1, price: 14, category: "Food" }, { id: 2, price: 15, category: "Food" }] };
function queen() {
  let now = 1000;
  const calls = [];
  const state = { staffMenuItems: [], staffMenuRevision: "", staffManualCart: {}, staffItemNotes: {} };
  const ctx = vm.createContext({
    branchLabel: "Uptown", state, staffLocked: false, Date: { now: () => now },
    window: {}, console: { error() {} }, renderTableOrderHistoryModal() {},
    queenMenuNotes: { setBusy() {}, render() {} },
    renderDiningRequests() { calls.push("render"); },
    async callQueenDiningRpc(name, args) {
      assert.equal(name, "get_dining_staff_menu_if_changed");
      assert.equal(args.p_branch, "uptown");
      calls.push(args.p_known_revision);
      return ctx.result;
    },
    result: menu
  });
  vm.runInContext(source.match(/const STAFF_MENU_CHECK_MS = .*;/)[0], ctx);
  for (const name of ["loadDiningStaffMenu", "staffCartItems", "unavailableStaffCartIds", "submitDiningStaffOrder",
                      "renderStaffManualOrderPanel", "escapeHtml"]) {
    const start = source.indexOf("function " + name + "(");
    assert.ok(start > 0);
    vm.runInContext(source.slice(source.lastIndexOf("\n", start) + 1, source.indexOf("\n}", start) + 2), ctx);
  }
  return { ctx, calls, state, tick(ms) { now += ms; } };
}

test("Drink follows All even with previous orders, without reordering the staff menu", () => {
  const { ctx, state } = queen();
  const panel = { dataset: {} };
  Object.assign(ctx, {
    document: { getElementById: () => panel },
    refreshStaffMenuSearchResults() {}, setStaffCartView() {}
  });
  function tabs(categories, previous = []) {
    state.staffMenuItems = categories.map(category => ({ category }));
    ctx.previousStaffMenuItems = () => previous;
    ctx.renderStaffManualOrderPanel();
    assert.deepEqual(state.staffMenuItems.map(item => item.category), categories);
    return Array.from(panel.innerHTML.matchAll(/data-staff-menu-category="([^"]+)"/g), match => match[1]);
  }
  const categories = ["Mains", "Soups", "Drink", "Desserts", "Drink"];
  assert.deepEqual(tabs(categories), ["All", "Drink", "Mains", "Soups", "Desserts"]);
  assert.deepEqual(tabs(categories, menu.items), ["All", "Drink", "Ordered here", "Mains", "Soups", "Desserts"]);
  assert.deepEqual(tabs(["Mains"], menu.items), ["All", "Ordered here", "Mains"]);
});

test("staff checks are shared, and an unchanged menu leaves the editor untouched", async () => {
  const { ctx, calls, state, tick } = queen();
  await Promise.all([ctx.loadDiningStaffMenu(), ctx.loadDiningStaffMenu()]);
  const items = state.staffMenuItems;
  tick(59999);
  await ctx.loadDiningStaffMenu();
  assert.deepEqual(calls, [null, "render"]);
  ctx.result = { branch: "uptown", revision: "A", unchanged: true };
  tick(1);
  await ctx.loadDiningStaffMenu();
  assert.deepEqual(calls, [null, "render", "A"]);
  assert.equal(state.staffMenuItems, items);
});

test("a renamed menu revision refreshes the search index without replacing the cart", async () => {
  const { ctx, state } = queen();
  const item = { ...menu.items[0], name_en: "Chicken", translation_en: "Boneless Chicken",
    flavor_group: { id: "c", nameEn: "Sunsal" } };
  ctx.result = { ...menu, items: [item] };
  await ctx.loadDiningStaffMenu();
  assert.equal(filter(state.staffMenuItems, "Sunsal Boneless").length, 1);
  state.staffManualCart = { 1: 2 };
  ctx.result = { ...menu, revision: "B", items: [{ ...item, translation_en: "Crispy Chicken",
    flavor_group: { id: "c", nameEn: "Dak" } }] };
  await ctx.loadDiningStaffMenu({ force: true });
  assert.equal(filter(state.staffMenuItems, "Sunsal Boneless").length, 0);
  assert.equal(filter(state.staffMenuItems, "Dak Crispy")[0], ctx.staffCartItems()[0]);
  assert.deepEqual(state.staffManualCart, { 1: 2 });
});

test("sold-out changes update the board, preserving the cart and the order of the staff menu", async () => {
  const { ctx, state } = queen();
  state.staffManualCart = { 2: 3 };
  ctx.result = { ...menu, items: menu.items.map(item => ({ ...item, sold_out: item.id === 2 })) };
  await ctx.loadDiningStaffMenu();
  assert.deepEqual([...state.soldOutMenuIds], [2]);
  assert.equal(ctx.staffCartItems()[0].sold_out, true);
  assert.equal(ctx.unavailableStaffCartIds().length, 0);
  ctx.result = { ...menu, revision: "B", items: menu.items.map(item => ({ ...item, sold_out: false })) };
  await ctx.loadDiningStaffMenu({ force: true });
  assert.equal(state.soldOutMenuIds.size, 0);
  assert.equal(ctx.staffCartItems()[0].sold_out, false);
  assert.deepEqual(state.staffManualCart, { 2: 3 });
  assert.deepEqual([...state.staffMenuItems].map(item => item.id), [1, 2]);
});

test("price changes are shown and a sold-out draft cannot submit only its remaining lines", async () => {
  const { ctx, state, calls } = queen();
  await ctx.loadDiningStaffMenu();
  state.staffManualOrderOpen = true;
  state.staffManualCart = { 1: 1, 2: 2 };
  state.staffItemNotes = { 2: "no onion" };
  ctx.result = { ...menu, revision: "B", items: [{ ...menu.items[0], price: 19 }] };
  await ctx.loadDiningStaffMenu({ force: true });
  assert.equal(ctx.staffCartItems()[0].price, 19);
  assert.match(state.partyActionError, /prices/);
  assert.equal(ctx.unavailableStaffCartIds().join(), "2");
  await ctx.submitDiningStaffOrder();
  assert.equal(state.staffItemNotes[2], "no onion");
  assert.deepEqual(calls, [null, "render", "A", "render"]);
});

test("invalid revisions, cross-branch data, and a late response during submission cannot replace the menu", async () => {
  const { ctx, state } = queen();
  await ctx.loadDiningStaffMenu();
  for (const result of [{ ...menu, branch: "downtown" }, { revision: "B", branch: "uptown", unchanged: true },
                        { ...menu, items: [menu.items[0], menu.items[0]] }]) {
    ctx.result = result;
    await ctx.loadDiningStaffMenu({ force: true });
    assert.match(state.staffMenuError, /failed/);
    assert.equal(state.staffMenuRevision, "A");
  }
  ctx.result = { ...menu, revision: "C", items: [] };
  const pending = ctx.loadDiningStaffMenu({ force: true });
  state.staffManualOrderSaving = true;
  await pending;
  assert.equal(state.staffMenuRevision, "A");
  assert.equal(state.staffMenuItems.length, 2);
});

test("failed staff menu checks back off briefly and resume without waiting a whole minute", async () => {
  const { ctx, calls, state, tick } = queen();
  ctx.result = null;
  await ctx.loadDiningStaffMenu();
  assert.match(state.staffMenuError, /could not/);
  ctx.result = menu;
  tick(14999);
  await ctx.loadDiningStaffMenu();
  assert.equal(calls.length, 1);
  tick(1);
  await ctx.loadDiningStaffMenu();
  assert.equal(state.staffMenuLoaded, true);
  assert.equal(state.staffMenuError, "");
});
