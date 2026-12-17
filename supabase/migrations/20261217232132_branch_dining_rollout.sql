-- One 06:00 Toronto cutoff and independent ledgers for both dining locations.
-- Keep existing table IDs, custom layouts, orders and active QR assignments.
insert into public.dining_tables (branch, table_code)
select b.branch, code
from booking.branches b cross join lateral unnest(b.table_options) as opt(code)
where b.branch in ('downtown', 'uptown')
on conflict do nothing;

-- Both stores use the same Toronto wall time cutoff.

-- Serialize the scheduled job, first staff read and first table activation.
create function private.ensure_branch_business_day(p_branch text)
returns bigint language plpgsql set search_path = '' as $$
declare
  current_day public.dining_business_days;
  local_day date;
  checked_at timestamptz;
begin
  if p_branch is null or p_branch not in ('downtown', 'uptown') then
    raise exception 'Invalid automatic dining branch';
  end if;
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || p_branch));
  checked_at := clock_timestamp();
  local_day := private.downtown_business_date(checked_at);

  select * into current_day from public.dining_business_days
   where branch = p_branch and status = 'OPEN' and rolled_over_at is null;
  if current_day.business_date = local_day then
    return current_day.id;
  end if;

  update public.dining_business_days
     set rolled_over_at = checked_at, updated_at = checked_at
   where id = current_day.id;

  insert into public.dining_business_days (branch, business_date, opened_at)
  values (p_branch, local_day, checked_at)
  returning * into current_day;
  return current_day.id;
end;
$$;

create function private.maintain_branch_business_days(p_branch text)
returns void language plpgsql set search_path = '' as $$
begin
  perform private.ensure_branch_business_day(p_branch);

  -- A new day's parties and QR sessions must not block the preceding day.
  -- Party closure itself releases its QR assignments and checks its balance.
  update public.dining_business_days d
     set status = 'CLOSED', closed_at = clock_timestamp(), updated_at = clock_timestamp()
   where d.branch = p_branch and d.status = 'OPEN' and d.rolled_over_at is not null
     and not exists (
       select 1 from public.dining_parties p
       where p.business_day_id = d.id and p.status = 'ACTIVE'
     )
     and exists (
       select 1 from private.dining_day_totals(d.id) t where t.total = t.paid
     );
end;
$$;

revoke all on function private.ensure_branch_business_day(text),
  private.maintain_branch_business_days(text) from public, anon, authenticated;

create or replace function private.assign_dining_party_business_day()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  normalized_branch text := lower(trim(new.branch));
  day_id bigint;
begin
  if tg_op = 'UPDATE' then
    if old.branch is distinct from new.branch
      or old.business_day_id is distinct from new.business_day_id then
      raise exception 'Party Business Day assignment is immutable';
    end if;
    return new;
  end if;

  if normalized_branch in ('downtown', 'uptown') then
    day_id := private.ensure_branch_business_day(normalized_branch);
  else
    select d.id into day_id from public.dining_business_days d
     where d.branch = normalized_branch and d.status = 'OPEN'
       and d.rolled_over_at is null for key share;
  end if;
  if day_id is null or (new.business_day_id is not null and new.business_day_id <> day_id) then
    raise exception 'BUSINESS_DAY_NOT_OPEN';
  end if;
  new.business_day_id := day_id;
  return new;
end;
$$;

create or replace function public.get_current_dining_business_day(p_branch text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin(
    p_branch, array['admin', 'manager', 'floor', 'cashier']::text[]
  );
  if lower(trim(p_branch)) in ('downtown', 'uptown') then
    perform private.ensure_branch_business_day(lower(trim(p_branch)));
  end if;
  return public.dining_impl_get_current_business_day(p_branch);
end;
$$;

-- Stale Queen tabs must not close today's automatic day.
create or replace function public.close_dining_business_day(p_branch text, p_business_day_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin(p_branch, array['admin', 'manager']::text[]);
  if lower(trim(p_branch)) in ('downtown', 'uptown') then
    raise exception 'Dining business days close automatically';
  end if;
  return public.dining_impl_close_business_day(p_branch, p_business_day_id);
end;
$$;

-- Preserve the existing Downtown entry points and its scheduled job.
create or replace function private.ensure_downtown_business_day()
returns bigint language sql set search_path = '' as $$
  select private.ensure_branch_business_day('downtown');
$$;

create or replace function private.maintain_downtown_business_days()
returns void language sql set search_path = '' as $$
  select private.maintain_branch_business_days('downtown');
$$;

select private.maintain_branch_business_days('uptown');
select cron.schedule('uptown-business-day', '*/5 * * * *',
  $$select private.maintain_branch_business_days('uptown')$$);
