const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const MenuFlavors = require("../js/menu-flavors");
const KingMenu = require("../js/king-menu");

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

function createOrderContext() {
  const source = fs.readFileSync(require.resolve("../js/dining-order"), "utf8");
  const context = vm.createContext({
    MenuFlavors, QR_STORE: "downtown", QR_STORE_LABEL: "Downtown", console,
    document: { getElementById: () => ({}) }
  });
  const start = source.indexOf("async function bootstrap()");
  assert.ok(start > 0);
  vm.runInContext(source.slice(0, start), context);
  return context;
}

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
  vm.runInContext("allMenus = [card]; currentQrSession = {}; renderOrderSummary = () => {};", context);
  for (const variant of [hot, original]) {
    const option = variant.option;
    context.addToCart(context.getMenuId(card), [{ ...option, groupId: "flavor", optionId: option.id }]);
  }
  const { items } = context.buildOrderPayload({});
  assert.equal(items.length, 2);
  assert.equal(items[0].menuId, "menu-2");
  assert.equal(items[0].unitPrice, 15);
  assert.equal(items[1].menuId, "menu-1");
  assert.equal(items[1].unitPrice, 12);
  assert.equal(items[1].customizations.length, 0);
});
