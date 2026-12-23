-- A business date still changes at 06:00 Toronto time. Only an explicit
-- manager action can start or finish service for that date.
set local lock_timeout = '5s';
select pg_advisory_xact_lock(hashtext('dining-business-day:downtown'));
select pg_advisory_xact_lock(hashtext('dining-business-day:uptown'));
select cron.unschedule(jobid) from cron.job
where jobname in ('downtown-business-day', 'uptown-business-day');

drop function private.maintain_downtown_business_days();
drop function private.maintain_branch_business_days(text);
drop function private.ensure_downtown_business_day();

-- Called by the existing BEFORE INSERT trigger on dining_parties. Never
-- create a ledger on a read or a seating attempt. Older bills stay payable.
create or replace function private.ensure_branch_business_day(p_branch text)
returns bigint language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || p_branch));
  return (
    select d.id from public.dining_business_days d
    where d.branch = p_branch and d.status = 'OPEN' and d.rolled_over_at is null
      and d.business_date = private.downtown_business_date(clock_timestamp())
      and not exists (
        select 1 from public.dining_business_days older
        where older.branch = p_branch and older.status = 'OPEN' and older.id <> d.id
      )
  );
end;
$$;

-- Retire only unused placeholders created by the old scheduler. Keep all
-- ledgers with activity open for review, oldest first, even after rollover.
update public.dining_business_days d
set status = 'CLOSED', closed_at = clock_timestamp(), updated_at = clock_timestamp(),
    rolled_over_at = coalesce(rolled_over_at, clock_timestamp())
where d.branch in ('uptown','downtown') and d.status = 'OPEN'
  and d.opened_by_auth_user_id is null
  and not exists (select 1 from public.dining_parties p where p.business_day_id = d.id)
  and not exists (select 1 from public.dining_requests r where r.business_day_id = d.id)
  and not exists (select 1 from public.dining_payments p where p.business_day_id = d.id);

create function private.queen_business_day(p_branch text, p_review boolean)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  target_date date := private.downtown_business_date(statement_timestamp());
  day public.dining_business_days;
  last_close date;
  result jsonb;
begin
  select * into day from public.dining_business_days
    where branch = p_branch and status = 'OPEN' order by business_date, id limit 1;
  if not found then
    -- A retired automatic placeholder is not a staff close for today.
    select max(business_date) into last_close from public.dining_business_days
      where branch = p_branch and status = 'CLOSED'
        and (rolled_over_at is null or closed_by_auth_user_id is not null);
    return jsonb_build_object(
      'branch', p_branch, 'status', 'CLOSED', 'business_date', coalesce(last_close, target_date),
      'target_date', target_date, 'last_closed_date', last_close,
      'can_open', last_close is null or last_close < target_date
    );
  end if;

  select jsonb_build_object(
    'branch', p_branch, 'id', day.id, 'status', 'OPEN', 'business_date', day.business_date,
    'target_date', target_date, 'opened_at', day.opened_at, 'can_open', false,
    'can_seat', day.business_date = target_date and day.rolled_over_at is null,
    'total', totals.total, 'paid', totals.paid,
    'active_party_count', (select count(*) from public.dining_parties
                           where business_day_id = day.id and status = 'ACTIVE')
  ) into result from private.dining_day_totals(day.id) totals;

  -- Load individual balances only when the operator asks to close. A group
  -- has a single bill regardless of how many physical tables it occupies.
  if p_review then
    select result || jsonb_build_object(
      'party_ids', coalesce(jsonb_agg(p.id order by p.id), '[]'::jsonb),
      'table_count', coalesce(sum(cardinality(p.codes)), 0),
      'unpaid', coalesce(jsonb_agg(jsonb_build_object(
        'tables', p.codes, 'remaining', p.remaining
      ) order by p.id) filter (where p.remaining > 0), '[]'::jsonb)
    ) into result from (
      select party.id, (private.dining_party_balance_json(party.id)->>'remaining')::numeric as remaining,
        array(select t.table_code from public.dining_tables t
              where t.branch = p_branch and t.current_party_id = party.id order by t.table_code) as codes
      from public.dining_parties party
      where party.branch = p_branch and party.business_day_id = day.id and party.status = 'ACTIVE'
    ) p;
  end if;
  return result;
end;
$$;

create function private.read_queen_business_day(p_branch text, p_review boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  perform private.assert_dining_admin(b, array['admin','manager','floor','cashier']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  return private.queen_business_day(b,p_review) || jsonb_build_object(
    'can_manage', private.can_use_dining_staff_session(b, array['admin','manager'])
  );
end;
$$;

-- Keep the existing read signature for older tablets without auto-opening.
create or replace function public.get_current_dining_business_day(p_branch text)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select private.read_queen_business_day(p_branch, false);
end;

create function public.review_dining_business_day(p_branch text)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select private.read_queen_business_day(p_branch, true);
end;

create function private.assert_dining_floor_closed(p_branch text)
returns void language plpgsql stable security invoker set search_path = '' as $$
begin
  if exists (select 1 from public.dining_parties where branch = p_branch and status = 'ACTIVE')
    or exists (select 1 from public.dining_tables where branch = p_branch
               and (current_party_id is not null or qr_number is not null))
    or exists (select 1 from public.dining_party_tables pt
               join public.dining_tables t on t.id = pt.table_id
               where t.branch = p_branch and pt.left_at is null)
    or exists (select 1 from public.dining_party_qrs where branch = p_branch and released_at is null)
    or exists (select 1 from public.dining_qr_sessions where branch = p_branch and status = 'active')
  then raise exception 'BUSINESS_DAY_TABLES_ACTIVE'; end if;
end;
$$;

-- Owner-only implementation, also used by the rollback tests. Lock in the
-- same order as QR assignment, checkout and payment: branch, parties, day.
create function private.apply_queen_business_day(
  p_branch text, p_action text, p_business_date date, p_business_day_id bigint, p_party_ids bigint[]
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  day public.dining_business_days;
  parties bigint[];
  party_id bigint;
  finished_at timestamptz;
begin
  perform pg_advisory_xact_lock(hashtext('party-qr:' || p_branch));
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || p_branch));
  select * into day from public.dining_business_days
    where branch = p_branch and status = 'OPEN' order by business_date, id limit 1;

  if p_action = 'open' then
    if day.id is not null then raise exception 'BUSINESS_DAY_ALREADY_OPEN'; end if;
    if p_business_date is distinct from private.downtown_business_date(clock_timestamp())
       or not (private.queen_business_day(p_branch,false)->>'can_open')::boolean
    then raise exception 'BUSINESS_DATE_CHANGED'; end if;
    perform private.assert_dining_floor_closed(p_branch);
    return public.dining_impl_open_business_day(p_branch,p_business_date);
  end if;

  if p_action is distinct from 'close' or day.id is null
    or day.id is distinct from p_business_day_id or day.business_date is distinct from p_business_date
  then raise exception 'BUSINESS_DATE_CHANGED'; end if;

  select coalesce(array_agg(locked.id order by locked.id), '{}') into parties
  from (select id from public.dining_parties
        where branch = p_branch and business_day_id = day.id and status = 'ACTIVE'
        order by id for update) locked;
  if parties is distinct from p_party_ids then raise exception 'BUSINESS_DAY_TABLES_CHANGED'; end if;
  perform 1 from public.dining_business_days where id = day.id and status = 'OPEN' for update;
  if not found then raise exception 'BUSINESS_DATE_CHANGED'; end if;

  if exists (select 1 from private.dining_day_totals(day.id) where total <> paid)
  then raise exception 'BUSINESS_DAY_BALANCE_REMAINING'; end if;
  -- The regular checkout rechecks each adjusted bill, expires guests, and
  -- releases all table and QR links. Any failure rolls back the entire close.
  foreach party_id in array parties loop
    perform public.dining_impl_close_party(p_branch, party_id, 'business-day-close');
  end loop;
  update public.dining_requests r set status = 'completed'
    where r.branch = p_branch and r.business_day_id = day.id and r.party_id is null
      and r.source = 'qr-server-call' and r.status not in ('completed','canceled');

  -- With multiple legacy ledgers, never release another date's tables.
  if not exists (select 1 from public.dining_business_days
                 where branch = p_branch and status = 'OPEN' and id <> day.id) then
    update public.dining_qr_sessions set status = 'closed', ended_at = clock_timestamp(),
      ended_reason = 'business-day-close' where branch = p_branch and status = 'active';
    perform private.assert_dining_floor_closed(p_branch);
  end if;
  finished_at := clock_timestamp();
  update public.dining_business_days set status = 'CLOSED', closed_at = finished_at,
    closed_by_auth_user_id = (select auth.uid()), updated_at = finished_at
    where id = day.id returning * into day;
  return to_jsonb(day);
end;
$$;

create function private.manage_queen_business_day(
  p_branch text, p_action text, p_business_date date, p_business_day_id bigint, p_party_ids bigint[]
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  perform private.assert_dining_admin(b, array['admin','manager']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  return private.apply_queen_business_day(b, p_action, p_business_date, p_business_day_id, p_party_ids);
end;
$$;

create or replace function public.open_dining_business_day(p_branch text, p_business_date date default null)
returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.manage_queen_business_day(p_branch,'open',p_business_date,null,null);
end;

-- A stale client must not be able to submit a close without a reviewed date
-- and party list, even if it knows the ledger ID.
drop function public.close_dining_business_day(text,bigint);
create function public.close_dining_business_day(
  p_branch text, p_business_day_id bigint, p_business_date date, p_party_ids bigint[]
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.manage_queen_business_day(p_branch,'close',p_business_date,p_business_day_id,p_party_ids);
end;

revoke all on function private.queen_business_day(text,boolean),
  private.assert_dining_floor_closed(text),
  private.apply_queen_business_day(text,text,date,bigint,bigint[]),
  private.read_queen_business_day(text,boolean),
  private.manage_queen_business_day(text,text,date,bigint,bigint[]),
  public.get_current_dining_business_day(text),
  public.open_dining_business_day(text,date),
  public.review_dining_business_day(text),
  public.close_dining_business_day(text,bigint,date,bigint[])
from public, anon, authenticated, service_role;
grant execute on function private.read_queen_business_day(text,boolean),
  private.manage_queen_business_day(text,text,date,bigint,bigint[]),
  public.get_current_dining_business_day(text),
  public.open_dining_business_day(text,date),
  public.review_dining_business_day(text),
  public.close_dining_business_day(text,bigint,date,bigint[])
to authenticated;
