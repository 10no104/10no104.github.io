const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync, existsSync } = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");

const root = resolve(__dirname, "..");
const script = readFileSync(resolve(root, "js/dining-legacy-links.js"), "utf8");
const pages = ["cashier", "queen", "table", "qr", "qr-poster"];

function redirect(path) {
  const { pathname, search, hash } = new URL(path, "https://www.ehwa.ca");
  let result;
  const location = { pathname, search, hash, replace(url) { result = url; } };
  vm.runInNewContext(script, { location, URLSearchParams });
  return result;
}

test("printed cards reach the right order page and plain links open the menu", () => {
  assert.equal(redirect("/test/menu/?qr=01"), "/downtown/order/?qr=01");
  assert.equal(redirect("/test/menu/?qr=8&store=uptown#cart"), "/uptown/order/?qr=8&store=uptown#cart");
  assert.equal(redirect("/test/menu/index.html?branch=Uptown&q=3"), "/uptown/order/?branch=Uptown&q=3");
  assert.equal(redirect("/test/menu/"), "/downtown/menu/");
  assert.equal(redirect("/test/menu/?store=uptown#drinks"), "/uptown/menu/?store=uptown#drinks");
});

test("old bookmarks keep the page, branch, original query string and fragment", () => {
  for (const page of pages) {
    const suffix = "?store=uptown&branch=UPTOWN&note=a%20b#online";
    assert.equal(redirect(`/test/${page}.html${suffix}`), `/uptown/${page}.html${suffix}`);
    assert.equal(redirect(`/test/${page}`), `/downtown/${page}.html`);
  }
  assert.equal(redirect("/test/queen.html?guest=AB23"), "/downtown/queen.html?guest=AB23");
});

test("ambiguous locations and unknown legacy pages do not redirect", () => {
  for (const query of ["store=", "store=unknown", "store=uptown&store=downtown",
    "branch=uptown&store=downtown", "branch=%2F%2Fexample.com"]) {
    assert.equal(redirect("/test/menu/?qr=8&" + query), undefined);
    assert.equal(redirect("/test/queen.html?" + query), undefined);
  }
  assert.equal(redirect("/test/other.html?store=uptown"), undefined);
});

test("current menus keep their own location and browsing never redirects", () => {
  for (const branch of ["uptown", "downtown"]) {
    const query = branch === "uptown" ? "?store=downtown" : "?store=uptown";
    assert.equal(redirect(`/${branch}/menu/${query}`), undefined);
    assert.equal(redirect(`/${branch}/menu/${query}&qr=2`), `/${branch}/order/${query}&qr=2`);
    assert.equal(redirect(`/${branch}/order/?qr=2`), undefined);
  }
});

test("legacy entry points only load the redirect and offer working branch links", () => {
  for (const file of ["menu/index.html", ...pages.map(page => page + ".html")]) {
    const html = readFileSync(resolve(root, "test", file), "utf8");
    const scripts = [...html.matchAll(/<script src="([^"]+)"/g)];
    assert.equal(scripts.length, 1);
    const url = new URL("/test/" + file, "https://www.ehwa.ca");
    assert.equal(new URL(scripts[0][1], url).pathname, "/js/dining-legacy-links.js");
    const links = [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => new URL(href, url).pathname);
    for (const branch of ["downtown", "uptown"]) {
      assert.ok(links.includes(`/${branch}/${file.replace("index.html", "")}`));
      assert.ok(existsSync(resolve(root, branch, file)));
      assert.ok(existsSync(resolve(root, branch, "order/index.html")));
    }
  }
});
