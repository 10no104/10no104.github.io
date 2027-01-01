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

// Assemble the repository ledger, QR triggers, checkout, payment allocation,
// sold-out menu and reporting code without loading cron, realtime or Supabase Auth.
async function setup(db) {
  const base = sql('../sql/setup/dining-complete-setup.sql');
  const payments = migration('dining_business_day_payments');
  const manual = migration('dining_manual_orders_adjustments');
  const day = migration('downtown_automatic_business_day');
  const controls = migration('queen_business_day_controls');
  const menu = migration('queen_menu_availability');
  await db.exec([
    'begin;',
    section(sql('../queen-payment-history/fixture.sql'), 'CREATE ROLE anon', 'CREATE TABLE public.dining_parties'),
    `create schema admin;
     create table admin.admin_users(user_id uuid);
     create table auth.sessions(user_id uuid, id uuid, not_after timestamptz);
     create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
     create function admin.king_view_allowed() returns boolean language sql stable as $$
       select coalesce(current_setting('test.king_view',true)='yes',false)
     $$;
     create function private.can_use_dining_staff_session(b text, roles text[]) returns boolean language sql stable as $$
       select b=current_setting('test.branch',true) and current_setting('test.role',true)=any(roles)
     $$;
     create schema staff;
     create table staff.employee_refs(
       staff_key text not null, active boolean not null, branch_scope text not null, job_role text not null,
       ref_code text not null default 'private-code', phone_number text not null default 'private-phone'
     );
     create schema menu;
     create table menu.menu_items(id bigint primary key, name_ko text, name_en text, branches text, is_available bool);
     create view public.menu_items as select * from menu.menu_items;`,
    section(base, 'create table if not exists public.dining_requests', 'alter table public.dining_requests enable'),
    section(base, 'create table if not exists public.dining_qr_sessions', 'alter table public.dining_qr_sessions'),
    section(base, 'create table if not exists public.dining_parties', 'create or replace function public.create_dining_guest_display_code'),
    section(base, 'create table if not exists public.dining_party_qrs', 'create or replace function public.configure_dining_party_qrs'),
    'alter table public.dining_parties add column expected_guest_count int;',
    section(payments, 'create table if not exists public.dining_business_days', '-- Preserve the currently active'),
    section(payments, 'create or replace function private.check_dining_payment_integrity', 'create or replace function private.dining_party_balance_json'),
    section(payments, 'create or replace function public.dining_impl_open_business_day', 'create or replace function public.dining_impl_close_business_day'),
    section(payments, 'create or replace function public.dining_impl_close_party', 'create or replace function public.update_dining_request_status'),
    section(manual, 'alter table public.dining_order_items', 'create or replace function private.dining_request_current_summary'),
    section(manual, 'create or replace function private.dining_party_balance_json', 'create or replace function public.validate_dining_request_qr_session'),
    section(day, 'alter table public.dining_business_days', '-- Serialize the scheduled job'),
    section(day, 'create function private.dining_day_totals', 'create function private.maintain_downtown_business_days'),
    section(payments, 'create or replace function public.close_dining_business_day', 'create or replace function public.get_dining_party_balance'),
    controls.slice(controls.indexOf('create or replace function private.ensure_branch_business_day')),
    migration('queen_open_with_previous_tables'),
    section(menu, 'create table menu.queen_sold_out', 'create or replace function public.get_public_menu_if_changed'),
    menu.slice(menu.indexOf('create function private.queen_menu_items')),
    section(migration('queen_merge_tables'), 'create table private.queen_table_merges', 'create index queen_table_merges_target_idx'),
    migration('king_branch_history'), migration('king_status_totals'), migration('queen_daily_reports'),
    migration('queen_closing_servers'), migration('queen_closing_notes'),
    'commit;'
  ].join('\n'));
}

const seed = `
  create temporary view anchor as select private.downtown_business_date(now()) today;
  insert into staff.employee_refs (staff_key,active,branch_scope,job_role) values
    ('Lee',true,'uptown','server'),('Kim',true,'both','server'),('Park',true,'downtown','server'),
    ('Chef',true,'both','kitchen'),('Former',false,'both','server'),('Assistant',true,'both','server_assistant'),
    ('   ',true,'both','server'),(' Kim ',true,'uptown','server'),(repeat('Z',81),true,'both','server');
  insert into dining_business_days (id, branch, business_date) values
    (10,'downtown',(select today-1 from anchor)), (20,'uptown',(select today from anchor));
  insert into dining_parties (id,branch,business_day_id,expected_guest_count) values
    (11,'downtown',10,2),(12,'downtown',10,3),(13,'downtown',10,1),(21,'uptown',20,4);
  insert into dining_tables (id,branch,table_code,current_party_id) values
    (1,'downtown','A',11),(2,'downtown','B',11),(3,'downtown','C',12),(4,'downtown','D',13),(5,'uptown','A',21);
  insert into dining_party_tables (party_id,table_id) select current_party_id,id from dining_tables;
  insert into dining_party_qrs (branch,party_id,table_id,qr_number) select branch,current_party_id,id,id from dining_tables;
  insert into dining_qr_sessions (branch,qr_number,table_code) select branch,id,table_code from dining_tables;
  insert into menu.menu_items values (1,'콜라','Coke','both',true),(2,'참이슬','Chamisul Fresh','both',true);
  insert into menu.queen_sold_out values ('downtown',1,(select today-1 from anchor)),
    ('downtown',2,(select today-1 from anchor)),('uptown',1,(select today from anchor));
  insert into dining_requests (id,branch,table_code,kind,request_type,business_day_id,party_id,item_count,items) values
    (101,'downtown','A','order','order',10,11,2,'[{"menuId":"menu-2","category":"Drink"}]'),
    (102,'downtown','C','order','order',10,12,2,'[{"menuId":"menu-3","category":"Mains"}]'),
    (201,'uptown','A','order','order',20,21,9,'[{"menuId":"menu-4","category":"Mains"},
      {"menuId":"menu-2","category":"Drink"},{"menuId":"menu-5","category":"Drink"},
      {"menuId":"menu-6","category":"Drink"},{"menuId":"menu-7","category":"Drink"}]');
  insert into dining_order_items (id,request_id,business_day_id,party_id,table_id,menu_id,name_ko,quantity,unit_price,line_total,payable_total,status) values
    (1,101,10,11,1,'menu-2','참이슬',2,10,20,22.60,'completed'),
    (2,102,10,12,3,'menu-3','치킨',2,20,40,45.20,'completed'),
    (3,201,20,21,5,'menu-4','치킨',1,10,10,11.30,'canceled'),
    (4,201,20,21,5,'menu-2','참이슬',5,10,50,56.50,'completed'),
    (5,201,20,21,5,'menu-5','데킬라',1,5,5,5.65,'completed'),
    (6,201,20,21,5,'menu-6','삿포로 피처',1,20,20,22.60,'completed'),
    (7,201,20,21,5,'menu-7','콜라',1,3,3,3.39,'completed');
  insert into dining_order_item_adjustments (branch,business_day_id,party_id,request_id,order_item_id,
    quantity_before,quantity_delta,quantity_after,payable_before,payable_delta,payable_after,idempotency_key,request_payload) values
    ('uptown',20,21,201,4,5,-1,4,56.50,-11.30,45.20,gen_random_uuid(),'{"action":"delete"}'),
    ('uptown',20,21,201,4,4,-2,2,45.20,-22.60,22.60,gen_random_uuid(),'{"action":"void","reason":"returned"}');
  set test.user_id='00000000-0000-4000-8000-000000000001';
  set test.branch='downtown';
  set test.role='manager';
  select private.dining_record_payment('downtown',11,null,'cash',gen_random_uuid(),'[{"orderItemId":1,"amount":5}]');
  set role authenticated;
`;

module.exports = { setup, seed };
if (require.main === module) test('Queen day opening, draft and final closing; King daily detail', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await setup(db);
  await db.exec(seed);
  const read = async (statement, ...args) => (await db.query('select ' + statement + ' as data', args)).rows[0].data;
  const review = branch => read('public.review_dining_business_day($1)', branch);
  const king = date => read('public.king_branch_status($1::date)', date);
  const draft = { needs: '탄산수', notes: '분실물 보관', shifts: [{name: 'Sam', start: '17:00', end: ''}] };
  const extra = { void_notes: '테이블 A 주문 정정', missing: '콜라', restocked: '냅킨\n물티슈' };
  const extraNotes = ({ void_notes, missing, restocked }) => ({ void_notes, missing, restocked });
  const final = { ...draft, closed_at: '04:27', shifts: [{name: 'Sam', start: '17:00', end: '01:30'},
    {name: 'Kim', start: '22:00', end: '04:30'}] };
  const save = (revision, data, finalize = false) =>
    read("public.save_queen_closing('uptown',20,$1,$2,$3)",revision,JSON.stringify(data),finalize);
  const { previous_days: days, target_date: today } = await review('downtown');
  const methods = {11:'card',12:'cash'};
  const menu = {1:true,2:false};
  const open = (payments, stock = menu, snapshot = days) => read(
    "public.open_dining_day_with_payments('downtown',$1,$2,$3,$4)",today,
    JSON.stringify(snapshot),JSON.stringify(stock),JSON.stringify(payments));
  await t.test('only confirmed collections can cover outstanding balances, stale or incomplete reviews roll back', async () => {
    equal((await review('downtown')).close_review,undefined);
    equal(days[0].parties.map(p => [p.tables,p.remaining]),[[['A','B'],17.6],[['C'],45.2],[['D'],0]]);
    await rejects(open(methods,menu,[]),/BUSINESS_DAY_TABLES_CHANGED/);
    await rejects(open({11:'cash'}),/BUSINESS_DAY_PAYMENT_REVIEW/);
    await rejects(open({11:'card',12:'other'}),/BUSINESS_DAY_PAYMENT_REVIEW/);
    await rejects(open({...methods,13:'cash'}),/BUSINESS_DAY_PAYMENT_REVIEW/);
    await rejects(open(methods,{}),/BUSINESS_DAY_MENU_CHANGED/);
    equal((await review('downtown')).previous_days,days);
    await rejects(read("public.open_dining_business_day('downtown',$1,$2,$3)",today,
      JSON.stringify(days),JSON.stringify(menu)),/BUSINESS_DAY_BALANCE_REMAINING/);
    await db.exec("set test.role='floor'");
    await rejects(open(methods),/STAFF_DENIED/);
    await db.exec("set test.role='manager'");
  });
  await t.test('one opening settles remaining allocations once, releases linked tables and QRs, respects sold-out choices', async () => {
    const result = await open(methods);
    equal([result.status,result.business_date],['OPEN',today]);
    await rejects(open(methods),/BUSINESS_DAY_TABLES_CHANGED|BUSINESS_DAY_ALREADY_OPEN/);
    const {close_review: closed} = await review('downtown');
    equal(closed.servers,['Kim','Park']);
    equal([closed.clear_floor,closed.tables,closed.sold_out.map(x => x.id)],[true,[],[2]]);
    await db.exec('reset role');
    equal(await read(`(select jsonb_agg(jsonb_build_array(party_id,payment_method,amount) order by id)
      from dining_payments)`),[[11,'cash',5],[11,'card',17.6],[12,'cash',45.2]]);
    equal(await read("(select count(*)::int from dining_qr_sessions where status='active' and branch='uptown')"),1);
    await db.exec('set role authenticated');
  });
  await t.test('branch and manager authorization, no financial details in close review, King access separate', async () => {
    await rejects(save(0,draft), /STAFF_DENIED/);
    await rejects(king(null), /KING_ADMIN_REQUIRED/);
    await db.exec("set test.branch='uptown'; set test.role='floor'");
    const floor = await review('uptown');
    equal(floor.close_review,undefined);
    ok(!/servers|Kim|Lee/.test(JSON.stringify(floor)));
    await rejects(save(0,draft), /STAFF_DENIED/);
    await db.exec("set test.role='manager'");
    await rejects(read('private.queen_report_json(20)'),/permission denied/);
    await rejects(read('(select count(*) from private.queen_day_reports)'),/permission denied/);
    const status = await review('uptown');
    const close = status.close_review;
    equal([close.clear_floor,close.tables,close.sold_out.map(x => x.id)],[false,['A'],[1]]);
    equal(close.voids.map(v => [v.name_ko,v.quantity,v.reason]),[['참이슬',2,'returned']]);
    ok(!/"(paid|total|amount|price)":/.test(JSON.stringify(status)));
  });
  await t.test('only manager close review lists current active server names for this branch, without contact details', async () => {
    const regular = await read("public.get_current_dining_business_day('uptown')");
    equal(regular.close_review,undefined);
    ok(!/servers|Kim|Lee/.test(JSON.stringify(regular)));
    await rejects(review('downtown'),/STAFF_DENIED/);
    await rejects(read('(select count(*) from staff.employee_refs)'),/permission denied/);
    await rejects(read("private.queen_closing_review('uptown',20,current_date)"),/permission denied/);
    const status = await review('uptown');
    equal(status.close_review.servers,['Kim','Lee']);
    ok(!/ref_code|phone_number|private-code|private-phone|staff_key|job_role|branch_scope/.test(JSON.stringify(status)));
    await db.exec(`reset role;
      update staff.employee_refs set active=false where staff_key='Lee';
      insert into staff.employee_refs (staff_key,active,branch_scope,job_role) values ('Alex',true,'uptown','server');
      set role authenticated;`);
    equal((await review('uptown')).close_review.servers,['Alex','Kim']);
  });
  await t.test('each note is independent, text-only and bounded; older clients keep omitted fields', async () => {
    const limit = '가'.repeat(4000);
    for (const key of ['needs','notes',...Object.keys(extra)]) {
      await rejects(save(0,{...draft,[key]:limit+'나'}),/INVALID_DAY_REPORT/);
      await rejects(save(0,{...draft,[key]:null}),/INVALID_DAY_REPORT/);
      await rejects(save(0,{...draft,[key]:[]}),/INVALID_DAY_REPORT/);
    }
    await db.exec('begin');
    try {
      const first = await save(0,{...draft,...extra,void_notes:limit});
      equal(first.void_notes,limit);
      const edit = await save(1,{...draft,void_notes:extra.void_notes,missing:''});
      equal(extraNotes(edit),{...extra,missing:''});
      const legacy = await save(2,{...draft,notes:'새 메모'});
      equal(extraNotes(legacy),extraNotes(edit));
      equal(legacy.notes,'새 메모');
      equal((await review('uptown')).close_review.voids.length,1);
    } finally {
      await db.exec('rollback');
    }
  });
  await t.test('draft survives multiple edits while occupied; stale devices and active tables cannot finalize', async () => {
    const first = await save(0,draft);
    equal([first.revision,first.recorded_at,first.shifts[0].end],[1,null,null]);
    equal(extraNotes(first),{void_notes:'',missing:'',restocked:''});
    equal(first.shifts[0].name,'Sam'); // Existing manual names survive changes to the roster.
    const next = await save(1,{...draft,...extra,needs:'탄산수, 얼음'});
    equal(extraNotes(next),extra);
    await rejects(save(1,draft),/DAY_REPORT_CHANGED/);
    await rejects(save(2,final,true),/BUSINESS_DAY_TABLES_ACTIVE/);
    const status = await review('uptown');
    equal([status.status,status.has_draft,status.close_review.report],['OPEN',true,next]);
    await db.exec("set test.king_view='yes'");
    const [down,up] = await king(null);
    equal([down.closing,up.closing],[null,next]);
    equal(up.products.map(p => [p.name,p.unit,p.quantity,p.amount]).sort(),
      [['참이슬','병',2,22.6],['데킬라','샷',1,5.65],['삿포로 피처','피처',1,22.6],['콜라','개',1,3.39]].sort());
    const [past] = await king(days[0].business_date);
    equal([past.total,past.paid,past.products.length],[67.8,67.8,2]);
  });
  await t.test('paid but seated still blocks close; only final save after checkout seals Toronto times and DB timestamp', async () => {
    await db.exec(`reset role;
      select private.dining_record_payment('uptown',21,null,'card',gen_random_uuid(),
        '[{"orderItemId":4,"amount":22.6},{"orderItemId":5,"amount":5.65},{"orderItemId":6,"amount":22.6},{"orderItemId":7,"amount":3.39}]');
      set role authenticated;`);
    await rejects(save(2,final,true),/BUSINESS_DAY_TABLES_ACTIVE/);
    await db.exec("reset role; select public.dining_impl_close_party('uptown',21); set role authenticated;");
    equal((await review('uptown')).close_review.clear_floor,true);
    await db.exec(`reset role;
      insert into dining_qr_sessions (branch,qr_number,table_code) values ('uptown',8,'B');
      set role authenticated;`);
    equal((await review('uptown')).close_review.clear_floor,false);
    await rejects(save(2,final,true),/BUSINESS_DAY_TABLES_ACTIVE/);
    await db.exec(`reset role;
      update dining_qr_sessions set status='closed', ended_at=now() where branch='uptown' and qr_number=8;
      set role authenticated;`);
    await rejects(save(1,final,true),/DAY_REPORT_CHANGED/);
    await rejects(save(2,draft,true),/INVALID_SHIFT_TIME/);
    await rejects(save(2,{...final,closed_at:'25:00'},true),/INVALID_SHIFT_TIME/);
    const report = await save(2,final,true);
    equal([report.revision,report.shifts.length,report.notes],[3,2,'분실물 보관']);
    equal(extraNotes(report),extra); // A legacy final save must preserve the new draft fields.
    equal(report.shifts.map(shift=>shift.name),['Sam','Kim']);
    ok(report.recorded_at && report.updated_at && !('updated_by' in report));
    equal((await review('uptown')).status,'CLOSED');
    await rejects(save(3,draft),/BUSINESS_DATE_CHANGED/);
    const [,up] = await king(null);
    equal(up.closing,report);
    await db.exec('reset role');
    equal(await read("(select closed_at=$1::timestamptz from dining_business_days where id=20)",report.recorded_at),true);
    equal(await read("($1::timestamptz at time zone 'America/Toronto') = $2::date + 1 + time '04:27'",report.closed_at,today),true);
    equal(await read("($1::timestamptz at time zone 'America/Toronto') = $2::date + 1 + time '01:30'",report.shifts[0].end,today),true);
    await rejects(read("private.queen_shift_time('2027-03-13','02:30')"),/INVALID_SHIFT_TIME/);
  });
  await t.test('next service gets handoff notes only; a no-balance party needs no payment selection', async () => {
    // Advance the in-memory fixture by shifting the completed day back one date.
    await db.exec(`update dining_business_days set business_date=business_date-1 where id=20;
      set role authenticated;`);
    const handoff = await review('uptown');
    equal(handoff.handover,{business_date:days[0].business_date,needs:final.needs,notes:final.notes,
      missing:extra.missing,restocked:extra.restocked});
    ok(!JSON.stringify(handoff).includes(extra.void_notes));
    await db.exec("set test.role='floor'");
    equal((await review('uptown')).handover,undefined);
    await db.exec(`reset role;
      update dining_business_days set business_date=business_date-1 where branch='downtown' and status='OPEN';
      update menu.queen_sold_out set business_date=business_date-1 where branch='downtown';
      insert into dining_parties (id,branch,business_day_id,expected_guest_count)
        select 31,'downtown',id,1 from dining_business_days where branch='downtown' and status='OPEN';
      update dining_tables set current_party_id=31 where id=1;
      insert into dining_party_tables(party_id,table_id) values (31,1);
      set test.branch='downtown'; set test.role='manager'; set role authenticated;`);
    const prior = await review('downtown');
    const opened = await read("public.open_dining_business_day('downtown',$1,$2,$3)",
      today,JSON.stringify(prior.previous_days),JSON.stringify({2:false}));
    equal(opened.status,'OPEN');
    equal((await review('downtown')).close_review.clear_floor,true);
  });
});
