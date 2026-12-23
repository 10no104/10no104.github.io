const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../js/dining-queen"), "utf8");
const menu = { branch: "uptown", revision: "A", unchanged: false,
  items: [{ id: 1, price: 14, category: "Food" }, { id: 2, price: 15, category: "Food" }] };
function queen() {
  let now = 1000;
  const calls = [];
  const state = { staffMenuItems: [], staffMenuRevision: "", staffManualCart: {}, staffItemNotes: {} };
  const ctx = vm.createContext({
    branchLabel: "Uptown", state, staffLocked: false, Date: { now: () => now },
    window: {}, console: { error() {} }, renderTableOrderHistoryModal() {},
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
  for (const name of ["loadDiningStaffMenu", "staffCartItems", "unavailableStaffCartIds", "submitDiningStaffOrder"]) {
    const start = source.indexOf("function " + name + "(");
    assert.ok(start > 0);
    vm.runInContext(source.slice(source.lastIndexOf("\n", start) + 1, source.indexOf("\n}", start) + 2), ctx);
  }
  return { ctx, calls, state, tick(ms) { now += ms; } };
}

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
