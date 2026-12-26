const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync, existsSync } = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");

const root = resolve(__dirname, "..", "..");
const script = readFileSync(resolve(root, "js/dining-legacy-links.js"), "utf8");
const pages = ["cashier", "queen", "table", "qr", "qr-poster"];

function redirect(path, links = {}) {
  const { pathname, search, hash } = new URL(path, "https://www.ehwa.ca");
  let result;
  const location = { pathname, search, hash, replace(url) { result = url; } };
  const document = {
    addEventListener(event, listener) {
      assert.equal(event, "DOMContentLoaded");
      listener();
    },
    querySelector() { return {}; },
    getElementById(id) { return links[id] ??= {}; }
  };
  vm.runInNewContext(script, { location, URLSearchParams, document });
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
  const links = {};
  assert.equal(redirect("/test/queen.html?store=unknown&guest=AB23", links), undefined);
  assert.equal(links.downtown.href, "/downtown/queen.html");
  assert.equal(links.uptown.href, "/uptown/queen.html");
  for (const url of ["/test/other.html?store=uptown", "/test/", "/test/index.html?qr=2",
    "/test/new/menu/?qr=2", "/404.html", "/missing?qr=2", "/archive/test/queen.html"]) {
    assert.equal(redirect(url), undefined, url);
  }
});

test("current menus keep their own location and browsing never redirects", () => {
  for (const branch of ["uptown", "downtown"]) {
    const query = branch === "uptown" ? "?store=downtown" : "?store=uptown";
    assert.equal(redirect(`/${branch}/menu/${query}`), undefined);
    assert.equal(redirect(`/${branch}/menu/${query}&qr=2`), `/${branch}/order/${query}&qr=2`);
    assert.equal(redirect(`/${branch}/order/?qr=2`), undefined);
  }
});

test("the GitHub Pages fallback loads one shared script and absolute links at any depth", () => {
  const html = readFileSync(resolve(root, "404.html"), "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)];
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0][1].split("?")[0], "/js/dining-legacy-links.js");
  assert.match(html, /name="referrer" content="no-referrer"/);
  for (const [, url] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    assert.match(url, /^\/(?!\/)/);
    const path = url.split("?")[0];
    assert.ok(existsSync(resolve(root, "." + path + (path.endsWith("/") ? "index.html" : ""))), path);
  }
  for (const branch of ["downtown", "uptown"]) {
    assert.ok(html.includes(`id="${branch}" href="/${branch}/menu/"`));
  }
});

test("experiments leave the six printed and bookmarked routes available to the fallback", () => {
  for (const file of ["menu/index.html", ...pages.map(page => page + ".html")]) {
    assert.ok(!existsSync(resolve(root, "test", file)), `/test/${file} would override a legacy link`);
    for (const branch of ["downtown", "uptown"]) {
      assert.ok(existsSync(resolve(root, branch, file)));
      assert.ok(existsSync(resolve(root, branch, "order/index.html")));
    }
  }
});
