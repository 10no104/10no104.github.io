-- Both the date picker and Today use one King-only, read-only snapshot.
create function private.king_branch_status(p_business_date date)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  today date := private.downtown_business_date(statement_timestamp());
  target_date date := coalesce(p_business_date, today);
begin
  -- Staff PIN and King can share a user, but only a King password session may read reports.
  if auth.uid() is null
     or not (coalesce(auth.jwt()->'amr', '[]'::jsonb) @> '[{"method":"password"}]'::jsonb)
     or not exists (
       select 1 from admin.admin_users a
       join auth.sessions s on s.user_id = a.user_id
       where a.user_id = auth.uid() and s.id::text = auth.jwt()->>'session_id'
         and (s.not_after is null or s.not_after > now())
     ) then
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
revoke all on function private.king_branch_status(date) from public, anon, authenticated, service_role;
grant execute on function private.king_branch_status(date) to authenticated;

create function public.king_branch_status(p_business_date date)
returns jsonb
language sql stable security invoker
set search_path = ''
begin atomic
  select private.king_branch_status(p_business_date);
end;
revoke all on function public.king_branch_status(date) from public, anon, authenticated, service_role;
grant execute on function public.king_branch_status(date) to authenticated;

-- Keep existing King tabs on the same code path until they reload.
create or replace function private.king_branch_status()
returns jsonb
language sql stable security invoker
set search_path = ''
begin atomic
  select private.king_branch_status(null::date);
end;
