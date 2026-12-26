const { test } = require("node:test");
const assert = require("node:assert/strict");
const menu = require("../../js/king-menu.js");
const flavors = require("../../js/menu-flavors.js");

function flavor(id, branch, name, price, group = "soju", position = id) {
  return { id, branches: branch, name_ko: name, price, is_available: true,
    category: "Drink", image_url: "image-" + id,
    flavor_group: { id: group, nameKo: "과일소주", position } };
}

test("a single search hit shows the complete QR pair with independent covers and starting prices", () => {
  const a = flavor(1, "downtown", "자몽", 19);
  const b = flavor(2, "downtown", "사과", 17);
  const c = flavor(3, "uptown", "사과", 18, "other");
  const d = flavor(4, "uptown", "자몽", 21, "other");
  a.flavor_group.cover = true;
  const cards = menu.comparisonCards([a, b, c, d], [c], flavors);
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card.downtown[0].image_url, a.image_url);
  assert.equal(card.uptown[0].image_url, c.image_url);
  assert.equal(card.downtown[0].price, 17);
  assert.equal(card.uptown[0].price, 18);
  assert.deepEqual(card.rows, [{ downtown: b, uptown: c }, { downtown: a, uptown: d }]);
});

test("a shared item can be grouped at only one branch, and hidden items remain editable", () => {
  const a = flavor(1, "both", "자몽", 22);
  const b = flavor(2, "downtown", "사과", 16);
  const hidden = flavor(3, "uptown", "딸기", 12);
  hidden.is_available = false;
  const items = [a, b, hidden];
  const cards = menu.comparisonCards(items, items, flavors);
  assert.equal(cards.length, 2);
  assert.deepEqual(cards[0].downtown[0].group.members, [b, a]);
  assert.deepEqual(cards[0].uptown, [a]);
  assert.equal(cards[1].rows[0].uptown, hidden);
  assert.equal(cards[1].grouped, false);
});

test("manual order stays independent of the lowest price and hidden cover", () => {
  const a = flavor(1, "both", "자몽", 21);
  const b = flavor(2, "both", "사과", 18);
  const hidden = flavor(3, "both", "딸기", 11);
  hidden.is_available = false;
  hidden.flavor_group.cover = true;
  a.flavor_group.sort = b.flavor_group.sort = "manual";
  const [card] = menu.comparisonCards([hidden, a, b], [a, b], flavors);
  assert.equal(card.downtown[0].price, 18);
  assert.equal(card.downtown[0].image_url, a.image_url);
  assert.deepEqual(card.rows.map(row => row.uptown), [a, b]);
});

test("same-named groups with distinct flavors compare without inventing item matches", () => {
  const items = [flavor(1, "downtown", "A", 10), flavor(2, "downtown", "B", 12),
    flavor(3, "uptown", "C", 11, "other"), flavor(4, "uptown", "D", 14, "other")];
  const cards = menu.comparisonCards(items, items, flavors);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].rows.length, 4);
  assert.ok(cards[0].rows.every(row => !row.downtown || !row.uptown));
});
