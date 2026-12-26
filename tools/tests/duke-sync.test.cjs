const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

test("Duke reconciles live and polling displays, queues broadcasts and preserves tickets during recovery", async t => {
  const started = "2026-12-23T18:00:00Z";
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.parse(started) });
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }

  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: id, dataset: {}, attributes: {},
      style: { removeProperty() {} }, classList: { toggle() {} },
      addEventListener() {}, querySelector: selector => element(id + selector),
      getAttribute(name) { return this.attributes[name]; },
      setAttribute(name, value) { this.attributes[name] = String(value); }
    });
    return elements.get(id);
  }

  const branch = "downtown";
  const order = {
    id: 17, branch, kind: "order", status: "new", table_code: "B2", party_id: 2, qr_session_id: null,
    created_at: started, updated_at: started, items: [{ menuId: 4, quantity: 1, nameEn: "Pancake", nameKo: "파전" }]
  };
  let rows = [], onMessage, connection, release, failDetails = false, stateFailure;
  const calls = [], errors = [];
  const client = {
    auth: { onAuthStateChange() {}, getSession: async () => ({ data: { session: { access_token: "test" } } }) },
    realtime: { async setAuth() {} },
    channel() {
      return {
        on(type, filter, handler) { onMessage = handler; return this; },
        subscribe(handler) { connection = handler; }
      };
    },
    async rpc(name, args) {
      assert.equal(args.p_branch, branch);
      if (name === "get_dining_kitchen_state") {
        calls.push("state");
        if (stateFailure) return stateFailure;
        return { data: {
          branch, parties: [{ id: 2, status: "ACTIVE" }], party_tables: [{ party_id: 2, table_code: "B2" }],
          sessions: [], requests: rows.map(({ items, ...request }) => request)
        } };
      }
      assert.equal(name, "get_dining_admin_requests");
      calls.push([...args.p_request_ids]);
      if (failDetails) return { error: new Error("Unavailable") };
      const data = rows.filter(row => args.p_request_ids.includes(row.id));
      if (!release) await new Promise(resolve => { release = resolve; });
      return { data };
    }
  };
  const preferences = new Map([["ehwa_duke:downtown:station", "drinks"]]);
  const context = vm.createContext({
    localStorage: { getItem: key => preferences.get(key), setItem: (key, value) => preferences.set(key, value) },
    QR_STORE: branch, SUPABASE_CONFIG: { url: "https://example.test", anonKey: "test" },
    createDiningStaffClient: () => client, verifyDiningAdmin: async () => true,
    fetch: async () => ({ ok: true, json: async () => [{ id: 4, category: "Food" }] }),
    URL, URLSearchParams, AbortSignal: {}, Date, setTimeout, setInterval, clearTimeout, clearInterval,
    navigator: { onLine: true }, matchMedia: () => ({ matches: false }),
    window: { addEventListener() {}, ehwaReportError: (name, error) => errors.push(error.message) },
    document: {
      body: element("body"), getElementById: element, addEventListener() {},
      querySelectorAll: selector => selector === "#language button" ? [element("en"), element("ko")] : []
    }
  });
  for (const file of ["duke-orders", "dining-duke"]) {
    vm.runInContext(fs.readFileSync(require.resolve("../../js/" + file + ".js"), "utf8"), context);
  }
  const signal = operation => onMessage({ payload: { branch, entity: "dining_requests", id: 17, operation } });
  const board = () => element("other").querySelector(".zone-body").innerHTML;
  await advance(0);
  connection("SUBSCRIBED");
  assert.equal(element("connection").textContent, "Syncing");
  await advance(180);
  assert.equal(element("connection").textContent, "Live");
  calls.length = 0;
  await advance(59999);
  assert.deepEqual(calls, []);
  await advance(1);
  await advance(180);
  assert.deepEqual(calls, ["state"]);

  rows = [order];
  signal("INSERT");
  await advance(180);
  assert.deepEqual(calls, ["state", "state", [17]]);
  rows = [{ ...order, note: "No onion" }];
  signal("UPDATE");
  await advance(180);
  assert.equal(calls.length, 3);
  release();
  await advance(0);
  assert.match(board(), /Pancake/);
  await advance(180);
  assert.deepEqual(calls, ["state", "state", [17], [17]]);
  assert.match(board(), /No onion/);
  element("ko").onclick();
  assert.equal(element("ko").getAttribute("aria-pressed"), "true");
  assert.equal(preferences.get("ehwa_duke:downtown:language"), "ko");
  assert.match(board(), /파전/);
  assert.match(element("arrival").textContent, /새 주문/);
  element("en").onclick();
  assert.match(board(), /Pancake/);
  assert.match(element("arrival").textContent, /New ticket/);
  assert.equal(element("ko").getAttribute("aria-pressed"), "false");
  assert.deepEqual(calls, ["state", "state", [17], [17]]);

  failDetails = true;
  rows = [{ ...order, note: "Extra sauce" }];
  signal("UPDATE");
  await advance(180);
  assert.equal(element("connection").textContent, "Delayed");
  assert.match(board(), /No onion/);
  assert.deepEqual(errors, ["Unavailable"]);
  failDetails = false;
  calls.length = 0;
  await advance(7999);
  assert.deepEqual(calls, []);
  await advance(1);
  await advance(180);
  assert.deepEqual(calls, ["state", [17]]);
  assert.match(board(), /Extra sauce/);
  assert.equal(element("connection").textContent, "Live");

  connection("CHANNEL_ERROR");
  await advance(180);
  assert.equal(element("connection").textContent, "Polling");
  calls.length = 0;
  await advance(8000);
  await advance(180);
  assert.deepEqual(calls, ["state"]);

  // Race a full check against reconnection. The old response cannot replace
  // the board or verify it, and its signaled ID must survive a failed retry.
  release = null;
  rows = [{ ...order, note: "Outdated" }];
  signal("INSERT");
  await advance(180);
  assert.deepEqual(calls, ["state", "state", [17]]);
  connection("SUBSCRIBED");
  assert.equal(element("connection").textContent, "Syncing");
  rows = [{ ...order, note: "Latest" }];
  release();
  await advance(0);
  assert.match(board(), /Extra sauce/);
  assert.equal(element("connection").textContent, "Syncing");
  calls.length = 0;
  stateFailure = { data: { branch } };
  await advance(180);
  assert.equal(element("connection").textContent, "Delayed");
  assert.match(board(), /Extra sauce/);
  assert.deepEqual(calls, ["state"]);
  stateFailure = { error: { message: "Schema cache", code: "PGRST202" }, status: 404 };
  await advance(8000);
  await advance(180);
  assert.deepEqual(calls, ["state", "state"]);
  assert.equal(element("connection").textContent, "Delayed");
  assert.match(board(), /Extra sauce/);
  assert.deepEqual(errors, ["Unavailable", "Invalid kitchen state", "Schema cache"]);
  stateFailure = null;
  await advance(8000);
  await advance(180);
  assert.deepEqual(calls, ["state", "state", "state", [17]]);
  assert.match(board(), /Latest/);
  assert.equal(element("connection").textContent, "Live");

  calls.length = 0;
  rows = [];
  connection("SUBSCRIBED");
  assert.equal(element("connection").textContent, "Syncing");
  await advance(180);
  assert.deepEqual(calls, ["state"]);
  assert.equal(element("connection").textContent, "Live");
  assert.doesNotMatch(board(), /Pancake/);
});
