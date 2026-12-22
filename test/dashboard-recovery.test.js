const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const script = name => fs.readFileSync(require.resolve("../js/" + name), "utf8");

function setup(replies, replacement = "new") {
  const calls = [];
  const elements = {};
  const document = {
    title: "Queen",
    getElementById: id => elements[id] ??= { addEventListener() {}, focus() {} },
    querySelector: () => ({}), querySelectorAll: () => []
  };
  const window = {
    clearInterval: id => calls.push("clear " + id),
    location: { reload: () => calls.push("reload") }
  };
  const context = vm.createContext({
    window, document, QR_STORE: "uptown", QR_STORE_LABEL: "Uptown", state: { reservationRefreshHandle: 7 },
    stopDiningRealtime() {}, stopOrderAlarm() {}, setOrderEditMode() {},
    ReservationAPI: {
      watch: () => () => calls.push("unsubscribe"),
      dashboard: () => ({
        clear: () => calls.push("clear cache"),
        async read(token) {
          calls.push(token);
          const reply = replies.shift();
          if (reply instanceof Error) throw reply;
          if (reply) throw Object.assign(new Error("denied"), { status: reply, denied: true });
          return { rows: [1] };
        }
      })
    },
    reset: () => calls.push("reset"),
    renew: async () => {
      calls.push("renew");
      if (replacement) vm.runInContext("staffSession = {access_token:'new'}", context);
      return replacement;
    }
  });
  vm.runInContext(script("queen-reservations"), context);
  const queen = script("dining-queen");
  vm.runInContext(queen.slice(0, queen.indexOf("async function initializeStaffAuth")), context);
  const board = vm.runInContext(`
    staffSession = { access_token: "old" };
    staffAppStarted = true;
    const queenReservations = bindQueenReservations({
      state, branch: "uptown", refresh() {}, reset, renewToken: renew,
      staffToken: () => staffLocked ? null : staffSession?.access_token,
      onDenied: lockStaffDashboard
    });
    queenReservations.watch({});
    queenReservations;
  `, context);
  return { calls, elements, board, context };
}

test("Queen retries a read once after token renewal", async () => {
  const { board, calls } = setup([401, 0]);
  assert.deepEqual(await board.fetchRows(), [1]);
  assert.deepEqual(calls, ["old", "renew", "new"]);
});

test("Queen stops polling and clears staff data until PIN login on a definitive denial", async () => {
  for (const [responses, replacement] of [[[403], "new"], [[401, 403], "new"], [[401], null]]) {
    const { board, calls, elements, context } = setup(responses, replacement);
    await assert.rejects(board.fetchRows(), /denied/);
    assert.equal(elements.staffAuthGate.hidden, false);
    assert.equal(board.token(), null);
    assert.deepEqual(calls.slice(-4), ["clear 7", "unsubscribe", "clear cache", "reset"]);
    const count = calls.length;
    await board.fetchRows();
    assert.equal(calls.length, count);
    await context.startAuthorizedAdmin();
    assert.equal(calls.at(-1), "reload");
  }
});

test("Queen retains its session after a network interruption", async () => {
  const { board, calls } = setup([new TypeError("offline"), 0]);
  await assert.rejects(board.fetchRows(), /offline/);
  assert.deepEqual(await board.fetchRows(), [1]);
  assert.deepEqual(calls, ["old", "old"]);
});
