-- The PIN is provisioned separately as a salted bcrypt hash, never as migration data.
-- King view sessions are independent of admin, branch staff, and schedule editor roles.
create table admin.king_view_config (
  singleton boolean primary key default true check (singleton),
  pin_hash text not null check (length(pin_hash) = 60)
);
create table admin.king_view_sessions (
  token_hash bytea primary key,
  expires_at timestamptz not null
);
create table admin.king_view_limits (
  bucket timestamptz not null,
  source bytea not null,
  attempts integer not null default 1,
  primary key (bucket, source)
);
alter table admin.king_view_config enable row level security;
alter table admin.king_view_sessions enable row level security;
alter table admin.king_view_limits enable row level security;
revoke all on admin.king_view_config, admin.king_view_sessions, admin.king_view_limits
  from public, anon, authenticated, service_role;

create function admin.king_view_key()
returns bytea language sql stable security invoker set search_path = ''
as $$
  select extensions.digest(nullif(current_setting('request.headers', true), '')::jsonb
    ->> 'x-king-view-session', 'sha256');
$$;

create function admin.king_view_allowed()
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from admin.king_view_sessions
    where token_hash = admin.king_view_key() and expires_at > statement_timestamp()
  );
$$;

create function admin.king_start_view_session(p_pin text)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  headers jsonb := nullif(current_setting('request.headers',true), '')::jsonb;
  source_ip text := coalesce(nullif(btrim(split_part(headers->>'x-forwarded-for', ',', 1)), ''), 'unknown');
  minute_start timestamptz := date_trunc('minute', statement_timestamp());
  key_hash bytea := extensions.digest(source_ip, 'sha256');
  verifier text;
  secret text;
  expiry timestamptz;
begin
  if p_pin is null or p_pin !~ '^[0-9]{12}$' then
    return jsonb_build_object('error', 'invalid_pin');
  end if;

  -- Serialize concurrent attempts within each minute. Bound total bcrypt work
  -- even when a caller supplies a varying forwarded address.
  insert into admin.king_view_limits as l (bucket, source) values (minute_start, ''::bytea)
    on conflict (bucket, source) do update set attempts = l.attempts + 1 where l.attempts < 60;
  if not found then return jsonb_build_object('error','rate_limit'); end if;
  insert into admin.king_view_limits as l (bucket, source) values (minute_start, key_hash)
    on conflict (bucket, source) do update set attempts = l.attempts + 1 where l.attempts < 6;
  if not found then return jsonb_build_object('error','rate_limit'); end if;

  delete from admin.king_view_limits where bucket < minute_start - interval '2 minutes';
  select pin_hash into verifier from admin.king_view_config where singleton;
  if verifier is null or extensions.crypt(p_pin, verifier) is distinct from verifier then
    return jsonb_build_object('error', 'invalid_pin');
  end if;

  delete from admin.king_view_limits where bucket = minute_start and source = key_hash;
  delete from admin.king_view_sessions where expires_at <= statement_timestamp();
  secret := encode(extensions.gen_random_bytes(32), 'hex');
  expiry := clock_timestamp() + interval '8 hours';
  insert into admin.king_view_sessions(token_hash, expires_at)
    values (extensions.digest(secret, 'sha256'), expiry);
  return jsonb_build_object('token', secret, 'expires_at', expiry, 'expires_in', 28800);
end;
$$;

create function admin.king_end_view_session()
returns void language sql security definer set search_path = ''
as $$
  delete from admin.king_view_sessions where token_hash = admin.king_view_key();
$$;

create function public.king_start_view_session(p_pin text)
returns jsonb language sql security invoker set search_path = ''
begin atomic
  select admin.king_start_view_session(p_pin);
end;

create function public.king_end_view_session()
returns void language sql security invoker set search_path = ''
begin atomic
  select admin.king_end_view_session();
end;

revoke all on function admin.king_view_key(), admin.king_view_allowed(),
  admin.king_start_view_session(text), admin.king_end_view_session(),
  public.king_start_view_session(text), public.king_end_view_session()
  from public, anon, authenticated, service_role;
grant execute on function admin.king_start_view_session(text), admin.king_end_view_session(),
  public.king_start_view_session(text), public.king_end_view_session() to anon;

-- Keep King viewers on the existing security-invoker projections. Their base
-- tables already have RLS, and the only new policies here apply to SELECT.
grant execute on function admin.king_view_allowed() to anon;

grant select (staff_key, job_role, branch_scope, active) on staff.employee_refs to anon;
grant select (staff_key, staff_name, branch_scope, availability_date, status,
  available_start, available_end, note) on schedule.staff_availability to anon;
grant select (staff_key, staff_name, branch_scope, fixed_unavailable_weekdays,
  fixed_preferred_weekdays, work_style, preferred_branch, max_weekly_shifts)
  on schedule.staff_preferences to anon;
grant select (id, week_start, status, note) on schedule.schedule_weeks to anon;
grant select (id, week_id, shift_date, branch, staff_key, staff_name, job_role,
  shift_label, start_time, end_time, sort_order, note) on schedule.schedule_shifts to anon;
grant select (id, event_date, title) on public.king_schedule_calendar_events to anon;
grant select on public.king_ref_staff_directory, public.king_ref_staff_availability,
  public.king_ref_staff_preferences, public.king_ref_schedule_weeks,
  public.king_ref_schedule_shifts, public.king_ref_schedule_calendar_events to anon;

create policy king_view_directory on staff.employee_refs for select to anon
  using ((select admin.king_view_allowed()) and active is true
    and lower(coalesce(job_role, 'server')) <> 'kitchen');
create policy king_view_availability on schedule.staff_availability for select to anon
  using ((select admin.king_view_allowed()));
create policy king_view_preferences on schedule.staff_preferences for select to anon
  using ((select admin.king_view_allowed()));
create policy king_view_weeks on schedule.schedule_weeks for select to anon
  using ((select admin.king_view_allowed()));
create policy king_view_shifts on schedule.schedule_shifts for select to anon
  using ((select admin.king_view_allowed()));
create policy king_view_events on public.king_schedule_calendar_events for select to anon
  using ((select admin.king_view_allowed()));

-- Phone numbers and inactive staff stay behind the viewer check. Do not
-- extend direct table grants or expose employee credentials to the browser.
create function admin.king_view_employees()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if admin.king_view_allowed() is not true then
    raise insufficient_privilege;
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'staff_key', e.staff_key, 'job_role', e.job_role, 'branch_scope', e.branch_scope,
      'active', e.active, 'inactive_at', e.inactive_at, 'phone_number', e.phone_number
    ) order by e.active desc, e.branch_scope, e.staff_key), '[]'::jsonb)
    from staff.employee_refs e
  );
end;
$$;

create function admin.king_view_access_requests()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if admin.king_view_allowed() is not true then
    raise insufficient_privilege;
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'name', r.name, 'branch_scope', r.branch_scope, 'status', r.status,
      'job_role', case when lower(btrim(r.job_role)) = 'kitchen' then 'kitchen' else 'server' end,
      'created_at', r.created_at, 'phone_number', r.phone_number,
      'smart_server_number', r.smart_server_number, 'note', r.note
    ) order by r.created_at desc), '[]'::jsonb)
    from staff.noble_access_requests r
    where r.status in ('pending', 'approved')
  );
end;
$$;

create function public.king_view_employees()
returns jsonb
language sql stable security invoker
set search_path = ''
begin atomic
  select admin.king_view_employees();
end;

create function public.king_view_access_requests()
returns jsonb
language sql stable security invoker
set search_path = ''
begin atomic
  select admin.king_view_access_requests();
end;

revoke all on function admin.king_view_employees(), admin.king_view_access_requests(),
  public.king_view_employees(), public.king_view_access_requests()
  from public, anon, authenticated, service_role;
grant execute on function admin.king_view_employees(), admin.king_view_access_requests(),
  public.king_view_employees(), public.king_view_access_requests() to anon;

-- Keep the shared reservation response and branch calculations in a single place.
CREATE OR REPLACE FUNCTION booking.dashboard(p_branch text, p_revision bigint, p_include_history boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $$
declare
  -- This flag controls only the read projection. booking.staff still checks can_manage.
  full_view boolean := booking.can_manage(p_branch) or admin.king_view_allowed();
  b booking.branches;
begin
  if not coalesce(full_view,false) and not
      (admin.king_ref_request_has_permission('calendar') or admin.king_ref_request_has_permission('schedule'))
  then raise insufficient_privilege; end if;
  select * into strict b from booking.branches where branch=p_branch;
  if b.revision=p_revision then return null; end if;
  return jsonb_build_object('revision', b.revision, 'tables', b.table_options,
    -- Reuse the server clock and the same cutoff as booking.staff('expire').
    'expiryDelayMs',case when full_view then (
      select ceil(1000 * extract(epoch from (min((r.booking_date+r.slot) at time zone 'America/Toronto')
        + interval '1 hour' - now())))
      from booking.reservations r where r.branch=p_branch and r.status<>'removed'
    ) end,
    'review',case when full_view then coalesce((select jsonb_agg(booking.summary(x) || jsonb_build_object(
        'timestamp',x.created_at,'detailsEditedAt',x.details_edited_at,'reviewReason',x.review_reason) order by x.created_at)
        from booking.reservations x where x.branch=p_branch and x.review_reason is not null),'[]'::jsonb)
      else '[]'::jsonb end,
    'rows',coalesce((select jsonb_agg(booking.summary(r) || jsonb_build_object(
      'timestamp',r.created_at, 'detailsEditedAt',case when full_view then r.details_edited_at end,
      'alertType',r.alert_type, 'alertStatus',r.alert_status,
      'tableAssignment',r.table_assignment, 'replied',r.replied,
      'phoneBooking',booking.is_phone_booking(r), 'messageSent',r.message_sent,
      'previous',case when full_view then r.previous_details end)
      order by r.booking_date,r.slot,r.created_at,r.id)
      from booking.reservations r where r.branch=p_branch and r.review_reason is null and (
        r.status<>'removed' or (full_view and (p_include_history or r.alert_status='pending'
          or r.updated_at >= now() - interval '24 hours'))
      )), '[]'::jsonb));
end
$$;

CREATE OR REPLACE FUNCTION private.king_branch_status(p_business_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $$
declare
  today date := private.downtown_business_date(statement_timestamp());
  target_date date := coalesce(p_business_date, today);
begin
  -- A King viewer session is separate from Queen staff and from King REF.
  if not admin.king_view_allowed() and (auth.uid() is null
     or not (coalesce(auth.jwt()->'amr', '[]'::jsonb) @> '[{"method":"password"}]'::jsonb)
     or not exists (
       select 1 from admin.admin_users a
       join auth.sessions s on s.user_id = a.user_id
       where a.user_id = auth.uid() and s.id::text = auth.jwt()->>'session_id'
         and (s.not_after is null or s.not_after > now())
     )) then
    raise exception 'KING_ADMIN_REQUIRED' using errcode = '42501';
  end if;
  if target_date > today then raise exception 'FUTURE_BUSINESS_DATE' using errcode = '22023'; end if;

  return (
    with days as (
      select id, branch, status, rolled_over_at, closed_by_auth_user_id
      from public.dining_business_days where business_date = target_date
    )
    select jsonb_agg(jsonb_build_object(
      'branch', b.branch, 'business_date', target_date, 'today', today, 'status', sales.status,
      'active_tables', occupancy.active_tables, 'active_guests', occupancy.active_guests,
      'parties', occupancy.parties, 'total', sales.total, 'paid', sales.paid,
      'party_count', history.party_count, 'guest_count', history.guest_count,
      'visits', history.visits, 'voids', corrections.voids
    ) order by b.branch)
    from (values ('downtown'), ('uptown')) b(branch)
    cross join lateral (
      -- Today's floor can include guests still seated from an earlier day.
      select coalesce(sum(cardinality(t.codes)), 0) as active_tables,
             coalesce(sum(p.expected_guest_count), 0) as active_guests,
             coalesce(jsonb_agg(jsonb_build_object(
               'tables', t.codes, 'guests', p.expected_guest_count,
               'previous_day', d.business_date < target_date
             ) order by t.codes, p.id), '[]'::jsonb) as parties
      from public.dining_parties p
      left join public.dining_business_days d on d.id = p.business_day_id
      cross join lateral (
        select array(
          select td.table_code from public.dining_tables td
          where td.branch = b.branch and td.current_party_id = p.id order by td.table_code
        ) as codes
      ) t
      where target_date = today and p.branch = b.branch and p.status = 'ACTIVE'
    ) occupancy
    cross join lateral (
      -- A merged party's guests already belong to the surviving party.
      select count(*) as party_count, coalesce(sum(p.expected_guest_count), 0) as guest_count,
             coalesce(jsonb_agg(jsonb_build_object(
               'at', p.created_at, 'guests', p.expected_guest_count, 'tables', array(
                 select distinct t.table_code from public.dining_party_tables pt
                 join public.dining_tables t on t.id = pt.table_id and t.branch = b.branch
                 where pt.party_id = p.id order by t.table_code
               )
             ) order by p.created_at desc, p.id desc), '[]'::jsonb) as visits
      from days d join public.dining_parties p on p.business_day_id = d.id and p.branch = d.branch
      where target_date < today and d.branch = b.branch and p.status in ('ACTIVE', 'CLOSED')
        and not exists (select 1 from private.queen_table_merges m where m.from_party_id = p.id)
    ) history
    cross join lateral (
      -- Each partial void has its own tax-inclusive ledger delta. Deletes and payment edits
      -- are separate actions. Never deduct these amounts again from dining_day_totals.
      select coalesce(jsonb_agg(jsonb_build_object(
        'at', a.created_at, 'order_id', a.request_id, 'table', r.table_code,
        'name', coalesce(nullif(i.name_ko, ''), nullif(i.name_en, ''), '메뉴'),
        'quantity', -a.quantity_delta, 'amount', -a.payable_delta,
        'reason', coalesce(nullif(a.request_payload->>'reason', ''), a.reason)
      ) order by a.created_at desc, a.id desc), '[]'::jsonb) as voids
      from days d join public.dining_order_item_adjustments a
        on a.business_day_id = d.id and a.branch = d.branch
      left join public.dining_order_items i on i.id = a.order_item_id
      left join public.dining_requests r on r.id = a.request_id and r.branch = a.branch
      where d.branch = b.branch and a.request_payload->>'action' = 'void'
    ) corrections
    cross join lateral (
      select case
               when target_date < today then case when count(*) = 0 then 'EMPTY' else 'HISTORY' end
               when bool_or(d.status = 'OPEN' and d.rolled_over_at is null) then 'OPEN'
               when bool_or(d.status = 'CLOSED' and
                 (d.rolled_over_at is null or d.closed_by_auth_user_id is not null)) then 'CLOSED'
               else 'READY'
             end as status,
             coalesce(sum(amounts.total), 0) as total,
             coalesce(sum(amounts.paid), 0) as paid
      from days d cross join lateral private.dining_day_totals(d.id) amounts
      where d.branch = b.branch
    ) sales
  );
end;
$$;
grant execute on function private.king_branch_status(date), public.king_branch_status(date) to anon;
