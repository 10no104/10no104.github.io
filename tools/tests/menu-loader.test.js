const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function setup() {
  const reports = [];
  const window = { ehwaReportError: operation => reports.push(operation) };
  const button = { addEventListener: (_, cb) => { button.click = cb; } };
  const message = {};
  const notice = { querySelector: selector => selector === "button" ? button : message };
  const list = [];
  const context = vm.createContext({
    window, document: { getElementById: () => notice }, AbortController, DOMException,
    setTimeout: (callback, delay) => setTimeout(callback, delay === 500 ? 0 : 50), clearTimeout
  });
  vm.runInContext(fs.readFileSync(require.resolve("../../js/menu-loader"), "utf8"), context);
  const start = (read, backup) => window.MenuLoader.start({ read, backup, render: items => list.push(items) });
  return { reports, notice, button, message, list, start };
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
