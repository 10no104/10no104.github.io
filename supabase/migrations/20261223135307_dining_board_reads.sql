-- Read-only indexes. Existing clients and all mutations keep their original RPCs.
-- A single stable statement sees the same seats and orders throughout the read.
create function private.get_dining_kitchen_state(p_branch text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
begin
  if auth.uid() is null or b is null or b not in ('downtown','uptown') then
    raise exception 'STAFF_REQUIRED' using errcode = '42501';
  end if;
  perform private.assert_dining_admin(b);

  return (
    with seats as (
      select id, status from public.dining_parties where branch = b and status = 'ACTIVE'
    ), links as (
      select pt.party_id, t.table_code
      from seats p join public.dining_party_tables pt on pt.party_id = p.id
      join public.dining_tables t on t.id = pt.table_id and t.branch = b
      where pt.left_at is null
    ), sessions as (
      select id, status, table_code, started_at
      from public.dining_qr_sessions where branch = b and status = 'active'
    ), tickets as (
      -- Include served orders for Undo, even across a business-day rollover.
      -- No history limit can evict a still-open table.
      select r.id, r.updated_at, r.party_id, r.qr_session_id, r.table_code, r.status
      from seats p join public.dining_requests r on r.party_id = p.id
      where r.branch = b and r.kind = 'order'
      union all
      select r.id, r.updated_at, r.party_id, r.qr_session_id, r.table_code, r.status
      from public.dining_requests r
      where r.branch = b and r.kind = 'order' and r.party_id is null
        and exists (select 1 from sessions s
          where s.id = r.qr_session_id or (r.qr_session_id is null
            and lower(btrim(s.table_code)) = lower(btrim(r.table_code)) and r.created_at >= s.started_at))
    )
    select jsonb_build_object(
      'branch', b,
      'parties', coalesce((select jsonb_agg(p order by p.id) from seats p), '[]'::jsonb),
      'party_tables', coalesce((select jsonb_agg(l order by l.party_id, l.table_code) from links l), '[]'::jsonb),
      'sessions', coalesce((select jsonb_agg(s order by s.started_at desc) from sessions s), '[]'::jsonb),
      'requests', coalesce((select jsonb_agg(r order by r.id) from tickets r), '[]'::jsonb)
    )
  );
end;
$$;

-- Live board: two Toronto business dates, plus any unfinished work.
-- Archive: exactly one requested date, isolated from the live queue.
create function private.get_queen_board_index(
  p_branch text, p_history_date date, p_known_revision text
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  today date := private.downtown_business_date(now());
  first_day date := coalesce(p_history_date, today - 1);
  last_day date := coalesce(p_history_date, today);
  result jsonb;
  revision text;
begin
  if auth.uid() is null or b is null or b not in ('downtown','uptown') then
    raise exception 'STAFF_REQUIRED' using errcode = '42501';
  end if;
  perform private.assert_dining_admin(b);

  with selected_days as (
    select id, business_date from public.dining_business_days
    where branch = b and business_date between first_day and last_day
  ), candidates as (
    select r.id, r.updated_at, r.party_id, coalesce(r.qr_session_id, s.id) as qr_session_id, r.status,
      r.business_day_id is null as legacy,
      coalesce(d.business_date, private.downtown_business_date(
        coalesce(p.created_at, s.started_at, r.created_at))) as business_date,
      coalesce(p.created_at, s.started_at) as opened_at,
      case when p.id is not null then p.closed_at else s.ended_at end as closed_at,
      coalesce(p.status = 'ACTIVE', s.status = 'active', false) as active
    from public.dining_requests r
    left join selected_days d on d.id = r.business_day_id
    left join public.dining_parties p on p.id = r.party_id and p.branch = b
    -- Before explicit assignments, a ticket belonged to the QR interval
    -- covering its creation. Never attach it to a later reuse of the table.
    left join lateral (
      select q.id, q.status, q.started_at, q.ended_at
      from public.dining_qr_sessions q
      where q.branch = b and (q.id = r.qr_session_id or
        (r.party_id is null and r.qr_session_id is null and r.kind = 'order'
          and lower(btrim(q.table_code)) = lower(btrim(r.table_code))
          and q.started_at <= r.created_at and (q.ended_at is null or q.ended_at > r.created_at)))
      order by q.started_at desc, q.id desc limit 1
    ) s on r.qr_session_id is not null or (r.party_id is null and r.kind = 'order')
    where r.branch = b and (p_history_date is null or r.kind = 'order')
      and (d.id is not null or r.business_day_id is null or (p_history_date is null and
        (p.status = 'ACTIVE' or s.status = 'active' or r.status in ('new','acknowledged','preparing','ready'))))
  ), tickets as (
    select id, updated_at, party_id, qr_session_id, status, business_date, opened_at, closed_at, active, legacy
    from candidates
    where business_date between first_day and last_day
      or (p_history_date is null and (active or status in ('new','acknowledged','preparing','ready')))
  ), sessions as (
    select s.id, s.branch, s.qr_number, s.table_code, s.status, s.started_at, s.ended_at,
           s.ended_reason, s.created_at, s.updated_at
    from public.dining_qr_sessions s where s.branch = b and (
      (p_history_date is null and s.status = 'active')
      or s.id in (select qr_session_id from tickets where qr_session_id is not null)
      or (s.started_at < ((last_day + 1) + time '06:00') at time zone 'America/Toronto'
        and s.ended_at >= (first_day + time '06:00') at time zone 'America/Toronto')
    )
  )
  select jsonb_build_object(
    'requests', coalesce((select jsonb_agg(
      case when p_history_date is null then jsonb_build_object(
        'id', t.id, 'updated_at', t.updated_at, 'party_id', t.party_id, 'status', t.status)
        || case when t.legacy then jsonb_build_object('business_date', t.business_date) else '{}'::jsonb end
        else to_jsonb(t) - 'legacy' end order by t.id desc) from tickets t), '[]'::jsonb),
    'sessions', coalesce((select jsonb_agg(s order by s.started_at desc, s.id desc) from sessions s), '[]'::jsonb)
  ) into result;

  -- Fingerprint the actual ordered response, including removals and QR releases.
  -- Only the in-memory live index is reusable. Archive reads are unconditional.
  revision := encode(sha256(convert_to(result::text, 'UTF8')), 'hex');
  if p_history_date is null and p_known_revision = revision then
    result := jsonb_build_object('unchanged', true);
  end if;
  return jsonb_build_object('branch', b, 'business_date', today, 'revision', revision) || result;
end;
$$;

create function public.get_dining_kitchen_state(p_branch text)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select private.get_dining_kitchen_state(p_branch);
end;

create function public.get_queen_board_index(
  p_branch text, p_history_date date default null, p_known_revision text default null
) returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select private.get_queen_board_index(p_branch, p_history_date, p_known_revision);
end;

revoke all on function private.get_dining_kitchen_state(text), public.get_dining_kitchen_state(text),
  private.get_queen_board_index(text,date,text), public.get_queen_board_index(text,date,text)
  from public, anon, authenticated, service_role;
grant execute on function private.get_dining_kitchen_state(text), public.get_dining_kitchen_state(text),
  private.get_queen_board_index(text,date,text), public.get_queen_board_index(text,date,text)
  to authenticated;
notify pgrst, 'reload schema';
