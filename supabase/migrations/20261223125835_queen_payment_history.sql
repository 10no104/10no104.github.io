-- A closed party stays closed. An audited void and its replacement tenders
-- are posted together against one original receipt, never against today's table.
set local lock_timeout = '5s';

create table private.queen_payment_corrections (
  payment_id bigint not null references public.dining_payments(id) on delete restrict,
  revision integer not null check (revision > 0),
  entry_index integer not null check (entry_index >= 0),
  voided jsonb not null,
  replacements jsonb not null,
  settlement jsonb not null,
  reason text not null check (char_length(btrim(reason)) between 1 and 200),
  recorded_by uuid not null references auth.users(id) on delete restrict,
  idempotency_key uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (payment_id, revision),
  unique (recorded_by, idempotency_key)
);
alter table private.queen_payment_corrections enable row level security;
revoke all on private.queen_payment_corrections from public, anon, authenticated, service_role;
create trigger queen_payment_corrections_append_only before update or delete on private.queen_payment_corrections
  for each row execute function private.prevent_dining_ledger_mutation();

-- The live order board only carries the most recent 1,000 requests. Fetch
-- missing tickets through the existing staff requests RPC, by exact ID.
create function private.get_queen_past_order_index(p_branch text, p_business_date date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
begin
  if auth.uid() is null or b is null or b not in ('uptown','downtown') then
    raise exception 'STAFF_REQUIRED' using errcode='42501';
  end if;
  perform private.assert_dining_admin(b,array['admin','manager','floor','cashier']);
  return (
    select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'party_id', p.id,
      'opened_at', p.created_at, 'closed_at', p.closed_at) order by r.id), '[]'::jsonb)
    from public.dining_business_days d
    join public.dining_requests r on r.business_day_id = d.id and r.branch = d.branch
    join public.dining_parties p on p.id = r.party_id and p.branch = d.branch and p.business_day_id = d.id
    where d.branch = b and d.business_date = p_business_date and r.kind = 'order' and p.status = 'CLOSED'
  );
end;
$$;

create function public.get_queen_past_order_index(p_branch text, p_business_date date)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select private.get_queen_past_order_index(p_branch,p_business_date);
end;

-- Per-payment snapshots matter: the last split may omit earlier bills entirely.
create function private.get_queen_payment_history(p_branch text, p_party_id bigint)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  party public.dining_parties;
  balance jsonb;
  receipts jsonb;
begin
  if auth.uid() is null or b is null or b not in ('uptown','downtown') then
    raise exception 'STAFF_REQUIRED' using errcode='42501';
  end if;
  perform private.assert_dining_admin(b,array['admin','manager','floor','cashier']);
  select * into party from public.dining_parties
    where id = p_party_id and branch = b and status = 'CLOSED';
  if not found then raise exception 'CLOSED_PARTY_REQUIRED'; end if;
  balance := private.dining_party_balance_json(p_party_id);
  select coalesce(jsonb_agg(jsonb_build_object(
    'payment_id', p.id, 'created_at', p.created_at, 'payment_method', p.payment_method,
    'amount', p.amount, 'rounding_cents', coalesce(r.rounding_cents,0),
    'received', p.amount + coalesce(r.rounding_cents,0) / 100.0,
    'plan', r.plan,
    'allocations', (select jsonb_agg(jsonb_build_object(
        'order_item_id', a.order_item_id, 'amount', a.amount) order by a.order_item_id)
      from public.dining_payment_allocations a where a.payment_id = p.id),
    'corrections', (select coalesce(jsonb_agg(jsonb_build_object(
        'revision', c.revision, 'entry_index', c.entry_index, 'voided', c.voided,
        'replacements', c.replacements, 'settlement', c.settlement,
        'reason', c.reason, 'created_at', c.created_at) order by c.revision), '[]'::jsonb)
      from private.queen_payment_corrections c where c.payment_id = p.id)
    ) order by p.created_at, p.id), '[]'::jsonb)
    into receipts from public.dining_payments p
    left join private.dining_split_receipts r on r.payment_id = p.id
    where p.party_id = p_party_id and p.branch = b;
  return balance || jsonb_build_object('branch', b, 'party_id', party.id,
    'party_status', party.status, 'closed_at', party.closed_at, 'payments', receipts,
    'can_correct', (balance->>'ledger_enabled')::boolean and (balance->>'remaining')::numeric = 0);
end;
$$;

-- The original allocation and the tax/rounding actually received are immutable.
-- Only the selected tender is reversed. Other tenders and other bills stay paid.
create function private.correct_queen_payment(
  p_branch text, p_party_id bigint, p_payment_id bigint, p_revision integer,
  p_entry integer, p_replacements jsonb, p_reason text, p_idempotency_key uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  actor uuid := auth.uid();
  receipt public.dining_payments;
  previous private.queen_payment_corrections;
  replay private.queen_payment_corrections;
  current_entries jsonb;
  selected jsonb;
  new_entries jsonb;
  balance jsonb;
  extra integer;
  replacement_total bigint;
begin
  if actor is null or b is null or b not in ('uptown','downtown') then
    raise exception 'STAFF_REQUIRED' using errcode='42501';
  end if;
  perform private.assert_dining_admin(b,array['admin','manager','floor','cashier']);
  if p_idempotency_key is null or p_revision is null or p_revision < 0 or p_entry is null or p_entry < 0
     or p_reason is null or char_length(btrim(p_reason)) not between 1 and 200
     or jsonb_typeof(p_replacements) is distinct from 'array'
     or pg_column_size(p_replacements) > 16384 then raise exception 'INVALID_CORRECTION'; end if;

  perform 1 from public.dining_parties where id = p_party_id and branch = b and status = 'CLOSED' for update;
  if not found then raise exception 'CLOSED_PARTY_REQUIRED'; end if;
  select * into receipt from public.dining_payments
    where id = p_payment_id and party_id = p_party_id and branch = b;
  if not found then raise exception 'PAYMENT_NOT_FOUND'; end if;

  select * into replay from private.queen_payment_corrections
    where recorded_by = actor and idempotency_key = p_idempotency_key;
  if found then
    if replay.payment_id <> p_payment_id or replay.revision <> p_revision + 1
       or replay.entry_index <> p_entry or replay.reason <> btrim(p_reason)
       or replay.replacements <> p_replacements then raise exception 'CORRECTION_KEY_CONFLICT'; end if;
    return private.get_queen_payment_history(b,p_party_id);
  end if;

  balance := private.dining_party_balance_json(p_party_id);
  if (balance->>'ledger_enabled')::boolean is not true or (balance->>'remaining')::numeric is distinct from 0
    then raise exception 'SETTLED_PARTY_REQUIRED'; end if;
  select * into previous from private.queen_payment_corrections
    where payment_id = p_payment_id order by revision desc limit 1;
  if p_revision <> coalesce(previous.revision,0) then raise exception 'RECEIPT_CHANGED'; end if;
  select rounding_cents into extra from private.dining_split_receipts where payment_id = p_payment_id;
  current_entries := coalesce(previous.settlement, jsonb_build_array(jsonb_build_object(
    'method', receipt.payment_method, 'cents', (receipt.amount * 100)::bigint + coalesce(extra,0))));
  selected := current_entries->p_entry;
  if selected is null or jsonb_array_length(p_replacements) < 1
     or jsonb_array_length(current_entries) - 1 + jsonb_array_length(p_replacements) > 100
     or exists (select 1 from jsonb_array_elements(p_replacements) t
       where jsonb_typeof(t) <> 'object' or t - 'method' - 'cents' <> '{}'::jsonb
          or coalesce(t->>'method','') not in ('cash','card')
          or jsonb_typeof(t->'cents') is distinct from 'number'
          or (t->>'cents') !~ '^[1-9][0-9]{0,12}$')
    then raise exception 'INVALID_CORRECTION'; end if;
  select sum((t->>'cents')::bigint) into replacement_total from jsonb_array_elements(p_replacements) t;
  if replacement_total is distinct from (selected->>'cents')::bigint
    then raise exception 'CORRECTION_AMOUNT_MISMATCH'; end if;

  select jsonb_agg(e.value order by t.ord, e.ord) into new_entries
  from jsonb_array_elements(current_entries) with ordinality t(value,ord)
  cross join lateral jsonb_array_elements(case when t.ord = p_entry + 1 then p_replacements
    else jsonb_build_array(t.value) end) with ordinality e(value,ord);
  insert into private.queen_payment_corrections
    (payment_id, revision, entry_index, voided, replacements, settlement, reason, recorded_by, idempotency_key)
    values (p_payment_id, p_revision + 1, p_entry, selected, p_replacements, new_entries,
      btrim(p_reason), actor, p_idempotency_key);
  return private.get_queen_payment_history(b,p_party_id);
end;
$$;

create function public.get_queen_payment_history(p_branch text, p_party_id bigint)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select private.get_queen_payment_history(p_branch,p_party_id);
end;

create function public.correct_queen_payment(
  p_branch text, p_party_id bigint, p_payment_id bigint, p_revision integer,
  p_entry integer, p_replacements jsonb, p_reason text, p_idempotency_key uuid
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.correct_queen_payment(p_branch,p_party_id,p_payment_id,p_revision,
    p_entry,p_replacements,p_reason,p_idempotency_key);
end;

revoke all on function private.get_queen_past_order_index(text,date), public.get_queen_past_order_index(text,date),
  private.get_queen_payment_history(text,bigint),
  private.correct_queen_payment(text,bigint,bigint,integer,integer,jsonb,text,uuid),
  public.get_queen_payment_history(text,bigint),
  public.correct_queen_payment(text,bigint,bigint,integer,integer,jsonb,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function private.get_queen_past_order_index(text,date), public.get_queen_past_order_index(text,date),
  private.get_queen_payment_history(text,bigint),
  private.correct_queen_payment(text,bigint,bigint,integer,integer,jsonb,text,uuid),
  public.get_queen_payment_history(text,bigint),
  public.correct_queen_payment(text,bigint,bigint,integer,integer,jsonb,text,uuid)
  to authenticated;
notify pgrst, 'reload schema';
