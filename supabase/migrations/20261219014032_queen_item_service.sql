-- Service progress is independent of ordered quantity, prices and payments.
set local lock_timeout = '5s';

alter table public.dining_order_items
  add column served_quantity integer not null default 0
    check (served_quantity between 0 and quantity);

-- Expose progress alongside the existing adjusted item in staff and guest reads.
CREATE OR REPLACE FUNCTION private.dining_request_current_summary(p_request_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  request_row public.dining_requests;
  current_items jsonb := '[]'::jsonb;
  current_item_count integer := 0;
  current_subtotal numeric(12, 2) := 0;
  current_total numeric(12, 2) := 0;
begin
  select request.* into request_row
  from public.dining_requests as request
  where request.id = p_request_id;
  if not found then raise exception 'Dining request not found'; end if;

  if request_row.kind <> 'order' or request_row.business_day_id is null then
    return jsonb_build_object(
      'original_items', request_row.items,
      'original_item_count', request_row.item_count,
      'original_subtotal', request_row.subtotal,
      'original_tax', request_row.tax,
      'original_total', request_row.total
    );
  end if;

  with item_state as (
    select
      item.*,
      row_number() over (order by item.id) as item_position,
      case
        when item.status = 'canceled' then 0
        else greatest(item.quantity + adjustment.quantity_delta, 0)
      end as current_quantity,
      case
        when item.status = 'canceled' then 0::numeric
        else round(greatest(coalesce(item.payable_total, 0) + adjustment.payable_delta, 0), 2)
      end as current_payable,
      adjustment.quantity_delta,
      adjustment.payable_delta
    from public.dining_order_items as item
    left join lateral (
      select
        coalesce(sum(entry.quantity_delta), 0)::integer as quantity_delta,
        coalesce(sum(entry.payable_delta), 0)::numeric(12, 2) as payable_delta
      from public.dining_order_item_adjustments as entry
      where entry.order_item_id = item.id
    ) as adjustment on true
    where item.request_id = request_row.id
  )
  select
    coalesce(jsonb_agg(
      coalesce(request_row.items -> ((state.item_position - 1)::integer), '{}'::jsonb)
      || jsonb_build_object(
        'orderItemId', state.id,
        'menuId', state.menu_id,
        'nameKo', state.name_ko,
        'nameEn', state.name_en,
        'quantity', state.current_quantity,
        'servedQuantity', case when state.status = 'completed' then state.current_quantity
                               else least(state.served_quantity, state.current_quantity) end,
        'originalQuantity', state.quantity,
        'quantityAdjustment', state.quantity_delta,
        'unitPrice', state.unit_price,
        'lineTotal', round(state.unit_price * state.current_quantity, 2),
        'payableTotal', state.current_payable,
        'originalPayableTotal', state.payable_total,
        'status', case when state.current_quantity = 0 then 'canceled' else state.status end
      ) order by state.id
    ), '[]'::jsonb),
    coalesce(sum(state.current_quantity), 0)::integer,
    round(coalesce(sum(state.unit_price * state.current_quantity), 0), 2),
    round(coalesce(sum(state.current_payable), 0), 2)
  into current_items, current_item_count, current_subtotal, current_total
  from item_state as state;

  return jsonb_build_object(
    'items', current_items,
    'item_count', current_item_count,
    'subtotal', current_subtotal,
    'tax', round(greatest(current_total - current_subtotal, 0), 2),
    'total', current_total,
    'status', case when current_item_count = 0 then 'canceled' else request_row.status end,
    'original_status', request_row.status,
    'original_items', request_row.items,
    'original_item_count', request_row.item_count,
    'original_subtotal', request_row.subtotal,
    'original_tax', request_row.tax,
    'original_total', request_row.total
  );
end;
$function$;

-- The request is also the realtime signal. Only a status change to completed
-- should fire the existing whole-order notification and status propagation.
create function private.refresh_dining_service(p_request_id bigint)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  summary jsonb := private.dining_request_current_summary(p_request_id);
begin
  if summary->>'status' in ('preparing', 'acknowledged', 'ready')
     and (summary->>'item_count')::integer > 0
     and not exists (
       select 1 from jsonb_array_elements(summary->'items') as i
       where (i->>'servedQuantity')::integer < (i->>'quantity')::integer
     ) then
    update public.dining_requests set status = 'completed' where id = p_request_id;
  else
    update public.dining_requests set updated_at = now() where id = p_request_id;
  end if;
end;
$$;
revoke all on function private.refresh_dining_service(bigint) from public, anon, authenticated;

create function private.serve_dining_order_item(
  p_branch text, p_request_id bigint, p_order_item_id bigint, p_expected_served integer
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  target public.dining_order_items;
  current_quantity integer;
  served integer;
begin
  perform private.assert_dining_admin(p_branch);

  -- Lock in the same order as adjustments and checkout. An older tablet
  -- cannot serve a new party at a reused table or advance the same unit twice.
  perform 1 from public.dining_parties p
  join public.dining_requests r on r.party_id = p.id and r.branch = p.branch
  join public.dining_business_days d on d.id = p.business_day_id and d.branch = p.branch
  where r.id = p_request_id and r.branch = lower(trim(p_branch))
    and r.business_day_id = d.id and r.kind = 'order'
    and p.status = 'ACTIVE' and d.status = 'OPEN'
  for update of p;
  if not found then raise exception 'Inactive order'; end if;

  perform 1 from public.dining_requests
    where id = p_request_id and status in ('preparing','acknowledged','ready')
    for update;
  if not found then raise exception 'ORDER_PROGRESS_CHANGED'; end if;

  select * into target from public.dining_order_items
    where id = p_order_item_id and request_id = p_request_id
    for update;
  if not found or target.status in ('completed','canceled')
    or target.served_quantity is distinct from p_expected_served then
    raise exception 'ORDER_PROGRESS_CHANGED';
  end if;
  select target.quantity + coalesce(sum(a.quantity_delta), 0)
    into current_quantity from public.dining_order_item_adjustments a
    where a.order_item_id = target.id;
  served := target.served_quantity + 1;
  if served > current_quantity then raise exception 'ORDER_PROGRESS_CHANGED'; end if;

  update public.dining_order_items
  set served_quantity = served,
      status = case when served = current_quantity then 'completed' else status end
  where id = target.id;
  insert into public.dining_order_events
    (request_id, order_item_id, event_type, previous_value, next_value, actor)
  values (p_request_id, target.id, 'STATUS_CHANGED',
    jsonb_build_object('servedQuantity', target.served_quantity),
    jsonb_build_object('servedQuantity', served, 'quantity', current_quantity), 'staff');

  perform private.refresh_dining_service(p_request_id);
  return public.get_dining_admin_requests(p_branch, array[p_request_id], false, 1)->0;
end;
$$;
revoke all on function private.serve_dining_order_item(text,bigint,bigint,integer) from public, anon;
grant execute on function private.serve_dining_order_item(text,bigint,bigint,integer) to authenticated;

create function public.serve_dining_order_item(
  p_branch text, p_request_id bigint, p_order_item_id bigint, p_expected_served integer
) returns jsonb language sql security invoker set search_path = ''
return private.serve_dining_order_item(p_branch, p_request_id, p_order_item_id, p_expected_served);
revoke all on function public.serve_dining_order_item(text,bigint,bigint,integer) from public, anon;
grant execute on function public.serve_dining_order_item(text,bigint,bigint,integer) to authenticated;

-- Removing the last outstanding item must also finish a partially served
-- order. Never let a correction remove units already delivered.
create function private.after_dining_quantity_change()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  item public.dining_order_items;
begin
  select * into item from public.dining_order_items where id = new.order_item_id;
  if item.status = 'completed' or new.quantity_after < item.served_quantity then
    raise exception 'SERVED_ITEM_LOCKED';
  end if;
  if item.served_quantity > 0 and item.served_quantity = new.quantity_after then
    update public.dining_order_items set status = 'completed' where id = item.id;
  end if;
  perform private.refresh_dining_service(new.request_id);
  return new;
end;
$$;
revoke all on function private.after_dining_quantity_change() from public, anon, authenticated;
create trigger dining_adjustment_service_progress
  after insert on public.dining_order_item_adjustments
  for each row execute function private.after_dining_quantity_change();

-- Protect partial progress from stale whole-order actions. Reopen starts over.
CREATE OR REPLACE FUNCTION public.update_dining_request_status(p_branch text, p_request_id bigint, p_status text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  normalized_status text := lower(trim(p_status));
  target_request public.dining_requests;
  updated_request public.dining_requests;
begin
  perform private.assert_dining_admin(p_branch);
  if normalized_status not in ('new', 'acknowledged', 'preparing', 'ready', 'completed', 'canceled') then
    raise exception 'Invalid request status';
  end if;
  select request.* into target_request
  from public.dining_requests as request
  where request.id = p_request_id and request.branch = lower(trim(p_branch))
  for update;
  if not found then raise exception 'Dining request not found'; end if;
  if normalized_status = 'canceled' and target_request.kind = 'order' then
    raise exception using errcode = '23514', message = 'ORDER_ITEM_ADJUSTMENT_REQUIRED';
  end if;
  if target_request.kind = 'order' and target_request.business_day_id is not null then
    if not exists (
      select 1 from public.dining_parties p
      where p.id = target_request.party_id and p.status = 'ACTIVE'
    ) then raise exception 'Inactive order'; end if;

    if normalized_status = 'new' and target_request.status = 'completed' then
      update public.dining_order_items set served_quantity = 0 where request_id = target_request.id;
    elsif normalized_status <> target_request.status and (
      target_request.status in ('completed','canceled')
      or normalized_status = 'new'
      or exists (
        select 1 from public.dining_order_items i
        where i.request_id = target_request.id and i.served_quantity > 0
      )
    ) then raise exception 'ORDER_PROGRESS_CHANGED';
    end if;
  end if;

  update public.dining_requests as request set status = normalized_status
  where request.id = target_request.id returning request.* into updated_request;
  return jsonb_build_object(
    'id', updated_request.id,
    'status', updated_request.status,
    'updated_at', updated_request.updated_at
  );
end;
$function$;
