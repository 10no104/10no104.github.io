-- Keep booking data outside the PostgREST schemas. The only public entry
-- points are the three invoker functions at the end of this migration.
create schema booking;
revoke all on schema booking from public, anon, authenticated;
grant usage on schema booking to anon, authenticated;

create table booking.branches (
  branch text primary key check (branch in ('downtown','uptown')),
  revision bigint not null default 1,
  table_options text[] not null
);
insert into booking.branches(branch,table_options) values
  ('downtown', array['A0','A1','A2','A3','A4','A5','A6','A7','A8','A9','A10','C1','C2','2B1','2B2','2B3','2B4','2B5','2B6','2A1','2A2','2A3','2A4','2A5','P1','P2','P3','P4','P5','P6','PC1','PC2','PC3','PC4','PC5','PC6','PD1','PD2','PD3','PD4','PD5','PD6']),
  ('uptown', array['A1','A2','A3','A4','A5','A6','A7','A8','A9','A10','B1','B2','B3','B4','B5','B6','B7','C1','C2','C3','C4','C5','C6','P1','P2','P3','P4','P5','P6','P7','P8','P9','P10','P11','P12','P13','P14']);

create function booking.digits(phone text) returns text
language sql immutable strict set search_path = '' as $$
  select regexp_replace(regexp_replace(phone,'[^0-9]','','g'), '^1([0-9]{10})$', '\1')
$$;

create table booking.reservations (
  id uuid primary key default gen_random_uuid(),
  branch text not null references booking.branches,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1,
  booking_date date,
  slot time not null,
  guests integer not null,
  guest_name text not null,
  phone text not null,
  phone_key text generated always as (booking.digits(phone)) stored,
  notes text not null default '',
  status text not null check (status in ('active','pending','removed')),
  alert_status text not null check (alert_status in ('confirmed','pending')),
  alert_type text not null default '' check (alert_type in ('','new','updated','canceled')),
  table_assignment text not null default '',
  replied boolean not null default false,
  previous_details jsonb,
  legacy_row integer,
  legacy_date text,
  unique(branch,legacy_row),
  check (booking_date is not null or (legacy_row is not null and status = 'removed'))
);
create index reservation_phone on booking.reservations(phone_key,booking_date);
create unique index reservation_active_unique on booking.reservations
  (branch,booking_date,slot,guests,lower(regexp_replace(btrim(guest_name),'\s+',' ','g')),phone_key)
  where status <> 'removed';

create unlogged table booking.request_limits (
  bucket timestamptz not null, client bytea not null, hits int not null,
  primary key (bucket,client)
);
alter table booking.branches enable row level security;
alter table booking.reservations enable row level security;
alter table booking.request_limits enable row level security;
revoke all on all tables in schema booking from public, anon, authenticated;

-- A King password session can manage both branches. PIN sessions must also
-- pass the existing staff credential, branch, expiry and revocation checks.
create function booking.can_manage(p_branch text) returns boolean
language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and p_branch in ('downtown','uptown') and (
    (coalesce(auth.jwt()->'amr','[]') @> '[{"method":"password"}]'::jsonb
     and exists (select 1 from admin.admin_users a join auth.sessions s on s.user_id=a.user_id
       where a.user_id=auth.uid() and s.id::text=auth.jwt()->>'session_id'
         and (s.not_after is null or s.not_after>now())))
    or private.is_dining_admin(p_branch)
  )
$$;

-- Broadcast only an invalidation, never customer details.
create policy reservation_staff_broadcast on realtime.messages for select to authenticated
using (extension='broadcast' and (select realtime.topic()) in ('reservations:downtown','reservations:uptown')
       and booking.can_manage(split_part((select realtime.topic()), ':', 2)));

create function booking.notify_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op='INSERT' and new.legacy_row is not null then return new; end if;
  if tg_op='UPDATE' then
    new.version := old.version+1;
    new.updated_at := clock_timestamp();
  end if;
  update booking.branches set revision=revision+1 where branch=new.branch;
  perform realtime.send('{}'::jsonb,'changed','reservations:'||new.branch,true);
  return new;
end
$$;
create trigger booking_changed before insert or update on booking.reservations
  for each row execute function booking.notify_change();

create function booking.details(r booking.reservations) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'date',coalesce(to_char(r.booking_date,'YYYY-MM-DD'),''),
    'time',to_char(r.slot,'FMHH12:MI AM'), 'people',r.guests||' guests',
    'name',r.guest_name,'phone',r.phone,'notes',r.notes)
$$;

create function booking.summary(r booking.reservations) returns jsonb
language sql stable set search_path = '' as $$
  select booking.details(r) || jsonb_build_object('id',r.id, 'version',r.version,
      'branchKey',r.branch, 'branch',initcap(r.branch), 'status',r.status)
$$;

-- Branch revision allows recovery polling without downloading hundreds of
-- archived bookings on every tick. A valid King REF session is read-only.
create function booking.dashboard(p_branch text,p_revision bigint) returns jsonb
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
    'rows',coalesce((select jsonb_agg(booking.summary(r) || jsonb_build_object(
      'timestamp',r.created_at, 'alertType',r.alert_type, 'alertStatus',r.alert_status,
      'tableAssignment',r.table_assignment, 'replied',r.replied,
      'previous',case when manager then r.previous_details end)
      order by r.booking_date,r.slot,r.created_at,r.id)
      from booking.reservations r where r.branch=p_branch and (manager or r.status<>'removed')), '[]'::jsonb));
end
$$;

-- Parse the existing form values once for guests and staff. The UI sends the
-- actual calendar date after adjusting midnight slots for the service day.
create function booking.form_values(p_data jsonb, p_staff boolean, r booking.reservations)
returns booking.reservations language plpgsql set search_path = '' as $$
declare
  is_new boolean := r.id is null;
  slot_label text := p_data->>'time';
begin
  if coalesce(p_data->>'date','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or coalesce(slot_label,'') !~ '^(([6-9]|10|11):(00|30) PM|12:(00|30) AM|1:00 AM)$'
    or coalesce(p_data->>'people','') !~ '^[0-9]{1,4} guests$'
  then raise exception 'invalid_booking'; end if;
  r.booking_date := (p_data->>'date')::date;
  r.slot := slot_label::time;
  r.guests := split_part(p_data->>'people',' ',1)::int;
  r.notes := btrim(coalesce(p_data->>'notes',''));
  if not p_staff or is_new then
    r.guest_name := btrim(coalesce(p_data->>'name',''));
    r.phone := btrim(coalesce(p_data->>'phone',''));
    if length(r.guest_name) not between 1 and 120 or r.guest_name !~ '\S'
      or length(r.phone) not between 1 and 40
      or (not p_staff and (r.phone !~ '^[+0-9() .-]+$' or booking.digits(r.phone) !~ '^[0-9]{10}$'))
    then raise exception 'invalid_booking'; end if;
  end if;
  if r.guests<2 or length(r.notes)>2000 then raise exception 'invalid_booking'; end if;
  if not p_staff and (r.booking_date+r.slot) at time zone 'America/Toronto' <= now()
  then raise exception 'past_booking'; end if;
  return r;
end
$$;

create function booking.create_booking(p_branch text,p_data jsonb,p_staff boolean)
returns jsonb language plpgsql set search_path = '' as $$
declare
  r booking.reservations;
begin
  if p_branch is null or p_branch not in ('downtown','uptown') then raise exception 'invalid_booking'; end if;
  r := booking.form_values(p_data,p_staff,r);
  insert into booking.reservations(branch,booking_date,slot,guests,guest_name,phone,notes,status,alert_status,alert_type)
  values(p_branch,r.booking_date,r.slot,r.guests,r.guest_name,r.phone,r.notes,
    case when p_staff then 'active' else 'pending' end,
    case when p_staff then 'confirmed' else 'pending' end,
    case when p_staff then '' else 'new' end)
  on conflict do nothing returning * into r;
  if not found then return jsonb_build_object('duplicate',true); end if;
  return jsonb_build_object('saved',true);
end
$$;

-- Phone lookup is intentionally account-free. Limit requests per source and
-- per number, return only matches, and verify phone + row + version on writes.
create function booking.guest(p_action text,p_phone text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  digits text := booking.digits(p_phone);
  headers jsonb := coalesce(nullif(current_setting('request.headers',true),''),'{}')::jsonb;
  ip text := btrim(split_part(headers->>'x-forwarded-for',',',1));
  bucket_start timestamptz := date_trunc('minute',now());
  hits_now integer;
  r booking.reservations;
  before_change jsonb;
begin
  if digits is null or digits !~ '^[0-9]{10}$' or p_data is null or length(p_data::text)>20000
  then raise exception 'invalid_booking'; end if;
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
  if p_action='edit' then r := booking.form_values(p_data,false,r); end if;
  update booking.reservations set booking_date=r.booking_date, slot=r.slot, guests=r.guests,
    guest_name=r.guest_name, phone=r.phone, notes=r.notes, previous_details=before_change,
    status=case when p_action='cancel' then 'removed' else 'pending' end,
    alert_type=case when p_action='cancel' then 'canceled' else 'updated' end,
    alert_status='pending', replied=false
  where id=r.id returning * into r;
  return booking.summary(r);
exception when unique_violation then return '{"error":"duplicate"}';
end
$$;

create function booking.staff(p_branch text,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r booking.reservations;
  tables text[];
begin
  if booking.can_manage(p_branch) is not true then raise insufficient_privilege; end if;
  if p_action='create' then return booking.create_booking(p_branch,p_data,true); end if;
  if p_action='expire' then
    -- Queen's one-hour grace period is measured in Toronto time on the server.
    update booking.reservations set status='removed',alert_type='',alert_status='confirmed',previous_details=null
    where branch=p_branch and status<>'removed' and
      (booking_date+slot) at time zone 'America/Toronto' <= now() - interval '1 hour';
    return jsonb_build_object('changed',found);
  end if;
  select * into r from booking.reservations where id=(p_data->>'id')::uuid and branch=p_branch
    and version=(p_data->>'version')::int for update;
  if not found then return '{"error":"changed"}'; end if;
  if p_action='reply' and r.status<>'removed' then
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

revoke execute on all functions in schema booking from public, anon, authenticated;
grant execute on function booking.can_manage(text), booking.staff(text,text,jsonb) to authenticated;
grant execute on function booking.guest(text,text,jsonb), booking.dashboard(text,bigint) to anon, authenticated;

create function public.reservation_guest(p_action text,p_phone text,p_data jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select booking.guest(p_action,p_phone,p_data)
$$;
create function public.reservation_dashboard(p_branch text,p_revision bigint)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select booking.dashboard(p_branch,p_revision)
$$;
create function public.reservation_staff(p_branch text,p_action text,p_data jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select booking.staff(p_branch,p_action,p_data)
$$;
revoke all on function public.reservation_guest(text,text,jsonb),public.reservation_dashboard(text,bigint),
  public.reservation_staff(text,text,jsonb) from public,anon,authenticated;
grant execute on function public.reservation_guest(text,text,jsonb),public.reservation_dashboard(text,bigint)
  to anon,authenticated;
grant execute on function public.reservation_staff(text,text,jsonb) to authenticated;
notify pgrst,'reload schema';
