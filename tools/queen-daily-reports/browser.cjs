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
    // A real document path lets the tabs move between #notes and the default route.
    const url = "https://queen.test/" + branch + "/queen.html";
    await page.route(url, route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: html.replace(/<script[^>]*><\/script>|<link[^>]*>|<img[^>]*>/g, "")
    }));
    await page.goto(url);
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
  async function checkOperations(page, width, height) {
    await page.setViewportSize({ width, height });
    assert.doesNotMatch(await page.innerText('[data-view="notes"]'), /마감 메모/);
    const buttons = page.locator(".queen-operations .operations-list button:visible");
    assert.equal(await buttons.count(), 6);
    assert.equal(await page.locator("[data-note-key='notes']").count(), 0);
    const layout = await buttons.evaluateAll(items => items.map(item => {
      const { left, right, bottom, width, height } = item.getBoundingClientRect();
      const { backgroundColor, backgroundImage } = getComputedStyle(item);
      const navTop = document.querySelector(".bottom-nav").getBoundingClientRect().top;
      return { key: item.dataset.noteKey || item.id, width, height, background: backgroundColor + backgroundImage,
        fits: left >= 0 && right <= innerWidth && bottom <= navTop
          && item.scrollWidth <= item.clientWidth && item.scrollHeight <= item.clientHeight };
    }));
    assert.ok(layout.every(b => b.fits && Math.abs(b.width - layout[0].width) <= 1
      && Math.abs(b.height - layout[0].height) <= 1), "Uniform operation buttons at " + width);
    const colors = Object.fromEntries(layout.map(b => [b.key, b.background]));
    assert.equal(new Set(["void_notes", "missing", "restocked", "needs"].map(key => colors[key])).size, 1);
    assert.equal(new Set([colors.toggleMenuNotes, colors.businessDayButton, colors.needs]).size, 3);
  }
  const down = await openPage("downtown");
  assert.ok(await down.isHidden("#businessDayButton"));
  await down.click('[data-queen-tab="reservation"]');
  await down.click("#toggleQuickAdd");
  await down.click("#quickTimeDisplay");
  const slots = down.locator("#pickerOptions .sheet-option");
  assert.equal(await slots.count(), 15);
  assert.ok(await down.locator("#pickerOptions").evaluate(el =>
    el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  await slots.last().click();
  assert.equal(await down.inputValue("#quickTime"), "1:00 AM");
  await down.evaluate(() => {
    staffAppStarted = true;
    state.staffMenuLoaded = true;
    state.staffMenuItems = [{ id: 1, name_ko: "콜라", sold_out: true }];
  });
  await down.click('[data-queen-tab="notes"]');
  assert.equal(await down.innerText("#businessDayAction"), "오픈");
  assert.equal(await down.locator("[data-note-key]:visible").count(), 0);
  assert.equal(await down.innerText("#soldOutCount"), "1");
  assert.ok(await down.isHidden("#menuNotesPanel"));
  await down.click("#toggleMenuNotes");
  assert.match(await down.innerText("#menuNotesPanel"), /콜라/);
  await down.click('[data-queen-tab="online"]');
  assert.ok(await down.isHidden("#businessDayButton"));
  await down.click('[data-queen-tab="notes"]');
  assert.ok(await down.isHidden("#menuNotesPanel"));
  await down.click("#businessDayButton");
  for (const [id, method] of [[11,"card"],[12,"cash"]]) {
    assert.ok(await down.isDisabled(".queen-opening .is-primary"));
    await down.check('[data-review-payment="' + id + '"] input[value="' + method + '"]');
  }
  assert.equal(await down.locator('.opening-menu input[value="no"]:checked').count(), 2);
  await down.click(".queen-opening .is-primary");
  assert.equal(writes.length, 0);
  await down.click(".queen-message [data-dismiss]");
  await down.click(".queen-opening .is-primary");
  await down.click(".queen-message .is-primary");
  await down.waitForSelector('#businessDayButton[data-state="open"]');
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.values(writes[0].p_menu_available), [false, false]);
  assert.deepEqual(writes[0].p_payments, { "11": "card", "12": "cash" });
  await down.click(".queen-message .is-primary");
  await checkOperations(down, 1024, 640);
  await down.click("#businessDayButton");
  const emptySummary = down.locator(".queen-close .qc-summary-text");
  assert.match(await emptySummary.textContent(), /^\d+\/\d+ .요일\n\n- 보이드\n없음$/);
  await down.click(".queen-close [data-back]");
  await down.close();

  await db.exec("set test.branch='uptown'");
  const page = await openPage("uptown");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(text) { window.copiedText = text; }
    } });
  });
  await page.click('[data-queen-tab="notes"]');
  await checkOperations(page, 320, 568);
  await checkOperations(page, 364, 720);
  let revision = 0;
  async function saveDraft() {
    await page.click(".queen-close [data-save]");
    await page.waitForSelector(".queen-close", { state: "hidden" });
    await page.waitForSelector("#businessDayButton:enabled");
    assert.equal(await page.innerText("#businessDayAction"), "마감 준비");
    const write = writes.at(-1);
    assert.equal(write.p_finalize, false);
    assert.equal(write.p_revision, revision);
    revision++;
    assert.equal(writes.length, 1 + revision);
    return write.p_report;
  }
  async function editNote(key, value, previous = "") {
    await page.click('[data-note-key="' + key + '"]');
    const editor = page.locator(".queen-close.qc-editor");
    await editor.waitFor();
    assert.equal(await editor.locator("textarea:visible").count(), 1);
    assert.ok(await editor.locator("[data-final]").isHidden());
    const field = editor.locator('textarea[data-' + key.replaceAll("_", "-") + ']');
    assert.equal(await field.inputValue(), previous);
    await field.fill(value);
    const report = await saveDraft();
    assert.equal(report[key], value);
    assert.equal(report.notes, "");
    if (revision > 1) {
      assert.equal(report.shifts[0].name, "Lee");
      assert.equal(report.shifts[0].start, "17:30");
    }
  }
  await editNote("missing", "콜라");
  await page.click("#businessDayButton");
  await page.waitForSelector(".queen-close");
  assert.ok(await page.isDisabled("[data-final]"));
  const text = await page.innerText(".queen-close");
  assert.match(text, /A 참이슬 x2 \(returned\)/);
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
  await page.click("[data-edit-notes]");
  assert.equal(await page.inputValue("[data-missing]"), "콜라");
  assert.equal(await page.locator(".queen-close [data-notes]").count(), 0);
  await page.fill("[data-needs]", "얼음 2봉\n냅킨");
  const names = page.locator(".queen-close button[data-name]");
  const roster = page.locator(".qc-roster[open]");
  async function chooseServer(name) {
    await roster.locator("button[data-server]").filter({ hasText: new RegExp("^" + name + "$") }).click();
    await roster.waitFor({ state: "hidden" });
    await page.waitForFunction(expected =>
      [...document.querySelectorAll(".queen-close button[data-name]")].at(-1).value === expected, name);
  }
  await names.first().click();
  await roster.waitFor();
  const available = await roster.locator("button[data-server]").allInnerTexts();
  assert.ok(available.includes("Lee") && available.includes("Kim"));
  assert.doesNotMatch(await roster.innerText(), /Park|Chef/, "Only Uptown servers can be selected");
  await chooseServer("Lee");
  async function setTime(selector, hour, minute) {
    const field = page.locator(selector).last();
    await field.click();
    await page.click('[data-hour="' + hour + '"]');
    await page.click('[data-minute="' + minute + '"]');
    await page.click('[data-clock-apply]');
    const value = [hour, minute].map(n => String(n).padStart(2, "0")).join(":");
    await page.waitForFunction(([s,v]) => [...document.querySelectorAll(s)].at(-1).value === v, [selector, value]);
  }
  async function checkClockColors() {
    const [hour, minute, before, after, selected] = await page.locator(".qc-clock").evaluate(clock =>
      ['[data-unit="hour"]', '[data-unit="minute"]', '[data-hour="23"]', '[data-hour="0"]',
        '[data-hour][aria-pressed="true"]'].map(selector => {
        const { color, backgroundColor } = getComputedStyle(clock.querySelector(selector));
        return [color, backgroundColor];
      }));
    assert.deepEqual(hour, minute, "Active unit keeps both display colors consistent");
    assert.deepEqual(before, after, "Unselected hours match across midnight");
    assert.notDeepEqual(selected, before, "Selected hour stands out");
  }
  await page.click("[data-start]");
  assert.deepEqual(await page.locator(".qc-hours button:visible").allInnerTexts(),
    ["17","18","19","20","21","22","23","00","01","02","03","04"]);
  assert.deepEqual(await page.locator(".qc-clock-display b").allInnerTexts(), ["17","30"]);
  for (const [width,height] of [[320,568],[360,640],[640,300],[1024,600],[1280,800]]) {
    await page.setViewportSize({ width, height });
    for (const unit of ["hour","minute"]) {
      await page.click('[data-unit="' + unit + '"]');
      await checkClockColors();
      assert.ok(await page.locator(".qc-clock-body").evaluate(body =>
        body.scrollWidth <= body.clientWidth && body.scrollHeight <= body.clientHeight
        && document.querySelector("[data-clock-apply]").getBoundingClientRect().bottom <= innerHeight),
        "Time picker " + unit + " at " + width + "×" + height);
    }
  }
  assert.deepEqual(await page.locator("[data-minute]:visible").allInnerTexts(), ["00","15","30","45"]);
  assert.ok(await page.isDisabled('[data-minute="0"]'));
  await page.click('[data-unit="hour"]');
  await page.click('[data-hour="4"]');
  assert.deepEqual(await page.locator(".qc-clock-display b").allInnerTexts(), ["04","00"]);
  assert.ok(await page.isDisabled('[data-clock-step="1"]'));
  await page.click("[data-clock-range]");
  await page.click('[data-unit="hour"]');
  assert.equal(await page.locator(".qc-hours button:visible").count(), 24);
  await checkClockColors();
  await page.click('[data-hour="16"]');
  await checkClockColors();
  await page.click('[data-minute="55"]');
  await page.click("[data-clock-apply]");
  await page.waitForSelector('[data-start][value="16:55"]');
  await page.click("[data-start]");
  assert.ok(await page.isVisible('[data-hour="16"]'));
  await page.click("[data-clock-clear]");
  await page.waitForSelector('[data-start][value=""]');
  await page.click("[data-start]");
  await page.click("[data-clock-now]");
  await page.click("[data-clock-cancel]");
  assert.equal(await page.locator("[data-start]").evaluate(el => el.value), "");
  await page.click("[data-start]");
  await page.focus('[data-hour="23"]');
  await page.keyboard.press("ArrowRight");
  assert.ok(await page.locator('[data-hour="0"]').evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  assert.match(await page.innerText(".qc-clock header"), /다음 날/);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("[data-start]").evaluate(el => el.value), "");
  await page.click("[data-start]");
  await page.click('[data-hour="0"]');
  await page.click('[data-minute="0"]');
  assert.match(await page.innerText(".qc-clock header"), /다음 날/);
  await page.click('[data-clock-step="-1"]');
  assert.doesNotMatch(await page.innerText(".qc-clock header"), /다음 날/);
  await page.click("[data-clock-apply]");
  await page.waitForSelector('[data-start][value="23:59"]');
  await page.click("[data-start]");
  await page.click("[data-clock-clear]");
  await page.waitForSelector('[data-start][value=""]');
  await setTime("[data-start]", 17, 30);
  const firstShift = await saveDraft();
  assert.equal(firstShift.shifts[0].name, "Lee");
  // A previous client still writes special instructions separately.
  const legacy = await page.evaluate(args => window.fixtureRpc("save_queen_closing", args), {
    ...writes.at(-1), p_revision: revision, p_report: { ...firstShift, notes: "창가 분실물" }
  });
  assert.equal(legacy.revision, ++revision);
  const combined = "냅킨 2팩\n창가 분실물 <img src=x>";
  await editNote("needs", combined, "얼음 2봉\n냅킨\n창가 분실물");
  await editNote("void_notes", "주문 중복 확인");
  await editNote("restocked", "생수\n물티슈");
  await page.click("#businessDayButton");
  const summary = page.locator(".queen-close pre.qc-summary-text");
  await summary.waitFor();
  const plain = await summary.textContent();
  const businessDate = new Date(await page.evaluate(() => state.businessDay.business_date) + "T00:00:00Z");
  const weekday = "일월화수목금토"[businessDate.getUTCDay()] + "요일";
  assert.equal(plain.split("\n")[0], (businessDate.getUTCMonth() + 1) + "/" + businessDate.getUTCDate() + " " + weekday);
  const sections = plain.split(/^-[ \t]+/m).slice(1).map(section => section.trim());
  assert.deepEqual(sections.map(section => section.split("\n")[0]),
    ["보이드", "없는 것", "채운 것", "더 있으면 좋은 것"]);
  assert.match(sections[0], /A 참이슬 x2 \(returned\).*주문 중복 확인/s);
  assert.match(sections[1], /콜라/);
  assert.match(sections[2], /생수\n물티슈/);
  assert.equal(sections[3], "더 있으면 좋은 것\n" + combined);
  assert.equal(await summary.locator("img").count(), 0);
  await page.click(".queen-close [data-copy]");
  await page.waitForFunction(() => typeof window.copiedText === "string");
  const copied = await page.evaluate(() => window.copiedText);
  assert.equal(copied, plain);
  assert.doesNotMatch(copied, /매출|\$|22\.60|revenue|Lee|Kim|출근|퇴근|17:30/i);
  await page.click("[data-edit-notes]");
  assert.equal(await page.inputValue("[data-needs]"), combined);
  assert.equal(await names.first().evaluate(el => el.value), "Lee");
  assert.equal(await page.locator("[data-start]").evaluate(el => el.value), "17:30");
  await page.fill("[data-needs]", "냅킨만 필요");
  assert.match(await summary.textContent(), /냅킨만 필요/);
  assert.doesNotMatch(await summary.textContent(), /냅킨 2팩|창가 분실물/);
  await db.exec(`reset role;
    select private.dining_record_payment('uptown',21,null,'card',gen_random_uuid(),
      '[{"orderItemId":4,"amount":22.6},{"orderItemId":5,"amount":5.65},{"orderItemId":6,"amount":22.6},{"orderItemId":7,"amount":3.39}]');
    select public.dining_impl_close_party('uptown',21);
    set role authenticated;`);
  await page.click(".queen-close [data-refresh]");
  await page.waitForSelector("[data-final]:enabled");
  await page.click("[data-final]");
  assert.equal(writes.length, 1 + revision, "incomplete shifts cannot finalize");
  await setTime("[data-end]", 1, 15);
  await setTime("[data-close]", 1, 30);
  await names.first().click();
  await roster.locator("[data-roster-cancel]").click();
  await roster.waitFor({ state: "hidden" });
  assert.equal(await names.first().evaluate(el => el.value), "Lee");
  for (const name of ["Kim", "Lee"]) {
    await names.first().click();
    await chooseServer(name);
    assert.equal(await page.locator("[data-start]").evaluate(el => el.value), "17:30");
    assert.equal(await page.locator("[data-end]").evaluate(el => el.value), "01:15");
  }
  await page.click("[data-add]");
  await roster.waitFor();
  assert.equal(await names.count(), 2);
  assert.equal(await names.last().evaluate(el => el.value), "");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll(".qc-shift").length === 1);
  await page.click("[data-add]");
  await chooseServer("Kim");
  await setTime("[data-start]", 18, 0);
  await setTime("[data-end]", 23, 0);
  await page.click("[data-final]");
  await page.waitForSelector('#businessDayButton[data-state="closed"]');
  assert.equal(await page.locator("[data-note-key]:visible").count(), 0);
  assert.equal(writes.length, 2 + revision);
  assert.equal(writes.at(-1).p_finalize, true);
  assert.equal(writes.at(-1).p_revision, revision);
  assert.equal(writes.at(-1).p_report.needs, "냅킨만 필요");
  assert.equal(writes.at(-1).p_report.notes, "");
  await db.exec("set test.king_view='yes'");
  const up = (await db.query("select public.king_branch_status(null::date) as data")).rows[0].data[1];
  assert.equal(up.closing.needs, "냅킨만 필요");
  assert.equal(up.closing.missing, "콜라");
  assert.equal(up.closing.restocked, "생수\n물티슈");
  assert.equal(up.closing.void_notes, "주문 중복 확인");
  assert.equal(up.closing.notes, "");
  assert.equal(up.closing.shifts.length, 2);
  assert.deepEqual(up.closing.shifts.map(shift => shift.name), ["Lee", "Kim"]);
  const nextDay = new Date(up.business_date + "T00:00:00Z");
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto", dateStyle: "short", timeStyle: "short", hourCycle: "h23"
  });
  for (const [value, time] of [[up.closing.closed_at, "01:30"], [up.closing.shifts[0].end, "01:15"]]) {
    const stamp = local.format(new Date(value));
    assert.ok(stamp.includes(nextDay.toISOString().slice(0, 10)) && stamp.includes(time), stamp);
  }
  assert.ok(up.closing.recorded_at);
  assert.equal(up.status, "CLOSED");
  assert.deepEqual(errors, []);
});
