-- A seated party may absorb one other seated party. Empty seats use the
-- existing move_dining_party operation with the original seats retained.
set local lock_timeout = '5s';

create table private.queen_table_merges (
  from_party_id bigint primary key references public.dining_parties(id),
  to_party_id bigint not null references public.dining_parties(id),
  branch text not null,
  recorded_by uuid not null,
  merged_at timestamptz not null,
  snapshot jsonb not null,
  check (from_party_id <> to_party_id)
);
create index queen_table_merges_target_idx on private.queen_table_merges(to_party_id);
alter table private.queen_table_merges enable row level security;
revoke all on private.queen_table_merges from public, anon, authenticated, service_role;
create policy queen_merge_rpc_only on private.queen_table_merges as restrictive
  for all to public using (false) with check (false);
create trigger queen_table_merges_append_only before update or delete on private.queen_table_merges
  for each row execute function private.prevent_dining_ledger_mutation();

-- NULL expected state is a preview. No locks span the confirmation dialog.
-- Recompute the snapshot under the same locks when staff confirm.
create function private.merge_dining_parties(
  p_branch text, p_party_id bigint, p_other_party_id bigint,
  p_expected_links bigint[], p_other_links bigint[], p_expected_state jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  actor uuid := auth.uid();
  ids bigint[] := array[p_party_id,p_other_party_id];
  first_party public.dining_parties;
  other_party public.dining_parties;
  first_codes text[];
  other_codes text[];
  first_links bigint[];
  other_links bigint[];
  protected_ids bigint[];
  keep_id bigint;
  retire_id bigint;
  first_bill jsonb;
  other_bill jsonb;
  merged_bill jsonb;
  preview jsonb;
  merged_time timestamptz;
begin
  if actor is null or b is null or b not in ('uptown','downtown') then
    raise exception 'STAFF_REQUIRED' using errcode='42501';
  end if;
  perform private.assert_dining_admin(b);
  if p_party_id is null or p_other_party_id is null or p_party_id = p_other_party_id then
    raise exception 'PARTY_CHANGED';
  end if;

  -- Match the seating, checkout and business day lock order.
  perform pg_advisory_xact_lock(hashtext('party-qr:' || b));
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || b));
  perform 1 from public.dining_parties where branch=b and id=any(ids) and status='ACTIVE'
    order by id for update;
  select * into first_party from public.dining_parties where id=p_party_id and branch=b and status='ACTIVE';
  select * into other_party from public.dining_parties where id=p_other_party_id and branch=b and status='ACTIVE';
  if first_party.id is null or other_party.id is null then raise exception 'PARTY_CHANGED'; end if;
  perform 1 from public.dining_business_days where id=first_party.business_day_id
    and id=other_party.business_day_id and branch=b and status='OPEN' for key share;
  if not found then raise exception 'MERGE_DAY'; end if;

  perform 1 from public.dining_tables where current_party_id=any(ids) order by id for update;
  select array_agg(l.id order by l.id) filter (where l.party_id=p_party_id),
         array_agg(l.id order by l.id) filter (where l.party_id=p_other_party_id),
         array_agg(t.table_code order by l.id) filter (where l.party_id=p_party_id),
         array_agg(t.table_code order by l.id) filter (where l.party_id=p_other_party_id)
    into first_links,other_links,first_codes,other_codes
    from public.dining_party_tables l join public.dining_tables t on t.id=l.table_id
    where l.party_id=any(ids) and l.left_at is null and t.branch=b and t.current_party_id=l.party_id;
  if first_links is distinct from array(select x from unnest(p_expected_links) x order by x)
    or other_links is distinct from array(select x from unnest(p_other_links) x order by x)
    or (select count(*) from public.dining_party_tables where party_id=any(ids) and left_at is null)
       <> cardinality(first_links)+cardinality(other_links)
    or (select count(*) from public.dining_tables where current_party_id=any(ids))
       <> cardinality(first_links)+cardinality(other_links)
    then raise exception 'PARTY_CHANGED'; end if;
  if cardinality(first_links)+cardinality(other_links)>30
    or first_party.expected_guest_count+other_party.expected_guest_count>100 then raise exception 'MERGE_LIMIT'; end if;

  -- Never change the owner of an allocation, split, payment or adjustment.
  -- When only one bill has any of those records, it must be the survivor.
  select array_agg(party_id) into protected_ids from (
    select party_id from public.dining_payments where party_id=any(ids)
    union select party_id from public.dining_order_item_adjustments where party_id=any(ids)
  ) locked;
  if cardinality(protected_ids)>1 then raise exception 'MERGE_PROTECTED'; end if;
  keep_id := coalesce(protected_ids[1],p_party_id);
  retire_id := case when keep_id=p_party_id then p_other_party_id else p_party_id end;

  if exists (select 1 from public.dining_requests where party_id=any(ids)
             and (branch<>b or business_day_id is distinct from first_party.business_day_id))
    or exists (select 1 from public.dining_order_items i join public.dining_requests r on r.id=i.request_id
      where (i.party_id=any(ids) or r.party_id=any(ids))
        and (i.party_id is distinct from r.party_id or i.business_day_id is distinct from first_party.business_day_id))
    or exists (select 1 from public.dining_party_qrs q join public.dining_tables t on t.id=q.table_id
      where q.party_id=any(ids) and q.released_at is null
        and (q.branch<>b or t.current_party_id is distinct from q.party_id))
    then raise exception 'PARTY_CHANGED'; end if;

  first_bill := private.dining_party_balance_json(p_party_id);
  other_bill := private.dining_party_balance_json(p_other_party_id);
  preview := jsonb_build_object(
    'branch',b,'business_day_id',first_party.business_day_id,
    'party_id',p_party_id,'other_party_id',p_other_party_id,'survivor',keep_id,
    'table_codes',first_codes,'other_table_codes',other_codes,
    'links',first_links,'other_links',other_links,
    'guest_count',first_party.expected_guest_count,'other_guest_count',other_party.expected_guest_count,
    'total',first_bill->'total','other_total',other_bill->'total',
    'paid',first_bill->'paid','other_paid',other_bill->'paid',
    'requests',(select jsonb_agg(jsonb_build_array(r.id,r.party_id,r.updated_at) order by r.id)
                 from public.dining_requests r where r.party_id=any(ids)),
    'qrs',(select jsonb_agg(jsonb_build_array(q.party_id,q.table_id,q.qr_number) order by q.id)
           from public.dining_party_qrs q where q.party_id=any(ids) and q.released_at is null)
  );
  if p_expected_state is null then return preview; end if;
  if p_expected_state is distinct from preview then raise exception 'PARTY_CHANGED'; end if;

  merged_time := clock_timestamp();
  insert into private.queen_table_merges(from_party_id,to_party_id,branch,recorded_by,merged_at,snapshot)
    values(retire_id,keep_id,b,actor,merged_time,preview);
  update public.dining_requests set party_id=keep_id where party_id=retire_id;
  update public.dining_order_items set party_id=keep_id where party_id=retire_id;
  update public.dining_notifications set party_id=keep_id where party_id=retire_id and branch=b;
  update public.dining_guests set party_id=keep_id where party_id=retire_id and branch=b and status='ACTIVE';

  -- Preserve each table and live QR session. End the source links before
  -- closing its party so the usual checkout trigger cannot release these QRs.
  update public.dining_tables set current_party_id=keep_id where current_party_id=retire_id;
  with old_seats as (
    update public.dining_party_tables set left_at=merged_time where party_id=retire_id and left_at is null
    returning table_id
  ) insert into public.dining_party_tables(party_id,table_id,joined_at)
    select keep_id,table_id,merged_time from old_seats;
  with old_qrs as (
    update public.dining_party_qrs set released_at=merged_time where party_id=retire_id and released_at is null
    returning table_id,qr_number
  ) insert into public.dining_party_qrs(branch,party_id,table_id,qr_number,assigned_at)
    select b,keep_id,table_id,qr_number,merged_time from old_qrs;
  update public.dining_parties set expected_guest_count=first_party.expected_guest_count+other_party.expected_guest_count
    where id=keep_id;
  update public.dining_parties set status='CLOSED',closed_at=merged_time,closed_reason='merged-into-'||keep_id
    where id=retire_id;

  merged_bill := private.dining_party_balance_json(keep_id);
  if (merged_bill->>'total')::numeric is distinct from (first_bill->>'total')::numeric+(other_bill->>'total')::numeric
     or (merged_bill->>'paid')::numeric is distinct from (first_bill->>'paid')::numeric+(other_bill->>'paid')::numeric
    then raise exception 'MERGE_BALANCE_CHANGED'; end if;
  return jsonb_build_object('party_id',keep_id,'table_codes',first_codes || other_codes);
end;
$$;

create function public.merge_dining_parties(
  p_branch text, p_party_id bigint, p_other_party_id bigint,
  p_expected_links bigint[], p_other_links bigint[], p_expected_state jsonb
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.merge_dining_parties(p_branch,p_party_id,p_other_party_id,p_expected_links,p_other_links,p_expected_state);
end;
revoke all on function private.merge_dining_parties(text,bigint,bigint,bigint[],bigint[],jsonb),
  public.merge_dining_parties(text,bigint,bigint,bigint[],bigint[],jsonb)
  from public,anon,authenticated,service_role;
grant execute on function private.merge_dining_parties(text,bigint,bigint,bigint[],bigint[],jsonb),
  public.merge_dining_parties(text,bigint,bigint,bigint[],bigint[],jsonb) to authenticated;
notify pgrst, 'reload schema';
