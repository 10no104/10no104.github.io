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

function view(state) {
  const ReservationUI = { serviceDate: row => row.date };
  const ctx = vm.createContext({ state, ReservationUI });
  vm.runInContext(readFunction(ui, "contactStatus") + "\nReservationUI.contactStatus = contactStatus;", ctx);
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
      { ...base, id: "far", date: "2027-01-25", branchKey: "uptown" }
    ]
  };
}

test("the reply count spans all dates even when the regular list shows a single day", () => {
  const state = bookings();
  const lists = view(state);
  assert.deepEqual(lists.items, ["sent", "phone", "unknown", "done"]);
  assert.equal(lists.unansweredCount, 3);
  state.reservationUnanswered = true;
  state.reservationDate = "2026-12-30";
  assert.deepEqual(view(state), { items: ["sent", "later", "far"], unansweredCount: 3 });
  state.reservationBranch = "uptown";
  assert.deepEqual(view(state), { items: ["far"], unansweredCount: 1 });
});

test("mixed reply states stay in booking order after sending, and replies leave the list", () => {
  const state = bookings();
  state.reservationUnanswered = true;
  const later = state.reservations.find(row => row.id === "later");
  const before = view(state);
  assert.deepEqual(before.items, ["sent", "later", "far"]);
  later.messageSent = true;
  assert.deepEqual(view(state), before);
  later.replied = true;
  assert.deepEqual(view(state), { items: ["sent", "far"], unansweredCount: 2 });
  state.reservationUnanswered = false;
  state.reservationTrash = true;
  assert.deepEqual(view(state), { items: ["trash"], unansweredCount: 0 });
});
