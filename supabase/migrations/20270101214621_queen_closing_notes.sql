-- Keep existing reports, revisions and RPC privileges. The existing
-- queen_report_json reads the whole row except updated_by for Queen and King.
set local lock_timeout = '5s';

alter table private.queen_day_reports
  add column void_notes text not null default '' check (char_length(void_notes) <= 4000),
  add column missing text not null default '' check (char_length(missing) <= 4000),
  add column restocked text not null default '' check (char_length(restocked) <= 4000);

create or replace function private.read_queen_business_day(p_branch text, p_review boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  result jsonb;
  opening boolean;
  manager boolean;
  target_date date;
  day_id bigint;
begin
  perform private.assert_dining_admin(b, array['admin','manager','floor','cashier']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  manager := private.can_use_dining_staff_session(b,array['admin','manager']);
  result := private.queen_business_day(b,false) - 'total' - 'paid';
  target_date := (result->>'target_date')::date;
  day_id := (result->>'id')::bigint;
  opening := (result->>'can_open')::boolean or (
    result->>'status' = 'OPEN' and (result->>'business_date')::date < target_date
  );
  if p_review and opening then
    result := result || jsonb_build_object(
      'previous_days', private.queen_opening_days(b),
      'sold_out', private.queen_opening_menu(b, target_date)
    );
  elsif p_review and manager and (result->>'can_seat')::boolean then
    result := result || jsonb_build_object(
      'close_review', private.queen_closing_review(b,day_id,target_date)
    );
  end if;
  if manager and p_review then
    -- Only the immediately preceding service's stock and general notes
    -- belong in handover. Exclude void notes, staff and shift details.
    result := result || jsonb_build_object('handover', (
      select jsonb_build_object(
        'business_date', d.business_date, 'needs', r.needs, 'notes', r.notes,
        'missing', r.missing, 'restocked', r.restocked
      )
      from public.dining_business_days d
      left join private.queen_day_reports r on r.business_day_id = d.id
      where d.branch = b and d.business_date < target_date
      order by d.business_date desc, d.id desc limit 1
    ));
  end if;
  return result || jsonb_build_object(
    'can_open', opening, 'can_manage', manager,
    'has_draft', manager and exists (select 1 from private.queen_day_reports
      where business_day_id = day_id and recorded_at is null)
  );
end;
$$;

create or replace function private.save_queen_closing(
  p_branch text, p_business_day_id bigint, p_revision integer, p_report jsonb, p_finalize boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  d public.dining_business_days;
  previous private.queen_day_reports;
  note_key text;
  shift jsonb;
  server_name text;
  started timestamptz;
  ended timestamptz;
  entries jsonb := '[]';
  closing_time timestamptz;
  sealed timestamptz;
begin
  perform private.assert_dining_admin(b,array['admin','manager']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  if p_finalize is null or jsonb_typeof(p_report) is distinct from 'object'
    or jsonb_typeof(p_report->'needs') is distinct from 'string'
    or jsonb_typeof(p_report->'notes') is distinct from 'string'
    or jsonb_typeof(p_report->'shifts') is distinct from 'array'
    or char_length(p_report->>'notes') > 4000 or char_length(p_report->>'needs') > 4000
  then raise exception 'INVALID_DAY_REPORT'; end if;
  if jsonb_array_length(p_report->'shifts') > 50 then raise exception 'INVALID_DAY_REPORT'; end if;

  -- Older clients omit the new fields. Only an explicit empty string clears one.
  foreach note_key in array array['void_notes','missing','restocked'] loop
    if p_report ? note_key and (
      jsonb_typeof(p_report->note_key) is distinct from 'string'
      or char_length(p_report->>note_key) > 4000
    ) then raise exception 'INVALID_DAY_REPORT'; end if;
  end loop;

  -- Same lock ordering as opening and seating. A stale draft must neither
  -- overwrite another device's edits nor finalize a different business day.
  perform pg_advisory_xact_lock(hashtext('party-qr:' || b));
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || b));
  if p_finalize then perform private.assert_dining_floor_closed(b); end if;
  select * into d from public.dining_business_days
    where id = p_business_day_id and branch = b and status = 'OPEN' and rolled_over_at is null
      and business_date = private.downtown_business_date(clock_timestamp()) for update;
  if not found then raise exception 'BUSINESS_DATE_CHANGED'; end if;
  select * into previous from private.queen_day_reports where business_day_id = d.id;
  if p_revision is distinct from coalesce(previous.revision,0) or previous.recorded_at is not null
  then raise exception 'DAY_REPORT_CHANGED'; end if;

  closing_time := private.queen_shift_time(d.business_date,p_report->>'closed_at');
  for shift in select value from jsonb_array_elements(p_report->'shifts') loop
    if jsonb_typeof(shift) is distinct from 'object'
      or jsonb_typeof(shift->'name') is distinct from 'string'
      or char_length(shift->>'name') > 80 then raise exception 'INVALID_DAY_REPORT'; end if;
    server_name := trim(shift->>'name');
    started := private.queen_shift_time(d.business_date,shift->>'start');
    ended := private.queen_shift_time(d.business_date,shift->>'end');
    if server_name = '' and started is null and ended is null then continue; end if;
    if p_finalize and (server_name = '' or started is null or ended is null or ended <= started)
    then raise exception 'INVALID_SHIFT_TIME'; end if;
    entries := entries || jsonb_build_array(jsonb_build_object('name',server_name,'start',started,'end',ended));
  end loop;

  if p_finalize then
    -- Empty party list is mandatory. Never bulk-close a live table here.
    sealed := (private.apply_queen_business_day(b,'close',d.business_date,d.id,'{}'::bigint[])->>'closed_at')::timestamptz;
    if sealed is null then raise exception 'BUSINESS_DATE_CHANGED'; end if;
    closing_time := coalesce(closing_time, sealed);
  end if;
  insert into private.queen_day_reports
    (business_day_id, revision, needs, notes, void_notes, missing, restocked,
     shifts, closed_at, recorded_at, updated_at, updated_by)
  values (d.id, p_revision + 1, p_report->>'needs', p_report->>'notes',
          coalesce(p_report->>'void_notes', previous.void_notes, ''),
          coalesce(p_report->>'missing', previous.missing, ''),
          coalesce(p_report->>'restocked', previous.restocked, ''),
          entries, closing_time, sealed, clock_timestamp(), auth.uid())
  on conflict (business_day_id) do update set
    revision = excluded.revision, needs = excluded.needs, notes = excluded.notes,
    void_notes = excluded.void_notes, missing = excluded.missing, restocked = excluded.restocked,
    shifts = excluded.shifts, closed_at = excluded.closed_at, recorded_at = excluded.recorded_at,
    updated_at = excluded.updated_at, updated_by = excluded.updated_by;
  return private.queen_report_json(d.id);
end;
$$;
