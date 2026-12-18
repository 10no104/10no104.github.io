-- Enable per location after the updated form and Edge Function have been checked.
alter table booking.branches add column turnstile_required boolean not null default false;
grant usage on schema booking to service_role;
grant execute on function booking.guest(text,text,jsonb), public.reservation_guest(text,text,jsonb) to service_role;

-- A held request is still pending for the guest. Only managers see it, in a
-- separate queue. Normal requests, staff entries and existing rows keep their flow.
alter table booking.reservations
  add column submitted_online boolean not null default false,
  add column review_reason text,
  add constraint reservation_review_pending check (
    review_reason is null or (submitted_online and status='pending' and alert_status='confirmed' and alert_type='')
  );

-- A single link in a note (for example a birthday cake) is allowed.
create function booking.screen_request(guest_name text, notes text, guests integer, trap text)
returns text language sql immutable set search_path = '' as $$
  select case
    when coalesce(trap,'') ~ '\S' then 'form'
    when guests > 80 then 'party'
    when guest_name ~* '(https?://|www[.]|t[.]me/)' then 'links'
    when notes ~* '(https?://|www[.]|t[.]me/).+[[:space:]]+(https?://|www[.]|t[.]me/)' then 'links'
    when (guest_name || ' ' || notes) ~* '\m(buy backlinks?|link building services?|seo services?|online casino|crypto investment|increase your website traffic|guaranteed google rankings?)\M'
      then 'promotion'
    when notes ~* '(https?://|www[.]|t[.]me/)' and notes ~* '\m(backlinks?|casino|bitcoin|forex|seo|telegram|crypto)\M'
      then 'promotion'
  end
$$;
revoke all on function booking.screen_request(text,text,integer,text) from public,anon,authenticated;

create or replace function booking.create_booking(p_branch text,p_data jsonb,p_staff boolean)
returns jsonb language plpgsql set search_path = '' as $$
declare
  r booking.reservations;
begin
  if p_branch is null or p_branch not in ('downtown','uptown') then raise exception 'invalid_booking'; end if;
  r := booking.form_values(p_data,p_staff,r);
  if not p_staff then
    -- Serialize only online creates for the same normalized number, across locations.
    perform pg_advisory_xact_lock(hashtextextended('booking:'||booking.digits(r.phone),0));
    if (select count(*) from booking.reservations x
        where x.phone_key=booking.digits(r.phone) and x.submitted_online
          and x.created_at>now()-interval '10 minutes') >= 3 then
      return '{"error":"booking_limit"}';
    end if;
    r.review_reason := booking.screen_request(r.guest_name,r.notes,r.guests,p_data->>'contact_website');
  end if;
  insert into booking.reservations(branch,booking_date,slot,guests,guest_name,phone,notes,status,
                                   alert_status,alert_type,submitted_online,review_reason)
  values(p_branch,r.booking_date,r.slot,r.guests,r.guest_name,r.phone,r.notes,
    case when p_staff then 'active' else 'pending' end,
    case when p_staff or r.review_reason is not null then 'confirmed' else 'pending' end,
    case when p_staff or r.review_reason is not null then '' else 'new' end,
    not p_staff, r.review_reason)
  on conflict do nothing returning * into r;
  if not found then return jsonb_build_object('duplicate',true); end if;
  return jsonb_build_object('saved',true);
end
$$;

create or replace function booking.guest(p_action text,p_phone text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  digits text := booking.digits(p_phone);
  headers jsonb := coalesce(nullif(current_setting('request.headers',true),''),'{}')::jsonb;
  ip text := btrim(split_part(headers->>'x-forwarded-for',',',1));
  bucket_start timestamptz := date_trunc('minute',now());
  hits_now integer;
  r booking.reservations;
  before_change jsonb;
  original booking.reservations;
begin
  if digits is null or digits !~ '^[0-9]{10}$' or p_data is null or length(p_data::text)>20000
  then raise exception 'invalid_booking'; end if;
  if p_action='create' then
    -- PostgREST selects the DB role from the verified service key, never from the form.
    if current_setting('role',true)='service_role' then
      ip := headers->>'x-booking-source';
    elsif exists(select from booking.branches b where b.branch=p_data->>'branch' and b.turnstile_required) then
      return '{"error":"verification_required"}';
    end if;
  end if;
  delete from booking.request_limits where bucket < bucket_start - interval '2 minutes';
  insert into booking.request_limits values
    (bucket_start,extensions.digest('ip:'||coalesce(nullif(ip,''),'unknown'),'sha256'),1)
    on conflict(bucket,client) do update set hits=booking.request_limits.hits+1 returning hits into hits_now;
  if hits_now>30 then return '{"error":"rate_limit"}'; end if;
  insert into booking.request_limits values
    (bucket_start,extensions.digest('phone:'||digits,'sha256'),1)
    on conflict(bucket,client) do update set hits=booking.request_limits.hits+1 returning hits into hits_now;
  if hits_now>12 then return '{"error":"rate_limit"}'; end if;
  if p_action='lookup' then
    return coalesce((select jsonb_agg(booking.summary(x) order by x.booking_date,x.slot)
      from booking.reservations x where x.phone_key=digits),'[]'::jsonb);
  elsif p_action='create' then
    return booking.create_booking(p_data->>'branch',p_data||jsonb_build_object('phone',p_phone),false);
  elsif p_action not in ('edit','cancel') or p_action is null then raise exception 'invalid_booking'; end if;

  select * into r from booking.reservations where id=(p_data->>'id')::uuid and phone_key=digits
    and version=(p_data->>'version')::int and status<>'removed'
    and (booking_date+slot) at time zone 'America/Toronto' > now() for update;
  if not found then return '{"error":"changed"}'; end if;
  -- Preserve the first unacknowledged version through multiple guest edits.
  before_change := coalesce(r.previous_details,booking.details(r));
  if p_action='edit' then
    original := r;
    r := booking.form_values(p_data,false,r);
    -- Never hide or displace a live booking on a suspicious edit.
    if r.review_reason is null and booking.screen_request(r.guest_name,r.notes,r.guests,null) is not null
       and (r.guest_name,r.notes,r.guests) is distinct from (original.guest_name,original.notes,original.guests)
    then return '{"error":"check_details"}'; end if;
  end if;
  update booking.reservations set booking_date=r.booking_date, slot=r.slot, guests=r.guests,
    guest_name=r.guest_name, phone=r.phone, notes=r.notes, previous_details=before_change,
    status=case when p_action='cancel' then 'removed' else 'pending' end,
    review_reason=case when p_action='edit' then r.review_reason end,
    alert_type=case when r.review_reason is not null then '' when p_action='cancel' then 'canceled' else 'updated' end,
    alert_status=case when r.review_reason is not null then 'confirmed' else 'pending' end, replied=false
  where id=r.id returning * into r;
  return booking.summary(r);
exception when unique_violation then return '{"error":"duplicate"}';
end
$$;

create or replace function booking.staff(p_branch text,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r booking.reservations;
  tables text[];
begin
  if booking.can_manage(p_branch) is not true then raise insufficient_privilege; end if;
  if p_action='create' then return booking.create_booking(p_branch,p_data,true); end if;
  if p_action='expire' then
    -- Queen's one-hour grace period is measured in Toronto time on the server.
    update booking.reservations set status='removed',review_reason=null,alert_type='',alert_status='confirmed',previous_details=null
    where branch=p_branch and status<>'removed' and
      (booking_date+slot) at time zone 'America/Toronto' <= now() - interval '1 hour';
    return jsonb_build_object('changed',found);
  end if;
  select * into r from booking.reservations where id=(p_data->>'id')::uuid and branch=p_branch
    and version=(p_data->>'version')::int for update;
  if not found then return '{"error":"changed"}'; end if;
  if r.review_reason is not null then
    if p_action='release' then
      update booking.reservations set review_reason=null,alert_type='new',alert_status='pending',
        previous_details=null where id=r.id;
    elsif p_action='remove' then
      update booking.reservations set review_reason=null,status='removed',previous_details=null where id=r.id;
    else return '{"error":"changed"}'; end if;
  elsif p_action='reply' and r.status<>'removed' then
    update booking.reservations set replied=not replied where id=r.id;
  elsif p_action='tables' and r.status<>'removed' then
    tables := string_to_array(coalesce(p_data->>'tableAssignment',''),', ');
    if not (tables <@ (select table_options from booking.branches where branch=p_branch))
       or cardinality(tables)>50 then raise exception 'invalid_tables'; end if;
    update booking.reservations set table_assignment=coalesce(array_to_string(tables,', '),'') where id=r.id;
  else
    if p_action='edit' then
      r := booking.form_values(p_data,true,r);
      if r.status<>'removed' then r.status := 'active'; end if;
    elsif p_action='confirm' and r.alert_status='pending' then
      if r.status<>'removed' then r.status := 'active'; end if;
    elsif p_action='remove' and r.status<>'removed' then r.status := 'removed';
    elsif p_action='restore' and r.status='removed' and r.booking_date is not null then r.status := 'active';
    else return '{"error":"changed"}'; end if;
    update booking.reservations set booking_date=r.booking_date,slot=r.slot,guests=r.guests,notes=r.notes,
      status=r.status,alert_status='confirmed',alert_type='',previous_details=null where id=r.id;
  end if;
  return '{"saved":true}';
exception when unique_violation then return '{"error":"duplicate"}';
end
$$;

create or replace function booking.dashboard(p_branch text,p_revision bigint) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  manager boolean := booking.can_manage(p_branch);
  b booking.branches;
begin
  if not coalesce(manager,false) and not
      (admin.king_ref_request_has_permission('calendar') or admin.king_ref_request_has_permission('schedule'))
  then raise insufficient_privilege; end if;
  select * into strict b from booking.branches where branch=p_branch;
  if b.revision=p_revision then return null; end if;
  return jsonb_build_object('revision', b.revision, 'tables', b.table_options,
    'review',case when manager then coalesce((select jsonb_agg(booking.summary(x) || jsonb_build_object(
        'timestamp',x.created_at,'reviewReason',x.review_reason) order by x.created_at)
        from booking.reservations x where x.branch=p_branch and x.review_reason is not null),'[]'::jsonb)
      else '[]'::jsonb end,
    'rows',coalesce((select jsonb_agg(booking.summary(r) || jsonb_build_object(
      'timestamp',r.created_at, 'alertType',r.alert_type, 'alertStatus',r.alert_status,
      'tableAssignment',r.table_assignment, 'replied',r.replied,
      'previous',case when manager then r.previous_details end)
      order by r.booking_date,r.slot,r.created_at,r.id)
      from booking.reservations r where r.branch=p_branch and r.review_reason is null and (manager or r.status<>'removed')), '[]'::jsonb));
end
$$;
