-- Service progress and the append-only ledger must describe the same units.
-- Existing quantity adjustments can still only reduce the unserved portion.
create or replace function private.after_dining_quantity_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  item public.dining_order_items;
  served integer;
begin
  select * into strict item from public.dining_order_items where id = new.order_item_id for update;
  if new.request_payload->>'action' = 'void' then
    served := case when item.status = 'completed' then new.quantity_before else item.served_quantity end;
    if served + new.quantity_delta < 0 then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
    update public.dining_order_items set served_quantity = served + new.quantity_delta where id = item.id;
  elsif item.status = 'completed' or new.quantity_after < item.served_quantity then
    raise exception 'SERVED_ITEM_LOCKED';
  elsif item.served_quantity > 0 and item.served_quantity = new.quantity_after then
    update public.dining_order_items set status = 'completed' where id = item.id;
  end if;
  perform private.refresh_dining_service(new.request_id);
  return new;
end;
$$;
revoke all on function private.after_dining_quantity_change() from public, anon, authenticated, service_role;

-- Owner-only implementation. Lock party, request, item in the order used by Serve.
create or replace function private.apply_dining_order_correction(
  p_branch text, p_request_id bigint, p_order_item_id bigint, p_action text,
  p_units integer, p_expected_updated_at timestamptz, p_reason text, p_idempotency_key uuid
) returns void language plpgsql security invoker set search_path = '' as $$
declare
  ticket public.dining_requests;
  item public.dining_order_items;
  summary jsonb;
  line jsonb;
  qty integer;
  served integer;
  amount numeric(12,2);
  remaining_amount numeric(12,2);
  reason text := left(trim(coalesce(p_reason,'')),240);
  staff_id bigint;
  staff_session uuid;
  payload jsonb;
  previous_payload jsonb;
  prior jsonb;
  result jsonb;
begin
  if p_action is null or p_action not in ('delete','void','undo','reopen')
     or p_units is null or p_units not between 1 and 50
     or p_expected_updated_at is null or p_idempotency_key is null
     or (p_action = 'reopen') <> (p_order_item_id is null)
     or (p_action in ('undo','reopen') and p_units <> 1) then
    raise exception 'INVALID_ORDER_CORRECTION';
  end if;
  if p_action = 'void' and reason = '' then raise exception 'VOID_REASON_REQUIRED'; end if;

  perform 1 from public.dining_parties p
    join public.dining_requests r on r.party_id = p.id and r.branch = p.branch
    join public.dining_business_days d on d.id = p.business_day_id and d.branch = p.branch
    where r.id = p_request_id and r.branch = p_branch and r.kind = 'order'
      and r.business_day_id = d.id and p.status = 'ACTIVE' and d.status = 'OPEN'
    for update of p;
  if not found then raise exception 'INACTIVE_ORDER'; end if;
  select * into strict ticket from public.dining_requests
    where id = p_request_id and branch = p_branch for update;

  payload := jsonb_build_object('action',p_action,'requestId',p_request_id,'orderItemId',p_order_item_id,
    'units',p_units,'expected',p_expected_updated_at,'reason',reason);
  if p_action in ('delete','void') then
    select a.request_payload into previous_payload from public.dining_order_item_adjustments a
      where a.party_id = ticket.party_id and a.idempotency_key = p_idempotency_key;
    if found then
      if previous_payload is distinct from payload then raise exception 'ORDER_ADJUSTMENT_IDEMPOTENCY_CONFLICT'; end if;
      return;
    end if;
  end if;
  if ticket.updated_at is distinct from p_expected_updated_at then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
  summary := private.dining_request_current_summary(ticket.id);
  if summary->>'status' = 'canceled' or ticket.status = 'canceled' then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
  select s.credential_id,s.auth_session_id into staff_id,staff_session from admin.dining_staff_sessions s
    where s.auth_session_id = (auth.jwt()->>'session_id')::uuid and s.auth_user_id = auth.uid()
      and s.revoked_at is null and s.expires_at > now();

  if p_action <> 'reopen' then
    select * into item from public.dining_order_items i
      where i.id = p_order_item_id and i.request_id = ticket.id
        and i.party_id = ticket.party_id and i.business_day_id = ticket.business_day_id for update;
    if not found then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
    select value into line from jsonb_array_elements(summary->'items')
      where (value->>'orderItemId')::bigint = item.id;
    qty := (line->>'quantity')::integer;
    served := (line->>'servedQuantity')::integer;
    if coalesce(qty,0) < 1 or served is null then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
    prior := jsonb_build_object('quantity',qty,'servedQuantity',served,'payableTotal',line->'payableTotal');
  end if;

  if p_action in ('delete','void') then
    if (p_action = 'delete' and p_units > qty - served)
      or (p_action = 'void' and p_units > served) then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
    if exists (select 1 from public.dining_payment_allocations a where a.order_item_id = item.id and a.amount > 0)
      then raise exception 'PAID_ORDER_ITEM_LOCKED'; end if;
    amount := (line->>'payableTotal')::numeric;
    -- Same tax-inclusive rounding as adjust_dining_order_item, based on original units.
    remaining_amount := round(item.payable_total * (qty - p_units) / item.quantity, 2);
    insert into public.dining_order_item_adjustments (
      branch,business_day_id,party_id,request_id,order_item_id,
      quantity_before,quantity_delta,quantity_after,payable_before,payable_delta,payable_after,
      reason,idempotency_key,request_payload,adjusted_by_auth_user_id,adjusted_by_auth_session_id,adjusted_by_credential_id
    ) values (
      p_branch,ticket.business_day_id,ticket.party_id,ticket.id,item.id,
      qty,-p_units,qty-p_units,amount,remaining_amount-amount,remaining_amount,
      initcap(p_action) || case when reason = '' then '' else ' · ' || reason end,
      p_idempotency_key,payload,auth.uid(),staff_session,staff_id
    );
    result := jsonb_build_object('quantity',qty-p_units,'payableTotal',remaining_amount,
      'servedQuantity',served - case when p_action = 'void' then p_units else 0 end);
  elsif p_action = 'undo' then
    if served < 1 or ticket.status not in ('completed','preparing','ready','acknowledged') then
      raise exception 'ORDER_PROGRESS_CHANGED';
    end if;
    if ticket.status = 'completed' then
      -- A ticket status change also resets every item status via the existing trigger.
      -- Restore the other lines from the effective pre-change snapshot, including legacy completions.
      update public.dining_requests set status = 'preparing' where id = ticket.id;
      update public.dining_order_items i set
        served_quantity = (v->>'servedQuantity')::integer,
        status = case when (v->>'quantity')::integer > 0 then 'completed' else 'canceled' end
        from jsonb_array_elements(summary->'items') v
        where i.request_id = ticket.id and i.id = (v->>'orderItemId')::bigint and i.id <> item.id;
    end if;
    update public.dining_order_items set served_quantity = served-1, status = 'preparing' where id = item.id;
    perform private.refresh_dining_service(ticket.id);
    result := jsonb_build_object('quantity',qty,'servedQuantity',served-1);
  else
    if ticket.status <> 'completed' then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
    update public.dining_order_items set served_quantity = 0 where request_id = ticket.id;
    update public.dining_requests set status = 'new' where id = ticket.id;
    prior := jsonb_build_object('status','completed');
    result := jsonb_build_object('status','new');
  end if;

  insert into public.dining_order_events(request_id,order_item_id,event_type,previous_value,next_value,note,actor)
    values(ticket.id,p_order_item_id,
      case when p_action in ('undo','reopen') then 'STATUS_CHANGED'
           when qty = p_units then 'CANCELED' else 'QUANTITY_CHANGED' end,
      prior,result || jsonb_build_object('action',p_action,'credentialId',staff_id,'units',p_units),
      nullif(reason,''),'staff');
end;
$$;
revoke all on function private.apply_dining_order_correction(text,bigint,bigint,text,integer,timestamptz,text,uuid)
  from public, anon, authenticated, service_role;

create or replace function private.correct_dining_order(
  p_branch text, p_request_id bigint, p_order_item_id bigint, p_action text,
  p_units integer, p_expected_updated_at timestamptz, p_reason text, p_idempotency_key uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  branch_name text := lower(trim(p_branch));
  updated jsonb;
begin
  if auth.uid() is null or branch_name is null or branch_name not in ('uptown','downtown') then
    raise exception 'Dining staff access required' using errcode = '42501';
  end if;
  perform private.assert_dining_admin(branch_name);
  perform private.apply_dining_order_correction(branch_name,p_request_id,p_order_item_id,p_action,
    p_units,p_expected_updated_at,p_reason,p_idempotency_key);
  updated := public.get_dining_admin_requests(branch_name,array[p_request_id],false,1)->0;
  return jsonb_build_object('request',updated,'balance',private.dining_party_balance_json((updated->>'party_id')::bigint));
end;
$$;
revoke all on function private.correct_dining_order(text,bigint,bigint,text,integer,timestamptz,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function private.correct_dining_order(text,bigint,bigint,text,integer,timestamptz,text,uuid) to authenticated;

create or replace function public.correct_dining_order(
  p_branch text, p_request_id bigint, p_order_item_id bigint, p_action text,
  p_units integer, p_expected_updated_at timestamptz, p_reason text, p_idempotency_key uuid
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.correct_dining_order(p_branch,p_request_id,p_order_item_id,p_action,
    p_units,p_expected_updated_at,p_reason,p_idempotency_key);
end;
revoke all on function public.correct_dining_order(text,bigint,bigint,text,integer,timestamptz,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.correct_dining_order(text,bigint,bigint,text,integer,timestamptz,text,uuid) to authenticated;
