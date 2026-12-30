// In-memory only. Run with @electric-sql/pglite@0.6.4 available via NODE_PATH.
const { PGlite } = require('@electric-sql/pglite');
const { deepStrictEqual: equal, ok, rejects } = require('node:assert');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

const sql = file => readFileSync(join(__dirname, file), 'utf8').replace(/\r/g, '');
function migration(name) {
  const dir = '../../supabase/migrations/';
  const files = readdirSync(join(__dirname, dir)).filter(f => f.endsWith('_' + name + '.sql'));
  equal(files.length, 1, 'Expected one migration for ' + name);
  return sql(dir + files[0]);
}

function section(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + 1);
  ok(start >= 0 && end > start, 'Missing SQL section starting at ' + from);
  return source.slice(start, end);
}

async function setup(db) {
  const base = sql('../sql/setup/dining-complete-setup.sql');
  const day = migration('downtown_automatic_business_day');
  await db.exec([
    section(sql('../queen-payment-history/fixture.sql'), 'CREATE ROLE anon', 'CREATE TABLE public.dining_parties'),
    section(base, 'create table if not exists public.dining_requests', 'alter table public.dining_requests enable'),
    section(base, 'create table if not exists public.dining_parties', 'create or replace function public.create_dining_guest_display_code'),
    'alter table public.dining_parties add column expected_guest_count int;',
    section(migration('dining_business_day_payments'), 'create table if not exists public.dining_business_days', '-- Preserve the currently active'),
    section(day, 'alter table public.dining_business_days', '-- Serialize the scheduled job'),
    section(migration('dining_manual_orders_adjustments'), 'alter table public.dining_order_items', 'create or replace function private.dining_request_current_summary'),
    section(day, 'create function private.dining_day_totals', 'create function private.maintain_downtown_business_days'),
    section(migration('queen_merge_tables'), 'create table private.queen_table_merges', 'create index queen_table_merges_target_idx'),
    `create schema admin;
     create table admin.admin_users(user_id uuid);
     create table auth.sessions(user_id uuid, id uuid, not_after timestamptz);
     create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
     create function admin.king_view_allowed() returns boolean language sql stable as $$
       select coalesce(current_setting('test.king_view',true)='yes',false)
     $$;`,
    migration('king_branch_history'),
    'grant execute on function private.king_branch_status(date), public.king_branch_status(date) to anon;',
    'begin;', migration('king_status_totals'), 'commit;'
  ].join('\n'));
}

const data = `
  create temporary view anchor as select private.downtown_business_date(now()) as today;
  insert into dining_business_days (id,branch,business_date,rolled_over_at)
    select 1,'downtown',today,null::timestamptz from anchor union all
    select 2,'downtown',today-1,now() from anchor union all
    select 3,'uptown',today,null from anchor;
  insert into dining_parties (id,branch,business_day_id,expected_guest_count,status,closed_at) values
    (11,'downtown',1,5,'ACTIVE',null),(12,'downtown',1,3,'CLOSED',now()),
    (13,'downtown',1,4,'CLOSED',now()),(14,'downtown',1,8,'VOID',now()),
    (21,'downtown',2,2,'ACTIVE',null),(31,'uptown',3,3,'ACTIVE',null);
  insert into private.queen_table_merges values (12,11,'downtown',gen_random_uuid(),now(),'{}');
  insert into dining_tables (id,branch,table_code,current_party_id) values
    (1,'downtown','A',11),(2,'downtown','B',11),(3,'downtown','C',21),(4,'uptown','A',31);
  insert into dining_party_tables (party_id,table_id) select current_party_id,id from dining_tables;
  insert into dining_requests (id,branch,table_code,kind,request_type,business_day_id,party_id,item_count,items) values
    (101,'downtown','A','order','order',1,11,5,'[{"menuId":"menu-2","category":"Drink"},
      {"menuId":"menu-1","category":"Mains"},{"menuId":"menu-2","category":"Drink"}]'),
    (102,'downtown','B','order','order',1,13,2,'[{"menuId":"menu-5"},{"menuId":"menu-7","category":"Drink"}]'),
    (201,'downtown','C','order','order',2,21,1,'[{"menuId":"menu-2","category":"Beverages"}]'),
    (301,'uptown','A','order','order',3,31,1,'[{"menuId":"menu-2","category":"Mains"}]');
  insert into dining_order_items (id,request_id,business_day_id,party_id,table_id,menu_id,quantity,unit_price,line_total,payable_total,status) values
    (1,101,1,11,1,'menu-2',1,10,10,11.30,'canceled'), (2,101,1,11,1,'menu-1',1,20,20,22.60,'completed'),
    (3,101,1,11,1,'menu-2',3,10,30,33.90,'preparing'),(4,102,1,13,2,'menu-5',1,1,1,1.13,'completed'),
    (5,102,1,13,2,'menu-6',1,2,2,2.26,'completed'), (6,201,2,21,3,'menu-2',1,7,7,7.91,'completed'),
    (7,301,3,31,4,'menu-2',1,9,9,10.17,'completed');
  insert into dining_order_item_adjustments (branch,business_day_id,party_id,request_id,order_item_id,
    quantity_before,quantity_delta,quantity_after,payable_before,payable_delta,payable_after,idempotency_key,request_payload) values
    ('downtown',1,11,101,3,3,-1,2,33.90,-11.30,22.60,gen_random_uuid(),'{"action":"delete"}'),
    ('downtown',1,11,101,3,2,-1,1,22.60,-11.30,11.30,gen_random_uuid(),'{"action":"void"}');
  insert into dining_payments (branch,business_day_id,party_id,amount,idempotency_key,request_payload)
    values ('downtown',1,13,3.39,gen_random_uuid(),'{}');
`;

test('King sales split and cumulative visits', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await setup(db);
  await db.exec(data);
  const [{ yesterday, tomorrow }] = (await db.query('select (today-1)::text yesterday, (today+1)::text tomorrow from anchor')).rows;
  const read = async date => (await db.query('select public.king_branch_status($1::date) as data', [date])).rows[0].data;
  await db.exec('set role anon');
  await rejects(read(null), /KING_ADMIN_REQUIRED/);
  await db.exec("set test.king_view='yes'");
  await rejects(read(tomorrow), /FUTURE_BUSINESS_DATE/);
  const [down, up] = await read(null);
  const [past, empty] = await read(yesterday);
  const totals = row => [row.total, row.drink_total, row.food_total, row.unclassified_total];
  await t.test('current occupancy includes carryover, cumulative guests exclude carryover, void and merged-away parties', () => {
    equal([down.active_tables, down.active_guests, down.party_count, down.guest_count], [3,7,2,9]);
    equal([up.active_tables, up.active_guests, up.party_count, up.guest_count], [1,3,1,3]);
    equal(down.visits, []);
    equal(past.visits.map(v => [v.guests, v.tables]), [[2,['C']]]);
    equal([past.guest_count, empty.guest_count], [2,0]);
  });
  await t.test('category snapshots survive cancellation, partial void, deletion and missing or mismatched menu IDs', () => {
    equal(totals(down), [37.29,11.30,22.60,3.39]);
    equal([down.paid, down.voids.length, down.voids[0].amount], [3.39,1,11.30]);
    equal(totals(up), [10.17,0,10.17,0]);
    equal(totals(past), [7.91,7.91,0,0]);
    equal(totals(empty), [0,0,0,0]);
  });
});
