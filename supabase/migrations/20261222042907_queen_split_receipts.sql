-- The immutable payment amount continues to match order allocations exactly.
-- Cashier receipts separately account for cents collected by rounding up.
create table private.dining_split_receipts (
  payment_id bigint primary key references public.dining_payments(id) on delete restrict,
  rounding_cents integer not null check (rounding_cents >= 0),
  plan jsonb not null check (jsonb_typeof(plan) = 'object')
);
alter table private.dining_split_receipts enable row level security;
revoke all on private.dining_split_receipts from public, anon, authenticated, service_role;
create trigger dining_split_receipts_append_only before update or delete on private.dining_split_receipts
  for each row execute function private.prevent_dining_ledger_mutation();

-- Preserve the existing balance fields and report only explicit post-service voids.
CREATE OR REPLACE FUNCTION private.dining_party_balance_json(p_party_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  target_party public.dining_parties;
  party_total numeric(12, 2);
  party_paid numeric(12, 2);
  item_rows jsonb;
  payment_rows jsonb;
begin
  select party.* into target_party
  from public.dining_parties as party
  where party.id = p_party_id;
  if not found then raise exception 'Dining Party not found'; end if;

  select
    coalesce(sum(state.current_total), 0),
    coalesce(sum(state.paid), 0),
    coalesce(jsonb_agg(
      jsonb_build_object(
        'order_item_id', state.id,
        'request_id', state.request_id,
        'guest_id', state.guest_id,
        'table_id', state.table_id,
        'menu_id', state.menu_id,
        'name_ko', state.name_ko,
        'name_en', state.name_en,
        'source', state.source,
        'added_by', state.added_by,
        'original_quantity', state.quantity,
        'quantity_adjustment', state.quantity_delta,
        'voided_quantity', state.voided_quantity,
        'quantity', state.current_quantity,
        'unit_price', state.unit_price,
        'status', case when state.current_quantity = 0 then 'canceled' else state.status end,
        'original_total', coalesce(state.payable_total, 0),
        'adjustment_total', state.payable_delta,
        'total', state.current_total,
        'paid', state.paid,
        'remaining', greatest(state.current_total - state.paid, 0),
        'locked', state.paid > 0
      ) order by state.created_at, state.id
    ), '[]'::jsonb)
  into party_total, party_paid, item_rows
  from (
    select
      item.*,
      request.source,
      request.added_by,
      adjustment.quantity_delta,
      adjustment.voided_quantity,
      adjustment.payable_delta,
      case
        when item.status = 'canceled' then 0
        else greatest(item.quantity + adjustment.quantity_delta, 0)
      end as current_quantity,
      case
        when item.status = 'canceled' then 0::numeric
        else round(greatest(coalesce(item.payable_total, 0) + adjustment.payable_delta, 0), 2)
      end as current_total,
      payment.paid
    from public.dining_order_items as item
    join public.dining_requests as request on request.id = item.request_id
    left join lateral (
      select
        coalesce(sum(entry.quantity_delta), 0)::integer as quantity_delta,
        coalesce(-sum(entry.quantity_delta) filter (where entry.request_payload->>'action' = 'void'), 0)::integer as voided_quantity,
        coalesce(sum(entry.payable_delta), 0)::numeric(12, 2) as payable_delta
      from public.dining_order_item_adjustments as entry
      where entry.order_item_id = item.id
    ) as adjustment on true
    left join lateral (
      select coalesce(sum(allocation.amount), 0)::numeric(12, 2) as paid
      from public.dining_payment_allocations as allocation
      where allocation.order_item_id = item.id
    ) as payment on true
    where item.party_id = target_party.id
  ) as state;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'payment_id', payment.id,
      'payer_guest_id', payment.payer_guest_id,
      'amount', payment.amount,
      'rounding_cents', coalesce(receipt.rounding_cents,0),
      'received', payment.amount + coalesce(receipt.rounding_cents,0) / 100.0,
      'payment_method', payment.payment_method,
      'created_at', payment.created_at
    ) order by payment.created_at, payment.id
  ), '[]'::jsonb)
  into payment_rows
  from public.dining_payments as payment
  left join private.dining_split_receipts receipt on receipt.payment_id = payment.id
  where payment.party_id = target_party.id;

  return jsonb_build_object(
    'party_id', target_party.id,
    'branch', target_party.branch,
    'business_day_id', target_party.business_day_id,
    'party_status', target_party.status,
    'ledger_enabled', target_party.business_day_id is not null,
    'total', round(party_total, 2),
    'paid', round(party_paid, 2),
    'remaining', round(greatest(party_total - party_paid, 0), 2),
    'items', item_rows,
    'payments', payment_rows
  );
end;
$function$;

-- Only the staff balance response includes an editable split.
create or replace function private.queen_split_balance(p_party_id bigint)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select private.dining_party_balance_json(p_party_id) || jsonb_build_object('split_plan', (
    select receipt.plan from public.dining_payments p
    left join private.dining_split_receipts receipt on receipt.payment_id=p.id
    where p.party_id=p_party_id order by p.id desc limit 1
  ));
$$;
revoke all on function private.queen_split_balance(bigint) from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_dining_party_balance(p_branch text, p_party_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.assert_dining_admin(
    p_branch, array['admin', 'manager', 'floor', 'cashier']::text[]
  );
  if not exists (
    select 1 from public.dining_parties as party
    where party.id = p_party_id and party.branch = lower(trim(p_branch))
  ) then raise exception 'Dining Party not found'; end if;
  return private.queen_split_balance(p_party_id);
end;
$function$;


-- Each group is one menu unit or an equal split of the whole outstanding bill.
-- Owner numbers start at one. Zero is unassigned and negative means already paid.
create or replace function private.apply_dining_split(
  p_branch text, p_party_id bigint, p_plan jsonb, p_received_cents integer, p_idempotency_key uuid
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  n integer := (p_plan->>'count')::integer;
  chosen integer := (p_plan->>'active')::integer + 1;
  prior_id bigint;
  prior_plan jsonb;
  prior_received integer;
  g jsonb;
  num integer;
  price integer;
  gross bigint := 0;
  net bigint;
  allocations jsonb;
  expected jsonb;
  actual jsonb;
  result jsonb;
  balance jsonb;
begin
  if jsonb_typeof(p_plan->'count') is distinct from 'number'
    or jsonb_typeof(p_plan->'active') is distinct from 'number'
    or n is null or n not between 2 and 100 or chosen is null or chosen not between 1 and n
    or p_idempotency_key is null or p_received_cents is null or p_received_cents <= 0
    or jsonb_typeof(p_plan->'groups') is distinct from 'array'
    or jsonb_array_length(p_plan->'groups') not between 1 and 5000
    or pg_column_size(p_plan) > 1000000 then raise exception 'INVALID_SPLIT'; end if;
  perform 1 from public.dining_parties p where p.id=p_party_id and p.branch=p_branch and p.status='ACTIVE' for update;
  if not found then raise exception 'Inactive table'; end if;

  select p.id,r.plan,round(p.amount*100)::integer + r.rounding_cents
    into prior_id,prior_plan,prior_received
    from public.dining_payments p left join private.dining_split_receipts r on r.payment_id=p.id
    where p.party_id=p_party_id and p.idempotency_key=p_idempotency_key;
  if found then
    if prior_plan is distinct from p_plan or prior_received is distinct from p_received_cents then
      raise exception 'PAYMENT_IDEMPOTENCY_CONFLICT';
    end if;
    return jsonb_build_object('payment_id',prior_id,'idempotent_replay',true,
      'balance',private.queen_split_balance(p_party_id));
  end if;

  balance := private.dining_party_balance_json(p_party_id);
  select jsonb_object_agg(value->>'order_item_id',round((value->>'remaining')::numeric*100)::bigint)
    into actual from jsonb_array_elements(balance->'items') where (value->>'remaining')::numeric > 0;
  if exists (
    select 1 from jsonb_array_elements(p_plan->'groups') v
    group by v->'id',v->'index' having count(*) > 1
  ) then raise exception 'DUPLICATE_SPLIT_UNIT'; end if;
  for g in select value from jsonb_array_elements(p_plan->'groups') loop
    price := (g->>'cents')::integer;
    num := jsonb_array_length(g->'owners');
    if jsonb_typeof(g->'cents') is distinct from 'number' or price is null or price <= 0 or num is null or num not between 1 and least(100,price)
       or jsonb_typeof(g->'id') is distinct from 'number' or (g->>'id')::bigint < 0
       or jsonb_typeof(g->'index') is distinct from 'number' or (g->>'index')::integer not between 0 and 49
       or exists (select 1 from jsonb_array_elements(g->'owners') x
          where jsonb_typeof(x) <> 'number' or (x::text)::integer not between -n and n or (x::text)::integer = -chosen)
       then raise exception 'INVALID_SPLIT_PIECE'; end if;
    if (g->>'id')::bigint = 0 then
      if jsonb_typeof(g->'lines') is distinct from 'array' or jsonb_array_length(g->'lines') not between 1 and 100
        or exists(select 1 from jsonb_array_elements(g->'lines') l
          where jsonb_typeof(l->'id') is distinct from 'number' or (l->>'id')::bigint <= 0
            or jsonb_typeof(l->'cents') is distinct from 'number' or (l->>'cents')::integer <= 0)
        or (select sum((l->>'cents')::integer) from jsonb_array_elements(g->'lines') l) is distinct from price::bigint
        then raise exception 'INVALID_EQUAL_SPLIT'; end if;
    elsif g ? 'lines' then raise exception 'INVALID_SPLIT_LINES'; end if;
    gross := gross + ((price::bigint + num - 1) / num) *
      (select count(*) from jsonb_array_elements_text(g->'owners') o where o::integer = chosen);
  end loop;
  if gross <> p_received_cents then raise exception 'SPLIT_RECEIPT_MISMATCH'; end if;

  if exists (
    select 1 from jsonb_array_elements(p_plan->'groups') grp
      cross join lateral jsonb_array_elements_text(grp->'owners') o
    group by abs(o::integer) having min(o::integer)<0 and max(o::integer)>0
  ) then raise exception 'PAID_SPLIT_LOCKED'; end if;
  -- The original amount is allocated exactly once. Distribute its cents in order,
  -- carrying the remainder across lines for whole-bill splits.
  with groups as (
    select ordinal,entry,jsonb_array_length(entry->'owners') as parts
    from jsonb_array_elements(p_plan->'groups') with ordinality g(entry,ordinal)
  ), lines as (
    select ordinal,entry,parts,(line->>'id')::bigint as item_id,(line->>'cents')::bigint as price,
      coalesce(sum((line->>'cents')::integer) over
        (partition by ordinal order by pos rows between unbounded preceding and 1 preceding),0) as start_at
    from groups cross join lateral jsonb_array_elements(coalesce(entry->'lines',jsonb_build_array(entry)))
      with ordinality l(line,pos)
  ), pieces as (
    select item_id,holder::integer as owner,
      lines.price / parts + case when (idx-1+parts-start_at%parts)%parts < lines.price%parts then 1 else 0 end as credit
    from lines cross join lateral jsonb_array_elements_text(entry->'owners') with ordinality o(holder,idx)
    where holder::integer >= 0
  ), totals as (
    select item_id,sum(credit) as due,sum(credit) filter (where owner=chosen) as selected
    from pieces group by item_id
  )
  select jsonb_object_agg(item_id,due) filter(where due>0), sum(selected),
    jsonb_agg(jsonb_build_object('orderItemId',item_id,'amount',round(selected/100,2)) order by item_id)
      filter(where selected>0)
    into expected,net,allocations from totals;
  if expected is distinct from actual or net is null or net <= 0 or net > gross then
    raise exception 'SPLIT_BALANCE_CHANGED';
  end if;
  result := private.dining_record_payment(p_branch,p_party_id,null,'cashier',p_idempotency_key,allocations);
  insert into private.dining_split_receipts(payment_id,rounding_cents,plan)
    values((result->>'payment_id')::bigint,gross-net,p_plan);
  return result || jsonb_build_object('balance',private.queen_split_balance(p_party_id));
end;
$$;
revoke all on function private.apply_dining_split(text,bigint,jsonb,integer,uuid) from public,anon,authenticated,service_role;

create or replace function private.record_dining_split(
  p_branch text, p_party_id bigint, p_plan jsonb, p_received_cents integer, p_idempotency_key uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  if auth.uid() is null or b is null or b not in ('uptown','downtown') then
    raise exception 'Dining staff access required' using errcode='42501';
  end if;
  perform private.assert_dining_admin(b,array['admin','manager','floor','cashier']::text[]);
  return private.apply_dining_split(b,p_party_id,p_plan,p_received_cents,p_idempotency_key);
end;
$$;
revoke all on function private.record_dining_split(text,bigint,jsonb,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function private.record_dining_split(text,bigint,jsonb,integer,uuid) to authenticated;
create or replace function public.record_dining_split(
  p_branch text, p_party_id bigint, p_plan jsonb, p_received_cents integer, p_idempotency_key uuid
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.record_dining_split(p_branch,p_party_id,p_plan,p_received_cents,p_idempotency_key);
end;
revoke all on function public.record_dining_split(text,bigint,jsonb,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function public.record_dining_split(text,bigint,jsonb,integer,uuid) to authenticated;
