-- Store the guest count once per sitting, independent of seats, QR cards and bills.
-- Keep the original assignment endpoint usable for clients during rollout.
create or replace function private.apply_dining_party_size(
  p_branch text, p_guest_count integer, p_party_id bigint, p_previous_count integer,
  p_table_codes text[], p_qr_numbers integer[]
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  result jsonb;
  target_id bigint := p_party_id;
begin
  if p_guest_count is null or p_guest_count not between 1 and 100 then
    raise exception 'INVALID_GUEST_COUNT';
  end if;
  if p_party_id is null and p_table_codes is not null and p_previous_count is null then
    -- The new seating and its size commit together or neither does.
    result := public.dining_impl_configure_party_qrs(p_branch,p_table_codes,p_qr_numbers,null);
    target_id := (result->>'party_id')::bigint;
  elsif p_party_id is not null and p_table_codes is null and p_qr_numbers is null
      and p_previous_count is not null then
    result := jsonb_build_object('party_id',target_id);
  else
    raise exception 'INVALID_SEATING';
  end if;
  update public.dining_parties
    set expected_guest_count=p_guest_count
    where branch=p_branch and id=target_id and status='ACTIVE'
      and (p_party_id is null or expected_guest_count=p_previous_count);
  if not found then raise exception 'PARTY_CHANGED'; end if;
  return result || jsonb_build_object('expected_guest_count',p_guest_count);
end;
$$;
revoke all on function private.apply_dining_party_size(text,integer,bigint,integer,text[],integer[])
  from public, anon, authenticated, service_role;

create or replace function private.save_dining_seating(
  p_branch text, p_guest_count integer, p_party_id bigint, p_previous_count integer,
  p_table_codes text[], p_qr_numbers integer[]
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
begin
  if b is null or b not in ('uptown','downtown') then
    raise exception 'Invalid branch' using errcode='42501';
  end if;
  perform private.assert_dining_admin(b);
  return private.apply_dining_party_size(b,p_guest_count,p_party_id,p_previous_count,p_table_codes,p_qr_numbers);
end;
$$;
revoke all on function private.save_dining_seating(text,integer,bigint,integer,text[],integer[])
  from public, anon, authenticated, service_role;
grant execute on function private.save_dining_seating(text,integer,bigint,integer,text[],integer[]) to authenticated;

create or replace function public.seat_dining_party(
  p_branch text, p_table_codes text[], p_qr_numbers integer[], p_guest_count integer
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.save_dining_seating(p_branch,p_guest_count,null,null,p_table_codes,p_qr_numbers);
end;
revoke all on function public.seat_dining_party(text,text[],integer[],integer)
  from public, anon, authenticated, service_role;
grant execute on function public.seat_dining_party(text,text[],integer[],integer) to authenticated;

create or replace function public.set_dining_party_size(
  p_branch text, p_party_id bigint, p_guest_count integer, p_previous_count integer
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.save_dining_seating(p_branch,p_guest_count,p_party_id,p_previous_count,null,null);
end;
revoke all on function public.set_dining_party_size(text,bigint,integer,integer)
  from public, anon, authenticated, service_role;
grant execute on function public.set_dining_party_size(text,bigint,integer,integer) to authenticated;

CREATE OR REPLACE FUNCTION public.get_dining_admin_snapshot(p_branch text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.assert_dining_admin(p_branch);
  return jsonb_build_object(
    'parties', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at desc), '[]'::jsonb)
      from (
        select party.id, party.branch, party.status, party.expected_guest_count, party.created_at,
               party.closed_at, party.closed_reason, party.updated_at
        from public.dining_parties as party
        where party.branch = lower(trim(p_branch)) and party.status = 'ACTIVE'
        order by party.created_at desc limit 200
      ) as row_data
    ),
    'tables', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.table_code), '[]'::jsonb)
      from (
        select dining_table.id, dining_table.branch, dining_table.table_code,
               dining_table.qr_number, dining_table.current_party_id,
               dining_table.created_at, dining_table.updated_at
        from public.dining_tables as dining_table
        where dining_table.branch = lower(trim(p_branch))
      ) as row_data
    ),
    'party_tables', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.joined_at), '[]'::jsonb)
      from (
        select party_table.id, party_table.party_id, party_table.table_id,
               dining_table.table_code, dining_table.qr_number,
               party_table.joined_at, party_table.left_at
        from public.dining_party_tables as party_table
        join public.dining_tables as dining_table on dining_table.id = party_table.table_id
        join public.dining_parties as party on party.id = party_table.party_id
        where party.branch = lower(trim(p_branch)) and party.status = 'ACTIVE'
      ) as row_data
    ),
    'guests', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at), '[]'::jsonb)
      from (
        select guest.id, guest.branch, guest.display_code, guest.party_id,
               guest.current_table_id, guest.status, guest.paid_at,
               guest.created_at, guest.expires_at, guest.last_seen_at
        from public.dining_guests as guest
        join public.dining_parties as party on party.id = guest.party_id
        where guest.branch = lower(trim(p_branch)) and party.status = 'ACTIVE'
      ) as row_data
    )
  );
end;
$function$;
