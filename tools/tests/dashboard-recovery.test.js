const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const script = name => fs.readFileSync(require.resolve("../../js/" + name), "utf8");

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
    navigator: { onLine: true }, setTimeout: callback => callback(),
    window, document, QR_STORE: "uptown", QR_STORE_LABEL: "Uptown",
    state: { reservationRefreshHandle: 7, staffOrderDrafts: new Map([[1, {}]]) },
    stopDiningRealtime() {}, stopOrderAlarm() {}, setOrderEditMode() {},
    ReservationAPI: {
      watch: () => () => calls.push("unsubscribe"),
      dashboard: () => ({
        clear: () => calls.push("clear cache"),
        invalidate: () => calls.push("invalidate"),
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
    assert.equal(context.state.staffOrderDrafts.size, 0);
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
  const { board, calls, context } = setup([new TypeError("offline"), 0]);
  context.navigator.onLine = false;
  await assert.rejects(board.fetchRows(), /offline/);
  context.navigator.onLine = true;
  assert.deepEqual(await board.fetchRows(), [1]);
  assert.deepEqual(calls, ["old", "old"]);
});

test("Queen retries one interrupted list read while online, without retrying a write", async () => {
  const error = new TypeError("Failed to fetch");
  const { board, calls, context } = setup([error, 0, error, error]);
  assert.deepEqual(await board.fetchRows(), [1]);
  await assert.rejects(board.fetchRows(), /Failed to fetch/);
  context.ReservationAPI.staff = async () => { calls.push("write"); throw error; };
  context.queenMessage = () => {};
  assert.equal(await board.commit("create", null, {}), false);
  assert.deepEqual(calls, ["old", "old", "old", "old", "write"]);
});

test("Queen stops retrying a reservation read when offline or signed out", async () => {
  for (const offline of [true, false]) {
    const { board, calls, context } = setup([new TypeError("Failed to fetch"), 0]);
    context.navigator.onLine = !offline;
    context.setTimeout = done => {
      vm.runInContext("staffSession = null", context);
      done();
    };
    await assert.rejects(board.fetchRows(), /Failed to fetch/);
    assert.deepEqual(calls, ["old"]);
  }
});

test("a saved reservation stays saved if the following list refresh fails", async () => {
  const { board, calls, context } = setup([new Error("offline"), 0]);
  context.ReservationAPI.staff = async () => {
    calls.push("write");
    return { saved: true };
  };
  context.queenMessage = title => calls.push(title);
  assert.equal(await board.commit("create", null, {}), true);
  assert.equal(board.isSaving(), false);
  assert.deepEqual(await board.fetchRows(), [1]);
  assert.deepEqual(calls, ["write", "old", "invalidate", "예약 저장 완료", "old"]);
});

test("the Queen reset clears every reservation overlay and requests a fresh PIN", () => {
  const { context, elements, calls } = setup([]);
  const queen = script("dining-queen");
  const start = queen.indexOf("const queenReservations = bindQueenReservations(");
  const binding = queen.slice(start, queen.indexOf("\n});", start) + 4);
  elements.reservationEditor.close = () => calls.push("editor");
  Object.assign(context, {
    performAutoRefresh() {}, openTableAssignmentModal() {}, openRemoveConfirm() {},
    syncReservations() {}, syncPendingFeedbackQueue() {}, renderReservations() {},
    showReservationStatus: text => calls.push(text),
    closeTableAssignmentPicker: () => calls.push("tables"),
    closeRemoveConfirm: () => calls.push("remove")
  });
  vm.runInContext(`{ ${binding} queenReservations.stop(); }`, context);
  assert.deepEqual(calls, ["clear cache", "로그인 필요", "editor", "tables", "remove"]);
  assert.equal(context.state.reservationsLoaded, false);
});

function integratedBoard(statuses) {
  const { context, calls } = setup([]);
  const reported = [];
  const session = { access_token: "persisted", expires_at: Date.now()/1000 + 600 };
  context.client = { auth: {
    async getSession() { return { data: { session } }; },
    async refreshSession() {
      calls.push("refresh");
      return { data: { session: { ...session, access_token: "renewed", expires_at: Date.now()/1000 + 600 } } };
    }
  } };
  context.window.ehwaReportError = (op, err) => reported.push([op, err.status]);
  context.AbortSignal = AbortSignal;
  context.fetch = async (_url, init) => {
    calls.push(init.headers.Authorization);
    const status = statuses.shift();
    if (status instanceof Error) throw status;
    if (status === 401) return new Response("<html>expired</html>", { status });
    if (status !== 200) return Response.json({ code: "42501" }, { status });
    return Response.json({ revision: 1, rows: [], tables: [] });
  };
  vm.runInContext(script("reservation-api"), context);
  context.ReservationAPI = context.window.ReservationAPI;
  const board = vm.runInContext(`
    staffSupabaseClient = client;
    bindQueenReservations({
      state, branch: "uptown", reset, currentToken: currentStaffToken, renewToken: renewStaffToken,
      staffToken: () => staffLocked ? null : staffSession?.access_token, onDenied: lockStaffDashboard
    })
  `, context);
  return { context, calls, reported, session, board };
}

test("a resumed Queen reads persisted credentials and reports only an exhausted dashboard read", async () => {
  for (const first of [401, new TypeError("network")]) {
    const { board, reported, calls } = integratedBoard([first, 200]);
    assert.equal((await board.fetchRows()).length, 0);
    assert.deepEqual(reported, []);
    assert.deepEqual(calls, first === 401 ? ["Bearer persisted", "refresh", "Bearer renewed"] :
      ["Bearer persisted", "Bearer persisted"]);
  }
  const { board, calls, reported } = integratedBoard([401, 403]);
  await assert.rejects(board.fetchRows(), err => err.status === 403);
  assert.equal(board.token(), null);
  assert.equal(calls.filter(x => x === "refresh").length, 1);
  assert.deepEqual(reported, [["reservation-dashboard", 403]]);
});

test("simultaneous reads share near-expiry renewal, and no write is replayed", async () => {
  const { board, calls, session, context, reported } = integratedBoard([200, 200, new TypeError("network")]);
  session.expires_at = Date.now()/1000 + 10;
  await Promise.all([board.fetchRows(), board.fetchRows()]);
  assert.deepEqual(calls, ["refresh", "Bearer renewed", "Bearer renewed"]);
  context.queenMessage = () => {};
  session.access_token = "current";
  session.expires_at += 600;
  assert.equal(await board.commit("create", null, {}), false);
  assert.equal(calls.at(-1), "Bearer current");
  assert.equal(calls.length, 4);
  assert.deepEqual(reported, [["reservation-staff", undefined]]);
});

test("a temporary staff check failure retains access, a rejected PIN or changed token cannot authorize a call", async () => {
  const { board, context } = integratedBoard([503, 403]);
  vm.runInContext(script("dining-staff"), context);
  await assert.rejects(context.requireStaffSession(), err => err.status === 503);
  assert.equal(board.token(), "persisted");
  const check = context.verifyDiningAdmin;
  context.verifyDiningAdmin = async () => {
    vm.runInContext('staffSession = {access_token:"changed"}', context);
    return true;
  };
  await assert.rejects(context.requireStaffSession(), /Session changed/);
  assert.equal(board.token(), "changed");
  context.verifyDiningAdmin = check;
  await assert.rejects(context.requireStaffSession(), /Session changed/);
  assert.equal(board.token(), null);
});

test("new PIN session is revoked on failed verification", async () => {
  const { context, calls } = integratedBoard([200, 503]);
  vm.runInContext(script("dining-staff"), context);
  const client = {
    auth: {
      verifyOtp: async () => ({ data: { session: { access_token: "test" } } }),
      signOut: async ({ scope }) => calls.push(scope)
    },
    async rpc(name) { calls.push(name); return { data: { ok: true } }; }
  };
  await assert.rejects(context.loginDiningStaff(client, "fixture", "Queen"), err => err.status === 503);
  assert.deepEqual(calls.slice(-2), ["end_dining_staff_session", "local"]);
});
