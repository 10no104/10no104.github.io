// Exercise the actual King write and both menu readers offline. No live orders.
const test = require("node:test");
const assert = require("node:assert/strict");
const { PGlite } = require("@electric-sql/pglite");
const { readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

const dir = join(__dirname, "../../supabase/migrations");
function migration(name) {
  const file = readdirSync(dir).find(file => file.endsWith("_" + name + ".sql"));
  return readFileSync(join(dir, file), "utf8");
}

test("King edits reach guest and Queen revisions without changing the order identity", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role authenticated;
    create role anon;
    create role service_role;
    create schema menu;
    create schema admin;
    create schema auth;
    create schema private;
    create table admin.admin_users(user_id int primary key);
    insert into admin.admin_users values (1);
    create function auth.uid() returns int language sql as $$ select 1 $$;
    create function private.assert_dining_admin(b text) returns void language plpgsql as $$
    begin
      if b is distinct from current_setting('test.location', true) then raise exception 'DENIED'; end if;
    end; $$;
    create table menu.menu_items (
      id bigint generated always as identity primary key, branches text, sort_order int, category text,
      label text, name_ko text, romanized_name text, name_en text, description text, price numeric,
      image_url text, tags text, ingredient text, is_available boolean default true,
      created_at timestamptz default now(), updated_at timestamptz default now(), all_sort_order int, flavor_group jsonb
    );
    create view public.menu_items with (security_invoker=true) as select * from menu.menu_items;
    grant usage on schema menu to anon, authenticated;
    grant select on menu.menu_items, public.menu_items to anon;
    grant all on menu.menu_items, public.menu_items to authenticated;
    insert into menu.menu_items (branches,category,name_ko,name_en,price,flavor_group) values
      ('both','Fried-Chicken','순살 후라이드 치킨','Original',21,'{"id":"chicken","nameKo":"순살 치킨","nameEn":"Chicken","position":1,"cover":true}'),
      ('uptown','Fried-Chicken','순살 간장 치킨','Soy',22,'{"id":"chicken","nameKo":"순살 치킨","nameEn":"Chicken","position":2}'),
      ('downtown','Mains','닭갈비','Dak Galbi',25,null),
      ('both','Soups','홍합탕','Honghaptang',15,null);
  `);
  const availability = migration("queen_menu_availability");
  const revisions = migration("dining_menu_revisions");
  await db.exec("begin;" + availability.slice(0, availability.indexOf("create function private.set_queen_menu_sold_out"))
    + revisions.slice(revisions.indexOf("create function public.get_dining_staff_menu_if_changed"))
    + migration("king_common_menu") + "commit;");
  await db.exec(`insert into menu.queen_sold_out values
      ('uptown',1,'2026-12-22'), ('downtown',1,'2026-12-23'), ('uptown',4,'2026-12-24');`);
  await db.exec("begin;" + migration("editable_menu_names") + "commit;");
  const ordering = readFileSync(join(__dirname, "../sql/setup/dining-production-hardening.sql"), "utf8");
  await db.exec(ordering.slice(ordering.indexOf("create or replace function private.normalize_dining_order_items("),
    ordering.indexOf("revoke all on function private.normalize_dining_order_items")));
  for (const testFile of ["king-branch-menu-validation.sql", "king-common-menu-validation.sql", "king-qr-flavors-validation.sql"]) {
    await db.exec(readFileSync(join(__dirname, "../tests/sql", testFile), "utf8"));
  }
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  async function read(scope, rev = null, branch = "uptown") {
    return (await rows("select public.get_" + scope + "_menu_if_changed($1,$2) as data", [branch, rev]))[0].data;
  }
  async function edit(id, branch, fields) {
    const [old] = await rows("select id, branches,updated_at::text from public.menu_items where id=$1", [id]);
    return rows("select * from public.king_save_branch_menu($1,$2::jsonb)", [branch, JSON.stringify([{ ...old, fields }])]);
  }
  await db.exec("set role anon");
  const guest = await read("public");
  assert.deepEqual(guest.items.map(r => r.id), [1,2,4]);
  const [first] = guest.items;
  assert.equal(first.flavor_group.romanizedName, "Sunsal Chicken");
  assert.equal(first.flavor_group.translationEn, "Boneless Fried Chicken");
  assert.equal(first.flavor_group.cover, true);
  assert.equal(first.romanized_name, "Sunsal Fried Chicken");
  assert.equal(first.sold_out, true);
  await assert.rejects(read("dining_staff"), /permission denied/);
  await assert.rejects(rows("select * from public.king_save_branch_menu('both','[]')"), /permission denied/);
  await db.exec("set role authenticated; set test.location = 'uptown'");
  const staff = await read("dining_staff");
  await assert.rejects(read("dining_staff", staff.revision, "downtown"), /DENIED/);
  assert.equal(staff.items[0].flavor_group.translationEn, first.flavor_group.translationEn);
  await edit(1, "both", { translation_en: "Boneless Chicken Special" });
  for (const [scope, rev] of [["public",guest.revision],["dining_staff",staff.revision]]) {
    const result = await read(scope, rev);
    assert.notEqual(result.revision, rev);
    assert.equal(result.items[0].translation_en, "Boneless Chicken Special");
    assert.equal(result.items[0].name_en, "Original");
    assert.equal(result.items[0].price, 21);
    assert.equal(result.items[0].sold_out, true);
    assert.equal((await read(scope,result.revision)).unchanged, true);
  }
  const before = await read("dining_staff");
  await edit(1, "both", {flavor_group: {...first.flavor_group, translationEn: "New family"}});
  const changed = await read("dining_staff",before.revision);
  assert.equal(changed.items[0].flavor_group.translationEn,"New family");
  await edit(1, "uptown", {romanized_name: "New title", translation_en: null});
  const down = (await read("public",null,"downtown")).items;
  const up = (await read("dining_staff")).items;
  assert.equal(down[0].translation_en,"Boneless Chicken Special");
  assert.equal(down[0].sold_out,true);
  const split = up.find(r => r.romanized_name === "New title");
  assert.ok(split.id !== 1);
  assert.equal(split.translation_en,null);
  assert.equal(split.sold_out,true);
  assert.equal(split.price,21);
  assert.equal(split.name_en,"Original");
  assert.equal(up.find(r => r.id === 4).sold_out, true);
  await assert.rejects(rows("select menu.rekey_split_sold_out(1,2,'uptown')"), /Invalid menu split/);
  await db.exec("reset role");
  const [order] = await rows("select private.normalize_dining_order_items('uptown',$1::jsonb) as result",
    [JSON.stringify([{menuId:"menu-2", quantity:2, nameEn:"Guest text", customizations:[]}])]);
  assert.equal(order.result[0].nameEn, "Soy");
  assert.equal(order.result[0].lineTotal, 44);

  // The consolidation uses what King shows today. Titles edited since the
  // initial rollout must not revert to the old import or fill cleared lines.
  await db.exec("begin;" + migration("consolidate_guest_names") + "commit;");
  await db.exec("set role authenticated");
  for (const scope of ["public", "dining_staff"]) {
    const result = await read(scope);
    const current = result.items.find(r => r.id === split.id);
    assert.equal(current.name_en, "New title");
    assert.equal(current.translation_en, null);
    assert.equal(current.sold_out, true);
    assert.equal(current.flavor_group.nameEn, "Sunsal Chicken");
    assert.equal(current.flavor_group.translationEn, "New family");
    assert.equal("romanizedName" in current.flavor_group, false);
    assert.equal("romanized_name" in current, false);
    assert.equal(result.items.find(r => r.id === 4).name_en, "Honghaptang");
  }
  await assert.rejects(edit(2, "uptown", {romanized_name: "Outdated tab"}), /새로고침/);
  await edit(2, "uptown", {name_en: "Ganjang Chicken", translation_en: "Soy Fried Chicken"});
  const edited = (await read("dining_staff")).items.find(r => r.id === 2);
  assert.equal(edited.name_en, "Ganjang Chicken");
  assert.equal(edited.translation_en, "Soy Fried Chicken");
  await db.exec("reset role");
  const [newOrder] = await rows("select private.normalize_dining_order_items('uptown',$1::jsonb) as result",
    [JSON.stringify([{menuId:"menu-2", quantity:2, customizations:[]}])]);
  assert.equal(newOrder.result[0].nameEn, "Ganjang Chicken");
  assert.equal(newOrder.result[0].lineTotal, order.result[0].lineTotal);
  assert.equal(order.result[0].nameEn, "Soy");
  for (const testFile of ["king-branch-menu-validation.sql", "king-common-menu-validation.sql", "king-qr-flavors-validation.sql"]) {
    await db.exec(readFileSync(join(__dirname, "../tests/sql", testFile), "utf8"));
  }
  assert.deepEqual(await rows("select branch,menu_id,business_date::text as day from menu.queen_sold_out order by day"),[
    {branch:"uptown",menu_id:split.id,day:"2026-12-22"},
    {branch:"downtown",menu_id:1,day:"2026-12-23"},
    {branch:"uptown",menu_id:4,day:"2026-12-24"}
  ]);
});
