const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const script = fs.readFileSync(require.resolve("../../js/king-access"), "utf8");
const api = fs.readFileSync(require.resolve("../../js/reservation-api"), "utf8");

function gate() {
  const events = {};
  const listen = (event, callback) => { events[event] = callback; };
  const fields = {};
  const element = id => fields[id] ??= { addEventListener: listen, focus() {} };
  let locked = true;
  let next;
  const calls = [], opened = [], timers = [];
  const window = {
    addEventListener: listen,
    setTimeout: (f, delay) => timers.push({ f, delay }),
    clearTimeout() {},
    location: { reload() {} },
    supabase: {
      createClient: (url, key, options) => ({
        options,
        rpc(name) {
          calls.push(name);
          return { abortSignal: async () => next };
        }
      })
    }
  };
  const document = {
    body: { replaceChildren: el => assert.equal(el, fields.kingPinGate) },
    documentElement: { setAttribute() { locked = true; }, removeAttribute() { locked = false; } },
    addEventListener: listen, getElementById: element
  };
  const access = vm.runInNewContext(script + "\nKingAccess", { window, document, AbortSignal });
  access.start({}, clients => { opened.push(clients); });
  async function submit(result) {
    next = result;
    fields.kingPinInput.value = "0".repeat(12);
    await events.submit({ preventDefault() {} });
    assert.equal(fields.kingPinInput.value, "");
  }
  return { submit, opened, calls, timers, events, locked: () => locked };
}

test("King waits for server authorization and stays locked after failures", async () => {
  const page = gate();
  assert.deepEqual(page.calls, []);
  for (const result of [{ error: {} }, { data: { error: "invalid_pin" } },
    { data: { error: "rate_limit" } }, { data: { token: "missing-expiry" } }]) {
    await page.submit(result);
    assert.ok(page.locked());
    assert.equal(page.opened.length, 0);
  }
  assert.deepEqual(page.calls, Array(4).fill("king_start_view_session"));
});

test("a PIN opens a separate read client and is revoked on lock, expiry or page exit", async () => {
  for (const action of ["click", "timeout", "pagehide"]) {
    const page = gate();
    await page.submit({ data: { token: "temporary", expires_in: 28800 } });
    assert.equal(page.locked(), false);
    const { viewer, supabaseClient } = page.opened[0];
    assert.equal(viewer.options.global.headers["x-king-view-session"], "temporary");
    assert.equal(supabaseClient.options.global.headers, undefined);
    for (const client of [viewer, supabaseClient]) {
      assert.equal(client.options.auth.persistSession, false);
      assert.equal(client.options.auth.detectSessionInUrl, false);
    }
    assert.ok(page.timers[0].delay > 0 && page.timers[0].delay <= 28800000);
    if (action === "timeout") page.timers[0].f();
    else page.events[action]();
    assert.ok(page.locked());
    assert.deepEqual(page.calls, ["king_start_view_session", "king_end_view_session"]);
  }
});

test("the reservation API sends the King viewer header only on scoped dashboard reads", async () => {
  const window = {};
  const calls = [];
  const fetch = async (_, { headers }) => {
    calls.push(headers);
    return { ok: true, text: async () => JSON.stringify({ rows: [], revision: 1 }) };
  };
  vm.runInNewContext(api, { window, fetch, AbortSignal });
  const client = window.ReservationAPI;
  const dashboard = client.dashboard("uptown");
  await assert.rejects(dashboard.read(null, null), /Login required/);
  await dashboard.read(null, null, false, "viewer");
  await dashboard.read(null, null, true, "viewer");
  await client.dashboard("downtown").read("staff");
  await client.dashboard("downtown").read(null, "ref");
  assert.throws(() => client.staff("uptown", "edit", {}, null), /Login required/);
  assert.deepEqual(calls.map(h => h["x-king-view-session"]), ["viewer", "viewer", undefined, undefined]);
  assert.deepEqual(calls.map(h => h.Authorization), [undefined, undefined, "Bearer staff", undefined]);
  assert.deepEqual(calls.map(h => h["x-king-ref-session"]), [undefined, undefined, undefined, "ref"]);
});
