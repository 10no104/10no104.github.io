# Contributing Guide

This repository is a static website project.

## Branching
- Always create and work from a feature branch.
- Do not work directly on `main`.

## Project layout

| Directory | Purpose |
| --- | --- |
| `downtown/`, `uptown/` | Live pages for each location |
| `css/`, `js/`, `assets/` | Shared styles, scripts, images and menu thumbnails |
| `img/edited/` | Menu images referenced by the Google Sheets fallback, including the default image |
| `test/` | Workspace for new prototypes. Start with `test/index.html` or a named subfolder. |
| `tools/tests/`, `tools/tests/sql/` | Node tests and SQL validation scripts |
| `tools/` | Thumbnail builder, offline database checks and SQL utilities. The checks use the historical schema in `tools/sql/setup/`. |
| `supabase/` | Database migrations, functions and configuration |
| [`archive/`](archive/README.md) | Earlier site versions, source files and experiments |

## Starting a prototype

Files committed to `test/` can be served publicly. Keep private data and credentials out of prototypes.

GitHub Pages serves [404.html](404.html) for missing paths. Its [shared script](js/dining-legacy-links.js) forwards printed QR codes and old bookmarks to the correct location. A file at the original address takes precedence, so leave these six paths free.

- `/test/menu/` (including `index.html` in that directory)
- `/test/cashier.html`, `/test/queen.html`, `/test/table.html`
- `/test/qr.html`, `/test/qr-poster.html`

For example, a new menu prototype can use `test/new-menu/index.html`.

## Script verification

Run the Node tests from the repository root with Node.js 24. The suite uses built-in modules.

```bash
node --test "tools/tests/*.test.js" "tools/tests/*.test.cjs"
```

For the optional in-memory database checks, make `@electric-sql/pglite@0.6.4` available through `NODE_PATH` or a local install.

```bash
node --test "tools/*/verify.cjs"
```

## Previewing changes

Start a static server from the repository root.

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

Open [the homepage](http://localhost:8080/) or a menu for [Downtown](http://localhost:8080/downtown/menu/) or [Uptown](http://localhost:8080/uptown/menu/).

The standard Python server shows its own error page for missing URLs. Run `node --test tools/tests/legacy-links.test.js` to check the GitHub Pages redirects locally.

## Styling preference
- Keep CSS in separate stylesheet files whenever possible.
- Avoid inline HTML styles unless absolutely necessary.
