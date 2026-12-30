const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const read = file => fs.readFileSync(path.join(__dirname, "..", "..", file), "utf8");
const dish = { id: 1, category: "Soups", name_en: "Soup", price: 14 };
const menu = (branch, items = [dish], revision = "r1") => ({ branch, items, revision, unchanged: false });
const reply = (value, status = 200) => ({
  ok: status === 200, status, json: async () => value, text: async () => JSON.stringify(value)
});

// Use the real loaders, normalization and service confirmation handlers, with
// synthetic DOM, storage and HTTP responses. No SDK or network access needed.
function page(branch, mode, fetch, store = new Map()) {
  const scripts = [];
  const elements = {};
  const document = {
    documentElement: { dataset: { branch, menuMode: mode } },
    addEventListener() {},
    head: { append: script => scripts.push(script) },
    createElement() { return { remove() { this.removed = true; } }; },
    getElementById(id) {
      return elements[id] ??= {
        addEventListener(type, listener) { this[type] = listener; },
        showModal() { this.open = true; }, close() { this.open = false; },
        classList: { add() {}, remove() {}, toggle() {} },
        querySelectorAll: () => [],
        querySelector: key => document.getElementById(id + key)
      };
    }
  };
  const window = {
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
    addEventListener() {}
  };
  const ctx = vm.createContext({
    document, window, fetch, URL, URLSearchParams, location: { search: "?qr=07" },
    AbortController, DOMException, setTimeout, clearTimeout,
    MenuFlavors: require("../../js/menu-flavors"), MenuCategories: require("../../js/menu-categories")
  });
  vm.runInContext(read("js/dining-branch.js"), ctx);
  vm.runInContext(read("js/menu-loader.js"), ctx);
  ctx.MenuLoader = window.MenuLoader;
  const source = read("js/dining-order.js");
  vm.runInContext(source.slice(0, source.indexOf("bootstrap().catch")), ctx);
  ctx.showRequestToast = () => {};
  return { ctx, scripts, elements, readMenu: () => ctx.fetchMenusFromSupabase(new AbortController().signal) };
}

test("both locations share their own validated menu across browse and service pages", async () => {
  const store = new Map();
  for (const branch of ["downtown", "uptown"]) {
    const revisions = [];
    let live = menu(branch);
    const fetch = async (url, init) => {
      assert.match(url, /\/rpc\/get_public_menu_if_changed$/);
      assert.equal(init.method, "POST");
      assert.equal(init.cache, "no-store");
      assert.equal(init.headers.Authorization, "Bearer " + init.headers.apikey);
      const body = JSON.parse(init.body);
      assert.equal(body.p_branch, branch);
      revisions.push(body.p_known_revision);
      return reply(body.p_known_revision === live.revision
        ? { branch, revision: live.revision, unchanged: true } : live);
    };
    for (const route of ["menu", "order"]) {
      const html = read(branch + "/" + route + "/index.html");
      const mode = route === "menu" ? "browse" : "service";
      assert.ok(html.includes(`data-menu-mode="${mode}"`));
      assert.doesNotMatch(html, /supabase-js/);
      assert.ok(html.includes("menu-loader.js?v=20261230-recover1"));
      for (const js of ["menu-flavors", "menu-search", "menu-aliases", "dining-order"]) {
        assert.ok(html.includes(js + ".js?v=20261226-names2"));
      }
      assert.ok(html.includes("menu-thumbnails.js?v=20261223-menu2"));
      assert.ok(html.includes("dining-order.css?v=20261225-en1"));
      assert.ok(html.includes("menu-names.css?v=20261226-names2"));
      assert.ok(html.includes("menu-search.css?v=20261226-names2"));
      const { ctx, scripts, elements } = page(branch, mode, fetch, store);
      await ctx.bootstrap();
      assert.match(elements.menuList.innerHTML, /Soup/);
      assert.equal(Boolean(elements.serverCallBtn), route === "order");
      assert.equal(scripts.length, 0);
    }
    const { readMenu } = page(branch, "service", fetch, store);
    live = menu(branch, [{ ...dish, price: 17 }], "r2");
    assert.equal((await readMenu())[0].price, 17);
    live = menu(branch, [], "sold-out");
    assert.equal((await readMenu()).length, 0);
    assert.equal((await readMenu()).length, 0);
    assert.deepEqual(revisions, [null, "r1", "r1", "r2", "sold-out"]);
  }
  assert.equal(store.size, 2);
});

test("the single English name and optional translation replace any earlier cached layout", async () => {
  const branch = "uptown";
  const store = new Map([[`ehwa:public-menu:v1:${branch}`, JSON.stringify(menu(branch))]]);
  const fresh = { ...dish, name_ko: "부대찌개", name_en: "Budaejjigae", translation_en: "Korean Army Stew" };
  const { readMenu } = page(branch, "browse", async (_, init) => {
    assert.equal(JSON.parse(init.body).p_known_revision, null);
    return reply(menu(branch, [fresh]));
  }, store);
  const [item] = await readMenu();
  assert.equal(item.nameEn, fresh.name_en);
  assert.equal(item.translationEn, fresh.translation_en);
});

test("both Queen dashboards label the existing notes tab 기타", () => {
  for (const branch of ["downtown", "uptown"]) {
    const tab = read(branch + "/queen.html").match(/<button [^>]*data-queen-tab="notes"[^>]*>[\s\S]*?<\/button>/);
    assert.ok(tab, branch);
    assert.match(tab[0], /<span>기타<\/span>/);
  }
});

function checkStamp(markup, soldOut) {
  const stamps = markup.match(/<[^>]*class="sold-out-stamp"[^>]*>/g) || [];
  assert.equal(stamps.length, soldOut ? 1 : 0);
  if (soldOut) assert.match(stamps[0], /aria-hidden="true"/);
}

test("a new menu revision adds and clears sold-out tags and photo stamps on QR cards and details", async () => {
  const branch = "uptown";
  const store = new Map();
  for (const [revision, sold_out] of [["a", false], ["b", true], ["c", false]]) {
    const { ctx, elements } = page(branch, "service", async () =>
      reply(menu(branch, [{ ...dish, sold_out }], revision)), store);
    await ctx.bootstrap();
    const card = vm.runInContext("menuCards[0]", ctx);
    ctx.renderMenuDetailVariant(card);
    elements.menuDetailGallery.children = [];
    ctx.renderMenuDetailGallery(card);
    checkStamp(elements.menuList.innerHTML, sold_out);
    assert.equal(/aria-label="View Soup · Sold out"/.test(elements.menuList.innerHTML), sold_out);
    checkStamp(elements.menuDetailGallery.innerHTML, sold_out);
    assert.equal(elements.menuList.innerHTML.includes('menu-card-badge sold-out'), sold_out);
    assert.equal(elements.menuList.innerHTML.includes('menu-tag sold-out'), sold_out);
    assert.equal(elements.menuDetailTags.innerHTML.includes("Sold out"), sold_out);
    assert.match(elements.menuList.innerHTML, /data-menu-id="menu-1"/);
  }
});

test("a mixed group keeps its usual preview and stamps only the sold-out flavor and cart line", async () => {
  const group = { id: "soju", nameKo: "소주", nameEn: "Soju Selection", position: 1 };
  const drink = { id: 1, category: "Drink", name_en: "Peach", price: 14, tags: "Soju" };
  const items = [
    { ...drink, flavor_group: group, sold_out: true, image_url: "peach.webp", tags: "Popular, Soju" },
    { ...drink, id: 2, name_en: "Plum", image_url: "plum.webp", flavor_group: { ...group, position: 2 } }
  ];
  const { ctx, elements } = page("downtown", "browse", async () => reply(menu("downtown", items)));
  await ctx.bootstrap();
  assert.match(elements.menuList.innerHTML, /peach\.webp.*plum\.webp/s);
  assert.doesNotMatch(elements.menuList.innerHTML, /sold out|sold-out/i);
  assert.match(elements.menuList.innerHTML, /menu-card-badge yellow">⭐ Popular</);
  assert.match(elements.menuList.innerHTML, /menu-card-badge gray">Soju</);
  const card = vm.runInContext("currentQrSession = {}; menuCards[0]", ctx);
  elements.menuDetailGallery.children = [];
  ctx.renderMenuDetailGallery(card);
  assert.match(elements.menuDetailGallery.innerHTML, /Peach · [^"]+ · Sold out/);
  assert.doesNotMatch(elements.menuDetailGallery.innerHTML, /Plum · [^"]+ · Sold out/);
  const slides = elements.menuDetailGallery.innerHTML.split('class="menu-detail-slide ').slice(1);
  assert.equal(slides.length, 4); // Two flavors and their wrap-around copies.
  for (const slide of slides) {
    const media = slide.split('class="menu-detail-slide-media"')[1].split('class="menu-detail-slide-body"')[0];
    checkStamp(media, slide.includes("peach.webp"));
  }
  for (const option of ctx.getMenuCustomizations(card)[0].options) {
    ctx.renderMenuDetailVariant(card, option.id);
    assert.equal(elements.menuDetailTags.innerHTML.includes("Sold out"), option.variantMenuId === 1);
    assert.ok(ctx.addToCart(ctx.getMenuId(card), [option]));
  }
  const lines = elements.orderListMobile.innerHTML.split('<article class="order-item">');
  assert.match(lines[1], /menu-tag sold-out">Sold out</);
  assert.doesNotMatch(lines[2], /Sold out/);
  checkStamp(lines[1].split('class="order-item-thumb"')[1], true);
  checkStamp(lines[2], false);
  assert.equal(elements.orderSubmitBtn.disabled, false);
  assert.deepEqual(Array.from(ctx.buildOrderPayload({}).items, item => item.menuId), ["menu-1", "menu-2"]);
  vm.runInContext("menuRows[1].soldOut = true; renderMenu();", ctx);
  assert.match(elements.menuList.innerHTML, /menu-tag sold-out">Sold out</);
  assert.match(elements.menuList.innerHTML, /peach\.webp.*plum\.webp/s);
  checkStamp(elements.menuList.innerHTML, true);
  vm.runInContext("menuRows.forEach(item => item.soldOut = false); renderOrderSummary();", ctx);
  assert.doesNotMatch(elements.orderListMobile.innerHTML, /sold out|sold-out/i);
});

test("malformed data, rejected requests and mismatched revisions never publish cached prices", async () => {
  const store = new Map();
  const branch = "downtown";
  const { ctx, readMenu } = page(branch, "service", async () => reply(menu(branch)), store);
  await readMenu();
  const saved = [...store.entries()];
  for (const result of [
    menu("uptown"), menu(branch, [dish, dish]), menu(branch, [null]),
    menu(branch, [{ ...dish, price: "oops" }]), menu(branch, null), menu(branch, [], ""),
    menu(branch, [{ ...dish, category: {} }]), menu(branch, [{ ...dish, flavor_group: [] }]),
    menu(branch, [{ ...dish, translation_en: [] }]),
    menu(branch, [{ ...dish, flavor_group: { id: "soup", nameEn: 42 } }]),
    menu(branch, [{ ...dish, flavor_group: { id: "soup", translationEn: {} } }]),
    { branch, revision: "other", unchanged: true }, { branch: "uptown", revision: "r1", unchanged: true },
    { ...menu(branch), unchanged: true }
  ]) {
    ctx.fetch = async () => reply(result);
    await assert.rejects(readMenu(), /Invalid menu/);
    assert.deepEqual([...store.entries()], saved);
  }
  for (const status of [403, 404, 503]) {
    ctx.fetch = async () => reply({ code: status === 404 ? "OTHER" : "PGRST202" }, status);
    await assert.rejects(readMenu(), error => error.status === status);
  }
  let attempts = 0;
  ctx.fetch = async () => { attempts++; throw new TypeError("offline"); };
  await ctx.bootstrap();
  assert.equal(attempts, 3);
  assert.equal(ctx.document.getElementById("menuList").innerHTML, undefined);
  assert.equal(ctx.document.getElementById("menuNoticebutton").hidden, false);
  assert.deepEqual([...store.entries()], saved);
});

test("invalid and blocked storage both recover through live reads", async () => {
  const branch = "uptown";
  const store = new Map();
  const { ctx, readMenu } = page(branch, "browse", async (_, init) => {
    assert.equal(JSON.parse(init.body).p_known_revision, null);
    return reply(menu(branch));
  }, store);
  await readMenu();
  const [key] = store.keys();
  for (const bad of ["{", JSON.stringify(menu("downtown")), JSON.stringify(menu(branch, [null]))]) {
    store.set(key, bad);
    assert.equal((await readMenu())[0].price, 14);
  }
  Object.defineProperty(ctx.window, "localStorage", { get() { throw new Error("blocked"); } });
  assert.equal((await readMenu())[0].price, 14);
});

test("only a missing menu RPC invokes the former branch-filtered endpoint", async () => {
  const store = new Map();
  const { readMenu } = page("uptown", "service", async (url, init) => {
    if (init.method === "POST") return reply({ code: "PGRST202" }, 404);
    const endpoint = new URL(url);
    assert.equal(endpoint.pathname, "/rest/v1/menu_items");
    assert.equal(endpoint.searchParams.get("is_available"), "eq.true");
    assert.equal(endpoint.searchParams.get("or"), "(branches.eq.both,branches.eq.uptown)");
    const fields = endpoint.searchParams.get("select").split(",");
    assert.ok(!fields.includes("branches"));
    assert.deepEqual(fields.filter(field => field.includes("name")), ["name_ko", "name_en"]);
    return reply([dish]);
  }, store);
  assert.equal((await readMenu())[0].price, 14);
  assert.equal(store.size, 0);
});

test("SDK load failure can be retried without replaying a confirmed call", async () => {
  const calls = [];
  const { ctx, scripts, elements } = page("downtown", "service", async (url, init) => {
    assert.match(url, /\/rpc\/call_dining_server$/);
    calls.push(JSON.parse(init.body));
    return reply({ accepted: true });
  });
  ctx.setupServerCall();
  const confirm = elements.serverModalConfirmBtn;
  elements.serverCallBtn.click();
  assert.equal(scripts.length, 0);
  const first = confirm.click();
  scripts[0].onerror();
  await first;
  assert.ok(scripts[0].removed);
  assert.equal(confirm.disabled, false);
  assert.match(elements.serverModalMessage.textContent, /Try again/);
  const second = confirm.click();
  await confirm.click();
  assert.equal(scripts.length, 2);
  assert.equal(calls.length, 0);
  ctx.window.supabase = { createClient: () => ({ auth: {
    onAuthStateChange() {},
    getSession: async () => ({ data: { session: { access_token: "synthetic" } } })
  } }) };
  scripts[1].onload();
  await second;
  assert.deepEqual(calls, [{ p_branch: "downtown", p_qr_number: 7 }]);
  assert.equal(elements.serverCallDialog.open, false);
});

test("a stalled SDK load times out once and leaves confirmation available", async () => {
  const { ctx, scripts, elements } = page("uptown", "service", () => assert.fail("unexpected call"));
  let timeout;
  ctx.setTimeout = callback => { timeout = callback; };
  ctx.setupServerCall();
  elements.serverCallBtn.click();
  const confirm = elements.serverModalConfirmBtn;
  const pending = confirm.click();
  assert.equal(confirm.disabled, true);
  timeout();
  await pending;
  assert.ok(scripts[0].removed);
  assert.equal(confirm.disabled, false);
  assert.equal(elements.serverCallDialog.open, true);
  assert.match(elements.serverModalMessage.textContent, /Try again/);
});
