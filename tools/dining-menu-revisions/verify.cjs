// Offline only. Use @electric-sql/pglite locally or via NODE_PATH.
const { PGlite } = require('@electric-sql/pglite');
const { deepStrictEqual: equal, notStrictEqual: different, rejects } = require('node:assert');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

const migrations = join(__dirname, '../../supabase/migrations');
const files = readdirSync(migrations).filter(file => file.endsWith('_dining_menu_revisions.sql'));
equal(files.length, 1, 'Expected one menu revision migration');
const migration = readFileSync(join(migrations, files[0]), 'utf8');

const fixture = `
  create role anon;
  create role authenticated;
  create role service_role;
  create table public.menu_items (
    id bigint primary key, branches text, is_available boolean, sort_order int, all_sort_order int,
    category text default 'Food', label text default 'Soup', name_ko text default '국', name_en text,
    description text default 'Hot', price numeric default 12.50, image_url text default '/soup.webp',
    tags text default 'spicy', ingredient text default 'onion', flavor_group jsonb default '{"id":9}',
    romanized_name text default 'Guk', internal_note text default 'staff only'
  );
  insert into public.menu_items (id, branches, is_available, sort_order, all_sort_order, name_en) values
    (4, 'downtown', true, 10, 1, 'Stew'), (2, 'both', true, 10, 2, 'Soup'),
    (1, 'downtown', true, null, 4, 'Rice'), (3, 'uptown', true, 1, 3, 'Tea'),
    (5, 'both', false, 1, 5, 'Sold out'), (6, 'both', true, 1, 6, 'Hidden');
  alter table public.menu_items enable row level security;
  create policy guest_menu on public.menu_items for select using (id <> 6);
  grant select on public.menu_items to anon, authenticated;

  -- Stand in for the existing staff RPC, with distinct fields, order and branch checks.
  create function public.get_dining_staff_menu(p_branch text) returns jsonb
    language plpgsql stable security definer set search_path = '' as $$
  begin
    if p_branch is distinct from current_setting('test.staff_branch', true) then
      raise exception 'STAFF_DENIED' using errcode = '42501';
    end if;
    return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'romanized_name', romanized_name, 'price', price
    ) order by all_sort_order, id), '[]'::jsonb) from public.menu_items
    where branches in ('both', p_branch) and is_available);
  end;
  $$;
  revoke all on function public.get_dining_staff_menu(text) from public;
  grant execute on function public.get_dining_staff_menu(text) to authenticated;
`;

test('Dining menu revisions', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(fixture);
  await db.exec('begin;\n' + migration + '\ncommit;');

  async function read(fn, role, branch, revision) {
    await db.exec('set role ' + role);
    try {
      const args = revision === undefined ? [branch] : [branch, revision];
      const sql = 'select public.' + fn + '(' + (args.length === 1 ? '$1' : '$1,$2') + ') as result';
      return (await db.query(sql, args)).rows[0].result;
    } finally {
      await db.exec('reset role');
    }
  }
  const guest = (branch = 'downtown', revision, role = 'anon') =>
    read('get_public_menu_if_changed', role, branch, revision);
  const staff = (branch = 'downtown', revision, role = 'authenticated') =>
    read('get_dining_staff_menu_if_changed', role, branch, revision);
  const ids = response => response.items.map(row => row.id);

  await t.test('guests see available items in their branch, respecting RLS, field selection and stable ties', async () => {
    const menu = await guest(' Downtown ');
    equal(menu.branch, 'downtown');
    equal(menu.unchanged, false);
    equal(ids(menu), [2, 4, 1]);
    equal(menu.items[0], {
      id: 2, sort_order: 10, all_sort_order: 2, category: 'Food', label: 'Soup', name_ko: '국', name_en: 'Soup',
      description: 'Hot', price: 12.5, image_url: '/soup.webp', tags: 'spicy', ingredient: 'onion', flavor_group: { id: 9 }
    });
    equal(await guest('downtown', null, 'authenticated'), menu);
    equal(await guest('downtown', menu.revision), { branch: 'downtown', revision: menu.revision, unchanged: true });
    equal(ids(await guest('uptown', menu.revision)), [3, 2]);
  });

  await t.test('RPC grants and branch validation apply before returning data', async () => {
    const grants = await db.query(`
      select role_name,
        has_function_privilege(role_name, 'public.get_public_menu_if_changed(text,text)', 'execute') as guest,
        has_function_privilege(role_name, 'public.get_dining_staff_menu_if_changed(text,text)', 'execute') as staff
      from (values ('anon'), ('authenticated'), ('service_role')) as roles(role_name) order by role_name`);
    equal(grants.rows, [
      { role_name: 'anon', guest: true, staff: false },
      { role_name: 'authenticated', guest: true, staff: true },
      { role_name: 'service_role', guest: false, staff: false }
    ]);
    for (const role of ['anon', 'service_role']) await rejects(staff('downtown', null, role), /permission denied/);
    await rejects(guest('downtown', null, 'service_role'), /permission denied/);
    for (const branch of ['other', null, ' ']) {
      await rejects(guest(branch), /INVALID_BRANCH/);
      await rejects(staff(branch), /INVALID_BRANCH/);
    }
  });

  await t.test('staff checks run even for known revisions and staff-only edits leave guest caches intact', async () => {
    await rejects(staff(), /STAFF_DENIED/);
    await db.exec("set test.staff_branch = 'downtown'");
    const menu = await staff(' Downtown ');
    equal(ids(menu), [4, 2, 1, 6]);
    equal(menu.items[0], { id: 4, romanized_name: 'Guk', price: 12.5 });
    equal(await staff('downtown', menu.revision), { branch: 'downtown', revision: menu.revision, unchanged: true });
    await rejects(staff('uptown', menu.revision), /STAFF_DENIED/);
    await db.exec("set test.staff_branch = 'uptown'");
    await rejects(staff('downtown', menu.revision), /STAFF_DENIED/);
    await db.exec("set test.staff_branch = 'downtown'");
    const before = await guest();
    await db.exec("update public.menu_items set romanized_name = 'Guk A' where id = 4");
    const after = await staff('downtown', menu.revision);
    different(after.revision, menu.revision);
    equal(after.items[0].romanized_name, 'Guk A');
    equal((await guest('downtown', before.revision)).unchanged, true);
  });

  await t.test('only visible price, sort, availability, branch or deletion changes invalidate a guest revision', async () => {
    let menu = await guest();
    await db.exec('update public.menu_items set price = 30 where id in (3,5,6)');
    equal((await guest('downtown', menu.revision)).unchanged, true);
    async function change(sql, expected) {
      await db.exec(sql);
      const next = await guest('downtown', menu.revision);
      different(next.revision, menu.revision);
      equal(next.unchanged, false);
      equal(ids(next), expected);
      menu = next;
    }
    await change('update menu_items set price = 18 where id = 4', [2, 4, 1]);
    equal(menu.items[1].price, 18);
    await change('update menu_items set sort_order = 1 where id = 1', [1, 2, 4]);
    await change('update menu_items set is_available = false where id = 1', [2, 4]);
    await change("update menu_items set branches = 'uptown' where id = 2", [4]);
    await change('delete from menu_items where id = 4', []);
  });

  await t.test('identical empty menus have distinct branch revisions and an unchanged response omits items', async () => {
    await db.exec('delete from menu_items');
    const down = await guest();
    const up = await guest('uptown', down.revision);
    equal(down.items, []);
    equal(up.items, []);
    different(down.revision, up.revision);
    equal(await guest('uptown', up.revision), { branch: 'uptown', revision: up.revision, unchanged: true });
    await db.exec("set test.staff_branch = 'downtown'");
    const kitchen = await staff();
    equal(kitchen.items, []);
    await db.exec("set test.staff_branch = 'uptown'");
    const other = await staff('uptown', kitchen.revision);
    equal(other.items, []);
    different(other.revision, kitchen.revision);
  });
});
