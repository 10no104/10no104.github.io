const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function setup() {
  const reports = [];
  const events = {};
  const on = (event, fn) => { events[event] = fn; };
  const window = { navigator: { onLine: true }, addEventListener: on, ehwaReportError: operation => reports.push(operation) };
  const button = { addEventListener: (_, cb) => { button.click = cb; } };
  const message = {};
  const notice = { querySelector: selector => selector === "button" ? button : message };
  const list = [];
  const context = vm.createContext({
    window, document: { addEventListener: on, getElementById: () => notice }, AbortController, DOMException,
    setTimeout: (callback, delay) => setTimeout(callback, delay === 7000 ? 50 : 0), clearTimeout
  });
  vm.runInContext(fs.readFileSync(require.resolve("../../js/menu-loader"), "utf8"), context);
  const start = (read, backup) => window.MenuLoader.start({ read, backup, render: items => list.push(items) });
  return { reports, notice, button, message, list, start, events, document: context.document, navigator: window.navigator };
}

test("a transient failure recovers without switching menus or generating an alert", async () => {
  const { start, list, reports, notice } = setup();
  let reads = 0;
  await start(async () => {
    if (++reads === 1) throw new TypeError("interrupted");
    return ["live"];
  });
  assert.equal(reads, 2);
  assert.deepEqual(list, [["live"]]);
  assert.equal(notice.hidden, true);
  assert.deepEqual(reports, []);
});

test("a brief mobile handoff can interrupt two reads without making the menu unavailable", async () => {
  const { start, list, reports, events } = setup();
  let reads = 0;
  await start(async () => {
    if (++reads < 3) throw new TypeError("interrupted");
    return ["live"];
  });
  await events.online();
  await events.visibilitychange();
  assert.equal(reads, 3);
  assert.deepEqual(list, [["live"]]);
  assert.deepEqual(reports, []);
});

test("resume only the missing menu when a hidden or offline guest returns", async () => {
  const { start, list, reports, events, document, navigator, button } = setup();
  let reads = 0;
  document.hidden = true;
  await start(async () => {
    if (++reads === 1) {
      navigator.onLine = false;
      throw new TypeError("disconnected");
    }
    return ["live"];
  }, () => assert.fail("no fallback while offline"));
  await events.pageshow();
  assert.equal(reads, 0);
  document.hidden = false;
  await events.visibilitychange();
  assert.equal(reads, 1);
  assert.equal(button.hidden, false);
  assert.deepEqual(reports, []);
  assert.deepEqual(list, []);
  navigator.onLine = true;
  await Promise.all([events.online(), events.pageshow(), button.click()]);
  assert.equal(reads, 2);
  assert.deepEqual(list, [["live"]]);
});

test("exhausted reads recover after reconnect, with no automatic retry on access denied", async () => {
  for (const [error, attempts, recover] of [
    [new TypeError("interrupted"), 3, true],
    [Object.assign(new Error(), { status: 503 }), 2, true],
    [Object.assign(new Error(), { status: 403 }), 1, false]
  ]) {
    const { start, events, list, reports } = setup();
    let reads = 0;
    await start(async () => {
      if (++reads <= attempts) throw error;
      return ["live"];
    });
    assert.equal(reads, attempts);
    assert.deepEqual(reports, ["menu-unavailable"]);
    await events.online();
    assert.deepEqual(list, recover ? [["live"]] : []);
    assert.equal(reads, attempts + Number(recover));
  }
});

test("backup is labeled and manual retry can return to live data", async () => {
  const { start, list, button, message, notice } = setup();
  let online = false;
  await start(async () => {
    if (!online) throw new TypeError("offline");
    return ["live"];
  }, async () => ["backup"]);
  assert.match(message.textContent, /backup menu/);
  assert.equal(button.hidden, false);
  online = true;
  await Promise.all([button.click(), button.click()]);
  assert.deepEqual(list, [["backup"], ["live"]]);
  assert.equal(notice.hidden, true);
});

test("failed or empty backup and a QR timeout never render sample items", async () => {
  for (const backup of [undefined, async () => [], async () => { throw new Error("missing"); }]) {
    const { start, list, reports, notice, button } = setup();
    let attempts = 0;
    await start(signal => new Promise((resolve, reject) => {
      attempts++;
      signal.addEventListener("abort", () => reject(signal.reason));
    }), backup);
    assert.equal(attempts, 2);
    assert.deepEqual(list, []);
    assert.equal(notice.hidden || button.hidden, false);
    assert.equal(reports.at(-1), "menu-unavailable");
  }
});
