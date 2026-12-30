-- A hold serves the outstanding units on one displayed line, even if it
-- combines several orders. Leave single taps and the payment ledger alone.
set local lock_timeout = '5s';

create function private.apply_dining_serve_items(p_branch text, p_items jsonb)
returns bigint[] language plpgsql security invoker set search_path = '' as $$
declare
  party bigint;
  day_id bigint;
  ticket public.dining_requests;
  ticket_ids bigint[] := '{}';
  target record;
  items jsonb;
  line jsonb;
  line_key jsonb;
  first_key jsonb;
  request_id_to_refresh bigint;
begin
  -- get_dining_admin_requests returns at most 3000 tickets.
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 3000 then
    raise exception 'INVALID_SERVE_ITEMS';
  end if;

  -- Same lock order as a single Serve and Undo Serve. Only ever lock
  -- tickets belonging to this one active party and open business day.
  select p.id, d.id into party, day_id
    from public.dining_requests r
    join public.dining_parties p on p.id = r.party_id and p.branch = r.branch
    join public.dining_business_days d on d.id = p.business_day_id and d.branch = p.branch
    where r.id = (p_items->0->>'request_id')::bigint and r.branch = p_branch
      and r.kind = 'order' and r.business_day_id = d.id and p.status = 'ACTIVE' and d.status = 'OPEN'
    for update of p;
  if not found then raise exception 'ORDER_PROGRESS_CHANGED'; end if;

  for target in
    select * from jsonb_to_recordset(p_items) as t(
      request_id bigint, order_item_id bigint, expected_served integer, expected_quantity integer
    ) order by request_id, order_item_id
  loop
    if ticket.id is distinct from target.request_id then
      select * into ticket from public.dining_requests
        where id = target.request_id and branch = p_branch and party_id = party
          and business_day_id = day_id and kind = 'order' and status in ('preparing','acknowledged','ready')
        for update;
      if not found or (jsonb_array_length(p_items) > 1 and coalesce(ticket.note,'') <> '') then
        raise exception 'ORDER_PROGRESS_CHANGED';
      end if;
      ticket_ids := array_append(ticket_ids,ticket.id);
      items := private.dining_request_current_summary(ticket.id)->'items';
    end if;

    perform 1 from public.dining_order_items i
      where i.id = target.order_item_id and i.request_id = ticket.id
        and i.party_id = party and i.business_day_id = day_id
        and i.status not in ('completed','canceled') and i.served_quantity = target.expected_served
      for update;
    if not found then raise exception 'ORDER_PROGRESS_CHANGED'; end if;
    select value into line from jsonb_array_elements(items)
      where (value->>'orderItemId')::bigint = target.order_item_id;
    if not found or (line->>'quantity')::integer is distinct from target.expected_quantity
       or target.expected_served >= target.expected_quantity then
      raise exception 'ORDER_PROGRESS_CHANGED';
    end if;

    -- Compare the original table and item snapshots, including options and
    -- kitchen notes. Never extend the batch to newly arrived matching orders.
    line_key := jsonb_build_array(ticket.table_code, line->'menuId', line->'nameEn', line->'nameKo',
      line->'unitPrice', coalesce(nullif(line->'customizations','null'::jsonb),'[]'::jsonb), line->'note');
    if first_key is null then first_key := line_key;
    elsif line_key <> first_key then raise exception 'ORDER_PROGRESS_CHANGED';
    end if;

    update public.dining_order_items
      set served_quantity = target.expected_quantity, status = 'completed'
      where id = target.order_item_id;
    insert into public.dining_order_events(request_id,order_item_id,event_type,previous_value,next_value,actor)
      values(ticket.id,target.order_item_id,'STATUS_CHANGED',
        jsonb_build_object('servedQuantity',target.expected_served),
        jsonb_build_object('servedQuantity',target.expected_quantity,'quantity',target.expected_quantity,
                           'units',target.expected_quantity-target.expected_served,'action','serve_all'),'staff');
  end loop;

  foreach request_id_to_refresh in array ticket_ids loop
    perform private.refresh_dining_service(request_id_to_refresh);
  end loop;
  return ticket_ids;
end;
$$;

create function private.serve_dining_order_items(p_branch text, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  ids bigint[];
begin
  if auth.uid() is null or b is null or b not in ('uptown','downtown') then
    raise exception 'Dining staff access required' using errcode = '42501';
  end if;
  perform private.assert_dining_admin(b);
  ids := private.apply_dining_serve_items(b,p_items);
  return public.get_dining_admin_requests(b,ids,false,cardinality(ids));
end;
$$;

create function public.serve_dining_order_items(p_branch text, p_items jsonb)
returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.serve_dining_order_items(p_branch,p_items);
end;

revoke all on function private.apply_dining_serve_items(text,jsonb), private.serve_dining_order_items(text,jsonb),
  public.serve_dining_order_items(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function private.serve_dining_order_items(text,jsonb), public.serve_dining_order_items(text,jsonb)
  to authenticated;
notify pgrst, 'reload schema';
