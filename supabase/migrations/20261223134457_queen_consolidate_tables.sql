-- Group retains every seat. Merge uses the same bill and payment checks,
-- then reduces the combined seating to the table selected on the floor.
set local lock_timeout = '5s';

-- The underlying audit already stores both sets of seats, tickets, QR codes,
-- amounts, and the staff member. Record the single destination for Merge.
create table private.queen_table_consolidations (
  from_party_id bigint primary key references private.queen_table_merges(from_party_id),
  destination text not null
);
alter table private.queen_table_consolidations enable row level security;
revoke all on private.queen_table_consolidations from public, anon, authenticated, service_role;
create policy queen_consolidate_rpc_only on private.queen_table_consolidations as restrictive
  for all to public using (false) with check (false);
create trigger queen_table_consolidations_append_only before update or delete on private.queen_table_consolidations
  for each row execute function private.prevent_dining_ledger_mutation();

create function private.consolidate_dining_parties(
  p_branch text, p_party_id bigint, p_other_party_id bigint,
  p_expected_links bigint[], p_other_links bigint[], p_destination text, p_expected_state jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  snapshot jsonb;
  preview jsonb;
  destination_code text;
  keep_id bigint;
  links bigint[];
begin
  -- Authorize, lock and validate the same branch, open day and active seats
  -- on both preview and commit. No lock survives the confirmation dialog.
  snapshot := private.merge_dining_parties(p_branch,p_party_id,p_other_party_id,
    p_expected_links,p_other_links,null);
  select code into destination_code from jsonb_array_elements_text(snapshot->'table_codes') code
    where lower(code) = lower(btrim(p_destination));
  if destination_code is null then raise exception 'INVALID_DESTINATION'; end if;
  preview := snapshot || jsonb_build_object('destination',destination_code);
  if p_expected_state is null then return preview; end if;
  if p_expected_state is distinct from preview then raise exception 'PARTY_CHANGED'; end if;

  perform private.merge_dining_parties(p_branch,p_party_id,p_other_party_id,
    p_expected_links,p_other_links,snapshot);
  keep_id := (snapshot->>'survivor')::bigint;
  insert into private.queen_table_consolidations(from_party_id,destination)
    values(case when keep_id=p_party_id then p_other_party_id else p_party_id end,destination_code);

  select array_agg(id order by id) into links from public.dining_party_tables
    where party_id=keep_id and left_at is null;
  -- Clear the old single-QR display values first. The QR trigger may move
  -- the lowest number before its previous table has been synchronized.
  update public.dining_tables set qr_number=null
    where branch=snapshot->>'branch' and current_party_id=keep_id
      and table_code<>destination_code and qr_number is not null;
  return private.reseat_dining_party(snapshot->>'branch',keep_id,links,array[destination_code]);
end;
$$;

create function public.consolidate_dining_parties(
  p_branch text, p_party_id bigint, p_other_party_id bigint,
  p_expected_links bigint[], p_other_links bigint[], p_destination text, p_expected_state jsonb
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.consolidate_dining_parties(p_branch,p_party_id,p_other_party_id,
    p_expected_links,p_other_links,p_destination,p_expected_state);
end;
revoke all on function private.consolidate_dining_parties(text,bigint,bigint,bigint[],bigint[],text,jsonb),
  public.consolidate_dining_parties(text,bigint,bigint,bigint[],bigint[],text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function private.consolidate_dining_parties(text,bigint,bigint,bigint[],bigint[],text,jsonb),
  public.consolidate_dining_parties(text,bigint,bigint,bigint[],bigint[],text,jsonb) to authenticated;
notify pgrst, 'reload schema';
