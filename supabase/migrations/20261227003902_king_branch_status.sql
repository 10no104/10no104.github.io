-- Return both locations in a single snapshot. Never expose the Queen guest or order feed.
create function private.king_branch_status()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  target_date date := private.downtown_business_date(statement_timestamp());
begin
  -- King password sessions only. A Queen PIN can belong to the same auth user.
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

  return (
    select jsonb_agg(jsonb_build_object(
      'branch', b.branch, 'business_date', target_date, 'status', sales.status,
      'active_tables', occupancy.active_tables, 'active_guests', occupancy.active_guests,
      'parties', occupancy.parties, 'total', sales.total, 'paid', sales.paid
    ) order by b.branch)
    from (values ('downtown'), ('uptown')) b(branch)
    cross join lateral (
      -- Count physical tables, but add each party's headcount just once.
      -- As on the Queen floor map, include any parties still seated from an earlier day.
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
      where p.branch = b.branch and p.status = 'ACTIVE'
    ) occupancy
    cross join lateral (
      -- Keep closed checks in today's sales. Use Queen's totals including voids and adjustments.
      select case
               when bool_or(d.status = 'OPEN' and d.rolled_over_at is null) then 'OPEN'
               when bool_or(d.status = 'CLOSED' and
                 (d.rolled_over_at is null or d.closed_by_auth_user_id is not null)) then 'CLOSED'
               else 'READY'
             end as status,
             coalesce(sum(amounts.total), 0) as total,
             coalesce(sum(amounts.paid), 0) as paid
      from public.dining_business_days d
      cross join lateral private.dining_day_totals(d.id) amounts
      where d.branch = b.branch and d.business_date = target_date
    ) sales
  );
end;
$$;
revoke all on function private.king_branch_status() from public, anon, authenticated, service_role;
grant execute on function private.king_branch_status() to authenticated;

create function public.king_branch_status()
returns jsonb
language sql stable security invoker
set search_path = ''
begin atomic
  select private.king_branch_status();
end;
revoke all on function public.king_branch_status() from public, anon, authenticated, service_role;
grant execute on function public.king_branch_status() to authenticated;
