-- One transaction for a new set of seats. Original tickets, guest IDs,
-- payments, session IDs and party.created_at stay with the open bill.
create or replace function private.reseat_dining_party(
  p_branch text, p_party_id bigint, p_expected_links bigint[], p_table_codes text[]
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  old_links bigint[];
  code text;
  seat public.dining_tables;
  seats bigint[] := '{}';
  codes text[] := '{}';
  moved_at timestamptz;
begin
  if coalesce(cardinality(p_table_codes), 0) not between 1 and 30 then
    raise exception 'INVALID_DESTINATION';
  end if;
  -- Use the same branch lock and lock order as QR assignment.
  perform pg_advisory_xact_lock(hashtext('party-qr:' || p_branch));
  perform 1 from public.dining_parties
    where branch = p_branch and id = p_party_id and status = 'ACTIVE' for update;
  if not found then raise exception 'PARTY_CHANGED'; end if;

  select array_agg(id order by id) into old_links from public.dining_party_tables
    where party_id = p_party_id and left_at is null;
  if old_links is null or old_links is distinct from
    array(select x from unnest(p_expected_links) x order by x)
  then raise exception 'PARTY_CHANGED'; end if;

  foreach code in array p_table_codes loop
    code := btrim(code);
    if nullif(code, '') is null or length(code) > 40 then raise exception 'INVALID_DESTINATION'; end if;
    select * into seat from public.dining_tables
      where branch = p_branch and lower(table_code) = lower(code) for update;
    if seat.current_party_id is not null and seat.current_party_id <> p_party_id then
      raise exception 'TABLE_OCCUPIED';
    end if;
    if seat.current_party_id is null then
      -- New floor plan seats may never have had a QR assigned yet.
      if not exists (
        select 1 from public.dining_table_layouts l
        cross join lateral jsonb_array_elements(l.items) item
        where l.branch = p_branch and l.zone in ('first','second')
          and item->>'type' = 'table' and lower(item->>'tableCode') = lower(code)
      ) then raise exception 'INVALID_DESTINATION'; end if;
      if seat.qr_number is not null or exists (
        select 1 from public.dining_qr_sessions s where s.branch = p_branch
          and s.status = 'active' and lower(s.table_code) = lower(code)
      ) then raise exception 'TABLE_OCCUPIED'; end if;
      if seat.id is null then
        insert into public.dining_tables (branch,table_code) values (p_branch,code)
          returning * into seat;
      end if;
    end if;
    if seat.id = any(seats) then raise exception 'INVALID_DESTINATION'; end if;
    seats := array_append(seats,seat.id);
    codes := array_append(codes,seat.table_code);
  end loop;

  moved_at := clock_timestamp();
  update public.dining_party_tables set left_at = moved_at
    where id = any(old_links) and not (table_id = any(seats));
  update public.dining_tables set current_party_id = null
    where branch = p_branch and current_party_id = p_party_id and not (id = any(seats));
  update public.dining_tables set current_party_id = p_party_id
    where id = any(seats) and current_party_id is null;
  insert into public.dining_party_tables (party_id,table_id,joined_at)
    select p_party_id,d.id,moved_at from unnest(seats) d(id)
    where not exists (select 1 from public.dining_party_tables pt
      where pt.party_id = p_party_id and pt.table_id = d.id and pt.left_at is null);

  -- Keep QRs on retained seats. Re-home the others on the first destination.
  -- The existing QR trigger also synchronizes dining_tables.qr_number.
  update public.dining_party_qrs set table_id = seats[1]
    where branch = p_branch and party_id = p_party_id and released_at is null
      and not (table_id = any(seats));
  update public.dining_qr_sessions s set table_code = t.table_code
    from public.dining_party_qrs q join public.dining_tables t on t.id = q.table_id
    where q.branch = p_branch and q.party_id = p_party_id and q.released_at is null
      and s.branch = p_branch and s.status = 'active' and s.qr_number = q.qr_number
      and s.table_code is distinct from t.table_code;
  update public.dining_guests set current_table_id = seats[1]
    where branch = p_branch and party_id = p_party_id and status = 'ACTIVE'
      and (current_table_id is null or not (current_table_id = any(seats)));
  return jsonb_build_object('party_id',p_party_id,'table_codes',codes);
end;
$$;
revoke all on function private.reseat_dining_party(text,bigint,bigint[],text[])
  from public, anon, authenticated, service_role;

-- Only staff with the same branch permissions used for seating can move a bill.
create or replace function private.move_dining_party(
  p_branch text, p_party_id bigint, p_expected_links bigint[], p_table_codes text[]
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or lower(trim(p_branch)) not in ('downtown','uptown') or p_branch is null then
    raise exception 'Dining staff access required' using errcode = '42501';
  end if;
  perform private.assert_dining_admin(lower(trim(p_branch)));
  return private.reseat_dining_party(lower(trim(p_branch)),p_party_id,p_expected_links,p_table_codes);
end;
$$;
revoke all on function private.move_dining_party(text,bigint,bigint[],text[])
  from public, anon, authenticated, service_role;
grant execute on function private.move_dining_party(text,bigint,bigint[],text[]) to authenticated;

-- Bind the private function at creation time without granting schema usage.
create or replace function public.move_dining_party(
  p_branch text, p_party_id bigint, p_expected_links bigint[], p_table_codes text[]
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.move_dining_party(p_branch,p_party_id,p_expected_links,p_table_codes);
end;
revoke all on function public.move_dining_party(text,bigint,bigint[],text[])
  from public, anon, authenticated, service_role;
grant execute on function public.move_dining_party(text,bigint,bigint[],text[]) to authenticated;
