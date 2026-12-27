const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const king = fs.readFileSync(require.resolve("../../js/king-admin"), "utf8");
const ui = fs.readFileSync(require.resolve("../../js/reservation-ui"), "utf8");

function readFunction(source, name) {
  const start = source.indexOf("  function " + name + "(");
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf("\n  }", start) + 4);
}

function view(state, today = "2026-12-26") {
  const ctx = vm.createContext({ state, businessDate: () => today });
  const helpers = ["toSafeDate", "addDays", "formatInputDate", "shiftReservationDate", "serviceDays", "contactStatus"];
  vm.runInContext(helpers.map(name => readFunction(ui, name)).join("\n"), ctx);
  ctx.ReservationUI = {
    serviceDate: row => ctx.shiftReservationDate(row.date, row.time, -1),
    serviceDays: ctx.serviceDays, contactStatus: ctx.contactStatus
  };
  vm.runInContext(readFunction(king, "reservationLists"), ctx);
  const { items, unansweredCount } = ctx.reservationLists();
  return { items: Array.from(items, row => row.id), unansweredCount };
}

function bookings() {
  const base = { branchKey: "downtown", date: "2026-12-26", messageSent: false };
  return {
    reservationBranch: "all", reservationDate: base.date, reservationTrash: false,
    reservations: [
      { ...base, id: "sent", messageSent: true },
      { ...base, id: "phone", phoneBooking: true },
      { ...base, id: "unknown", messageSent: null },
      { ...base, id: "done", replied: true },
      { ...base, id: "trash", status: "removed" },
      { ...base, id: "review", reviewReason: "form" },
      { ...base, id: "later", date: "2026-12-28" },
      { ...base, id: "last", date: "2027-01-08", branchKey: "uptown" }
    ]
  };
}

test("the 14-day reply count respects the selected branch, independently of the selected day", () => {
  const state = bookings();
  const lists = view(state);
  assert.deepEqual(lists.items, ["sent", "phone", "unknown", "done"]);
  assert.equal(lists.unansweredCount, 3);
  state.reservationUnanswered = true;
  state.reservationDate = "2026-12-30";
  assert.deepEqual(view(state), { items: ["sent", "later", "last"], unansweredCount: 3 });
  state.reservationBranch = "uptown";
  assert.deepEqual(view(state), { items: ["last"], unansweredCount: 1 });
});

test("both reply states use service dates 0 through 13, while All still shows earlier and later bookings", () => {
  const state = bookings();
  state.reservationDate = "all";
  const rows = [
    ["previous", "2026-12-26", "2:59 AM"],
    ["today", "2026-12-26", "6:00 PM"],
    ["lastNight", "2027-01-09", "12:30 AM"],
    ["twoWeeks", "2027-01-09", "3:00 AM"],
    ["later", "2027-02-05", "7:00 PM"]
  ];
  for (const messageSent of [false, true]) {
    state.reservations = rows.map(([id, date, time]) => ({ id, date, time, messageSent }));
    state.reservationUnanswered = false;
    assert.deepEqual(view(state), { items: rows.map(([id]) => id), unansweredCount: 2 });
    state.reservationUnanswered = true;
    assert.deepEqual(view(state), { items: ["today", "lastNight"], unansweredCount: 2 });
    assert.deepEqual(view(state, "2026-12-27"), { items: ["lastNight", "twoWeeks"], unansweredCount: 2 });
  }
});

test("mixed reply states stay in booking order after sending, and replies leave the list", () => {
  const state = bookings();
  state.reservationUnanswered = true;
  const later = state.reservations.find(row => row.id === "later");
  const before = view(state);
  assert.deepEqual(before.items, ["sent", "later", "last"]);
  later.messageSent = true;
  assert.deepEqual(view(state), before);
  later.replied = true;
  assert.deepEqual(view(state), { items: ["sent", "last"], unansweredCount: 2 });
  state.reservationUnanswered = false;
  state.reservationTrash = true;
  assert.deepEqual(view(state), { items: ["trash"], unansweredCount: 0 });
});
