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
| `test/` | Compatibility links for printed QR codes and old bookmarks. Keep these public paths working. |
| `tests/`, `tests/sql/` | Node tests and SQL validation scripts |
| `tools/` | Thumbnail builder, offline database checks and SQL utilities. The checks use the historical schema in `tools/sql/setup/`. |
| `supabase/` | Database migrations, functions and configuration |
| [`archive/`](archive/README.md) | Earlier site versions, source files and experiments |

## Script verification

Run the Node tests from the repository root with Node.js 24. The suite uses built-in modules.

```bash
node --test "tests/*.test.js" "tests/*.test.cjs"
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

## Styling preference
- Keep CSS in separate stylesheet files whenever possible.
- Avoid inline HTML styles unless absolutely necessary.
