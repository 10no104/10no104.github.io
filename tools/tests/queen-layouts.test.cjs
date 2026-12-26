const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../../js/dining-queen.js"), "utf8");
const first = { branch: "downtown", zone: "first", id: 1, revision: 3, updated_at: "2026-12-01" };
const second = { ...first, zone: "second", id: 2 };
const check = { checkRevisions: true };

function dashboard(...responses) {
  const calls = [];
  const state = { tableLayouts: new Map() };
  const ctx = vm.createContext({
    state, URL, AbortSignal, branchLabel: "Downtown", calls,
    SUPABASE_CONFIG: { url: "https://example.test", anonKey: "test" },
    DINING_TABLE_LAYOUTS_TABLE: "dining_table_layouts",
    TABLE_MAP_ZONE_ORDER: ["first", "second"],
    getStaffApiHeaders: async () => ({}),
    fetch: async (url, options) => {
      calls.push(new URL(url).searchParams);
      assert.equal(options.cache, "no-store");
      const rows = responses.shift();
      if (rows instanceof Error) throw rows;
      return { ok: true, json: async () => rows };
    }
  });
  for (const name of ["clampTableMapNumber", "normalizeDiningTableMapItem", "normalizeDiningTableLayout",
    "fetchDiningTableLayouts", "refreshDiningLayouts"]) {
    const start = source.indexOf("function " + name + "(");
    assert.notEqual(start, -1, name);
    vm.runInContext(source.slice(source.lastIndexOf("\n", start) + 1, source.indexOf("\n}", start) + 2), ctx);
  }
  for (const row of [first, second]) {
    state.tableLayouts.set(row.zone, ctx.normalizeDiningTableLayout({ ...row, items: [{ label: "A" }] }));
  }
  return ctx;
}

test("an unchanged branch reads only revisions and keeps its map", async () => {
  const q = dashboard([second, first]);
  const saved = q.state.tableLayouts;
  await q.refreshDiningLayouts(check);
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].get("branch"), "eq.downtown");
  assert.doesNotMatch(q.calls[0].get("select"), /items/);
  assert.equal(q.state.tableLayouts, saved);
});

test("changes, deletions, replacements and uncertain checks all recover the full branch", async () => {
  for (const index of [[{ ...first, revision: 4 }, second], [first], [{ ...first, id: 3 }, second],
    [first, first], [first, { ...second, branch: "uptown" }], [first, { ...second, updated_at: null }],
    new Error("network")]) {
    const q = dashboard(index, [{ ...first, items: [{ label: "B" }] }]);
    await q.refreshDiningLayouts(check);
    assert.equal(q.calls.length, 2);
    assert.match(q.calls[1].get("select"), /items/);
    assert.equal(q.state.tableLayouts.size, 1);
    assert.equal(q.state.tableLayouts.get("first").items[0].label, "B");
  }
});

test("a zone notification fetches that floor directly and respects deletions", async () => {
  const q = dashboard([], [second]);
  await q.refreshDiningLayouts({ zones: ["first"] });
  assert.equal(q.calls[0].get("zone"), "in.(first)");
  assert.match(q.calls[0].get("select"), /items/);
  assert.equal(q.state.tableLayouts.has("first"), false);
  assert.equal(q.state.tableLayouts.has("second"), true);
  await assert.rejects(q.refreshDiningLayouts({ zones: ["first"] }), /Invalid floor plan/);
});

test("an error forces a full read and a late response cannot overwrite a manual refresh", async () => {
  const q = dashboard([]);
  q.state.tableLayoutLoadError = true;
  const pending = q.refreshDiningLayouts(check);
  const newer = new Map(q.state.tableLayouts);
  q.state.tableLayouts = newer;
  await pending;
  assert.match(q.calls[0].get("select"), /items/);
  assert.equal(q.state.tableLayouts, newer);
});
