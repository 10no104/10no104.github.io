const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function setup(instant) {
  const elements = {};
  const element = () => ({
    elements: { date: {}, guestName: {}, phone: {}, location: {}, notes: {} },
    children: [], addEventListener() {}, querySelector: element, setAttribute() {}, showModal() {},
    append(...nodes) { this.children.push(...nodes); },
    appendChild(child) { this.append(child); },
    replaceChildren(...nodes) { this.children = nodes; },
    get childElementCount() { return this.children.filter(node => typeof node === "object").length; }
  });
  const window = { addEventListener() {}, setInterval(fn) { this.tick = fn; } };
  const document = {
    createElement: element, body: { insertAdjacentHTML() {} }, addEventListener() {},
    getElementById: id => elements[id] ??= element()
  };
  class Clock extends Date {
    constructor(...args) {
      super(...(args.length || !instant ? args : [instant]));
    }
  }
  const context = vm.createContext({ document, window, Date: Clock });
  vm.runInContext(fs.readFileSync(require.resolve("../../js/reservation-ui"), "utf8"), context);
  return { context, window, document, setTime(value) { instant = value; }, ...window.ReservationUI };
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

test("Toronto service day changes at 03:00 including DST and after-midnight reservations", () => {
  const { businessDate, renderReservationCard: render } = setup();
  assert.equal(businessDate(new Date("2026-03-08T06:59:59Z")), "2026-03-07");
  assert.equal(businessDate(new Date("2026-03-08T07:00:00Z")), "2026-03-08");
  assert.equal(businessDate(new Date("2026-11-01T07:59:59Z")), "2026-10-31");
  assert.equal(businessDate(new Date("2026-11-01T08:00:00Z")), "2026-11-01");
  for (const time of ["12:00 AM", "12:30 AM", "1:00 AM", "2:59 AM"]) {
    const html = render({ ...guest, time, date: "2020-01-01", messageSent: true });
    assert.match(html, /data-service="2019-12-31"/);
    assert.match(html, /data-overdue/);
    assert.match(html, /답장 없음/);
  }
  assert.match(render({ ...guest, date: "2020-01-01", messageSent: false }), /답장 없음.*문자 미발송/);
  assert.doesNotMatch(render({ ...guest, date: "2020-01-01", replied: true }), /답장 없음/);
});

test("the 17:00 reply deadline is independent of the 03:00 filter rollover and QR cutoff", () => {
  const { window, document, renderReservationCard, setTime, onServiceDayChange, calendarDate } = setup("2026-12-18T11:00:00Z");
  const late = { ...guest, date: "2026-12-19", time: "12:30 AM", messageSent: true };
  assert.equal(calendarDate("2026-12-18", late.time), late.date);
  assert.match(renderReservationCard(late), /답장 대기/);
  const button = { dataset: { service: "2026-12-18", contact: "waiting" }, setAttribute(key) { this[key] = true; } };
  document.querySelectorAll = () => [button];
  const rollovers = [];
  onServiceDayChange((today, previous) => rollovers.push([today, previous]));
  setTime("2026-12-18T21:59:59Z");
  window.tick();
  assert.equal(button["data-overdue"], undefined);
  setTime("2026-12-18T22:00:00Z");
  window.tick();
  assert.equal(button["data-overdue"], true);
  assert.match(button.innerHTML, /답장 없음.*발송 완료/);
  assert.match(renderReservationCard(late), /답장 없음/);
  setTime("2026-12-19T07:59:59Z");
  window.tick();
  assert.match(renderReservationCard(late), /답장 없음/);
  assert.deepEqual(rollovers, []);
  setTime("2026-12-19T08:00:00Z");
  window.tick();
  assert.deepEqual(rollovers, [["2026-12-19", "2026-12-18"]]);
  assert.match(renderReservationCard({ ...late, time: "8:00 PM" }), /답장 대기/);
});

test("each tap advances one step, including overdue bookings, without a picker", () => {
  const { toggleContactStatus, renderReservationCard } = setup("2026-06-15T21:00:00Z");
  const item = { ...guest, date: "2026-06-15", messageSent: false };
  const actions = [];
  const tap = row => toggleContactStatus(row, action => actions.push(action));
  assert.match(renderReservationCard(item), /답장 없음.*문자 미발송/);
  assert.doesNotMatch(renderReservationCard(item), /aria-haspopup="dialog"/);
  tap(item);
  tap({ ...item, messageSent: true });
  tap({ ...item, messageSent: true, replied: true });
  tap({ ...item, phoneBooking: true });
  tap({ ...item, status: "removed" });
  assert.deepEqual(actions, ["message_sent", "message_replied", "message_unsent"]);
});

test("the edit preview shows only saved content timestamps in Toronto time", () => {
  const { document, openReservationEditor, renderReservationCard } = setup("2026-12-19T10:00:00Z");
  const preview = document.getElementById("reservationEditPreview");
  const item = { ...guest, timestamp: "2026-12-19T01:02:03.000Z" };
  openReservationEditor(item);
  assert.equal(preview.children.length, 1);
  assert.equal(preview.children[0].children[0], "예약 생성");
  assert.equal(preview.children[0].children[1].textContent, "2026-12-18 20:02:03");
  item.detailsEditedAt = "2027-06-17T04:34:56.765123Z";
  openReservationEditor(item);
  assert.equal(preview.children.length, 2);
  assert.equal(preview.children[1].children[0], "마지막 수정");
  assert.equal(preview.children[1].children[1].textContent, "2027-06-17 00:34:56");
  assert.doesNotMatch(renderReservationCard(item), /예약 생성|마지막 수정/);
  openReservationEditor({ ...item, time: "12:30 AM", alertStatus: "pending" });
  assert.match(preview.children.at(-1), /다음 날.*저장 시 예약 확인/);
  openReservationEditor({ date: guest.date, time: guest.time });
  assert.equal(preview.children[0], "예약 일시 ");
  assert.equal(preview.children[1].textContent, guest.date + " " + guest.time);
});

test("list failure after a confirmed reservation change never invites a duplicate write", async () => {
  const { context, writeReservation } = setup();
  let writes = 0;
  const error = new TypeError("network");
  const args = { item: guest, operation: "edit", accessToken: "test", readRows: async () => { throw error; } };
  context.ReservationAPI = { staff: async () => { writes++; return { saved: true }; } };
  const result = await writeReservation(args);
  assert.equal(writes, 1);
  assert.equal(result.applied, true);
  assert.equal(result.refreshError, error);
  context.ReservationAPI.staff = async () => { throw new Error("changed"); };
  assert.equal((await writeReservation(args)).applied, false);
  context.ReservationAPI.staff = async () => { throw error; };
  await assert.rejects(writeReservation(args), /network/);
});
