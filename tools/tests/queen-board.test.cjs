const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");

const source = fs.readFileSync(require.resolve("../../js/dining-queen.js"), "utf8");
const branch = "downtown";
const date = "2026-12-23";
const ticket = id => ({
  id, branch, party_id: 4, status: "new", updated_at: "2026-12-23T14:00:00Z",
  created_at: "2026-12-23T13:00:00Z", kind: "order", items: []
});
const board = (requests, revision = "r1") => ({
  branch, business_date: date, revision, requests,
  sessions: [{ id: 8, branch, table_code: "C1", status: "active" }]
});

function queen(rpc) {
  const state = { diningRequests: [], qrSessions: [] };
  const ctx = vm.createContext({ branchLabel: "Downtown", state, callQueenDiningRpc: rpc });
  for (const name of ["normalizeQrSession", "normalizeDiningRequest", "fetchQueenBoardIndex",
    "fetchQrSessions", "fetchDiningRequests", "fetchDiningRequestIndex", "mergeDiningRequestRows",
    "reconcileDiningRequests", "refreshDiningRequestIds"]) {
    const start = source.indexOf("function " + name + "(");
    assert.notEqual(start, -1);
    vm.runInContext(source.slice(source.lastIndexOf("\n", start) + 1, source.indexOf("\n}", start) + 2), ctx);
  }
  return ctx;
}

test("one live index supplies both Queen lists, empty boards make no historical request", async () => {
  const calls = [];
  const q = queen(async (name, args) => {
    calls.push(name);
    assert.equal(args.p_history_date, null);
    return board([]);
  });
  const index = q.fetchQueenBoardIndex();
  const [orders, qr] = await Promise.all([
    q.fetchDiningRequests({ board: index }), q.fetchQrSessions({ board: index })
  ]);
  assert.equal(orders.length, 0);
  assert.equal(qr[0].id, 8);
  assert.equal(q.state.boardDate, date);
  assert.deepEqual(calls, ["get_queen_board_index"]);
});

test("unchanged does not mask a failed read; forced updates and archive reads stay separate", async () => {
  let attempts = 0;
  const q = queen(async (name, args) => {
    if (name === "get_queen_board_index") {
      if (args.p_history_date) {
        assert.equal(args.p_known_revision, null);
        return board([ticket(8)], "archive");
      }
      if (!args.p_known_revision) return board([ticket(1)]);
      assert.equal(args.p_known_revision, "r1");
      return { branch, business_date: date, revision: "r1", unchanged: true };
    }
    assert.equal(name, "get_dining_admin_requests");
    assert.deepEqual([...args.p_request_ids], [1]);
    return ++attempts === 1 ? [] : [{ ...ticket(1), note: String(attempts) }];
  });
  q.state.diningRequests = [ticket(2)];
  await assert.rejects(q.reconcileDiningRequests(q.fetchQueenBoardIndex()), /Incomplete/);
  assert.equal(q.state.diningRequests[0].id, 2);
  assert.equal(q.state.orderVerifiedAt, undefined);
  await q.fetchQueenBoardIndex("2026-12-01");
  await q.reconcileDiningRequests(q.fetchQueenBoardIndex());
  assert.equal(q.state.diningRequests[0].note, "2");
  await q.reconcileDiningRequests(q.fetchQueenBoardIndex());
  assert.equal(attempts, 2);
  await q.reconcileDiningRequests(q.fetchQueenBoardIndex(), new Map([[1, "UPDATE"]]));
  assert.equal(q.state.diningRequests[0].note, "3");
});

test("full loads retain all current tickets above 1000 and batch by explicit ID", async () => {
  const rows = Array.from({length: 1001}, (_, i) => ticket(i + 1));
  const sizes = [];
  const q = queen(async (name, args) => {
    if (name === "get_queen_board_index") return board(rows);
    sizes.push(args.p_limit);
    return args.p_request_ids.map(ticket);
  });
  q.mergeDiningRequestRows(await q.fetchDiningRequests({ board: q.fetchQueenBoardIndex() }));
  assert.deepEqual(sizes, [500, 500, 1]);
  assert.equal(q.state.diningRequests.length, 1001);
  assert.ok(q.state.diningRequests.some(row => row.id === 1));
});

test("reject cross-branch, incomplete, and unauthorized results; only a missing RPC uses legacy reads", async () => {
  for (const result of [{ ...board([]), branch: "uptown" }, { ...board([]), sessions: null },
    { ...board([]), unchanged: true }, { ...board([]), sessions: [{ branch: "uptown", id: 1 }] }]) {
    const q = queen(async () => result);
    await assert.rejects(q.fetchQueenBoardIndex());
    assert.equal(q.state.boardIndex, undefined);
  }
  for (const status of [403, 404]) {
    const q = queen(async (name, args) => {
      if (name === "get_queen_board_index") throw Object.assign(new Error("PGRST202"), { status });
      assert.equal(args.p_request_ids, null);
      return [ticket(9)];
    });
    const load = q.fetchDiningRequests({ board: q.fetchQueenBoardIndex() });
    if (status === 404) assert.equal((await load)[0].id, 9);
    else await assert.rejects(load, /PGRST202/);
  }
});
