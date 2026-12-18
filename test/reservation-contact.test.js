const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function setup() {
  const elements = {};
  const element = () => ({
    elements: {}, addEventListener() {}, querySelector: element
  });
  const window = { addEventListener() {}, setInterval(fn) { this.tick = fn; } };
  const document = {
    body: { insertAdjacentHTML() {} }, addEventListener() {},
    getElementById: id => elements[id] ??= element()
  };
  const context = vm.createContext({ document, window });
  vm.runInContext(fs.readFileSync(require.resolve("../js/reservation-ui"), "utf8"), context);
  return { window, document, ...window.ReservationUI };
}

const guest = {
  id: "test", key: "test", name: "Test", branchKey: "downtown", branch: "Downtown",
  phone: "4165550101", people: "4 guests", date: "2099-06-15", time: "8:00 PM"
};

test("message history stays distinct from reservation acknowledgement and phone bookings", () => {
  const { renderReservationCard: render } = setup();
  assert.match(render({ ...guest, messageSent: false, alertStatus: "confirmed" }), /문자 미발송/);
  assert.match(render({ ...guest, messageSent: null }), /발송 미확인/);
  assert.match(render({ ...guest, messageSent: true }), /답장 대기/);
  assert.match(render({ ...guest, replied: true }), /답장 받음/);
  const phone = render({ ...guest, phoneBooking: true, date: "2020-01-01" });
  assert.match(phone, /전화 예약/);
  assert.doesNotMatch(phone, /data-reply|답장 없음/);
  assert.doesNotMatch(render({ ...guest, status: "removed" }), /data-reply/);
});

test("Toronto service day changes at 06:00 including DST and after-midnight reservations", () => {
  const { businessDate, renderReservationCard: render } = setup();
  assert.equal(businessDate(new Date("2026-03-08T09:59:59Z")), "2026-03-07");
  assert.equal(businessDate(new Date("2026-03-08T10:00:00Z")), "2026-03-08");
  assert.equal(businessDate(new Date("2026-11-01T10:59:59Z")), "2026-10-31");
  assert.equal(businessDate(new Date("2026-11-01T11:00:00Z")), "2026-11-01");
  for (const time of ["12:00 AM", "12:30 AM", "1:00 AM"]) {
    const html = render({ ...guest, time, date: "2020-01-01", messageSent: true });
    assert.match(html, /data-service="2019-12-31"/);
    assert.match(html, /data-overdue/);
    assert.match(html, /답장 없음/);
  }
  assert.match(render({ ...guest, date: "2020-01-01", messageSent: false }), /답장 없음.*문자 미발송/);
  assert.doesNotMatch(render({ ...guest, date: "2020-01-01", replied: true }), /답장 없음/);
});

test("an open card updates on rollover without a new dashboard revision", () => {
  const { window, document } = setup();
  const button = { dataset: { service: "2020-01-01", contact: "waiting" }, setAttribute(key) { this[key] = true; } };
  document.querySelectorAll = () => [button];
  window.tick();
  assert.equal(button["data-overdue"], true);
  assert.match(button.innerHTML, /답장 없음/);
});
