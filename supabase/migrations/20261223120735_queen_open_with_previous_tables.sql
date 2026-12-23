-- Queen reviews the whole floor before a single, atomic opening. A merged
-- table has one balance, and a table with no orders must also be listed.
set local lock_timeout = '5s';

create function private.queen_opening_days(p_branch text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id, 'business_date', d.business_date, 'total', totals.total, 'paid', totals.paid,
    'parties', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', p.id,
        'tables', array(select t.table_code from public.dining_tables t
                        where t.branch = p_branch and t.current_party_id = p.id order by t.table_code),
        'remaining', (private.dining_party_balance_json(p.id)->>'remaining')::numeric
      ) order by p.id), '[]'::jsonb)
      from public.dining_parties p
      where p.branch = p_branch and p.business_day_id = d.id and p.status = 'ACTIVE'
    )
  ) order by d.business_date, d.id), '[]'::jsonb)
  from public.dining_business_days d
  cross join lateral private.dining_day_totals(d.id) totals
  where d.branch = p_branch and d.status = 'OPEN';
$$;

create or replace function private.read_queen_business_day(p_branch text, p_review boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  result jsonb;
  opening boolean;
begin
  perform private.assert_dining_admin(b, array['admin','manager','floor','cashier']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  result := private.queen_business_day(b,false);
  opening := (result->>'can_open')::boolean or (
    result->>'status' = 'OPEN'
    and (result->>'business_date')::date < (result->>'target_date')::date
  );
  if p_review and opening then
    result := result || jsonb_build_object('previous_days', private.queen_opening_days(b));
  end if;
  return result || jsonb_build_object(
    'can_open', opening, 'can_manage', private.can_use_dining_staff_session(b,array['admin','manager'])
  );
end;
$$;

create function private.apply_queen_opening(p_branch text, p_business_date date, p_previous_days jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  reviewed jsonb;
  prior jsonb;
  party_ids bigint[];
begin
  -- Match the lock order used by seating, moves and checkout. Refresh the
  -- review under those locks, including table moves within the same party.
  perform pg_advisory_xact_lock(hashtext('party-qr:' || p_branch));
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || p_branch));
  perform 1 from public.dining_parties where branch = p_branch and status = 'ACTIVE'
    order by id for update;
  perform 1 from public.dining_business_days where branch = p_branch and status = 'OPEN'
    order by business_date, id for update;
  if p_business_date is distinct from private.downtown_business_date(clock_timestamp()) then
    raise exception 'BUSINESS_DATE_CHANGED';
  end if;
  if exists (select 1 from public.dining_business_days
             where branch = p_branch and status = 'OPEN' and business_date >= p_business_date) then
    raise exception 'BUSINESS_DAY_ALREADY_OPEN';
  end if;

  reviewed := private.queen_opening_days(p_branch);
  if reviewed is distinct from p_previous_days then raise exception 'BUSINESS_DAY_TABLES_CHANGED'; end if;
  -- Reuse the regular ledger and per-party balance checks. If any bill is
  -- unpaid or the new day cannot open, every release is rolled back.
  for prior in select value from jsonb_array_elements(reviewed) loop
    party_ids := array(select (value->>'id')::bigint from jsonb_array_elements(prior->'parties') order by 1);
    perform private.apply_queen_business_day(p_branch,'close',(prior->>'business_date')::date,
                                            (prior->>'id')::bigint,party_ids);
  end loop;
  return private.apply_queen_business_day(p_branch,'open',p_business_date,null,null);
end;
$$;

-- Retire the separate close and unreviewed open, including on older tablets.
drop function public.close_dining_business_day(text,bigint,date,bigint[]);
drop function public.open_dining_business_day(text,date);
drop function private.manage_queen_business_day(text,text,date,bigint,bigint[]);

create function private.open_queen_business_day(p_branch text, p_business_date date, p_previous_days jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  perform private.assert_dining_admin(b,array['admin','manager']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  return private.apply_queen_opening(b,p_business_date,p_previous_days);
end;
$$;

create function public.open_dining_business_day(p_branch text, p_business_date date, p_previous_days jsonb)
returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.open_queen_business_day(p_branch,p_business_date,p_previous_days);
end;

revoke all on function private.queen_opening_days(text), private.apply_queen_opening(text,date,jsonb),
  private.open_queen_business_day(text,date,jsonb), public.open_dining_business_day(text,date,jsonb)
from public, anon, authenticated, service_role;
grant execute on function private.open_queen_business_day(text,date,jsonb),
  public.open_dining_business_day(text,date,jsonb) to authenticated;
