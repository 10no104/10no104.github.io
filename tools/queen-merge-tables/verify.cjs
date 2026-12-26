// In tools/queen-merge-tables install once, then run the offline checks.
// npm install --prefix . --no-save --no-package-lock --ignore-scripts @electric-sql/pglite@0.6.4
// node verify.cjs
// All visits and credentials are synthetic. PostgreSQL runs entirely in memory.
const { PGlite } = require('@electric-sql/pglite');
const { deepStrictEqual: equal, ok, rejects } = require('node:assert');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

const sql = file => readFileSync(join(__dirname, file), 'utf8').replace(/\r/g, '');
const migrations = '../../supabase/migrations/';
function migration(name) {
  const files = readdirSync(join(__dirname, migrations)).filter(f => f.endsWith('_' + name + '.sql'));
  equal(files.length, 1, 'Expected one migration for ' + name);
  return sql(migrations + files[0]);
}
function section(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + 1);
  ok(start >= 0 && end > start, 'Missing SQL section starting at ' + from);
  return source.slice(start, end);
}

// Exercise the real QR release, service, total and append-only triggers. Omit
// unrelated Supabase integrations and reuse the payment suite's auth stubs.
async function setup(db) {
  const base = sql('../sql/setup/dining-complete-setup.sql');
  const ledger = migration('dining_business_day_payments');
  await db.exec([
    section(sql('../queen-payment-history/fixture.sql'), 'CREATE ROLE anon', 'CREATE TABLE public.dining_parties'),
    section(base, 'create table if not exists public.dining_requests', 'alter table public.dining_requests enable'),
    section(base, 'create table if not exists public.dining_qr_sessions', 'create or replace function public.validate_dining_request'),
    section(base, 'create table if not exists public.dining_parties', 'create or replace function public.create_dining_guest_display_code'),
    section(base, 'create or replace function public.sync_dining_order_status', 'create or replace function public.get_dining_guest_notifications'),
    section(base, 'create table if not exists public.dining_party_qrs', 'create or replace function public.configure_dining_party_qrs'),
    section(base, 'create table if not exists public.dining_table_layouts', 'create or replace function public.set_dining_table_layout_updated_at'),
    'alter table public.dining_parties add column expected_guest_count int;',
    section(ledger, 'create table if not exists public.dining_business_days', '-- Preserve the currently active'),
    section(ledger, 'create or replace function private.assert_dining_request_item_total', 'create or replace function private.dining_party_balance_json'),
    section(migration('downtown_automatic_business_day'), 'alter table public.dining_business_days', 'create function private.downtown_business_date'),
    section(migration('dining_manual_orders_adjustments'), 'alter table public.dining_order_items', 'create or replace function private.dining_request_current_summary'),
    section(migration('queen_item_service'), 'alter table public.dining_order_items', '-- Expose progress'),
    section(migration('queen_split_receipts'), 'create table private.dining_split_receipts', '-- Only the staff balance'),
    sql('data.sql')
  ].join('\n'));
  for (const change of ['move_dining_party', 'queen_merge_tables', 'queen_consolidate_tables']) {
    await db.exec('begin;\n' + migration(change) + '\ncommit;');
  }
}

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await setup(db);

  const one = async (query, args = []) => (await db.query(query, args)).rows[0].value;
  const links = id => id === 12 ? [212, 219] : [200 + id];
  async function merge(party = 11, other = 12, expected = null, options = {}) {
    const { branch = 'downtown', first = links(party), second = links(other), role = 'authenticated' } = options;
    await db.exec('set role ' + role);
    try {
      const args = [branch, party, other, first, second];
      const state = expected && JSON.stringify(expected);
      if ('destination' in options) {
        return await one('select public.consolidate_dining_parties($1,$2,$3,$4,$5,$6,$7::jsonb) as value',
          [...args, options.destination, state]);
      }
      return await one('select public.merge_dining_parties($1,$2,$3,$4,$5,$6::jsonb) as value', [...args, state]);
    } finally {
      await db.exec('reset role');
    }
  }
  const balance = id => one('select private.dining_party_balance_json($1) as value', [id]);
  const snapshot = tables => Promise.all(tables.map(table =>
    one(`select jsonb_agg(to_jsonb(r) order by to_jsonb(r)) as value from ${table} r`)));
  const protectedTables = ['dining_payments', 'dining_payment_allocations', 'dining_order_item_adjustments',
    'private.dining_split_receipts', 'dining_qr_sessions'];
  const allTables = [...protectedTables, 'dining_tables', 'dining_parties', 'dining_party_tables',
    'dining_party_qrs', 'dining_guests', 'dining_notifications', 'dining_requests', 'dining_order_items',
    'private.queen_table_merges', 'private.queen_table_consolidations'];
  return { db, one, merge, balance, snapshot, protectedTables, allTables };
}

test('Queen Group retains all occupied tables', async t => {
  const { db, one, merge, balance, snapshot, protectedTables, allTables } = await fixture(t);
  const protectedBefore = await snapshot(protectedTables);
  const before = await snapshot(allTables);

  await t.test('only authenticated staff for the correct branch can preview or commit', async () => {
    for (const role of ['anon', 'service_role']) {
      await rejects(merge(11, 12, null, { role }), /permission denied/);
    }
    await db.exec("set test.branch = 'downtown'; set test.role = 'manager'");
    await rejects(merge(), /STAFF/);
    await db.exec("set test.user_id = '00000000-0000-4000-8000-000000000001'; set test.role = 'chef'");
    await rejects(merge(), /STAFF_DENIED/);
    await db.exec("set test.role = 'manager'");
    const preview = await merge();
    await db.exec("set test.branch = 'uptown'");
    await rejects(merge(11, 12, preview), /STAFF_DENIED/);
    await db.exec("set test.branch = 'downtown'");
    await rejects(merge(31, 32, null, { branch: 'uptown' }), /STAFF_DENIED/);
    await rejects(merge(11, 31), /PARTY_CHANGED/);
    await db.exec('set role authenticated');
    try {
      await rejects(db.exec('select * from private.queen_table_merges'), /permission denied/);
      await rejects(db.exec('select * from private.queen_table_consolidations'), /permission denied/);
    } finally {
      await db.exec('reset role');
    }
  });

  await t.test('both active parties and both sets of seat links must still match', async () => {
    await rejects(merge(11, 11), /PARTY_CHANGED/);
    await rejects(merge(11, 99), /PARTY_CHANGED/);
    await rejects(merge(11, 12, null, { first: [212] }), /PARTY_CHANGED/);
    await rejects(merge(11, 12, null, { second: [212] }), /PARTY_CHANGED/);
    await rejects(merge(11, 21), /MERGE_DAY/);
    await rejects(merge(22, 23), /MERGE_DAY/);
    const second = await one('select jsonb_agg(id) as value from dining_party_tables where party_id=24');
    await rejects(merge(11, 24, null, { second }), /MERGE_LIMIT/);
    for (const [a, b] of [[13, 17], [15, 18], [17, 18]]) {
      await rejects(merge(a, b), /MERGE_PROTECTED/);
    }
    equal(await snapshot(allTables), before);
  });

  await t.test('a preview cannot commit after a party size or ticket change', async () => {
    const preview = await merge();
    equal(await snapshot(allTables), before);
    equal([preview.party_id, preview.other_party_id, preview.survivor], [11, 12, 11]);
    equal([preview.guest_count, preview.other_guest_count], [2, 3]);
    equal([preview.total, preview.paid, preview.other_total, preview.other_paid], [11.3, 0, 11.3, 0]);
    equal(preview.table_codes, ['A11']);
    equal(preview.other_table_codes, ['A12', 'B12']);
    await rejects(merge(11, 12, { ...preview, total: 0 }), /PARTY_CHANGED/);
    await rejects(merge(11, 12, preview, { second: [212] }), /PARTY_CHANGED/);
    await db.exec('update dining_parties set expected_guest_count = 4 where id = 12');
    await rejects(merge(11, 12, preview), /PARTY_CHANGED/);
    await db.exec('update dining_parties set expected_guest_count = 99 where id = 12');
    await rejects(merge(), /MERGE_LIMIT/);
    await db.exec('update dining_parties set expected_guest_count = 3 where id = 12');
    const fresh = await merge();
    await db.exec("update dining_requests set note = 'Changed' where id = 490");
    await rejects(merge(11, 12, fresh), /PARTY_CHANGED/);
  });

  await t.test('a deferred error rolls back seats, tickets, guests, QRs and the merge audit', async () => {
    const preview = await merge();
    const original = await snapshot(allTables);
    await db.exec(`
      create function fail_merge() returns trigger language plpgsql as $$
      begin raise exception 'FAIL_AT_COMMIT'; end $$;
      create constraint trigger force_rollback after update on dining_parties
      deferrable initially deferred for each row execute function fail_merge();`);
    try {
      await rejects(merge(11, 12, preview), /FAIL_AT_COMMIT/);
      equal(await snapshot(allTables), original);
    } finally {
      await db.exec('drop trigger force_rollback on dining_parties');
    }
  });

  await t.test('unpaid tickets and a server call move without changing prep progress or QR sessions', async () => {
    const original = () => Promise.all(['dining_requests', 'dining_order_items', 'dining_notifications', 'dining_guests']
      .map(table => one(`select jsonb_agg(to_jsonb(r) - 'party_id' - 'updated_at' order by id) as value
        from ${table} r where party_id in (11,12)`)));
    const unchanged = await original();
    const preview = await merge();
    equal(await merge(11, 12, preview), { party_id: 11, table_codes: ['A11', 'A12', 'B12'] });
    equal(await original(), unchanged);
    for (const table of ['dining_requests', 'dining_order_items', 'dining_notifications', 'dining_guests']) {
      equal(await one(`select count(*)::int as value from ${table} where party_id = 12`), 0);
    }
    equal(await one(`select jsonb_agg(jsonb_build_array(id,status,expected_guest_count,closed_reason) order by id)
      as value from dining_parties where id in (11,12)`),
      [[11, 'ACTIVE', 5, ''], [12, 'CLOSED', 3, 'merged-into-11']]);
    equal(await one(`select jsonb_agg(jsonb_build_array(t.table_code,t.qr_number,q.qr_number) order by t.id) as value
      from dining_tables t join dining_party_tables l on l.table_id=t.id and l.left_at is null
      left join dining_party_qrs q on q.table_id=t.id and q.party_id=l.party_id and q.released_at is null
      where t.current_party_id=11 and l.party_id=11`), [['A11',11,11], ['A12',12,12], ['B12',null,null]]);
    equal((await balance(11)).remaining, 22.6);
    equal((await balance(12)).total, 0);
    equal(await one('select snapshot as value from private.queen_table_merges where from_party_id=12'), preview);
    const committed = await snapshot(allTables);
    await rejects(merge(11, 12, preview), /PARTY_CHANGED/);
    equal(await snapshot(allTables), committed, 'A double tap cannot merge the same parties twice');
  });

  await t.test('the only protected bill survives, in either selection order', async () => {
    for (const [a, b, keep, total, paid, remaining] of [[14,13,13,22.6,3.76,18.84], [15,16,15,16.95,0,16.95]]) {
      const preview = await merge(a, b);
      equal(preview.survivor, keep);
      equal((await merge(a, b, preview)).party_id, keep);
      const bill = await balance(keep);
      equal([bill.total, bill.paid, bill.remaining], [total, paid, remaining]);
      equal(bill.items.map(row => row.order_item_id).sort(), [500+a, 500+b].sort());
    }
    equal(await snapshot(protectedTables), protectedBefore, 'Original ledger and session rows never change');
  });

  await t.test('two staff-only tables without QR sessions or orders can merge at the other branch', async () => {
    await db.exec("set test.branch = 'uptown'");
    const preview = await merge(31, 32, null, { branch: 'uptown' });
    equal(await merge(31, 32, preview, { branch: 'uptown' }), { party_id: 31, table_codes: ['A31', 'A32'] });
    equal(await one(`select jsonb_agg(jsonb_build_array(from_party_id,to_party_id) order by from_party_id)
      as value from private.queen_table_merges where recorded_by=auth.uid()`), [[12,11],[14,13],[16,15],[32,31]]);
    equal(await one('select count(*)::int as value from private.queen_table_consolidations'), 0);
    await rejects(db.exec('delete from private.queen_table_merges'), /append-only/);
    await rejects(db.exec("update private.queen_table_merges set snapshot='{}'"), /append-only/);
  });
});

test('Queen Merge leaves only the tapped table occupied', async t => {
  const { db, one, merge, balance, snapshot, protectedTables, allTables } = await fixture(t);
  const consolidate = (destination, state = null, options = {}) =>
    merge(12, 11, state, { destination, ...options });
  await db.exec(`
    set test.branch = 'downtown';
    set test.role = 'manager';
    set test.user_id = '00000000-0000-4000-8000-000000000001';
    insert into dining_table_layouts(branch,zone,items) values
      ('downtown','first','[{"type":"table","tableCode":"E1"}]');
    insert into dining_tables(id,branch,current_party_id,table_code) values (120,'downtown',13,'B13');
    insert into dining_party_tables(id,party_id,table_id) values (220,13,120);
    insert into dining_party_qrs(branch,party_id,table_id,qr_number) values ('downtown',13,120,20);
    insert into dining_qr_sessions(id,branch,qr_number,table_code) values (320,'downtown',20,'B13');`);
  const original = await snapshot(allTables);
  const unchanged = () => Promise.all(['dining_requests', 'dining_order_items'].map(table =>
    one(`select jsonb_agg(to_jsonb(r) - 'party_id' - 'updated_at' order by id) as value from ${table} r`)));
  const origin = await unchanged();
  const ledger = protectedTables.filter(table => table !== 'dining_qr_sessions');
  const money = await snapshot(ledger);

  await t.test('the destination must be selected from the first party and bound to the preview', async () => {
    for (const role of ['anon', 'service_role']) {
      await rejects(consolidate('B12', null, { role }), /permission denied/);
    }
    const preview = await consolidate('B12');
    equal(preview.destination, 'B12');
    equal(await consolidate(' b12 '), preview);
    for (const code of [null, '', 'A11', 'A15', 'E1', 'A31', 'B12,A11']) {
      await rejects(consolidate(code), /INVALID_DESTINATION/);
    }
    await rejects(consolidate('A12', preview), /PARTY_CHANGED/);
    await rejects(consolidate('B12', preview, { first: [212] }), /PARTY_CHANGED/);
    await rejects(consolidate('B12', await merge(12, 11)), /PARTY_CHANGED/);
    await db.exec("set test.branch = 'uptown'");
    await rejects(consolidate('B12', preview), /STAFF_DENIED/);
    await db.exec("set test.branch = 'downtown'");
    equal(await snapshot(allTables), original);
  });

  await t.test('a QR failure after grouping rolls back both operations', async () => {
    const preview = await consolidate('B12');
    await db.exec(`alter table dining_qr_sessions add constraint simulated_failure check (table_code <> 'B12')`);
    try {
      await rejects(consolidate('B12', preview), /simulated_failure/);
      equal(await snapshot(allTables), original);
    } finally {
      await db.exec('alter table dining_qr_sessions drop constraint simulated_failure');
    }
  });

  // QR 12 is visited before QR 11 on a sequential scan. Moving the lower
  // primary QR must not depend on which row's synchronization trigger fires first.
  await db.exec('set enable_indexscan = off; set enable_bitmapscan = off');
  for (const [a, b, keep, code, id, tables, qrs, paid] of [
    [12, 11, 12, 'B12', 119, [111,112,119], [11,12], 0],
    [14, 13, 13, 'A14', 114, [113,114,120], [13,14,20], 3.76]
  ]) {
    await t.test(`all guests, QR sessions and the surviving bill follow ${code}`, async () => {
      const options = { destination: code, second: b === 13 ? [213,220] : [211] };
      const preview = await merge(a, b, null, options);
      equal(preview.survivor, keep);
      equal(await merge(a, b, preview, options), { party_id: keep, table_codes: [code] });
      equal(await one(`select jsonb_agg(jsonb_build_array(t.id,t.current_party_id,t.qr_number,l.party_id)
        order by t.id) as value from dining_tables t left join dining_party_tables l
        on l.table_id=t.id and l.left_at is null where t.id=any($1)`, [tables]),
        tables.map(n => n === id ? [n,keep,qrs[0],keep] : [n,null,null,null]));
      equal(await one(`select jsonb_agg(jsonb_build_array(q.qr_number,q.table_id,s.id,s.table_code)
        order by q.qr_number) as value from dining_party_qrs q join dining_qr_sessions s
        on s.branch=q.branch and s.qr_number=q.qr_number and s.status='active'
        where q.party_id=$1 and q.released_at is null`, [keep]), qrs.map(n => [n,id,300+n,code]));
      equal(await one(`select jsonb_agg(current_table_id) as value from dining_guests
        where party_id=$1 and status='ACTIVE'`, [keep]), [id,id]);
      const bill = await balance(keep);
      equal([bill.total, bill.paid, bill.remaining], [22.6, paid, paid ? 18.84 : 22.6]);
      equal(await unchanged(), origin, 'Original table, notes, amounts and serving progress remain intact');
      equal(await snapshot(ledger), money);
      const committed = await snapshot(allTables);
      await rejects(merge(a, b, preview, options), /PARTY_CHANGED/);
      equal(await snapshot(allTables), committed);
    });
  }

  await t.test('the audit links each retired party to its survivor and exact destination', async () => {
    equal(await one(`select jsonb_agg(jsonb_build_array(from_party_id,to_party_id,destination) order by from_party_id)
      as value from private.queen_table_merges join private.queen_table_consolidations using (from_party_id)`),
      [[11,12,'B12'], [14,13,'A14']]);
    await rejects(db.exec("update private.queen_table_consolidations set destination='E1'"), /append-only/);
    await rejects(db.exec('delete from private.queen_table_consolidations'), /append-only/);
  });
});
