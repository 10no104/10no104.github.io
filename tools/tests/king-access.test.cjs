const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const script = fs.readFileSync(require.resolve("../../js/king-access"), "utf8");
const api = fs.readFileSync(require.resolve("../../js/reservation-api"), "utf8");

const approved = { data: { ok: true, expires_in: 2592000 } };
const pinResult = { data: { token: "temporary", expires_in: 28800 } };
const editor = { access_token: "admin-access", user: { id: "manager" } };
const savedKey = "ehwa:king:view";
const editorKey = "ehwa:king:admin:device";

function gate(storage = new Map(), resume = approved, verified = true) {
  const events = {};
  const listen = (event, callback) => { events[event] = callback; };
  const fields = {};
  const element = id => fields[id] ??= {
    addEventListener: listen, focus() {}, setAttribute() {}, removeAttribute() {}
  };
  let locked = true;
  let next;
  const calls = [], opened = [], timers = [];
  const window = {
    addEventListener: listen,
    setTimeout: (f, delay) => timers.push({ f, delay }),
    location: { reload() {} },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    },
    crypto: { randomUUID: () => "device" },
    supabase: {
      createClient: (url, key, options) => ({
        options,
        auth: {
          getSession: async () => {
            calls.push("getSession");
            return { data: { session: storage.get(options.auth.storageKey) || null } };
          },
          getUser: async () => {
            calls.push("getUser");
            return { data: { user: verified ? editor.user : null } };
          }
        },
        rpc(name) {
          calls.push(name);
          if (name === "king_resume_view_session") {
            assert.equal(options.global.headers["x-king-view-session"], "temporary");
            return { abortSignal: async () => resume };
          }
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
  const ready = access.start({}, clients => { opened.push(clients); });
  async function submit(result = pinResult) {
    next = result;
    fields.kingPinInput.value = "0".repeat(12);
    await events.submit({ preventDefault() {} });
    assert.equal(fields.kingPinInput.value, "");
  }
  return { submit, ready, storage, opened, calls, timers, events, locked: () => locked };
}

test("fresh King does not read editor data or open until the server accepts the PIN", async () => {
  const page = gate();
  assert.deepEqual(page.calls, []);
  for (const result of [{ error: {} }, { data: { error: "invalid_pin" } }, { data: { error: "rate_limit" } }]) {
    await page.submit(result);
    assert.ok(page.locked());
    assert.equal(page.opened.length, 0);
    assert.equal(page.storage.size, 0);
  }
  assert.deepEqual(page.calls, Array(3).fill("king_start_view_session"));
});

async function savedBrowser() {
  const page = gate();
  await page.submit();
  assert.equal(page.locked(), false);
  assert.deepEqual(JSON.parse(page.storage.get(savedKey)), { token: "temporary", id: "device" });
  const { viewer, supabaseClient } = page.opened[0];
  assert.equal(viewer.options.auth.persistSession, false);
  assert.equal(supabaseClient.options.auth.persistSession, true);
  assert.equal(supabaseClient.options.auth.storageKey, editorKey);
  assert.equal(supabaseClient.options.global.headers, undefined);
  assert.equal(supabaseClient.options.auth.autoRefreshToken, false);
  assert.ok(page.timers[0].delay > 0 && page.timers[0].delay <= 2147483647);
  page.storage.set(editorKey, editor);
  page.events.pagehide();
  assert.ok(page.locked());
  assert.deepEqual(page.calls, ["king_start_view_session", "king_resume_view_session"]);
  return page.storage;
}

test("reopening checks the viewer first, then restores only the verified King editor", async () => {
  const storage = await savedBrowser();
  const page = gate(storage);
  await page.ready;
  assert.deepEqual(page.calls, ["king_resume_view_session", "getSession", "getUser"]);
  assert.equal(page.opened[0].adminSession, editor);
  const revoked = gate(storage, approved, false);
  await revoked.ready;
  assert.equal(revoked.opened[0].adminSession, null);
});

test("network failure stays locked without discarding sessions, server revocation clears both", async () => {
  const storage = await savedBrowser();
  for (const outcome of [{ error: {} }, { data: { ok: false } }]) {
    const page = gate(storage, outcome);
    await page.ready;
    assert.ok(page.locked());
    assert.equal(page.opened.length, 0);
    assert.deepEqual(page.calls, ["king_resume_view_session"]);
    assert.equal(storage.size, outcome.error ? 2 : 0);
  }
});

test("editor logout keeps viewing, manual lock clears King only", async () => {
  const storage = await savedBrowser();
  storage.set("queen", "unrelated");
  const page = gate(storage);
  await page.ready;
  await page.opened[0].signOutEditor();
  assert.ok(storage.has(savedKey));
  assert.ok(!storage.has(editorKey));
  const reopened = gate(storage);
  await reopened.ready;
  assert.equal(reopened.opened[0].adminSession, null);
  await reopened.events.click();
  assert.ok(reopened.locked());
  assert.equal(reopened.calls.at(-1), "king_end_view_session");
  assert.deepEqual([...storage], [["queen", "unrelated"]]);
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
