const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const DiningMenuSearch = require("../../js/dining-menu-search");
const source = fs.readFileSync(require.resolve("../../js/queen-menu"), "utf8");

function notes() {
  const elements = {};
  const document = {
    querySelector: () => ({ classList: { contains: () => true } }),
    getElementById(id) {
      return elements[id] ??= {
        value: "", classList: { toggle() {} }, setAttribute() {},
        addEventListener(type, handler) { this[type] = handler; }
      };
    }
  };
  const state = {
    staffMenuLoaded: true, soldOutMenuIds: new Set([1]),
    staffMenuItems: [
      { id: 1, name_en: "Tea", name_ko: "차", sold_out: true },
      { id: 2, name_en: "Chicken", name_ko: "치킨", sold_out: false },
      { id: 3, name_en: "Soup", name_ko: "국", sold_out: false }
    ]
  };
  const ctx = vm.createContext({
    state, document, DiningMenuSearch, staffLocked: false, staffAppStarted: true,
    QR_STORE: "uptown", getBusinessDateValue: () => "2026-12-25",
    queenMenuName: item => item.name_en, escapeHtml: text => text,
    loadDiningStaffMenu() {}, renderDiningRequests() {},
    async callQueenDiningRpc(name, args) { return args.p_sold_out; }
  });
  vm.runInContext(source + "\nqueenMenuNotes.show();", ctx);
  assert.equal(elements.menuNotesPanel.hidden, true);
  assert.equal(elements.soldOutCount.textContent, 1);
  elements.toggleMenuNotes.click();
  assert.equal(elements.menuNotesPanel.hidden, false);
  const { menuNotesSearch: search, menuNotesList: list, menuNotesStatus: status } = elements;
  return {
    ctx, search, status, list,
    type(value) { search.value = value; search.input(); },
    ids: () => Array.from(list.innerHTML.matchAll(/data-stock-id="(\d+)"/g), match => Number(match[1])),
    toggle: id => list.click({ target: { closest: () => ({ dataset: { stockId: String(id) } }) } })
  };
}

test("notes show only shortages until a menu name or Korean initials are entered", () => {
  const q = notes();
  assert.deepEqual(q.ids(), [1]);
  for (const query of ["Chicken", "치킨", "ㅊㅋ"]) {
    q.type(query);
    assert.deepEqual(q.ids(), [2]);
  }
  for (const query of ["   ", "?!", ""]) {
    q.type(query);
    assert.deepEqual(q.ids(), [1]);
  }
});

test("adding a search result returns to shortages and restoring the last item empties the list", async () => {
  const q = notes();
  q.type("Chicken");
  await q.toggle(2);
  assert.equal(q.search.value, "");
  assert.deepEqual(q.ids(), [1, 2]);
  await q.toggle(1);
  await q.toggle(2);
  assert.deepEqual(q.ids(), []);
  assert.match(q.status.textContent, /품절/);
});

test("a failed edit keeps the search and the last confirmed availability", async () => {
  const q = notes();
  q.ctx.callQueenDiningRpc = async () => { throw new Error("offline"); };
  q.type("Chicken");
  await q.toggle(2);
  assert.equal(q.search.value, "Chicken");
  assert.deepEqual(q.ids(), [2]);
  assert.ok(q.status.textContent);
  q.type("");
  assert.deepEqual(q.ids(), [1]);
});

test("a stock change from a guest group search targets only the selected menu ID", async () => {
  const q = notes();
  const family = { id: "sets", nameKo: "한상", nameEn: "Hansang", translationEn: "Korean Set Meals" };
  Object.assign(q.ctx.state.staffMenuItems[1], { flavor_group: family, name_en: "Sunsal Chicken",
    translation_en: "Boneless Fried Chicken" });
  q.ctx.state.staffMenuItems[2].flavor_group = family;
  q.type("Korean Set Meals");
  assert.deepEqual(q.ids(), [2, 3]);
  assert.match(q.list.innerHTML, /<strong>Sunsal Chicken<\/strong>/);
  assert.match(q.list.innerHTML, /치킨 · Boneless Fried Chicken · Group · Korean Set Meals/);
  let sent;
  q.ctx.callQueenDiningRpc = async (name, payload) => { sent = { name, ...payload }; return true; };
  await q.toggle(2);
  assert.deepEqual(sent, { name: "set_queen_menu_sold_out", p_branch: "uptown", p_menu_id: 2,
    p_sold_out: true, p_business_date: "2026-12-25" });
  assert.deepEqual(q.ids(), [1, 2]);
});

test("the opening review defaults every prior shortage to still out", () => {
  const { ctx } = notes();
  ctx.document.createElement = () => ({});
  const { innerHTML } = vm.runInContext("queenMenuNotes.openingReview(state.staffMenuItems)", ctx);
  assert.match(innerHTML, /전날 품절 메뉴.*판매 가능.*품절/s);
  assert.doesNotMatch(innerHTML, /Sold out|Still out|Available/);
  for (const id of [1, 2, 3]) {
    assert.match(innerHTML, new RegExp('name="' + id + '" value="no" checked'));
    assert.doesNotMatch(innerHTML, new RegExp('name="' + id + '" value="yes"[^>]*checked'));
  }
});
