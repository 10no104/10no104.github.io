const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const Duke = require("../../js/duke-orders.js");

const dish = { menuId: 4, nameEn: "Pancake", nameKo: "전", quantity: 3 };
const order = {
  id: 120, branch: "downtown", table_code: "A1", party_id: 8, kind: "order", status: "new",
  created_at: "2026-12-22T23:25:00Z", items: [dish]
};
const snapshot = {
  parties: [{ id: 8, status: "ACTIVE" }, { id: 9, status: "CLOSED" }],
  party_tables: [
    { party_id: 8, table_code: "A1", left_at: "earlier" },
    { party_id: 8, table_code: "B2" }, { party_id: 8, table_code: "B3" }
  ]
};
const tickets = (rows, sessions = []) => Duke.tickets(rows, snapshot, sessions, new Map([[5, "Drink"]]), "downtown");

test("only open orders for active diners at this branch reach Duke, including table moves", () => {
  const removed = [
    { kind: "service" }, { party_id: 9 }, { party_id: 10, qr_session_id: 1 }, { branch: "uptown" },
    { status: "completed" }, { status: "served" }, { status: "canceled" }
  ].map(change => ({ ...order, ...change }));
  const rows = tickets([...removed, order, {
    ...order, id: 119, status: "preparing", created_at: "2026-12-22T23:20:00Z"
  }], [{ id: 1, status: "active" }]);
  assert.deepEqual(rows.map(t => [t.id, t.status, t.table]), [
    [119, "confirmed", "B2 + B3"], [120, "new", "B2 + B3"]
  ]);
});

test("legacy QR orders cannot follow a reused table or a closed session", () => {
  const legacy = { ...order, party_id: null };
  const sessions = [{ id: 21, status: "active", table_code: "A1", started_at: "2026-12-22T23:21:00Z" }];
  const rows = tickets([legacy, { ...legacy, id: 1, qr_session_id: 21 },
    { ...legacy, id: 2, created_at: "2026-12-22T23:20:59Z" },
    { ...legacy, id: 3, qr_session_id: 20 }], sessions);
  assert.deepEqual(rows.map(t => t.id), [1, 120]);
});

test("adjusted and partially served lines use only the outstanding quantity", () => {
  const items = [
    { ...dish, originalQuantity: 6, servedQuantity: 2 },
    { ...dish, servedQuantity: 3 }, { ...dish, quantity: 0 },
    { ...dish, status: "completed" }, { ...dish, status: "canceled" }
  ];
  const rows = tickets([{ ...order, status: "acknowledged", items },
    { ...order, status: "ready", items: items.slice(1) }]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].items.map(i => i.quantity), [1]);
  assert.equal(rows[0].status, "confirmed");
});

function boardFor(rows) {
  const { pending, served } = Duke.service(rows, snapshot, [], new Map([[5, "Drink"]]), "downtown");
  return Duke.kitchenBoard(Duke.station(pending, "food"), [...pending, ...served]);
}

test("table menus retain served units and drinks without sending them back to a cook", () => {
  const older = { ...order, id: 112, status: "completed", items: [{ ...dish, quantity: 1 }] };
  const active = { ...order, id: 122, status: "preparing", created_at: "2026-12-22T23:35:00Z", items: [
    { ...dish, servedQuantity: 1 }, { menuId: 5, nameEn: "Beer", quantity: 1 },
    { nameEn: "Fries", menuId: 11, category: "Fried", quantity: 2, status: "completed" },
    { ...dish, status: "canceled" }, { ...dish, quantity: 0, originalQuantity: 9, servedQuantity: 9 }
  ] };
  const { other, fry, tables } = boardFor([older, active]);
  assert.equal(other[0].quantity, 2);
  assert.equal(other.length, 1);
  assert.equal(fry.length, 0);
  assert.equal(tables.length, 1);
  assert.equal(tables[0].oldest, Date.parse(active.created_at));
  assert.equal(tables[0].left, 3);
  assert.deepEqual(tables[0].dishes.map(d => [d.name.en, d.quantity, Boolean(d.served)]), [
    ["Pancake", 2, false], ["Beer", 1, false], ["Pancake", 2, true], ["Fries", 2, true]
  ]);
});

test("served tables have no wait time, update on undo and disappear after checkout", () => {
  for (const status of ["completed", "served"]) {
    const done = { ...order, status, items: [{ ...dish, originalQuantity: 6, servedQuantity: 0 }] };
    const { tables, other, fry } = boardFor([done]);
    assert.equal(other.length + fry.length, 0);
    assert.equal(tables[0].oldest, null);
    assert.equal(tables[0].left, 0);
    assert.equal(tables[0].dishes[0].quantity, 3);
    assert.equal(tables[0].dishes[0].served, true);
    assert.equal(boardFor([{ ...done, party_id: 9 }]).tables.length, 0);
    assert.equal(boardFor([{ ...done, status: "canceled" }]).tables.length, 0);
    assert.equal(boardFor([{ ...done, party_id: null }]).tables.length, 0);
  }
  const undo = boardFor([{ ...order, status: "preparing", items: [{ ...dish, servedQuantity: 2 }] }]);
  assert.equal(undo.other[0].quantity, 1);
  assert.deepEqual(undo.tables[0].dishes.map(d => d.quantity), [1, 2]);
  const reopened = boardFor([order]);
  assert.equal(reopened.tables[0].dishes.length, 1);
  assert.equal(reopened.tables[0].left, 3);
});

test("food station includes unclassified items and uses the branch menu for manual drinks", () => {
  const rows = tickets([{ ...order, items: [dish, { menuId: "menu-5", quantity: 1 },
    { menuId: 6, quantity: 2, category: "Beverages" }] }]);
  assert.deepEqual(Duke.station(rows, "food")[0].items.map(i => i.menuId), [4]);
  assert.deepEqual(Duke.station(rows, "drinks")[0].items.map(i => i.menuId), [5, 6]);
  assert.equal(Duke.station(rows, "all")[0].items.length, 3);
  assert.deepEqual(Duke.station(tickets([order]), "drinks"), []);
});

test("dish totals keep options, notes and per-ticket counts distinct", () => {
  const extra = { ...dish, customizations: [{ groupLabel: "Add", label: "Cheese" }] };
  const rows = tickets([
    { ...order, items: [dish, dish, extra, { ...dish, note: "No salt" }] },
    { ...order, id: 121, items: [{ ...dish, servedQuantity: 1 }, extra] },
    { ...order, id: 122, note: "No onions" }
  ]);
  const groups = Duke.byDish(rows);
  assert.deepEqual(groups.map(g => g.quantity), [8, 6, 3, 3]);
  assert.deepEqual([...groups[0].orders.values()], [6, 2]);
  assert.deepEqual(groups[1].options, ["Add: Cheese"]);
  assert.equal(groups[2].note, "No salt");
  assert.equal(groups[3].orderNote, "No onions");
});

test("Queen table groups keep new tickets separate, with outstanding units and the oldest timer", () => {
  const rows = tickets([
    order, { ...order, id: 121, status: "preparing" },
    { ...order, id: 122, created_at: "2026-12-22T23:33:00Z", items: [{ ...dish, servedQuantity: 1 }] }
  ]).reverse();
  const [incoming, preparing] = Duke.byTable(rows);
  assert.deepEqual(incoming.orders.map(t => t.id), [122, 120]);
  assert.equal(incoming.oldest, Date.parse(order.created_at));
  assert.equal(incoming.left, 5);
  assert.equal(incoming.orders[0].joined, true);
  assert.deepEqual(preparing.orders.map(t => t.id), [121]);
  assert.equal(preparing.left, 3);
});

test("a mixed table routes remaining items once, preserving clocks across service states", () => {
  const wings = { menuId: 9, nameEn: "Soy Wings", quantity: 4, servedQuantity: 1, category: "Fried-Chicken" };
  const drink = { menuId: 5, nameEn: "Beer", quantity: 1 };
  const rows = tickets([
    { ...order, status: "preparing", items: [dish, wings, drink] },
    { ...order, id: 121, created_at: "2026-12-22T23:33:00Z", items: [
      { ...wings, quantity: 2, note: "No sauce" }, { ...dish, servedQuantity: 3 }
    ] }
  ]);
  const { other, fry, tables } = Duke.kitchenBoard(Duke.station(rows, "food"));
  assert.deepEqual(other.map(group => group.quantity), [3]);
  assert.deepEqual(fry.map(group => group.quantity), [4]);
  assert.deepEqual(fry[0].lines.map(l => l.ticket.at), rows.map(t => t.at));
  assert.equal(fry[0].lines[1].item.note, "No sauce");
  assert.equal(tables.length, 1);
  assert.equal(tables[0].oldest, rows[0].at);
  assert.equal(tables[0].left, 7);
  assert.deepEqual(tables[0].orders.map(t => t.status), ["confirmed", "new"]);
  assert.deepEqual(tables[0].dishes.map(d => d.quantity), [3, 4]);
  assert.equal(Duke.kitchenBoard(rows).tables[0].left, 8);
});

test("King labels route individual dishes to separate cooks and keep unclassified items visible", () => {
  const names = ["Stir-fried Chicken", "Soy Chicken", "Fried Rice", "Daily Special", "Tempura", "파닭", "Deep-fried Shrimp"];
  const items = names.map((nameEn, i) => ({ nameEn, menuId: i + 1, quantity: 1 }));
  const menu = new Map([
    [1, { category: "Mains", label: "Stir-fried" }], [2, { category: "Mains", tags: "튀김류|red" }]
  ]);
  const rows = Duke.tickets([{ ...order, items }], snapshot, [], menu, "downtown");
  const { other, fry } = Duke.kitchenBoard(rows);
  const ids = groups => groups.flatMap(g => g.lines.map(l => l.item.menuId));
  assert.deepEqual(ids(other), [1, 3, 4]);
  assert.deepEqual(ids(fry), [2, 5, 6, 7]);
  assert.deepEqual(Duke.kitchenBoard([]), { other: [], fry: [], tables: [] });
});

test("a removal given only by the option ID stays separate in the dish tally", () => {
  const items = ["add", "remove"].map(groupId => ({
    ...dish, customizations: [{ groupId, label: "Onion" }]
  }));
  const groups = Duke.byDish(tickets([{ ...order, items }]));
  assert.deepEqual(groups.map(g => g.options), [["Onion"], ["Remove: Onion"]]);
});

test("chicken flavors keep their own totals and each order's clock", () => {
  const fried = { menuId: 12, category: "Fried-Chicken", nameEn: "Original", quantity: 3, servedQuantity: 1 };
  const soy = { menuId: 13, category: "Fried-Chicken", nameEn: "Soy", quantity: 1 };
  const recent = { ...order, id: 123, created_at: "2026-12-22T23:35:00Z" };
  const rows = tickets([
    { ...recent, items: [soy, soy, { ...fried, quantity: 1, servedQuantity: 0 }], note: "To go" },
    { ...order, status: "preparing", items: [fried] }
  ]);
  const [chicken, soyChicken] = Duke.timedDishes(rows);
  assert.equal(chicken.name.en, "Original");
  assert.equal(chicken.quantity, 3);
  assert.equal(soyChicken.name.en, "Soy");
  assert.equal(soyChicken.quantity, 2);
  assert.equal(chicken.method, "fry");
  assert.deepEqual(chicken.lines.map(({ ticket, item }) => [ticket.at, item.en, item.quantity]), [
    [Date.parse(order.created_at), "Original", 2],
    [Date.parse(recent.created_at), "Original", 1]
  ]);
  assert.equal(chicken.lines[1].ticket.note, "To go");
  assert.deepEqual(Duke.kitchenBoard(rows).tables[0].dishes.map(g => [g.name.en, g.quantity]),
    [["Original", 3], ["Soy", 2]]);
});

test("King subcategories take priority and toppings never count as tteokbokki portions", () => {
  const menu = new Map([
    [1, {category: "Rice-Cakes", label: "Tteokbokki"}],
    [2, {category: "Rice-Cakes", label: "Toppings"}],
    [3, {category: "Mains", label: "Stir-fried"}],
    [4, {category: "Mains", label: "Deep-fried"}],
    [5, {category: "Mains", tags: "Popular, 볶음류|red"}],
    [6, {category: "Drink"}]
  ]);
  const items = ["Chicken Tteokbokki", "Cheese", "Chicken", "Fish", "Beef", "Soju"]
    .map((nameEn, i) => ({ menuId: "menu-" + (i + 1), nameEn, quantity: 2 }));
  const rows = Duke.tickets([{ ...order, items }], snapshot, [], menu, "downtown");
  const groups = Duke.timedDishes(Duke.station(rows, "food"));
  assert.deepEqual(groups.map(g => g.method), ["other", "other", "other", "fry", "other"]);
  assert.equal(groups[0].quantity, 2);
  assert.equal(groups[0].name.en, "Chicken Tteokbokki");
  assert.equal(groups[1].name.en, "Cheese");
  assert.equal(Duke.timedDishes(Duke.station(rows, "drinks"))[0].method, "other");
});

test("each menu has its own line even in the same King family, keeping preparation notes separate", () => {
  const family = { id: "pasta-7", nameEn: "Pasta", nameKo: "파스타" };
  const entry = { category: "Rice & Noodles", label: "Noodles & Pasta", flavor_group: family };
  const menu = new Map([[7, entry], [8, entry]]);
  const items = [{ menuId: 7, nameEn: "Cream", quantity: 1 }, { menuId: 8, nameEn: "Tomato", quantity: 2 }];
  const rows = Duke.tickets([{ ...order, items: [...items, { ...items[0], note: "No salt" }] }], snapshot, [], menu, "downtown");
  const groups = Duke.timedDishes(rows);
  assert.deepEqual(groups.map(g => [g.name.en, g.quantity]), [["Cream", 2], ["Tomato", 2]]);
  assert.equal(groups[0].method, "other");
  assert.equal(groups[0].lines.length, 2);
  assert.equal(groups[0].lines[1].item.note, "No salt");
});

test("Duke recovers missed events and fetches only changed rows during reconciliation", async () => {
  const calls = [];
  let remote = [{ id: 1, updated_at: "a" }, { id: 2, updated_at: "b" }, { id: 3, updated_at: "c" }];
  async function rpc(name, args) {
    assert.equal(name, "get_dining_admin_requests");
    calls.push([args.p_index_only, args.p_request_ids]);
    return remote.filter(row => !args.p_request_ids || args.p_request_ids.includes(row.id));
  }
  const previous = await Duke.readOrders(rpc, null, null);
  remote = [remote[0], { id: 2, updated_at: "d" }, { id: 4, updated_at: "e" }];
  const next = await Duke.readOrders(rpc, previous, null);
  assert.deepEqual(calls, [[false, null], [true, null], [false, [2, 4]]]);
  assert.deepEqual(next.sort((a, b) => a.id - b.id), remote);
  remote = remote.slice(1);
  assert.deepEqual(await Duke.readOrders(rpc, next, [1]), remote);
});

const currentOrder = { ...order, updated_at: "2026-12-22T23:29:00Z", qr_session_id: null };
function kitchenState(rows) {
  return {
    branch: "downtown", parties: [{ id: 8, status: "ACTIVE" }, { id: 9, status: "ACTIVE" }],
    party_tables: [{ party_id: 8, table_code: "A1" }, { party_id: 9, table_code: "B2" }],
    sessions: [{ id: 21, status: "active", table_code: "A1", started_at: "2026-12-22T23:21:00Z" }],
    requests: rows.map(({ id, party_id, qr_session_id, table_code, status, updated_at }) =>
      ({ id, party_id, qr_session_id, table_code, status, updated_at }))
  };
}

test("one compact read verifies an unchanged kitchen, and ownership and realtime signals force details", async () => {
  let rows = [currentOrder, { ...currentOrder, id: 121, status: "completed", party_id: null, qr_session_id: 21 }];
  const calls = [];
  const read = Duke.createKitchenReader(async (name, args) => {
    calls.push(args?.p_request_ids ?? name);
    if (name === "get_dining_kitchen_state") return kitchenState(rows);
    assert.equal(name, "get_dining_admin_requests");
    assert.equal(args.p_index_only, false);
    return rows.filter(row => args.p_request_ids.includes(row.id));
  }, "downtown");
  const initial = await read(null);
  const same = await read(initial.orders);
  assert.deepEqual(calls, ["get_dining_kitchen_state", [120, 121], "get_dining_kitchen_state"]);
  assert.deepEqual(Duke.service(same.orders, same.snapshot, same.sessions, new Map(), "downtown").served
    .map(t => t.id), [121]);
  rows = [{ ...currentOrder, party_id: 9 }];
  const merged = await read(same.orders);
  assert.deepEqual(calls.at(-1), [120]);
  assert.deepEqual(merged.orders, rows);
  rows = [{ ...rows[0], note: "No onion" }];
  assert.deepEqual((await read(merged.orders, [120])).orders, rows);
  assert.deepEqual(calls.at(-1), [120]);
  rows = [];
  assert.deepEqual((await read(merged.orders)).orders, []);
  assert.equal(calls.at(-1), "get_dining_kitchen_state");
});

test("Duke bounds detail batches and rejects incomplete results without changing the previous board", async () => {
  const rows = Array.from({ length: 205 }, (_, i) => ({ ...currentOrder, id: 300 + i }));
  const previous = [currentOrder];
  const sizes = [];
  let fail = true;
  const read = Duke.createKitchenReader(async (name, args) => {
    if (name === "get_dining_kitchen_state") return kitchenState(rows);
    assert.equal(name, "get_dining_admin_requests");
    sizes.push(args.p_limit);
    if (fail && sizes.length === 2) return [];
    return rows.filter(row => args.p_request_ids.includes(row.id));
  }, "downtown");
  await assert.rejects(read(previous), /Missing kitchen orders/);
  assert.deepEqual(previous, [currentOrder]);
  fail = false;
  assert.deepEqual((await read(previous)).orders, rows);
  assert.deepEqual(sizes, [100, 100, 100, 100, 5]);
});

test("only a missing kitchen RPC at startup selects the legacy reads", async () => {
  const calls = [];
  const read = Duke.createKitchenReader(async name => {
    calls.push(name);
    if (name === "get_dining_kitchen_state") throw { code: "PGRST202", status: 404 };
    if (name === "get_dining_admin_snapshot") return snapshot;
    if (name === "get_dining_admin_qr_sessions") return [];
    if (name === "get_dining_admin_requests") return [currentOrder];
    assert.fail(name);
  }, "downtown");
  const first = await read(null);
  assert.deepEqual(first, { orders: [currentOrder], snapshot, sessions: [] });
  assert.deepEqual((await read(first.orders)).orders, first.orders);
  assert.equal(calls.filter(n => n === "get_dining_kitchen_state").length, 1);
  assert.equal(calls.length, 7);
});

test("timeouts, malformed data and a missing previously working RPC never replace active orders with history", async () => {
  for (const result of [null, { ...kitchenState([]), branch: "uptown" },
    { ...kitchenState([]), requests: [{ id: 120 }] }, new Error("timeout"),
    { status: 404, code: "OTHER" }, { status: 503, code: "PGRST202" }]) {
    const calls = [];
    let response = result;
    const read = Duke.createKitchenReader(async name => {
      calls.push(name);
      if (name === "get_dining_admin_requests") return [currentOrder];
      if (response instanceof Error || response?.code) throw response;
      return response;
    }, "downtown");
    await assert.rejects(read(null));
    response = kitchenState([currentOrder]);
    const first = await read(null);
    response = { status: 404, code: "PGRST202" };
    await assert.rejects(read(first.orders), error => error === response);
    response = kitchenState([currentOrder]);
    assert.deepEqual((await read(first.orders)).orders, first.orders);
    assert.deepEqual(calls, ["get_dining_kitchen_state", "get_dining_kitchen_state", "get_dining_admin_requests",
      "get_dining_kitchen_state", "get_dining_kitchen_state"]);
  }
});

test("Duke never retries a failed authorization through legacy endpoints", async () => {
  for (const error of [{ status: 401 }, { status: 403 }, { code: "42501" }]) {
    const calls = [];
    const read = Duke.createKitchenReader(async name => { calls.push(name); throw error; }, "downtown");
    await assert.rejects(read(null), err => err === error);
    assert.deepEqual(calls, ["get_dining_kitchen_state"]);
  }
});

test("Queen and Duke share staff login but activation still requires the correct branch", async () => {
  const calls = [];
  const client = {
    auth: {
      async verifyOtp() { return { data: { session: { access_token: "test" } } }; },
      async signOut({ scope }) { calls.push(scope); }
    },
    async rpc(name) { calls.push(name); return { data: { ok: true } }; }
  };
  const context = vm.createContext({
    AbortSignal, QR_STORE: "uptown", DINING_STAFF_KEY: "staff:uptown",
    window: { supabase: { createClient(url, key, options) { calls.push(options.auth.storageKey); return client; } } },
    async fetch(url, request) {
      if (url.endsWith("/is_dining_admin")) {
        calls.push(JSON.parse(request.body).p_branch);
        return { ok: true, json: async () => false };
      }
      return { ok: true, json: async () => ({ token_hash: "test", challenge: "test" }) };
    }
  });
  vm.runInContext(fs.readFileSync(require.resolve("../../js/dining-staff.js"), "utf8"), context);
  await assert.rejects(context.loginDiningStaff(context.createDiningStaffClient(), "1234", "Duke"), /cannot open Duke/);
  assert.deepEqual(calls, ["staff:uptown", "activate_dining_staff_session", "uptown", "end_dining_staff_session", "local"]);
});
