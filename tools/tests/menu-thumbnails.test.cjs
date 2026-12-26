const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const vm = require("node:vm");

const root = join(__dirname, "..", "..");
const source = readFileSync(join(root, "js", "menu-thumbnails.js"), "utf8");
const script = readFileSync(join(root, "js", "dining-order.js"), "utf8");
const ctx = vm.createContext({ window: {} });
vm.runInContext(source, ctx);
vm.runInContext(script.slice(script.indexOf("function loadMenuImage("), script.indexOf("function initLazyMenuImages(")), ctx);

test("each mapped preview has a matching versioned WebP on both branches", () => {
  const base = JSON.parse(source.match(/const base = (.*);/)[1]);
  const files = JSON.parse(source.match(/const files = (\{[\s\S]*?\});/)[1]);
  const paths = new Set();
  for (const [key, version] of Object.entries(files)) {
    const preview = ctx.window.menuThumbnail(base + key);
    assert.equal(preview, "../../assets/menu-thumbnails/" + version + ".webp");
    const data = readFileSync(join(root, "downtown", "menu", preview));
    assert.equal(data.toString("ascii", 8, 12), "WEBP");
    assert.equal(createHash("sha256").update(data).digest("hex").slice(0, 16), version);
    paths.add(version);
  }
  assert.ok(paths.size > 0);
  assert.equal(paths.size, readdirSync(join(root, "assets", "menu-thumbnails")).length);
  for (const b of ["downtown", "uptown"]) for (const page of ["menu", "order"]) {
    const html = readFileSync(join(root, b, page, "index.html"), "utf8");
    assert.match(html, /menu-thumbnails\.js[\s\S]*dining-order\.js/);
  }
});

test("failed previews fall back once and a changed source URL bypasses old previews", () => {
  const url = "https://pub-629916be3bfa4e17a06590d0da6e7b4a.r2.dev/ehwa.webp";
  let failed;
  const image = {dataset:{src:url}, classList:{remove() {}}, removeAttribute() {},
    addEventListener(event, handler, opts) {
      assert.equal(event, "error");
      assert.equal(opts.once, true);
      failed = handler;
    }};
  ctx.loadMenuImage(image);
  assert.match(image.src, /menu-thumbnails/);
  failed();
  assert.equal(image.src, url);
  for (const next of [url + "?v=next", "https://example.org/ehwa.webp", url.replace("ehwa", "new")]) {
    assert.equal(ctx.window.menuThumbnail(next), next);
  }
});
