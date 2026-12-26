const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function setup() {
  const requests = [];
  const replies = [];
  const window = {};
  let now = 100000;
  const fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const reply = await replies.shift();
    if (reply instanceof Error) throw reply;
    if (reply?.code) return { ok: false, status: 404, text: async () => JSON.stringify(reply) };
    return { ok: true, text: async () => JSON.stringify(reply) };
  };
  const code = fs.readFileSync(path.join(__dirname, "../../js/reservation-api.js"), "utf8");
  vm.runInNewContext(code, { window, fetch, Date: { now: () => now }, AbortSignal, setTimeout, clearTimeout });
  const api = window.ReservationAPI;
  return { api, board: api.dashboard("downtown"), replies, requests, advance: ms => { now += ms; } };
}

test("Trash needs the full snapshot once even if the revision has not changed", async () => {
  const { board, replies, requests } = setup();
  const current = { revision: 1, rows: [{ id: "a" }], review: [{ id: "held" }], expiryDelayMs: null };
  replies.push(current, null, { ...current, rows: [...current.rows, { id: "removed" }] },
    null, { ...current, revision: 2 });
  const active = await board.read("session", null, false);
  assert.equal(active.rows.length, 2);
  assert.equal(active.expiryCheckAt, Infinity);
  assert.equal(await board.read("session", null, false), active);
  const full = await board.read("session", null, true);
  assert.equal(full.rows.length, 3);
  assert.equal(await board.read("session", null, true), full);
  assert.equal((await board.read("session", null, false)).rows.length, 2);
  assert.equal(board.hasHistory(), false);
  assert.deepEqual(requests.map(r => [r.p_revision, r.p_include_history ?? true]),
    [[null, false], [1, false], [null, true], [1, true], [1, false]]);
});

test("an old schema falls back once without retrying authorization failures", async () => {
  const { board, replies, requests } = setup();
  replies.push({ code: "PGRST202" }, { revision: 5, rows: [] }, null);
  await board.read("session", null, false);
  await board.read("session", null, false);
  assert.equal(board.hasHistory(), true);
  assert.deepEqual(requests.map(r => r.p_include_history), [false, undefined, undefined]);
  const blocked = setup();
  blocked.replies.push({ code: "42501", message: "denied" });
  await assert.rejects(blocked.board.read("session", null, false), /denied/);
  assert.equal(blocked.requests.length, 1);
});

test("a failed read or a change during a poll must not defer the next check", async () => {
  const { board, replies, advance } = setup();
  replies.push({ revision: 1, rows: [], expiryDelayMs: 2000 }, null, new Error("offline"), null, null);
  const snapshot = await board.read("session", null, false);
  assert.equal(snapshot.expiryCheckAt, 102000);
  advance(29999);
  assert.equal(board.recentlyChecked(), true);
  advance(1);
  assert.equal(board.recentlyChecked(), false);
  await board.read("session", null, false);
  await assert.rejects(board.read("session", null, false), /offline/);
  assert.equal(board.recentlyChecked(), false);
  const pending = board.read("session", null, false);
  board.invalidate();
  await pending;
  assert.equal(board.recentlyChecked(), false);
  const stale = board.read("session", null, false);
  board.clear();
  await assert.rejects(stale, /Session changed/);
});

test("all reservation channels and the socket must be live to reduce polling", () => {
  const { api } = setup();
  let connected = true;
  const statuses = [];
  const client = {
    realtime: { isConnected: () => connected },
    channel: () => ({ on() { return this; }, subscribe(cb) { statuses.push(cb); return this; } }),
    removeChannel() {}
  };
  const stop = api.watch(client, ["downtown", "uptown"], () => {});
  assert.equal(stop.connected(), false);
  statuses[0]("SUBSCRIBED");
  assert.equal(stop.connected(), false);
  statuses[1]("SUBSCRIBED");
  assert.equal(stop.connected(), true);
  connected = false;
  assert.equal(stop.connected(), false);
  connected = true;
  statuses[0]("CHANNEL_ERROR");
  assert.equal(stop.connected(), false);
  statuses[0]("SUBSCRIBED");
  assert.equal(stop.connected(), true);
  stop();
  assert.equal(stop.connected(), false);
});
