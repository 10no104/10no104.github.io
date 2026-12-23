// In tools/queen-payment-history, install once and then run the offline checks.
// npm install --prefix . --no-save --no-package-lock --ignore-scripts @electric-sql/pglite@0.6.4
// node verify.cjs
// Uses synthetic data in memory. No Supabase project or credentials are needed.
const { PGlite } = require('@electric-sql/pglite');
const { deepStrictEqual: equal, rejects, ok } = require('node:assert');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

const sql = file => readFileSync(join(__dirname, file), 'utf8').replace(/\r/g, '');
const migration = file => sql('../../supabase/migrations/' + file + '.sql');
const manager = '00000000-0000-4000-8000-000000000001';
const cashier = '00000000-0000-4000-8000-000000000002';
const cash = cents => ({ method: 'cash', cents });
const card = cents => ({ method: 'card', cents });

// Use the actual ledger schema, trigger and balance function without running
// production data backfills or unrelated Supabase migrations.
function section(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + 1);
  ok(start >= 0 && end > start, 'Missing migration section starting at ' + from);
  return source.slice(start, end);
}

async function setup(db) {
  const ledger = migration('20260812034017_dining_business_day_payments');
  const split = migration('20261222042907_queen_split_receipts');
  const history = migration('20261223125835_queen_payment_history');
  await db.exec(sql('fixture.sql'));
  await db.exec(section(ledger, 'create table if not exists public.dining_business_days',
    '-- Preserve the currently active production visit'));
  await db.exec(section(ledger, 'create or replace function private.prevent_dining_ledger_mutation()',
    'create or replace function private.assert_dining_payment_integrity'));
  await db.exec(section(split, 'create table private.dining_split_receipts',
    '-- Only the staff balance response'));
  await db.exec(sql('data.sql'));
  await db.exec('begin;\n' + history + '\ncommit;');
}

test('Queen closed-party payment history and corrections', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await setup(db);

  const one = async (query, params = []) => (await db.query(query, params)).rows[0].result;
  const pastOrders = (branch = 'downtown', date = '2026-06-20') =>
    one('select public.get_queen_past_order_index($1,$2) as result', [branch, date]);
  const history = (party = 12, branch = 'downtown') =>
    one('select public.get_queen_payment_history($1,$2) as result', [branch, party]);
  async function asUser(branch = 'downtown', role = 'manager', user = manager) {
    await db.exec('set role authenticated');
    await db.query(`select set_config('test.branch',$1,false), set_config('test.role',$2,false),
      set_config('test.user_id',$3,false)`, [branch, role, user]);
  }
  function correct(overrides = {}) {
    const { branch, party, payment, revision, entry, items, reason, key } = {
      branch: 'downtown', party: 12, payment: 4012, revision: 0, entry: 0,
      items: [card(2400)], reason: 'tender typo', key: randomUUID(), ...overrides
    };
    return one('select public.correct_queen_payment($1,$2,$3,$4,$5,$6::jsonb,$7,$8) as result',
      [branch, party, payment, revision, entry, JSON.stringify(items) ?? null, reason, key]);
  }
  const ledgerSnapshot = () => one(`select jsonb_build_object(
    'parties',(select jsonb_agg(to_jsonb(p) order by id) from public.dining_parties p),
    'payments',(select jsonb_agg(to_jsonb(p) order by id) from public.dining_payments p),
    'splits',(select jsonb_agg(to_jsonb(p) order by payment_id) from private.dining_split_receipts p),
    'allocations',(select jsonb_agg(to_jsonb(p) order by id) from public.dining_payment_allocations p),
    'items',(select jsonb_agg(to_jsonb(p) order by id) from public.dining_order_items p)
  ) as result`);
  const before = await ledgerSnapshot();

  await t.test('authenticated staff can only access their branch', async () => {
    for (const role of ['anon', 'service_role']) {
      await db.exec('set role ' + role);
      await rejects(pastOrders(), /permission denied/);
      await rejects(history(), /permission denied/);
      await rejects(correct(), /permission denied/);
    }
    await asUser('downtown', 'manager', '');
    await rejects(pastOrders(), /STAFF_REQUIRED/);
    await rejects(history(), /STAFF_REQUIRED/);
    await rejects(correct(), /STAFF_REQUIRED/);
    await asUser('downtown', 'chef');
    await rejects(pastOrders(), /STAFF_DENIED/);
    await rejects(history(), /STAFF_DENIED/);
    await rejects(correct(), /STAFF_DENIED/);
    await asUser();
    await rejects(db.exec('select * from private.queen_payment_corrections'), /permission denied/);
    await rejects(db.exec('delete from private.queen_payment_corrections'), /permission denied/);
    await rejects(history(21, 'uptown'), /STAFF_DENIED/);
    await rejects(pastOrders('uptown'), /STAFF_DENIED/);
    await rejects(correct({ party: 21, payment: 4021, branch: 'uptown' }), /STAFF_DENIED/);
    await rejects(history(21), /CLOSED_PARTY_REQUIRED/);
    await rejects(correct({ party: 21, payment: 4021 }), /CLOSED_PARTY_REQUIRED/);
    await rejects(correct({ branch: 'invalid' }), /STAFF_REQUIRED/);
    await rejects(correct({ branch: null }), /STAFF_REQUIRED/);
  });

  await t.test('the selected business day includes all closed order requests for that branch', async () => {
    await asUser();
    const orders = await pastOrders(' Downtown ');
    equal(orders.map(order => [order.id, order.party_id]),
      [[1011, 11], [1012, 12], [1014, 14], [1015, 15], [1101, 11]]);
    ok(orders.every(order => Date.parse(order.opened_at) <= Date.parse(order.closed_at)));
    equal(await pastOrders('downtown', '2026-06-19'), []);
    await asUser('uptown', 'admin');
    equal((await pastOrders('uptown')).map(order => [order.id, order.party_id]), [[1021, 21]]);
  });

  await t.test('a correction requires a settled, closed party and the matching payment', async () => {
    await asUser('downtown', 'floor');
    await rejects(history(13), /CLOSED_PARTY_REQUIRED/);
    await rejects(correct({ party: 13, payment: 4013 }), /CLOSED_PARTY_REQUIRED/);
    await rejects(correct({ party: null }), /CLOSED_PARTY_REQUIRED/);
    await rejects(correct({ party: 11, payment: 4012 }), /PAYMENT_NOT_FOUND/);
    await rejects(correct({ payment: 999 }), /PAYMENT_NOT_FOUND/);
    await rejects(correct({ payment: null }), /PAYMENT_NOT_FOUND/);
    await rejects(correct({ party: 15, payment: 4015 }), /SETTLED_PARTY_REQUIRED/);
    equal((await history(14)).payments, []);
    equal((await history(15)).can_correct, false);
  });

  await t.test('invalid replacement tenders and amounts are rejected', async () => {
    await asUser();
    await rejects(correct({ revision: 1 }), /RECEIPT_CHANGED/);
    for (const [field, badValues] of Object.entries({
      entry: [-1, null, 1],
      revision: [-1, null],
      key: [null],
      reason: ['', '  ', null, 'x'.repeat(201)],
      items: [
        [], Array(101).fill(card(1)), undefined, null, card(2400),
        [{ method: 'other', cents: 2400 }], [{ method: null, cents: 2400 }],
        [{ cents: 2400 }], [{ method: 'cash' }],
        [card(-1), cash(2401)], [card(0), cash(2400)], [card(2.5), cash(2397.5)],
        [card('2400')], [card(99999999999999)], [{ ...card(2400), extra: true }],
        [true], [null], [[]], [{ ...cash(2400), extra: 'x'.repeat(40000) }]
      ]
    })) {
      for (const value of badValues) {
        await rejects(correct({ [field]: value }), /INVALID_CORRECTION/,
          'Invalid ' + field + ' = ' + String(JSON.stringify(value)).slice(0, 100));
      }
    }
    for (const cents of [2399, 2401]) {
      await rejects(correct({ items: [card(cents)] }), /CORRECTION_AMOUNT_MISMATCH/);
    }
  });

  await t.test('replays are idempotent and only the selected tender changes', async () => {
    await asUser();
    const prior = await history(12, ' Downtown ');
    equal([prior.total, prior.paid, prior.remaining, prior.party_status, prior.can_correct],
      [24, 24, 0, 'CLOSED', true]);
    equal(prior.payments[0].corrections, []);

    const first = { key: randomUUID(), reason: '  terminal check  ' };
    const saved = await correct(first);
    const audit = saved.payments[0].corrections;
    equal(audit.length, 1);
    equal(audit[0].revision, 1);
    equal(audit[0].voided, cash(2400));
    equal(audit[0].settlement, [card(2400)]);
    equal(audit[0].reason, 'terminal check');
    equal(await correct(first), saved);
    await rejects(correct({ ...first, reason: 'something else' }), /CORRECTION_KEY_CONFLICT/);
    await rejects(correct({ ...first, items: [cash(2400)] }), /CORRECTION_KEY_CONFLICT/);
    await rejects(correct({ ...first, party: 11, payment: 4011 }), /CORRECTION_KEY_CONFLICT/);
    await rejects(correct(), /RECEIPT_CHANGED/);

    const second = { revision: 1, items: [cash(450), card(1950)], key: randomUUID() };
    const resplit = await correct(second);
    equal(resplit.payments[0].corrections[1].settlement, second.items);
    equal(resplit.payments[0].corrections[1].voided, card(2400));
    equal(await correct(second), resplit);
    equal(await correct(first), resplit, 'Earlier retries return the newest state');

    await asUser('downtown', 'cashier', cashier);
    const third = { revision: 2, entry: 1, items: [cash(950), card(1000)] };
    const latest = await correct(third);
    const changed = latest.payments[0].corrections[2];
    equal(changed.entry_index, 1);
    equal(changed.voided, card(1950));
    equal(changed.replacements, third.items);
    equal(changed.settlement, [cash(450), ...third.items]);
    equal(latest.payments[0].corrections[0], audit[0]);
    equal([latest.paid, latest.remaining, latest.total, latest.party_status], [24, 0, 24, 'CLOSED']);
    equal(await history(), latest);
  });

  await t.test('the received amount includes split rounding exactly once', async () => {
    await asUser('downtown', 'cashier', cashier);
    const split = await history(11);
    equal(split.payments.map(p => p.received), [3.34, 3.34, 3.34]);
    equal(split.payments.map(p => p.amount), [3.34, 3.33, 3.33]);
    equal(split.payments.map(p => p.plan.active), [0, 1, 2]);
    equal(split.payments[1].allocations, [
      { order_item_id: 2011, amount: 1.11 }, { order_item_id: 3011, amount: 2.22 }
    ]);
    const target = { party: 11, payment: 5011 };
    await rejects(correct({ ...target, items: [cash(333)] }), /CORRECTION_AMOUNT_MISMATCH/);
    const rounded = await correct({ ...target, items: [cash(334)] });
    equal(rounded.payments[1].corrections[0].voided, card(334));
    equal(rounded.payments[0], split.payments[0]);
    equal(rounded.payments[2], split.payments[2]);
    equal(rounded.payments[1].allocations, split.payments[1].allocations);
    equal(rounded.payments[1].plan, split.payments[1].plan);
    equal([rounded.paid, rounded.total, rounded.remaining], [10, 10, 0]);
  });

  await t.test('the original ledger is unchanged and the audit is append-only', async () => {
    await asUser('uptown', 'admin');
    const up = await correct({ party: 21, payment: 4021, branch: 'uptown' });
    equal(up.payments[0].corrections[0].voided, cash(2400));
    await db.exec('reset role');
    equal(await ledgerSnapshot(), before);
    equal(await one('select count(*)::int as result from private.queen_payment_corrections'), 5);
    equal(await one(`select jsonb_agg(recorded_by order by revision) as result
      from private.queen_payment_corrections where payment_id=4012`), [manager, manager, cashier]);
    await rejects(db.exec("update private.queen_payment_corrections set reason='rewrite'"), /append-only/);
    await rejects(db.exec('delete from private.queen_payment_corrections'), /append-only/);
  });
});
