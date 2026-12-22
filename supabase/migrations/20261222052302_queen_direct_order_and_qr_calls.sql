CREATE OR REPLACE FUNCTION public.dining_impl_configure_party_qrs(p_branch text, p_table_codes text[], p_qr_numbers integer[], p_party_id bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  normalized_branch text := lower(trim(p_branch));
  normalized_codes text[] := array[]::text[];
  normalized_qrs integer[] := array[]::integer[];
  selected_code text;
  selected_qr integer;
  code_count integer;
  qr_count integer;
  table_ids bigint[] := array[]::bigint[];
  table_codes text[] := array[]::text[];
  table_record public.dining_tables;
  target_party public.dining_parties;
  table_index integer;
  qr_index integer;
begin
  if normalized_branch is null or normalized_branch !~ '^[a-z0-9_-]{1,40}$' then
    raise exception 'Invalid branch';
  end if;

  for selected_code in
    select trim(input.code)
    from unnest(coalesce(p_table_codes, array[]::text[]))
      with ordinality as input(code, position)
    where nullif(trim(input.code), '') is not null
    order by input.position
  loop
    if char_length(selected_code) > 40 then
      raise exception 'Invalid table code';
    end if;
    if not exists (
      select 1
      from unnest(normalized_codes) as existing(code)
      where lower(existing.code) = lower(selected_code)
    ) then
      normalized_codes := array_append(normalized_codes, selected_code);
    end if;
  end loop;

  for selected_qr in
    select input.qr_number
    from unnest(coalesce(p_qr_numbers, array[]::integer[]))
      with ordinality as input(qr_number, position)
    where input.qr_number is not null
    order by input.position
  loop
    if selected_qr not between 1 and 40 then
      raise exception 'QR number must be between 1 and 40';
    end if;
    if array_position(normalized_qrs, selected_qr) is null then
      normalized_qrs := array_append(normalized_qrs, selected_qr);
    end if;
  end loop;

  code_count := coalesce(array_length(normalized_codes, 1), 0);
  qr_count := coalesce(array_length(normalized_qrs, 1), 0);
  if code_count < 1 or code_count > 30 then
    raise exception 'Select between 1 and 30 tables';
  end if;
  -- An explicit empty list opens a new staff-only table. Never treat
  -- null, a malformed list or an edit to an existing party that way.
  if qr_count > 10 or (qr_count = 0 and
     (p_qr_numbers is distinct from '{}'::integer[] or p_party_id is not null)) then
    raise exception 'Select between 1 and 10 QR codes';
  end if;

  perform pg_advisory_xact_lock(hashtext('party-qr:' || normalized_branch));

  if p_party_id is not null then
    select party.*
    into target_party
    from public.dining_parties as party
    where party.id = p_party_id
      and party.branch = normalized_branch
      and party.status = 'ACTIVE'
    for update;

    if not found then
      raise exception 'Active Party not found';
    end if;
  end if;

  for table_index in 1..code_count loop
    select candidate.*
    into table_record
    from public.dining_tables as candidate
    where candidate.branch = normalized_branch
      and lower(candidate.table_code) = lower(normalized_codes[table_index])
    for update;

    if table_record.id is null then
      insert into public.dining_tables (branch, table_code)
      values (normalized_branch, normalized_codes[table_index])
      returning * into table_record;
    elsif table_record.current_party_id is not null then
      raise exception 'Table % already belongs to an active Party', table_record.table_code;
    end if;

    if qr_count = 0 and (table_record.qr_number is not null or exists (
      select 1 from public.dining_qr_sessions s where s.branch = normalized_branch
        and s.status = 'active' and lower(s.table_code)=lower(table_record.table_code)
    )) then raise exception 'Table still has an active QR'; end if;

    table_ids := array_append(table_ids, table_record.id);
    table_codes := array_append(table_codes, table_record.table_code);
  end loop;

  if exists (
    select 1
    from public.dining_party_qrs as party_qr
    where party_qr.branch = normalized_branch
      and party_qr.qr_number = any(normalized_qrs)
      and party_qr.released_at is null
  ) then
    raise exception 'One or more selected QR codes are already active';
  end if;

  if p_party_id is null then
    insert into public.dining_parties (branch)
    values (normalized_branch)
    returning * into target_party;
  end if;

  update public.dining_tables
  set current_party_id = target_party.id
  where id = any(table_ids);

  insert into public.dining_party_tables (party_id, table_id)
  select target_party.id, selected_table_id
  from unnest(table_ids) as selected(selected_table_id);

  -- Clear any dangling compatibility sessions before creating the new active
  -- sessions. The Party QR table above remains the source of truth.
  update public.dining_qr_sessions
  set status = 'closed',
      ended_at = coalesce(ended_at, now()),
      ended_reason = 'party-qr-reassigned'
  where branch = normalized_branch
    and status = 'active'
    and qr_number = any(normalized_qrs);

  for qr_index in 1..qr_count loop
    table_index := ((qr_index - 1) % code_count) + 1;

    insert into public.dining_party_qrs (
      branch,
      party_id,
      table_id,
      qr_number
    )
    values (
      normalized_branch,
      target_party.id,
      table_ids[table_index],
      normalized_qrs[qr_index]
    );

    insert into public.dining_qr_sessions (
      branch,
      qr_number,
      table_code
    )
    values (
      normalized_branch,
      normalized_qrs[qr_index],
      table_codes[table_index]
    );
  end loop;

  return jsonb_build_object(
    'party_id', target_party.id,
    'status', target_party.status,
    'table_codes', table_codes,
    'qr_numbers', normalized_qrs
  );
end;
$function$;

CREATE OR REPLACE FUNCTION private.assign_dining_request_business_day()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  assigned_business_day_id bigint;
begin
  -- Only a server call from the restricted QR RPC can lack a party.
  if new.party_id is null and new.kind = 'service' and new.request_type = 'server'
     and new.added_by='system' and new.source='qr-server-call'
     and new.qr_number between 1 and 40 and new.guest_id is null
     and new.table_id is null and new.qr_session_id is null then
    select d.id into new.business_day_id from public.dining_business_days d
      where d.branch=new.branch and d.status='OPEN' and d.rolled_over_at is null
      order by d.id desc limit 1;
    return new;
  end if;
  if new.party_id is null then
    raise exception 'A Dining Party is required for every new request';
  end if;

  select party.business_day_id
    into assigned_business_day_id
    from public.dining_parties as party
    join public.dining_business_days as business_day
      on business_day.id = party.business_day_id
     and business_day.status = 'OPEN'
   where party.id = new.party_id
     and party.branch = lower(trim(new.branch))
     and party.status = 'ACTIVE'
   for key share of business_day;

  if assigned_business_day_id is null then
    raise exception 'The Dining Party is not attached to an open Business Day';
  end if;

  new.business_day_id := assigned_business_day_id;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.validate_dining_request_qr_session()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  active_session public.dining_qr_sessions;
  active_guest public.dining_guests;
  active_table public.dining_tables;
begin
  if new.kind='service' and new.request_type='server' and new.status='new'
    and new.added_by='system' and new.source='qr-server-call'
    and new.guest_id is null and new.qr_number between 1 and 40 then
    if new.party_id is null and new.table_id is null and new.qr_session_id is null
       and new.table_code='Unassigned' then return new; end if;
    if exists (
      select 1 from public.dining_party_qrs q join public.dining_tables t on t.id=q.table_id
      where q.branch=new.branch and q.qr_number=new.qr_number and q.released_at is null
        and q.party_id=new.party_id and t.current_party_id=q.party_id
        and t.id=new.table_id and t.table_code=new.table_code
    ) then return new; end if;
    raise exception 'Invalid server call assignment';
  end if;

  if new.guest_id is not null then
    select guest.* into active_guest
    from public.dining_guests as guest
    where guest.id = new.guest_id and guest.branch = new.branch
      and guest.status = 'ACTIVE' and guest.expires_at > now();
    if not found then raise exception 'An active Guest is required'; end if;

    select table_record.* into active_table
    from public.dining_tables as table_record
    join public.dining_parties as party
      on party.id = table_record.current_party_id and party.status = 'ACTIVE'
    where table_record.id = new.table_id and table_record.branch = new.branch
      and table_record.current_party_id = active_guest.party_id;
    if not found then raise exception 'The Table does not belong to the Guest Party'; end if;

    if new.qr_number is null or not exists (
      select 1 from public.dining_party_qrs as party_qr
      where party_qr.branch = new.branch and party_qr.party_id = active_guest.party_id
        and party_qr.table_id = active_table.id and party_qr.qr_number = new.qr_number
        and party_qr.released_at is null
    ) then raise exception 'The QR does not belong to this Party Table'; end if;

    new.party_id = active_guest.party_id;
    new.table_id = active_table.id;
    new.table_code = active_table.table_code;
    return new;
  end if;

  if new.added_by = 'staff' then
    perform private.assert_dining_admin(new.branch);
    select table_record.* into active_table
    from public.dining_tables as table_record
    join public.dining_party_tables as party_table
      on party_table.table_id = table_record.id
     and party_table.party_id = new.party_id
     and party_table.left_at is null
    join public.dining_parties as party
      on party.id = party_table.party_id
     and party.status = 'ACTIVE'
     and party.branch = new.branch
    where table_record.id = new.table_id
      and table_record.current_party_id = party.id;
    if not found then raise exception 'The Table does not belong to the active Dining Party'; end if;
    new.table_code = active_table.table_code;
    return new;
  end if;

  if new.qr_session_id is null or new.qr_number is null then
    raise exception 'An active QR session or Guest is required';

  end if;
  select session.* into active_session
  from public.dining_qr_sessions as session
  where session.id = new.qr_session_id and session.branch = new.branch
    and session.qr_number = new.qr_number and session.status = 'active'
    and nullif(trim(session.table_code), '') is not null;
  if not found then raise exception 'The QR is not assigned to an active table'; end if;
  new.table_code = active_session.table_code;
  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.submit_dining_request_v2(p_branch text, p_qr_number integer, p_guest_id uuid, p_kind text, p_request_type text, p_note text DEFAULT ''::text, p_items jsonb DEFAULT '[]'::jsonb)
 RETURNS public.dining_requests
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  normalized_items jsonb := p_items;
  submitted public.dining_requests;
begin
  perform private.assert_dining_guest_owner(p_branch, p_guest_id);
  -- Old cached guest pages cannot submit orders or other service types.
  -- Staff orders use a separate, staff-authenticated endpoint.
  if lower(trim(p_branch)) in ('uptown','downtown') and
     (lower(trim(p_kind)) is distinct from 'service'
       or lower(trim(p_request_type)) is distinct from 'server') then
    raise exception 'Please call a server to place an order.';
  end if;

  if (
    select count(*)
    from public.dining_requests as request
    where request.guest_id = p_guest_id
      and request.created_at > now() - interval '1 minute'
  ) >= 12 then
    raise exception 'Too many requests. Please wait a moment and try again.';
  end if;

  if lower(trim(p_kind)) = 'order' then
    normalized_items := private.normalize_dining_order_items(p_branch, p_items);
  end if;

  select * into submitted
  from public.dining_impl_submit_request(
    p_branch, p_qr_number, p_guest_id, p_kind, p_request_type, p_note, normalized_items
  );
  return submitted;
end;
$function$;

-- Derive the table exclusively from the current QR assignment. A call is
-- never a guest, order, table opening, or billable item.
create or replace function private.queue_dining_server_call(p_branch text, p_qr_number integer)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  seat public.dining_tables;
  sid bigint;
begin
  if p_qr_number is null or p_qr_number not between 1 and 40 then
    raise exception 'INVALID_QR';
  end if;
  -- Serialize assignment/move and calls. The party lock also orders a call
  -- against checkout, which closes any pending calls on that party.
  perform pg_advisory_xact_lock(hashtext('party-qr:' || p_branch));
  select t.* into seat
    from public.dining_party_qrs q
    join public.dining_parties p on p.id=q.party_id and p.status='ACTIVE' and p.branch=q.branch
    join public.dining_tables t on t.id=q.table_id and t.branch=p.branch and t.current_party_id=p.id
    where q.branch=p_branch and q.qr_number=p_qr_number and q.released_at is null
    for update of p;
  if seat.id is not null then
    select s.id into sid from public.dining_qr_sessions s
      where s.branch=p_branch and s.qr_number=p_qr_number and s.status='active'
        and lower(s.table_code)=lower(seat.table_code);
  end if;

  -- Repeated taps and retries from the same QR coalesce until staff respond.
  -- A reassigned QR must never inherit the previous table's call.
  if exists (
    select 1 from public.dining_requests r
    where r.branch=p_branch and r.qr_number=p_qr_number
      and r.party_id is not distinct from seat.current_party_id
      and r.kind='service' and r.request_type='server'
      and (r.status='new' or r.created_at > now() - interval '15 seconds')
  ) then return jsonb_build_object('accepted',true); end if;

  insert into public.dining_requests (
    branch, table_code, qr_number, qr_session_id, party_id, table_id,
    kind, request_type, status, added_by, source
  ) values (
    p_branch, coalesce(seat.table_code,'Unassigned'), p_qr_number, sid, seat.current_party_id, seat.id,
    'service','server','new','system','qr-server-call'
  );
  return jsonb_build_object('accepted',true);
end;
$$;
revoke all on function private.queue_dining_server_call(text,integer) from public,anon,authenticated,service_role;

-- Same authenticated anonymous session as the QR menu. No customer-supplied
-- table, party, item, message or price, and no assignment data in the reply.
create or replace function private.call_dining_server(p_branch text, p_qr_number integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  if auth.uid() is null or b is null or b not in ('uptown','downtown') then
    raise exception 'Valid QR session required' using errcode='42501';
  end if;
  return private.queue_dining_server_call(b,p_qr_number);
end;
$$;
revoke all on function private.call_dining_server(text,integer) from public,anon,authenticated,service_role;
grant execute on function private.call_dining_server(text,integer) to authenticated;
create or replace function public.call_dining_server(p_branch text, p_qr_number integer)
returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.call_dining_server(p_branch,p_qr_number);
end;
revoke all on function public.call_dining_server(text,integer) from public,anon,authenticated,service_role;
grant execute on function public.call_dining_server(text,integer) to authenticated;
