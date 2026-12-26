const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const MenuFlavors = require("../../js/menu-flavors");
const MenuCategories = require("../../js/menu-categories");
const KingMenu = require("../../js/king-menu");

const group = { id: "wing", nameKo: "치킨윙", nameEn: "Wings", description: "Pick a flavor", sort: "manual" };
const plain = { id: 1, category: "Fried-Chicken", name_ko: "기본 윙", name_en: "Original", price: 12,
  branches: "both", flavor_group: MenuFlavors.membership(group, 2) };
const spicy = { ...plain, id: 2, name_ko: "매운 윙", name_en: "Hot", image_url: "hot.jpg", price: 15,
  tags: "Spicy2", description: "Hot sauce", flavor_group: MenuFlavors.membership(group, 1) };

test("one visible flavor remains standalone, and the default follows the swipe order", () => {
  const build = family => family.members.map(item => item.id);
  assert.deepEqual(MenuFlavors.collapse([plain], build), [plain]);
  assert.deepEqual(MenuFlavors.collapse([plain, spicy], build), [[2, 1]]);
  assert.deepEqual(MenuFlavors.collapse([plain, { ...spicy, flavor_group: null }], build).map(item => item.id), [1, 2]);
});

test("group edits change membership and order without copying photos", () => {
  const [existing] = MenuFlavors.groups([plain, spicy]);
  assert.deepEqual(MenuFlavors.edits(existing, existing), []);
  const updates = MenuFlavors.edits(existing, { ...existing, members: [plain] });
  assert.equal(updates[0].value, null);
  assert.equal(updates[1].value.position, 1);
  assert.ok(!("image_url" in updates[1].value));
  assert.equal(MenuFlavors.edits(existing, { ...existing, members: [] }).length, 2);
});

test("King saves, reloads and clears guest names on every flavor without changing the group identity", () => {
  const [original] = MenuFlavors.groups([plain, spicy]);
  const draft = { ...original, cover: plain, romanizedName: "  Dak Wing ", translationEn: " Korean Wings " };
  const edits = MenuFlavors.edits(original, draft);
  assert.equal(edits.length, 2);
  const saved = edits.map(({ item, value }) => {
    assert.equal(value.id, group.id);
    assert.equal(value.nameEn, group.nameEn);
    assert.equal(value.romanizedName, "Dak Wing");
    assert.equal(value.translationEn, "Korean Wings");
    assert.equal(value.position, item.flavor_group.position);
    return { ...item, flavor_group: value };
  });
  const [reloaded] = MenuFlavors.groups(saved);
  assert.equal(reloaded.romanizedName, "Dak Wing");
  assert.equal(reloaded.translationEn, "Korean Wings");
  assert.equal(reloaded.cover.id, plain.id);
  assert.deepEqual(MenuFlavors.edits(reloaded, reloaded), []);
  const clear = MenuFlavors.edits(reloaded, { ...reloaded, romanizedName: "", translationEn: "  " });
  assert.equal(clear.length, 2);
  for (const { item, value } of clear) {
    assert.ok(!("romanizedName" in value) && !("translationEn" in value));
    assert.equal(value.cover, item.flavor_group.cover);
  }
});

test("a split flavor with a different photo is still paired across locations", () => {
  const rows = KingMenu.compare([{ ...spicy, branches: "uptown" }, { ...spicy, id: 3, branches: "downtown", image_url: "other.jpg" }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].downtown.id, 3);
  assert.equal(rows[0].uptown.id, 2);
});

test("the cover follows a flavor, independent of price, position, and branch row ID", () => {
  const [previous] = MenuFlavors.groups([spicy, plain]);
  const edits = MenuFlavors.edits(previous, { ...previous, sort: "price", cover: spicy });
  const saved = edits.map(({ item, value }) => ({ ...item, id: item.id + 100, flavor_group: value }));
  const [family] = MenuFlavors.groups(saved);
  assert.equal(family.members[0].name_ko, plain.name_ko);
  assert.equal(family.cover.image_url, spicy.image_url);
  const [repriced] = MenuFlavors.groups(saved.map(item => item === family.cover ? { ...item, price: 9 } : item));
  assert.equal(repriced.members[0].name_ko, spicy.name_ko);
  assert.equal(repriced.cover.image_url, spicy.image_url);
  const [hidden] = MenuFlavors.groups(saved.map(item => item === family.cover ? { ...item, is_available: false } : item));
  assert.equal(hidden.cover.name_ko, plain.name_ko);
  const cleared = MenuFlavors.edits(family, { ...family, cover: null });
  assert.ok(cleared.some(edit => edit.item === family.cover && !edit.value.cover));
});

function createOrderContext(menuMode = "order", branch = "downtown") {
  const source = fs.readFileSync(require.resolve("../../js/dining-order"), "utf8");
  const elements = new Map();
  const document = {
    documentElement: { dataset: { menuMode } },
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        addEventListener() {}, querySelectorAll: () => [], classList: { add() {}, remove() {}, toggle() {} }
      });
      return elements.get(id);
    }
  };
  const context = vm.createContext({
    MenuFlavors, MenuCategories, QR_STORE: branch, QR_STORE_LABEL: branch, console, document,
    window: { addEventListener() {} }
  });
  const start = source.indexOf("bootstrap().catch");
  assert.ok(start > 0);
  vm.runInContext(source.slice(0, start), context);
  return context;
}

test("menu names round-trip through King without changing order validation keys", () => {
  for (const [stored, display] of [["Drink", "Drinks"], ["Fried-Chicken", "Fried Chicken"],
    ["Rice-Cakes", "Tteokbokki"], ["Rice & Noodles", "Rice & Noodles"], ["Seasonal", "Seasonal"]]) {
    assert.equal(MenuCategories.display(stored), display);
    assert.equal(MenuCategories.stored(display), stored);
  }
});

test("both branches pin Drinks before Popular and show only available subcategories", () => {
  for (const branch of ["downtown", "uptown"]) {
    for (const mode of ["browse", "order"]) {
      const c = createOrderContext(mode, branch);
      const drinks = ["Spirits", "Soju", "Soft Drinks", "Beer", "Soju", "Makgeolli", "Specials"];
      const rows = c.normalizeMenuRows([
        { ...plain, category: "Mains", sort_order: 20 },
        { ...plain, category: "Rice & Noodles", label: "Noodles & Pasta", sort_order: 10 },
        { ...plain, category: "Rice & Noodles", label: "Rice", sort_order: 11 },
        ...drinks.map(label => ({ ...plain, category: "Drink", label, sort_order: 100 }))
      ]);
      assert.deepEqual(Array.from(c.getCategories(rows), c.formatCategoryLabel),
        ["All", "Drinks 🍺", "Popular ⭐", "Rice & Noodles", "Mains", "Spicy 🌶️", "Vegan 🌱"]);
      assert.deepEqual(Array.from(c.getSubcategoriesByCategory(rows, "Drink")),
        ["Soju", "Makgeolli", "Beer", "Spirits", "Soft Drinks", "Specials"]);
      assert.deepEqual(Array.from(c.getSubcategoriesByCategory(rows, "Rice & Noodles")), ["Rice", "Noodles & Pasta"]);
      assert.deepEqual(Array.from(c.getSubcategoriesByCategory(rows, "Mains")), []);
    }
  }
});

test("Soups stay independent of Mains and each branch shows only its own sections", () => {
  for (const branch of ["downtown", "uptown"]) {
    for (const mode of ["browse", "order"]) {
      const c = createOrderContext(mode, branch);
      const dishes = [
        ["Mains", "Stir-fried"], ["Mains", null], ["Fried-Chicken"], ["Rice-Cakes", "Tteokbokki"],
        ["Rice-Cakes", "Toppings"], ["Soups"], ["Korean Pancakes"], ["Rice & Noodles", "Rice"]
      ];
      if (branch === "uptown") dishes.push(["Rice & Noodles", "Rice", { nameEn: "Omurice" }]);
      const rows = c.normalizeMenuRows(dishes.map(([category, label, flavor_group], id) =>
        ({ category, label, flavor_group, id, name_ko: "Menu " + id, sort_order: id })));
      assert.deepEqual(Array.from(c.getCategories(rows)).slice(2, -2), ["Mains", "Soups", "Rice & Noodles"]);
      assert.deepEqual(Array.from(c.getSubcategoriesByCategory(rows, "Mains")),
        ["Fried Chicken", "Tteokbokki", "Korean Pancakes"]);
      assert.deepEqual(Array.from(c.filterBySelectedCategory(rows, "Soups"), m => m.id), [5]);
      assert.deepEqual(Array.from(c.filterBySelectedCategory(rows, "Mains"), m => m.id), [0, 1, 2, 3, 4, 6]);
      assert.deepEqual(Array.from(c.getSubcategoriesByCategory(rows, "Rice & Noodles")),
        branch === "uptown" ? ["Rice", "Omurice"] : ["Rice"]);
    }
  }
});

test("Tteokbokki filters keep the group and its paid toppings separate from topping cards", () => {
  const c = createOrderContext();
  const family = { id: "rice", nameKo: "떡볶이", nameEn: "Tteokbokki", description: "" };
  c.rows = c.normalizeMenuRows([
    ...["오리지널 떡볶이", "로제 떡볶이"].map((name_ko, i) => ({
      id: i + 1, category: "Rice-Cakes", label: "Tteokbokki", name_ko, price: 18 + i,
      flavor_group: MenuFlavors.membership(family, i + 1)
    })),
    { id: 3, category: "Rice-Cakes", label: "Toppings", name_ko: "치즈", price: 2 }
  ]);
  const [card] = vm.runInContext('selectedCategory = "Mains"; selectedSubcategory = "Tteokbokki"; prepareMenuFlavorFamilies(filterMenus(rows))', c);
  assert.deepEqual(Array.from(card.flavorVariantIds), [1, 2]);
  assert.equal(card.customizations.find(g => g.id === "toppings").options[0].priceDelta, 2);
  assert.deepEqual(Array.from(c.getSubcategoriesByCategory(c.rows, "Mains")), ["Tteokbokki"]);
  assert.deepEqual(Array.from(vm.runInContext('selectedSubcategory = "All"; filterMenus(rows)', c), m => m.id), [1, 2, 3]);
});

test("only the QR route starts dining controls and only the public route uses its branch backup", async () => {
  for (const branch of ["downtown", "uptown"]) {
    for (const mode of ["browse", "order"]) {
      const context = createOrderContext(mode, branch);
      let ordersStarted = false;
      let loader;
      context.setupDiningOrders = () => { ordersStarted = true; };
      context.MenuLoader = { start(config) { loader = config; } };
      context.renderOrderSummary = context.syncQrSessionUi = () => assert.equal(mode, "order");
      await context.bootstrap();
      loader.render(context.normalizeMenuRows([plain, spicy]));
      const gallery = context.document.getElementById("menuDetailBackdrop").innerHTML;
      const cards = context.document.getElementById("menuList").innerHTML;
      assert.match(gallery, /id="menuDetailGallery"/);
      assert.match(cards, /View 2 variations of Wings/);
      assert.equal(ordersStarted, mode === "order");
      assert.equal(gallery.includes("menuDetailAdd"), ordersStarted);
      assert.equal(cards.includes("order-only"), ordersStarted);
      if (ordersStarted) {
        assert.equal(loader.backup, undefined);
        continue;
      }
      context.fetch = async url => {
        assert.equal(new URL(url).searchParams.get("gid"), branch === "uptown" ? "1679339826" : "0");
        const c = [1, "Soup", "", "국", "Soup", "Hot", 15, "soup.jpg"].map(v => ({ v }));
        const response = JSON.stringify({ table: { rows: [{ c }, { c }] } });
        return { ok: true, text: async () => `/*O_o*/\ngoogle.visualization.Query.setResponse(${response});\n` };
      };
      const backup = await loader.backup();
      assert.equal(backup[0].imageUrl, "soup.jpg");
      assert.notEqual(context.getMenuId(backup[0]), context.getMenuId(backup[1]));
    }
  }
});

test("both guest menus lead with English on cards, detail sheets and individual flavors", async () => {
  for (const mode of ["browse", "service"]) {
    const c = createOrderContext(mode);
    const get = id => c.document.getElementById(id);
    c.setupServerCall = () => {};
    c.MenuLoader = { start({ render }) { render(c.normalizeMenuRows([plain, spicy])); } };
    await c.bootstrap();
    assert.match(get("menuList").innerHTML, /lang="en">Wings<\/p>\s*<p [^>]*lang="ko">치킨윙<\/p>/);
    assert.match(get("menuDetailBackdrop").innerHTML, /aria-labelledby="menuDetailName"/);
    const [card] = c.prepareMenuFlavorFamilies(c.normalizeMenuRows([plain, spicy]));
    get("menuDetailGallery").children = [];
    c.renderMenuDetailGallery(card);
    assert.match(get("menuDetailGallery").innerHTML, /<strong lang="en">Hot<\/strong>\s*<small lang="ko">매운 윙<\/small>/);
    for (const option of c.getMenuGallery(card)) {
      c.renderMenuDetailVariant(card, option.optionId);
      assert.equal(get("menuDetailName").textContent, option.variantNameEn);
      assert.equal(get("menuDetailNameKo").textContent, option.variantNameKo);
      assert.equal(get("menuDetailNameKo").hidden, false);
    }
  }
});

test("a single translated name appears once, including when a variant has only one language", () => {
  const c = createOrderContext();
  const get = id => c.document.getElementById(id);
  const [card] = c.prepareMenuFlavorFamilies(c.normalizeMenuRows([
    { ...plain, name_en: "" }, { ...spicy, name_ko: "" }
  ]));
  for (const option of c.getMenuGallery(card)) {
    c.renderMenuDetailVariant(card, option.optionId);
    assert.equal(get("menuDetailName").textContent, option.variantNameEn || option.variantNameKo);
    assert.equal(get("menuDetailName").lang, option.variantNameEn ? "en" : "ko");
    assert.equal(get("menuDetailNameKo").hidden, true);
  }
  assert.equal(c.menuDisplayNames({ nameEn: "Coke", nameKo: " Coke " }).secondary, "");
});

function namedWings() {
  const family = { ...group, romanizedName: "Dak Wing", translationEn: "Korean Wings" };
  return [
    { ...plain, flavor_group: MenuFlavors.membership(family, 1) },
    { ...spicy, flavor_group: MenuFlavors.membership(family, 2), romanized_name: "Maeun Wing",
      translation_en: "Hot & Crispy Wings", description: "Hot and crispy wings." }
  ];
}

test("both branches render family, individual and searched names without duplicate subtitles or stale details", async () => {
  for (const branch of ["downtown", "uptown"]) {
    for (const mode of ["browse", "service"]) {
      const c = createOrderContext(mode, branch);
      const get = id => c.document.getElementById(id);
      const [original, hot] = namedWings();
      const single = { id: 3, category: "Mains", name_ko: "로제 파스타", name_en: "Pasta",
        romanized_name: "Rosé & Garlic", translation_en: "Rose and garlic!", description: "Cream sauce", price: 18 };
      const rows = c.normalizeMenuRows([original, { ...hot, sold_out: true }, single]);
      c.setupServerCall = () => {};
      c.MenuLoader = { start({ render }) { render(rows); } };
      let change, total;
      c.window.MenuSearch = {
        filter: require("../../js/menu-search").filter,
        attach({ onChange }) { change = onChange; },
        updateCount(value) { total = value; }
      };
      await c.bootstrap();
      const list = get("menuList");
      assert.equal(total, 2);
      assert.match(list.innerHTML, /View 2 variations of Dak Wing/);
      assert.match(list.innerHTML, />Dak Wing<\/p>[\s\S]*>치킨윙<\/p>[\s\S]*>Korean Wings<\/span>/);
      assert.match(list.innerHTML, />Rosé &amp; Garlic<\/p>[\s\S]*>Cream sauce<\/p>/);
      assert.doesNotMatch(list.innerHTML, /Rose and garlic!|sold-out-stamp|>Maeun Wing<\/p>/);

      const [family, standalone] = vm.runInContext("menuCards", c);
      const gallery = get("menuDetailGallery");
      gallery.children = [];
      c.renderMenuDetailGallery(family);
      assert.match(gallery.innerHTML, />Maeun Wing<\/strong>[\s\S]*>매운 윙<\/small>[\s\S]*>Hot &amp; Crispy Wings<\/span>/);
      assert.doesNotMatch(gallery.innerHTML, /Hot and crispy wings\.|Korean Wings/);
      assert.equal(gallery.innerHTML.match(/class="sold-out-stamp"/g).length, 2); // Original and loop copy.
      const [plainSlide, hotSlide] = c.getMenuGallery(family);
      c.renderMenuDetailVariant(family, hotSlide.optionId);
      assert.equal(get("menuDetailName").textContent, "Maeun Wing");
      assert.equal(get("menuDetailMeaning").textContent, "Hot & Crispy Wings");
      assert.equal(get("menuDetailDescription").hidden, true);
      assert.match(get("menuDetailTags").innerHTML, /Sold out/);
      c.renderMenuDetailVariant(family, plainSlide.optionId);
      assert.equal(get("menuDetailName").textContent, "Original");
      assert.equal(get("menuDetailMeaning").textContent, "");
      assert.doesNotMatch(get("menuDetailTags").innerHTML, /Sold out/);
      c.renderMenuDetailVariant(standalone);
      assert.equal(get("menuDetailName").textContent, "Rosé & Garlic");
      assert.equal(get("menuDetailMeaning").textContent, "");
      assert.equal(get("menuDetailDescription").textContent, "Cream sauce");
      assert.equal(get("menuDetailDescription").hidden, false);

      vm.runInContext('selectedCategory = "Mains"; selectedSubcategory = "Fried Chicken"', c);
      c.window.MenuSearch.query = "crispy";
      change();
      assert.equal(total, 1);
      assert.match(list.innerHTML, /View Maeun Wing · Sold out/);
      assert.match(list.innerHTML, /data-menu-id="menu-2"/);
      assert.doesNotMatch(list.innerHTML, /Dak Wing|Hot and crispy wings\./);
      c.window.MenuSearch.query = "";
      change();
      assert.match(list.innerHTML, /View 2 variations of Dak Wing/);
      assert.doesNotMatch(list.innerHTML, /Rosé &amp; Garlic/);
    }
  }
});

test("a guest-facing flavor name follows the checked option into the cart but not the submitted order", () => {
  const c = createOrderContext();
  c.rows = c.normalizeMenuRows(namedWings());
  vm.runInContext("menuRows = rows; menuCards = prepareMenuFlavorFamilies(rows); currentQrSession = {};" +
    "selectedMenuDetailId = getMenuId(menuCards[0]);", c);
  const card = vm.runInContext("menuCards[0]", c);
  assert.equal(c.getMenuId(card), "menu-1");
  assert.equal(card.price, plain.price);
  const hot = c.getMenuGallery(card).find(option => option.variantNameEn === spicy.name_en);
  c.document.querySelectorAll = () => [{ dataset: { customGroup: hot.groupId, customOption: hot.optionId } }];
  assert.ok(c.addToCart(c.getMenuId(card), c.getSelectedMenuCustomizations()));
  const cart = c.document.getElementById("orderListMobile");
  assert.match(cart.innerHTML, /<strong lang="en">Maeun Wing<\/strong>/);
  const [item] = c.buildOrderPayload({}).items;
  assert.equal(item.menuId, "menu-2");
  assert.equal(item.nameKo, spicy.name_ko);
  assert.equal(item.nameEn, spicy.name_en);
  assert.equal(item.unitPrice, spicy.price);
  assert.equal(item.customizations.length, 0);
  assert.doesNotMatch(JSON.stringify(item), /Maeun Wing|Hot & Crispy Wings|Dak Wing/);
  c.rows.find(row => row.id === spicy.id).soldOut = true;
  c.renderOrderSummary();
  assert.match(cart.innerHTML, /sold-out-stamp/);
});

test("Popular includes the full family while Spicy filters flavors and the cart keeps its selected rows", () => {
  const context = createOrderContext();
  context.rows = context.normalizeMenuRows([plain, spicy, { ...plain, id: 3, tags: "Popular, Spicy" }]);
  vm.runInContext(`
    menuRows = rows;
    currentQrSession = {};
    renderOrderSummary = syncQrSessionUi = () => {};
    selectedCategory = SPICY_CATEGORY;
    renderMenu();
  `, context);
  const card = vm.runInContext("menuCards[0]", context);
  assert.deepEqual(Array.from(card.flavorVariantIds), [2, 3]);
  const selected = card.customizations[0].options.find(option => option.variantMenuId === 3);
  context.addToCart(context.getMenuId(card), [{ ...selected, groupId: "flavor", optionId: selected.id }]);
  vm.runInContext("selectedCategory = POPULAR_CATEGORY; renderMenu();", context);
  const popular = vm.runInContext("menuCards[0]", context);
  assert.equal(popular.nameEn, group.nameEn);
  assert.deepEqual(Array.from(popular.flavorVariantIds), [2, 1, 3]);
  assert.equal(popular.tags.filter(tag => tag.key === "popular").length, 1);
  const options = popular.customizations[0].options;
  const choice = id => {
    const option = options.find(o => o.variantMenuId === id);
    return { ...option, groupId: "flavor", optionId: option.id };
  };
  assert.equal(choice(1).variantTags.some(tag => tag.key === "popular"), false);
  context.addToCart(context.getMenuId(popular), [choice(3)]);
  context.addToCart(context.getMenuId(popular), [choice(3), { groupId: "toppings", optionId: "cheese", priceDelta: 2 }]);
  context.addToCart(context.getMenuId(popular), [choice(1)]);
  const { items } = context.buildOrderPayload({});
  assert.deepEqual(Array.from(items, item => [item.menuId, item.quantity, item.unitPrice]),
    [["menu-3", 2, 12], ["menu-3", 1, 14], ["menu-1", 1, 12]]);
});

test("Popular keeps single items and whole matching groups once, without unrelated dishes", () => {
  for (const mode of ["browse", "order"]) {
    const c = createOrderContext(mode);
    const rows = c.normalizeMenuRows([
      { ...plain, tags: "Popular" }, spicy,
      { ...plain, id: 3, tags: "Popular" },
      { ...plain, id: 4, flavor_group: null, tags: "Popular" },
      { ...plain, id: 5, flavor_group: null },
      { ...plain, id: 6, flavor_group: { ...plain.flavor_group, id: "other" } }
    ]);
    const cards = c.prepareMenuFlavorFamilies(c.filterBySelectedCategory(rows, "Popular"));
    assert.equal(cards.length, 2);
    assert.deepEqual(Array.from(cards[0].flavorVariantIds), [2, 1, 3]);
    assert.equal(cards[0].tags.filter(tag => tag.key === "popular").length, 1);
    assert.equal(cards[1].id, 4);
    assert.equal(c.hasMenuTag(c.prepareMenuFlavorFamilies(rows)[0], "popular"), true);
    assert.equal(c.filterBySelectedCategory(rows.filter(m => !c.hasMenuTag(m, "popular")), "Popular").length, 0);
  }
});

test("menu sets loop on swipe and repeated arrow presses without extra order choices", () => {
  for (const mode of ["browse", "order"]) {
    const context = createOrderContext(mode);
    const get = id => context.document.getElementById(id);
    const gallery = get("menuDetailGallery");
    const status = get("menuDetailGalleryStatus");
    const rows = context.normalizeMenuRows([plain, spicy]);
    const [card] = context.prepareMenuFlavorFamilies(rows);
    const [first, last] = context.getMenuGallery(card);
    gallery.children = [];
    context.renderMenuDetailGallery(card);
    assert.equal(gallery.innerHTML.match(/type="radio"/g).length, 2);
    assert.equal(gallery.innerHTML.match(/data-loop-copy aria-hidden="true"/g).length, 2);

    // Give the rendered slides a fixed width to simulate native scroll snapping.
    gallery.classList.contains = name => name === "is-menu-set";
    gallery.clientWidth = 100;
    gallery.scrollTo = ({ left }) => { gallery.scrollLeft = left; };
    gallery.children = Array.from(gallery.innerHTML.matchAll(/<(?:label|div)\s+class="menu-detail-slide [^>]+>/g),
      ([html], i) => ({
        offsetLeft: 100 * i, offsetWidth: 100, classList: { toggle() {} },
        hasAttribute: name => html.includes(name),
        dataset: {
          galleryIndex: html.match(/data-gallery-index="(\d+)"/)[1],
          flavorOptionId: html.match(/data-flavor-option-id="([^"]+)"/)[1]
        }
      }));
    gallery.querySelectorAll = () => gallery.children;
    let selected;
    context.selectMenuDetailFlavor = id => { selected = id; };
    const check = (position, option) => {
      assert.equal(gallery.scrollLeft, position * 100);
      assert.equal(selected, option.optionId);
      assert.equal(status.innerHTML, `<b>${position}</b><span>/ 2</span>`);
      assert.equal(get("menuDetailGalleryPrev").disabled, false);
      assert.equal(get("menuDetailGalleryNext").disabled, false);
    };
    context.focusMenuDetailFlavor(first.optionId);
    check(1, first);
    gallery.scrollLeft = 0;
    context.settleMenuDetailGallery();
    check(2, last);
    context.scrollMenuDetailGallery(1);
    assert.equal(selected, first.optionId);
    context.settleMenuDetailGallery();
    check(1, first);
    context.scrollMenuDetailGallery(-1);
    context.scrollMenuDetailGallery(-1);
    check(1, first);
    context.scrollMenuDetailGallery(-1);
    context.scrollMenuDetailGallery(1);
    check(1, first);
    context.focusMenuDetailFlavor(last.optionId);
    check(2, last);
    gallery.scrollLeft = 300;
    context.settleMenuDetailGallery();
    check(1, first);
  }
});

test("QR cards lead with the cover and show up to two other distinct flavor photos", () => {
  const context = createOrderContext();
  const preview = (rows) => {
    const [card] = context.prepareMenuFlavorFamilies(context.normalizeMenuRows(rows));
    const html = context.renderMenuPreviewGallery(card);
    const photos = Array.from(html.matchAll(/data-src="([^"]+)"/g), match => match[1]);
    return { html, photos };
  };
  const original = { ...plain, image_url: "original.jpg" };
  const cover = { ...original, flavor_group: { ...plain.flavor_group, cover: true } };
  const extra = (id, image_url) => ({ ...plain, id, image_url, flavor_group: MenuFlavors.membership(group, id) });
  assert.deepEqual(preview([original]).photos, ["original.jpg"]);
  const pair = preview([spicy, cover]);
  assert.deepEqual(pair.photos, ["original.jpg", "hot.jpg"]);
  assert.match(pair.html, /is-pair/);
  const many = preview([spicy, cover, extra(3, "hot.jpg"), extra(4, ""), extra(5, "soy.jpg"), extra(6, "garlic.jpg")]);
  assert.deepEqual(many.photos, ["original.jpg", "hot.jpg", "soy.jpg"]);
  assert.match(many.html, /aria-label="View 6 variations of Wings"/);
  assert.doesNotMatch(many.html, /menu-preview-count|MENUS/);
  assert.deepEqual(preview([spicy, original, extra(3, "soy.jpg")]).photos, ["hot.jpg", "original.jpg", "soy.jpg"]);
});

test("QR preview photos have no emoji or text overlays even for flavors with icons", () => {
  const context = createOrderContext();
  const soju = { ...group, id: "soju", nameEn: "Soju" };
  const [card] = context.prepareMenuFlavorFamilies(context.normalizeMenuRows([
    { id: 1, name_en: "Peach", image_url: "peach.jpg", flavor_group: MenuFlavors.membership(soju, 1) },
    { id: 2, name_en: "Jinro", image_url: "jinro.jpg", flavor_group: MenuFlavors.membership(soju, 2) }
  ]));
  const preview = context.renderMenuPreviewGallery(card);
  assert.match(preview, /peach\.jpg.*jinro\.jpg/s);
  assert.equal(preview.replace(/<[^>]*>/g, "").trim(), "");
});

test("QR soju uses each menu photo or the default, never a different bottle", () => {
  const context = createOrderContext();
  const soju = { ...group, id: "soju", nameEn: "Soju" };
  const placeholder = "https://example.com/ehwa.webp";
  const rows = [
    ["Hallasan", placeholder], ["Grapefruit", placeholder], ["Green Apple", placeholder],
    ["Peach", placeholder], ["Plum", placeholder], ["Cocktail Soju", placeholder],
    ["Green Grape", "soju-green-grape.webp"], ["Sero - Apricot", "soju-sero-apricot.webp"],
    ["New flavor", ""]
  ].map(([name_en, image_url], i) => ({
    id: i + 1, name_en, image_url, flavor_group: MenuFlavors.membership(soju, i + 1)
  }));
  const [card] = context.prepareMenuFlavorFamilies(context.normalizeMenuRows(rows));
  const gallery = context.getMenuGallery(card);
  assert.deepEqual(Array.from(gallery, image => image.imageUrl),
    rows.map(row => row.image_url || "../../img/edited/ehwa.png"));
  const preview = context.renderMenuPreviewGallery(card);
  assert.match(preview, /soju-green-grape\.webp.*soju-sero-apricot\.webp/s);
  assert.doesNotMatch(preview, /ehwa\.(webp|png)/);
});

test("QR chicken keeps the default photo for missing flavors even when fried chicken has a photo", () => {
  const context = createOrderContext();
  const chicken = { ...group, id: "chicken", nameKo: "순살치킨", nameEn: "Boneless Chicken" };
  const placeholder = "https://example.com/ehwa.webp";
  const rows = [
    { id: 1, name_ko: "순살 후라이드 치킨", image_url: "fried.webp" },
    { id: 2, name_ko: "순살 간장 치킨", image_url: placeholder },
    { id: 3, name_ko: "순살 양념 치킨", image_url: "" }
  ].map(row => ({ ...row, flavor_group: MenuFlavors.membership(chicken, row.id) }));
  const [card] = context.prepareMenuFlavorFamilies(context.normalizeMenuRows(rows));
  const gallery = context.getMenuGallery(card);
  assert.deepEqual(Array.from(gallery, image => image.imageUrl),
    ["fried.webp", placeholder, "../../img/edited/ehwa.png"]);
  assert.deepEqual(Array.from(context.getMenuPreviewImages(card, gallery), image => image.imageUrl), ["fried.webp"]);
});

test("QR gallery, cart and submitted order all use the selected flavor's real menu row", () => {
  const context = createOrderContext();
  const rows = context.normalizeMenuRows([plain, spicy]);
  const [priced] = context.prepareMenuFlavorFamilies(context.normalizeMenuRows([
    { ...plain, image_url: "original.jpg", flavor_group: { ...plain.flavor_group, sort: "price" } },
    { ...spicy, flavor_group: { ...spicy.flavor_group, sort: "price", cover: true } }
  ]));
  const preview = context.renderMenuPreviewGallery(priced);
  assert.match(preview, /hot\.jpg.*original\.jpg/s);
  assert.doesNotMatch(preview, /menu-preview-count|MENUS/);
  assert.equal(context.getMenuDetailVariant(priced).price, 12);
  assert.equal(context.getMenuGallery(priced)[1].imageUrl, "hot.jpg");
  const [card] = context.prepareMenuFlavorFamilies(rows);
  assert.equal(card.nameKo, "치킨윙");
  assert.equal(card.price, 12);
  const images = context.getMenuGallery(card);
  assert.equal(images.length, 2);
  assert.equal(images[0].imageUrl, "hot.jpg");
  const hot = context.getMenuDetailVariant(card, images[0].optionId);
  assert.equal(hot.price, 15);
  assert.equal(hot.description, "Hot sauce");
  assert.equal(hot.nameKo, spicy.name_ko);
  const original = context.getMenuDetailVariant(card, images[1].optionId);
  assert.equal(original.price, 12);
  context.card = card;
  vm.runInContext("menuCards = [card]; currentQrSession = {};", context);
  for (const variant of [hot, original]) {
    const option = variant.option;
    context.addToCart(context.getMenuId(card), [{ ...option, groupId: "flavor", optionId: option.id }]);
  }
  const { items } = context.buildOrderPayload({});
  const cart = context.document.getElementById("orderListMobile").innerHTML;
  assert.match(cart, /<strong lang="en">Hot<\/strong>\s*<span lang="ko">매운 윙<\/span>/);
  assert.equal(items[0].nameKo, spicy.name_ko);
  assert.equal(items[0].nameEn, spicy.name_en);
  assert.equal(items.length, 2);
  assert.equal(items[0].menuId, "menu-2");
  assert.equal(items[0].unitPrice, 15);
  assert.equal(items[1].menuId, "menu-1");
  assert.equal(items[1].unitPrice, 12);
  assert.equal(items[1].customizations.length, 0);
});
