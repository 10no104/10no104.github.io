const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../../js/dining-queen.js"), "utf8");

function dashboard() {
  const calls = [];
  const intervals = new Map();
  const state = {
    diningRealtimePendingRequestChanges: new Map(), diningRealtimePendingLayoutZones: new Set(),
    diningRealtimePendingQrSessionIds: new Set(), diningRealtimeStatus: "SUBSCRIBED",
    diningRealtimeClient: { realtime: { isConnected: () => true }, removeChannel() {} },
    diningRealtimeChannel: {}, businessDay: {}, diningRequests: [], tableOrderHistoryPartyId: 1
  };
  const ctx = vm.createContext({
    state, staffLocked: false, document: { hidden: false }, navigator: { onLine: true },
    branchLabel: "Uptown", renderDiningRequests() {}, renderOrderSync() {},
    window: {
      setInterval(fn, ms) { intervals.set(ms, fn); return ms; },
      clearInterval(ms) { intervals.delete(ms); },
      setTimeout: () => 1, clearTimeout() {}
    },
    async fetchQueenBoardIndex() { calls.push("index"); return {}; },
    async reconcileDiningRequests(board, changes) {
      calls.push("orders:" + [...changes.keys()].join(","));
      state.requestLoadError = false;
    },
    async fetchQrSessions() { calls.push("qr"); return []; },
    async refreshDiningPartySnapshot() { calls.push("floor"); },
    async refreshDiningLayouts() { calls.push("map"); },
    async refreshBusinessDay() { calls.push("day"); },
    async loadTableOrderBalance(id) { calls.push("balance:" + id); },
    async refreshDiningRequestIds() {}
  });
  for (const name of ["DINING_REQUESTS_TABLE", "DINING_QR_SESSIONS_TABLE", "DINING_TABLE_LAYOUTS_TABLE",
    "DINING_REALTIME_DEBOUNCE_MS", "DINING_SAFETY_REFRESH_MS", "DINING_RECOVERY_MS"]) {
    vm.runInContext(source.match(new RegExp("const " + name + " = .*;"))[0], ctx);
  }
  for (const name of ["canRefreshDining", "diningRealtimeConnected", "startDiningSafetyRefresh",
    "stopDiningRealtime", "queueDiningReconciliation", "queueDiningDayRefresh", "scheduleDiningRealtimeRefresh",
    "flushDiningRealtimeRefresh", "hasPendingDiningRealtimeRefresh", "handleDiningRealtimeChange"]) {
    const start = source.indexOf("function " + name + "(");
    assert.notEqual(start, -1, name);
    vm.runInContext(source.slice(source.lastIndexOf("\n", start) + 1, source.indexOf("\n}", start) + 2), ctx);
  }
  ctx.startDiningSafetyRefresh();
  const flush = async () => {
    if (!state.diningRealtimeRefreshTimer) return;
    state.diningRealtimeRefreshTimer = null;
    await ctx.flushDiningRealtimeRefresh();
  };
  const tick = async (ms = 8000) => { intervals.get(ms)(); await flush(); };
  const signal = change => ctx.handleDiningRealtimeChange({ branch: "uptown", ...change });
  return { state, calls, ctx, intervals, tick, flush, signal };
}

test("healthy Queen checks every five minutes, but a broken subscription or socket polls in eight seconds", async () => {
  const q = dashboard();
  await q.tick();
  assert.deepEqual(q.calls, []);
  await q.tick(300000);
  assert.deepEqual(q.calls.sort(), ["balance:1", "day", "floor", "index", "map", "orders:", "qr"]);
  q.calls.length = 0;
  q.state.diningRealtimeStatus = "TIMED_OUT";
  await q.tick();
  q.state.diningRealtimeStatus = "SUBSCRIBED";
  q.state.diningRealtimeClient.realtime.isConnected = () => false;
  await q.tick();
  q.state.diningRealtimeClient.realtime.isConnected = () => true;
  await q.tick();
  assert.equal(q.calls.filter(name => name === "index").length, 2);
  assert.equal(q.calls.includes("map"), false);
  q.ctx.stopDiningRealtime();
  assert.equal(q.intervals.size, 0);
});

test("hidden, offline, locked and in-flight dashboards do not start recovery reads", async () => {
  const q = dashboard();
  q.state.diningRealtimeStatus = "CHANNEL_ERROR";
  q.ctx.document.hidden = true;
  await q.tick();
  q.ctx.document.hidden = false;
  q.ctx.navigator.onLine = false;
  await q.tick();
  q.ctx.navigator.onLine = true;
  q.ctx.staffLocked = true;
  await q.tick();
  q.ctx.staffLocked = false;
  q.state.diningRefreshInFlight = true;
  await q.tick();
  assert.deepEqual(q.calls, []);
});

test("a failed event read retains its ID and retries all scopes, without a debounce loop", async () => {
  const q = dashboard();
  q.ctx.refreshDiningRequestIds = async () => { throw new Error("offline"); };
  q.signal({ entity: "dining_requests", id: 8, operation: "UPDATE" });
  await q.flush();
  assert.equal(q.state.requestLoadError, true);
  assert.equal(q.state.diningRealtimeRefreshTimer, null);
  await q.tick();
  assert.ok(q.calls.includes("orders:8"));
  assert.ok(q.calls.includes("map") && q.calls.includes("qr") && q.calls.includes("floor"));
  q.calls.length = 0;
  await q.tick();
  assert.deepEqual(q.calls, []);
});

test("unavailable day and bill retry without reloading unrelated floor data", async () => {
  const q = dashboard();
  q.state.businessDay = null;
  q.state.tableOrderBalance = null;
  await q.tick();
  assert.deepEqual(q.calls, ["day", "balance:1"]);
});

test("calls and Serve do not refresh sales, and new tickets refresh only their own bill", async () => {
  const q = dashboard();
  const order = { id: 4, kind: "order", total: 15, party_id: 1 };
  q.state.diningRequests = [order];
  q.ctx.refreshDiningRequestIds = async () => {
    q.state.diningRequests = [{ ...order, status: "completed" }, { id: 9, kind: "service", party_id: 1 }];
  };
  q.signal({ entity: "dining_requests", id: 4, operation: "UPDATE", party_id: 1 });
  q.signal({ entity: "dining_requests", id: 9, operation: "INSERT", party_id: 1 });
  await q.flush();
  assert.deepEqual(q.calls, []);
  for (const id of [2, 1]) {
    q.ctx.refreshDiningRequestIds = async () => q.state.diningRequests.push({ ...order, id, party_id: id });
    q.signal({ entity: "dining_requests", id, operation: "INSERT", party_id: id });
    await q.flush();
  }
  assert.deepEqual(q.calls, ["day", "day", "balance:1"]);
});

test("ledger signals coalesce with local totals and cannot replace checkout verification", async () => {
  const q = dashboard();
  q.ctx.queueDiningDayRefresh();
  q.signal({ entity: "dining_payments", party_id: 1 });
  q.signal({ entity: "dining_order_item_adjustments", party_id: 1 });
  await q.flush();
  assert.equal(q.calls.filter(call => call === "day").length, 1);
  assert.equal(q.calls.filter(call => call === "balance:1").length, 1);
  q.calls.length = 0;
  q.state.partyPaymentSaving = true;
  await q.tick(300000);
  q.state.partyPaymentSaving = false;
  q.state.tableSessionEnding = true;
  q.signal({ entity: "dining_payments", party_id: 1 });
  await q.flush();
  assert.equal(q.state.deferredPaymentRefreshPartyId, 1);
  assert.equal(q.calls.includes("balance:1"), false);
});
