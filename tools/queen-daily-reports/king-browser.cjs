// Offline King detail test. Set CHROMIUM_PATH when Playwright's browser isn't installed.
const { chromium } = require("playwright");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const read = name => readFileSync(join(__dirname, "../..", name), "utf8");

test("King mobile – branch details, date navigation, empty reports and cleanup", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: "Asia/Seoul", viewport: { width: 360, height: 640 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.abort());
  await page.setContent(read("king.html").replace(/<script[^>]*><\/script>|<link[^>]*>|<img[^>]*>/g, ""));
  for (const file of ["css/global.css", "css/king-status.css"]) await page.addStyleTag({ content: read(file) });
  await page.addScriptTag({ content: read("js/king-status.js") });
  await page.evaluate(() => {
    document.documentElement.removeAttribute("data-king-locked");
    for (const el of document.querySelectorAll("#kingPinGate, .topbar, .admin-tabs")) el.remove();
    document.querySelector(".admin-section.is-active").classList.remove("is-active");
    document.querySelector("#statusAdminPanel").classList.add("is-active");
    const branches = [{ key: "downtown", label: "다운타운" }, { key: "uptown", label: "업타운" }];
    window.calls = [];
    const viewer = { rpc(name, args) {
      window.calls.push([name, args]);
      return { async abortSignal() {
        if (window.fail) return { error: { code: "42501" } };
        const today = "2027-01-01";
        const date = args.p_business_date || today;
        return { data: branches.map(({ key }, i) => ({
          branch: key, today, business_date: date, status: date === today ? "OPEN" : "HISTORY",
          active_tables: i ? 0 : 1, active_guests: i ? 0 : 3, party_count: i ? 0 : 1, guest_count: i ? 0 : 3,
          parties: i ? [] : [{ tables: ["B5"], guests: 3 }],
          total: i ? 0 : 40, paid: i ? 0 : 40, drink_total: i ? 0 : 40, food_total: 0, unclassified_total: 0,
          voids: i ? [] : [{ at: "2027-01-02T01:10:00Z", order_id: 99, table: "A2",
            name: "콜라", reason: "오입력", amount: 2, quantity: 1 }],
          visits: i ? [] : [{ at: "2027-01-01T01:10:00Z", tables: ["D7"], guests: 3 }],
          products: i ? [] : [
            { name: "참이슬", category: "Drink", unit: "병", quantity: 2, amount: 30 },
            { name: "제임슨", category: "Drink", unit: "샷", quantity: 1, amount: 10 }
          ],
          closing: i ? null : {
            closed_at: "2027-01-02T06:15:00Z", recorded_at: "2027-01-02T06:20:30Z",
            ...(date === today ? { void_notes: "콜라 중복", missing: "얼음", restocked: "물 2박스" } : {}),
            needs: "냅킨", notes: "메모 <img src=x>",
            shifts: [{ name: "지민", start: "2027-01-01T22:00:00Z", end: "2027-01-02T06:15:00Z" }]
          }
        })) };
      } };
    } };
    window.statusView = KingStatus.create(viewer, branches, "");
    window.statusView.setActive(true);
  });

  const cards = page.locator("#branchStatusCards .status-branch");
  const buttons = cards.locator(".status-detail");
  const dialog = page.locator("#branchStatusDetail");
  const cleared = async () => {
    await dialog.waitFor({ state: "hidden" });
    assert.doesNotMatch(await dialog.textContent(), /참이슬|지민|냅킨|B5|D7|다운타운|업타운/);
  };
  assert.equal(await buttons.count(), 2);
  await buttons.first().click();
  assert.equal(await cards.locator(".status-parties").count(), 0);
  assert.equal(await dialog.locator(".status-detail-body details[open]").count(), 4);
  assert.doesNotMatch(await cards.first().innerText(), /테이블별 인원|방문 내역|B5|D7/);
  assert.match(await dialog.locator(".status-parties").innerText(), /B5[\s\S]*3명/);
  const text = await dialog.innerText();
  for (const value of ["다운타운", "2027-01-01", "참이슬", "2병", "1샷", "지민", "익일 01:15", "01:20:30", "냅킨", "<img src=x>", "오입력"]) {
    assert.ok(text.includes(value), value);
  }
  assert.equal(await dialog.locator("img").count(), 0);
  const notes = () => dialog.locator(".status-closing .status-note").evaluateAll(rows =>
    rows.map(row => [row.querySelector("span").textContent, row.querySelector("b").textContent]));
  const original = [["더 있으면 좋은 것", "냅킨"], ["특이사항", "메모 <img src=x>"]];
  assert.deepEqual(await notes(), [
    ["보이드 메모", "콜라 중복"], ["없는 것", "얼음"], ["채운 것", "물 2박스"], ...original
  ]);
  for (const key of ["parties", "closing", "voids", "products"]) {
    const section = dialog.locator(".status-" + key);
    await section.locator("summary").click();
    await dialog.locator('[data-section="' + key + '"]').click();
    assert.ok(await section.evaluate(el => el.open && el.querySelector("summary") === document.activeElement));
    assert.ok(await section.locator("summary").evaluate(el => {
      const entry = el.getBoundingClientRect();
      const list = el.closest(".status-detail-body").getBoundingClientRect();
      return entry.top >= list.top - 1 && entry.bottom <= list.bottom + 1;
    }), key + " scrolled into view");
  }
  for (const [width, height] of [[320, 568], [360, 640], [1024, 600]]) {
    await page.setViewportSize({ width, height });
    assert.ok(await dialog.evaluate(el => {
      const box = el.getBoundingClientRect();
      const body = el.querySelector(".status-detail-body");
      return box.width <= innerWidth && box.height <= innerHeight && el.scrollWidth <= el.clientWidth
        && body.scrollWidth <= body.clientWidth && body.clientHeight > 0;
    }), "detail fits " + width);
  }
  await dialog.locator("[data-close]").click();
  await cleared();
  await buttons.last().click();
  assert.match(await dialog.innerText(), /업타운/);
  assert.equal(await dialog.locator(".status-no-records").count(), 4);
  assert.doesNotMatch(await dialog.innerText(), /참이슬|지민|냅킨/);
  await page.evaluate(() => document.querySelector("#branchStatusPrev").click());
  await cleared();
  await buttons.first().click();
  assert.match(await dialog.innerText(), /2026-12-31/);
  assert.deepEqual(await notes(), original);
  assert.equal(await cards.locator(".status-parties").count(), 0);
  assert.doesNotMatch(await cards.first().innerText(), /테이블별 인원|방문 내역|B5|D7/);
  assert.match(await dialog.locator(".status-parties").innerText(), /D7[\s\S]*3명/);
  assert.doesNotMatch(await dialog.innerText(), /B5/);
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["king_branch_status", { p_business_date: null }],
    ["king_branch_status", { p_business_date: "2026-12-31" }]
  ]);
  await page.evaluate(() => window.statusView.setActive(false));
  await cleared();
  await page.evaluate(() => window.statusView.setActive(true));
  await buttons.first().click();
  await page.evaluate(() => { window.fail = true; document.querySelector("#branchStatusRefresh").click(); });
  await page.waitForSelector("#branchStatusError:not([hidden])");
  await cleared();
  assert.deepEqual(errors, []);
});
