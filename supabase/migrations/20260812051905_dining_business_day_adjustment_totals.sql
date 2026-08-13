-- Include append-only Order Item adjustments in Business Day financial totals.

create or replace function public.dining_impl_get_current_business_day(p_branch text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select case when business_day.id is null then null else jsonb_build_object(
    'id', business_day.id,
    'branch', business_day.branch,
    'business_date', business_day.business_date,
    'status', business_day.status,
    'opened_at', business_day.opened_at,
    'closed_at', business_day.closed_at,
    'active_party_count', (
      select count(*) from public.dining_parties as party
      where party.business_day_id = business_day.id and party.status = 'ACTIVE'
    ),
    'total', (
      select coalesce(
        sum(round(item.payable_total + coalesce(adjustment.payable_delta, 0), 2))
          filter (where item.status <> 'canceled'),
        0
      )
      from public.dining_order_items as item
      left join (
        select entry.order_item_id, sum(entry.payable_delta) as payable_delta
        from public.dining_order_item_adjustments as entry
        group by entry.order_item_id
      ) as adjustment on adjustment.order_item_id = item.id
      where item.business_day_id = business_day.id
    ),
    'paid', (
      select coalesce(sum(payment.amount), 0)
      from public.dining_payments as payment where payment.business_day_id = business_day.id
    )
  ) end
  from (
    select day.*
    from public.dining_business_days as day
    where day.branch = lower(trim(p_branch)) and day.status = 'OPEN'
    order by day.opened_at desc limit 1
  ) as business_day
  right join (select 1) as always_one on true;
$$;

create or replace function public.dining_impl_close_business_day(
  p_branch text,
  p_business_day_id bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_branch text := lower(trim(p_branch));
  target_day public.dining_business_days;
  day_total numeric(12, 2);
  day_paid numeric(12, 2);
begin
  select day.* into target_day
  from public.dining_business_days as day
  where day.id = p_business_day_id
    and day.branch = normalized_branch
    and day.status = 'OPEN'
  for update;
  if not found then raise exception 'Open Business Day not found'; end if;

  if exists (
    select 1 from public.dining_parties as party
    where party.branch = normalized_branch and party.status = 'ACTIVE'
  ) then
    raise exception 'Business Day has active Dining Parties';
  end if;
  if exists (
    select 1 from public.dining_qr_sessions as session
    where session.branch = normalized_branch and session.status = 'active'
  ) then
    raise exception 'Business Day has active QR Sessions';
  end if;

  select
    coalesce(
      sum(round(item.payable_total + coalesce(adjustment.payable_delta, 0), 2))
        filter (where item.status <> 'canceled'),
      0
    ),
    coalesce((
      select sum(payment.amount)
      from public.dining_payments as payment
      where payment.business_day_id = target_day.id
    ), 0)
  into day_total, day_paid
  from public.dining_order_items as item
  left join (
    select entry.order_item_id, sum(entry.payable_delta) as payable_delta
    from public.dining_order_item_adjustments as entry
    group by entry.order_item_id
  ) as adjustment on adjustment.order_item_id = item.id
  where item.business_day_id = target_day.id;

  if round(day_total - day_paid, 2) <> 0 then
    raise exception using
      errcode = '23514',
      message = 'BUSINESS_DAY_BALANCE_REMAINING',
      detail = jsonb_build_object(
        'total', day_total,
        'paid', day_paid,
        'remaining', round(day_total - day_paid, 2)
      )::text;
  end if;

  update public.dining_business_days
     set status = 'CLOSED',
         closed_at = now(),
         closed_by_auth_user_id = (select auth.uid()),
         updated_at = now()
   where id = target_day.id
   returning * into target_day;
  return to_jsonb(target_day);
end;
$$;

revoke all on function public.dining_impl_get_current_business_day(text)
  from public, anon, authenticated;
revoke all on function public.dining_impl_close_business_day(text, bigint)
  from public, anon, authenticated;
grant execute on function public.dining_impl_get_current_business_day(text) to service_role;
grant execute on function public.dining_impl_close_business_day(text, bigint) to service_role;

comment on function public.dining_impl_get_current_business_day(text) is
  'Returns the open Business Day using current append-only adjusted Order Item totals.';
comment on function public.dining_impl_close_business_day(text, bigint) is
  'Closes a balanced Business Day using current append-only adjusted Order Item totals.';
