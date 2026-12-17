-- Downtown starts a new day at 06:00 Toronto time. An older day stays OPEN
-- for orders and payments on its existing parties until they finish.
alter table public.dining_business_days add column rolled_over_at timestamptz;
drop index public.dining_business_days_one_open_branch;
create unique index dining_business_days_one_current_branch
  on public.dining_business_days (branch)
  where status = 'OPEN' and rolled_over_at is null;

create function private.downtown_business_date(p_at timestamptz)
returns date language sql stable set search_path = '' as $$
  select ((p_at at time zone 'America/Toronto') - interval '6 hours')::date;
$$;

-- Serialize the scheduled job, first staff read and first table activation.
create function private.ensure_downtown_business_day()
returns bigint language plpgsql set search_path = '' as $$
declare
  current_day public.dining_business_days;
  local_day date;
  checked_at timestamptz;
begin
  perform pg_advisory_xact_lock(hashtext('dining-business-day:downtown'));
  checked_at := clock_timestamp();
  local_day := private.downtown_business_date(checked_at);

  select * into current_day from public.dining_business_days
   where branch = 'downtown' and status = 'OPEN' and rolled_over_at is null;
  if current_day.business_date = local_day then
    return current_day.id;
  end if;

  update public.dining_business_days
     set rolled_over_at = checked_at, updated_at = checked_at
   where id = current_day.id;

  insert into public.dining_business_days (branch, business_date, opened_at)
  values ('downtown', local_day, checked_at)
  returning * into current_day;
  return current_day.id;
end;
$$;

-- Use the same adjusted totals for the header and automatic settlement.
create function private.dining_day_totals(p_day_id bigint)
returns table(total numeric, paid numeric)
language sql stable set search_path = '' as $$
  select coalesce(sum(round(i.payable_total + coalesce(a.delta, 0), 2)), 0),
         (select coalesce(sum(p.amount), 0) from public.dining_payments p
           where p.business_day_id = p_day_id)
  from public.dining_order_items i
  left join lateral (
    select sum(e.payable_delta) as delta from public.dining_order_item_adjustments e
    where e.order_item_id = i.id
  ) a on true
  where i.business_day_id = p_day_id and i.status <> 'canceled';
$$;

create function private.maintain_downtown_business_days()
returns void language plpgsql set search_path = '' as $$
begin
  perform private.ensure_downtown_business_day();

  -- A new day's parties and QR sessions must not block the preceding day.
  -- Party closure itself releases its QR assignments and checks its balance.
  update public.dining_business_days d
     set status = 'CLOSED', closed_at = clock_timestamp(), updated_at = clock_timestamp()
   where d.branch = 'downtown' and d.status = 'OPEN' and d.rolled_over_at is not null
     and not exists (
       select 1 from public.dining_parties p
       where p.business_day_id = d.id and p.status = 'ACTIVE'
     )
     and exists (
       select 1 from private.dining_day_totals(d.id) t where t.total = t.paid
     );
end;
$$;

revoke all on function private.downtown_business_date(timestamptz),
  private.ensure_downtown_business_day(), private.dining_day_totals(bigint),
  private.maintain_downtown_business_days() from public, anon, authenticated;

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

  if normalized_branch = 'downtown' then
    day_id := private.ensure_downtown_business_day();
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

create or replace function public.dining_impl_get_current_business_day(p_branch text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', d.id, 'branch', d.branch, 'business_date', d.business_date,
    'status', d.status, 'opened_at', d.opened_at, 'closed_at', d.closed_at,
    'active_party_count', (
      select count(*) from public.dining_parties p
      where p.business_day_id = d.id and p.status = 'ACTIVE'
    ),
    'total', t.total, 'paid', t.paid,
    'prior_remaining', (
      select coalesce(sum(greatest(prior.total - prior.paid, 0)), 0)
      from public.dining_business_days previous
      cross join lateral private.dining_day_totals(previous.id) prior
      where previous.branch = d.branch and previous.status = 'OPEN'
        and previous.rolled_over_at is not null
    )
  )
  from public.dining_business_days d
  cross join lateral private.dining_day_totals(d.id) t
  where d.branch = lower(trim(p_branch)) and d.status = 'OPEN' and d.rolled_over_at is null;
$$;

create or replace function public.get_current_dining_business_day(p_branch text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin(
    p_branch, array['admin', 'manager', 'floor', 'cashier']::text[]
  );
  if lower(trim(p_branch)) = 'downtown' then
    perform private.ensure_downtown_business_day();
  end if;
  return public.dining_impl_get_current_business_day(p_branch);
end;
$$;

-- Stale Queen tabs must not close today's automatic day.
create or replace function public.close_dining_business_day(p_branch text, p_business_day_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin(p_branch, array['admin', 'manager']::text[]);
  if lower(trim(p_branch)) = 'downtown' then
    raise exception 'Downtown business days close automatically';
  end if;
  return public.dining_impl_close_business_day(p_branch, p_business_day_id);
end;
$$;

-- Keep history on the assigned date after the table disappears from the active snapshot.
CREATE OR REPLACE FUNCTION public.get_dining_admin_requests(p_branch text, p_request_ids bigint[] DEFAULT NULL::bigint[], p_index_only boolean DEFAULT false, p_limit integer DEFAULT 1000)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare safe_limit integer := greatest(1, least(coalesce(p_limit, 1000), 3000));
begin
  perform private.assert_dining_admin(p_branch);
  if p_index_only then
    return (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at desc), '[]'::jsonb)
      from (
        select request.id, request.updated_at, request.created_at
        from public.dining_requests as request
        where request.branch = lower(trim(p_branch))
          and (p_request_ids is null or request.id = any(p_request_ids))
        order by request.created_at desc limit safe_limit
      ) as row_data
    );
  end if;
  return (
    select coalesce(jsonb_agg(
      to_jsonb(row_data) || private.dining_request_current_summary(row_data.id)
      order by row_data.created_at desc
    ), '[]'::jsonb)
    from (
      select request.id, request.branch, request.table_code, request.qr_number,
             request.qr_session_id, request.party_id, request.guest_id, request.table_id,
             request.added_by, request.guest_count, request.kind, request.request_type,
             request.status, request.source, request.note, request.items,
             request.item_count, request.subtotal, request.tax, request.total,
             request.created_by_staff_auth_user_id,
             request.created_by_staff_auth_session_id,
             request.created_by_staff_credential_id,
             request.created_at, request.updated_at, day.business_date
      from public.dining_requests as request
      left join public.dining_business_days as day
        on day.id = request.business_day_id and day.branch = request.branch
      where request.branch = lower(trim(p_branch))
        and (p_request_ids is null or request.id = any(p_request_ids))
      order by request.created_at desc limit safe_limit
    ) as row_data
  );
end;
$function$;

select private.maintain_downtown_business_days();

-- The Toronto date calculation handles both UTC offsets. Retry settlement
-- every five minutes, even when no Queen browser is open.
create extension if not exists pg_cron;
select cron.schedule('downtown-business-day', '*/5 * * * *',
  'select private.maintain_downtown_business_days()');
