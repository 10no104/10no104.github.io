// Offline only. Run node tools/dining-board-reads/verify.cjs with
// @electric-sql/pglite@0.6.4 installed locally or available via NODE_PATH.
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
  // Use actual table constraints, timestamp triggers and Toronto day boundary.
  // Only the staff identities and permission check come from a test fixture.
  await db.exec([
    section(sql('../queen-payment-history/fixture.sql'), 'CREATE ROLE anon', 'CREATE TABLE public.dining_parties'),
    section(base, 'create table if not exists public.dining_requests', 'alter table public.dining_requests enable'),
    section(base, 'create table if not exists public.dining_qr_sessions', 'create or replace function public.validate_dining_request'),
    section(base, 'create table if not exists public.dining_parties', 'create or replace function public.create_dining_guest_display_code'),
    section(migration('dining_business_day_payments'), 'create table if not exists public.dining_business_days', 'alter table public.dining_order_items'),
    section(migration('downtown_automatic_business_day'), 'alter table public.dining_business_days', '-- Serialize the scheduled job')
  ].join('\n'));
  // Only the public wrappers are resolvable by staff, just like production.
  await db.exec('revoke usage on schema private from authenticated;');
  await db.exec('begin;\n' + migration('dining_board_reads') + '\ncommit;');
}

// The same table codes and QR numbers are reused across branches and seatings.
// Dates are relative to the business day so the test works across DST changes.
const data = `
  create temporary view anchor as
    select private.downtown_business_date(now()) as today;
  insert into dining_business_days (id, branch, business_date, rolled_over_at)
    select 1, 'downtown', today, null::timestamptz from anchor union all
    select 2, 'downtown', today - 3, now() from anchor union all
    select 3, 'uptown', today, null from anchor;
  -- Party 2 was seated a day after its ledger opened. Its order came later still.
  insert into dining_parties (id, branch, business_day_id, created_at)
    select id, branch, id, (business_date + case when id=2 then 1 else 0 end + time '06:00') at time zone 'America/Toronto'
      from dining_business_days;
  insert into dining_parties (id, branch, status, created_at, closed_at)
    select 4, 'downtown', 'CLOSED', (today - 4 + time '12:00') at time zone 'America/Toronto', now() from anchor;
  insert into dining_tables (id, branch, table_code, current_party_id) values
    (11,'downtown','A1',1), (12,'downtown','A2',1), (13,'downtown','B',2),
    (14,'uptown','A1',3), (15,'downtown','Moved',null);
  insert into dining_party_tables (party_id, table_id, left_at) values
    (1,11,null),(1,12,null),(2,13,null),(3,14,null),(1,15,now());
  insert into dining_qr_sessions (id, branch, qr_number, table_code, status, started_at, ended_at)
    select n, branch, 8, 'Q', status, (today - age + time '06:00') at time zone 'America/Toronto',
      case when status='closed' then (today - 3 + time '06:00') at time zone 'America/Toronto' end
    from anchor cross join (values (21,'downtown','active',3),(22,'downtown','closed',5),
      (23,'uptown','active',0)) s(n,branch,status,age);
  insert into dining_requests (id, branch, table_code, party_id, business_day_id, qr_session_id,
    status, created_at, kind, request_type, items, item_count, note)
    select n, case when n=110 then 'uptown' else 'downtown' end, code, party, day_id, qr,
      state, (today - age + at_time) at time zone 'America/Toronto',
      'order','order','[{"quantity":1}]',1,'private detail'
    from anchor cross join (values
      (101,'A1',1,1,null,'new',0,time '06:00'),
      (102,'B',2,2,null,'completed',0,time '06:00'),
      (103,'Q',null,null,21,'preparing',0,time '06:00'),
      (104,'Q',null,null,22,'completed',4,time '06:00'),
      (105,'A1',4,null,null,'completed',0,time '06:00'),
      (106,'X',null,null,null,'completed',0,time '05:59:59'),
      (107,'X',null,null,null,'completed',0,time '06:00'),
      (108,'q',null,null,null,'new',3,time '06:00'),
      (109,'Q',null,null,null,'completed',3,time '05:59:59'),
      (110,'A1',3,3,23,'new',0,time '06:00'),
      (111,' q ',null,null,null,'completed',2,time '06:00')
    ) r(n,code,party,day_id,qr,state,age,at_time);
  insert into dining_requests (id, branch, table_code, kind, request_type, status, created_at, source)
    select n, 'downtown', 'Unassigned', 'service', 'server', state,
      (today - age + time '06:00') at time zone 'America/Toronto', 'qr-server-call'
    from anchor cross join (values (201,'new',3),(202,'completed',3),(203,'new',0)) r(n,state,age);
`;

const ids = rows => rows.map(r => r.id).sort((a, b) => a - b);

test('Dining board reads', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await setup(db);
  await db.exec(data);
  const scalar = async (query, args = []) => (await db.query(query, args)).rows[0].value;
  const day = age => scalar('select (today - $1::int)::text as value from anchor', [age]);
  const [today, yesterday, old, older, oldest] = await Promise.all([0, 1, 3, 4, 5].map(day));
  async function read(query, args, role) {
    await db.exec('set role ' + role);
    try {
      return await scalar(query, args);
    } finally {
      await db.exec('reset role');
    }
  }
  const kitchen = (branch = 'downtown', role = 'authenticated') =>
    read('select public.get_dining_kitchen_state($1) as value', [branch], role);
  const queen = (date = null, revision = null, branch = 'downtown', role = 'authenticated') =>
    read('select public.get_queen_board_index($1,$2,$3) as value', [branch, date, revision], role);

  await t.test('RPC grants and staff permissions apply to both boards and history', async () => {
    for (const role of ['anon', 'service_role']) {
      await rejects(kitchen('downtown', role), /permission denied/);
      await rejects(queen(today, null, 'downtown', role), /permission denied/);
    }
    await db.exec("set test.branch='downtown'; set test.role='manager'");
    await rejects(kitchen(), /STAFF_REQUIRED/);
    await rejects(queen(), /STAFF_REQUIRED/);
    await db.exec("set test.user_id='00000000-0000-4000-8000-000000000001'; set test.role='guest'");
    await rejects(kitchen(), /STAFF_DENIED/);
    await rejects(queen(), /STAFF_DENIED/);
    await db.exec("set test.role='manager'");
    await rejects(kitchen(null), /STAFF_REQUIRED/);
    await rejects(queen(null, null, 'unknown'), /STAFF_REQUIRED/);
    await rejects(kitchen('uptown'), /STAFF_DENIED/);
    await rejects(queen(today, null, 'uptown'), /STAFF_DENIED/);
    await db.exec("set test.branch='uptown'");
    try {
      const state = await kitchen('uptown');
      equal(ids(state.requests), [110]);
      equal(ids(state.sessions), [23]);
      equal(ids(state.parties), [3]);
      equal(ids((await queen(null, null, 'uptown')).requests), [110]);
    } finally {
      await db.exec("set test.branch='downtown'");
    }
  });

  await t.test('kitchen keeps served portions and active legacy tickets, excluding calls and former occupants', async () => {
    const state = await kitchen();
    equal(state.branch, 'downtown');
    equal(ids(state.parties), [1, 2]);
    ok(state.parties.every(p => p.status === 'ACTIVE'));
    equal(state.party_tables.map(r => [r.party_id, r.table_code]).sort(), [[1,'A1'],[1,'A2'],[2,'B']]);
    equal(ids(state.sessions), [21]);
    const [session] = state.sessions;
    equal([session.status, session.table_code], ['active', 'Q']);
    ok(Date.parse(session.started_at));
    equal(ids(state.requests), [101, 102, 103, 108, 111]);
    equal(state.requests.find(r => r.id === 102).status, 'completed');
    for (const r of state.requests) {
      ok(Date.parse(r.updated_at));
      equal(Object.keys(r).sort(), ['id','party_id','qr_session_id','status','table_code','updated_at']);
    }
  });

  await t.test('Queen includes both recent dates, old active visits and outstanding calls', async () => {
    const state = await queen();
    equal(state.branch, 'downtown');
    equal(state.business_date, today);
    equal(ids(state.requests), [101, 102, 103, 106, 107, 108, 111, 201, 203]);
    equal(state.requests.find(r => r.id === 111).business_date, old);
    ok(state.requests.every(r => !('items' in r) && !('note' in r)));
    ok(state.sessions.some(r => r.id === 21));
    ok(state.sessions.every(r => r.branch === 'downtown'));
    equal(await read('select public.get_queen_board_index($1) as value', ['downtown'], 'authenticated'), state);
  });

  await t.test('history uses the ledger, then visit/session start, then Toronto 06:00 cutoff', async () => {
    for (const [date, expected] of [[today, [101,107]], [yesterday, [106]], [await day(2), []],
      [old, [102,103,108,111]], [older, [105]], [oldest, [104,109]], [await day(10), []]]) {
      const archive = await queen(date);
      equal(ids(archive.requests), expected, date);
      ok(archive.requests.every(r => r.business_date === date));
    }
    const visit = (await queen(older)).requests.find(r => r.id === 105);
    ok(!visit.active && Date.parse(visit.opened_at) && Date.parse(visit.closed_at));
    // Requests 108 and 109 straddle the exact moment the QR was reassigned.
    const next = (await queen(old)).requests.find(r => r.id === 108);
    const previous = (await queen(oldest)).requests.find(r => r.id === 109);
    equal([previous.qr_session_id, previous.active, next.qr_session_id, next.active], [22, false, 21, true]);
  });

  await t.test('a session-only edit invalidates the revision, another branch does not', async () => {
    const before = await queen();
    await db.exec("update dining_qr_sessions set table_code='Up' where id=23");
    equal((await queen(null, before.revision)).unchanged, true);
    await db.exec("update dining_qr_sessions set qr_number=9 where id=21");
    const changed = await queen(null, before.revision);
    equal(changed.requests, before.requests);
    ok(changed.revision !== before.revision);
    equal(changed.sessions.find(s => s.id === 21).qr_number, 9);
  });

  await t.test('unchanged revision avoids the payload and an edit invalidates it', async () => {
    const first = await queen();
    ok(first.revision);
    equal(await queen(null, first.revision), {
      branch: 'downtown', business_date: today, revision: first.revision, unchanged: true
    });
    await db.exec("update dining_requests set note='Changed' where id=101");
    const next = await queen(null, first.revision);
    ok(next.revision !== first.revision && next.requests.some(r => r.id === 101));
    const history = await queen(old, next.revision);
    equal(ids(history.requests), [102,103,108,111]);
    equal(await queen(old, history.revision), history, 'Archive must remain unconditional');
  });

  await t.test('more than 1000 orders survive both board reads and date filtering', async () => {
    await db.exec(`begin;
      insert into dining_requests (id, branch, table_code, party_id, business_day_id, kind, request_type, items, item_count)
      select n, 'downtown', 'A1', 1, 1, 'order', 'order', '[{"quantity":1}]', 1 from generate_series(1000,2000) n`);
    try {
      for (const board of [await kitchen(), await queen(), await queen(today)]) {
        const rows = ids(board.requests).filter(n => n >= 1000);
        equal(rows.length, 1001);
        equal(new Set(rows).size, 1001);
      }
    } finally {
      await db.exec('rollback');
    }
  });

  await t.test('checkout drops old tickets from live boards but retains order history', async () => {
    const before = await queen();
    await db.exec(`
      update dining_party_tables set left_at=now() where party_id=2;
      update dining_tables set current_party_id=null where current_party_id=2;
      update dining_parties set status='CLOSED', closed_at=now() where id=2;
      update dining_qr_sessions set status='closed', ended_at=now() where id=21;
      update dining_requests set status='completed' where id in (103,108,201);`);
    equal(ids((await kitchen()).requests), [101]);
    equal(ids((await queen(null, before.revision)).requests), [101,106,107,203]);
    equal(ids((await queen(old)).requests), [102,103,108,111]);
  });
});
