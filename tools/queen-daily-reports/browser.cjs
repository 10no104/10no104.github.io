// Offline integration test. Requires Playwright, PGlite and a local Chromium.
// Set CHROMIUM_PATH when the Playwright browser isn't installed.
const { chromium } = require("playwright");
const { PGlite } = require("@electric-sql/pglite");
const { setup, seed } = require("./verify.cjs");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const read = name => readFileSync(join(__dirname, "../..", name), "utf8");

test("Queen tablet – record prior receipts, save notes while seated and finish after checkout", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await setup(db);
  await db.exec(seed);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  t.after(() => browser.close());
  const errors = [];
  const writes = [];
  const rpc = {
    get_current_dining_business_day: ["p_branch"],
    review_dining_business_day: ["p_branch"],
    open_dining_day_with_payments: ["p_branch","p_business_date","p_previous_days","p_menu_available","p_payments"],
    save_queen_closing: ["p_branch","p_business_day_id","p_revision","p_report","p_finalize"]
  };
  async function openPage(branch) {
    const page = await browser.newPage({ timezoneId:"Asia/Seoul", viewport:{ width:360, height:660 } });
    page.setDefaultTimeout(4500);
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => route.abort());
    await page.exposeFunction("fixtureRpc", async (name, args) => {
      const params = rpc[name];
      assert.ok(params && Object.hasOwn(rpc, name));
      assert.deepEqual(Object.keys(args).sort(), [...params].sort());
      if (params.length > 1) writes.push(args);
      const sql = "select public." + name + "(" + params.map((_, i) => "$" + (i+1)) + ") result";
      const values = params.map(p => typeof args[p] === "object" ? JSON.stringify(args[p]) : args[p]);
      return (await db.query(sql, values)).rows[0].result;
    });
    const html = read(branch + "/queen.html");
    await page.setContent(html.replace(/<script[^>]*><\/script>|<link[^>]*>|<img[^>]*>/g, ""));
    for (const [, file] of html.matchAll(/href="\.\.\/(css\/[^?"]+\.css)/g))
      await page.addStyleTag({ content: read(file) });
    for (const [, file] of html.matchAll(/src="\.\.\/(js\/[^?"]+\.js)/g)) {
      if (file === "js/error-monitor.js") continue;
      await page.addScriptTag({ content: read(file).replace("\ninitializeStaffAuth();","") });
    }
    await page.evaluate(async () => {
      document.getElementById("staffAuthGate").hidden = true;
      document.getElementById("shiftStartGate").hidden = true;
      callQueenDiningRpc = window.fixtureRpc;
      refreshDiningRequests = loadDiningStaffMenu = async () => {};
      state.menuLanguage = "ko";
      await refreshBusinessDay();
    });
    return page;
  }
  const down = await openPage("downtown");
  await down.click("#businessDayButton");
  for (const [id, method] of [[11,"card"],[12,"cash"]]) {
    assert.ok(await down.isDisabled(".queen-opening .is-primary"));
    await down.selectOption('[data-review-payment="' + id + '"]', method);
  }
  assert.equal(await down.locator('.opening-menu input[value="no"]:checked').count(), 2);
  await down.click(".queen-opening .is-primary");
  assert.equal(writes.length, 0);
  await down.click(".queen-message [data-dismiss]");
  await down.click(".queen-opening .is-primary");
  await down.click(".queen-message .is-primary");
  await down.waitForSelector('#businessDayButton[data-state="open"]');
  assert.equal(writes.length, 1);
  await down.close();

  await db.exec("set test.branch='uptown'");
  const page = await openPage("uptown");
  await page.click("#businessDayButton");
  await page.waitForSelector(".queen-close");
  assert.ok(await page.isDisabled("[data-final]"));
  const text = await page.innerText(".queen-close");
  assert.match(text, /참이슬 × 2/);
  assert.match(text, /콜라/);
  assert.doesNotMatch(text, /매출|\$|22\.60|revenue/i);
  for (const [width, height] of [[320,568],[360,640],[640,300],[1024,600],[1280,800]]) {
    await page.setViewportSize({ width, height });
    const fits = await page.evaluate(() => {
      const dialog = document.querySelector(".queen-close");
      const body = dialog.querySelector(".qc-body");
      return dialog.scrollWidth <= dialog.clientWidth && body.scrollWidth <= body.clientWidth
        && body.clientHeight > 0 && dialog.querySelector("[data-final]").getBoundingClientRect().bottom <= innerHeight;
    });
    assert.ok(fits, "Dialog at " + width + "×" + height);
  }
  await page.fill("[data-needs]", "얼음 2봉\n냅킨");
  await page.fill("[data-notes]", "창가 분실물 <img src=x>");
  await page.fill("[data-name]", "Lee");
  await page.fill("[data-start]", "17:00");
  await page.click("[data-save]");
  await page.waitForSelector("#businessDayAction:has-text('마감 계속')");
  assert.equal(writes.at(-1).p_finalize, false);
  await page.click("#businessDayButton");
  assert.equal(await page.inputValue("[data-notes]"), "창가 분실물 <img src=x>");
  assert.equal(await page.inputValue("[data-start]"), "17:00");
  await page.fill("[data-needs]", "냅킨만 필요");
  await db.exec(`reset role;
    select private.dining_record_payment('uptown',21,null,'card',gen_random_uuid(),
      '[{"orderItemId":4,"amount":22.6},{"orderItemId":5,"amount":5.65},{"orderItemId":6,"amount":22.6},{"orderItemId":7,"amount":3.39}]');
    select public.dining_impl_close_party('uptown',21);
    set role authenticated;`);
  await page.click(".queen-close [data-refresh]");
  await page.waitForSelector("[data-final]:enabled");
  await page.click("[data-final]");
  assert.equal(writes.length, 2, "incomplete shifts cannot finalize");
  await page.fill("[data-end]", "01:15");
  await page.fill("[data-close]", "01:30");
  await page.click("[data-add]");
  await page.locator("[data-name]").last().fill("Kim");
  await page.locator("[data-start]").last().fill("18:00");
  await page.locator("[data-end]").last().fill("23:00");
  await page.click("[data-final]");
  await page.waitForSelector('#businessDayButton[data-state="closed"]');
  assert.equal(writes.length, 3);
  assert.equal(writes.at(-1).p_finalize, true);
  assert.equal(writes.at(-1).p_revision, 1);
  await db.exec("set test.king_view='yes'");
  const up = (await db.query("select public.king_branch_status(null::date) as data")).rows[0].data[1];
  assert.equal(up.closing.needs, "냅킨만 필요");
  assert.equal(up.closing.shifts.length, 2);
  assert.ok(up.closing.recorded_at);
  assert.equal(up.status, "CLOSED");
  assert.deepEqual(errors, []);
});
