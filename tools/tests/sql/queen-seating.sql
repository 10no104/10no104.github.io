-- Rollback-only checks for staff seating and edits. No customer sessions used.
begin;
set local role authenticated;
do $$
begin
  begin
    perform public.seat_dining_party('uptown','{TEST}','{}',3);
    raise exception 'Unverified staff allowed to open a table';
  exception when insufficient_privilege then
    if sqlerrm not like 'Dining staff access%' then raise; end if;
  end;
  begin
    perform public.set_dining_party_size('downtown',-1,3,1);
    raise exception 'Unverified staff allowed to change the count';
  exception when insufficient_privilege then
    if sqlerrm not like 'Dining staff access%' then raise; end if;
  end;
end $$;
reset role;
do $$
declare
  b text := 'seat_test_' || txid_current();
  direct bigint;
  grouped bigint;
  bad_count integer;
begin
  insert into public.dining_business_days(branch,business_date) values (b,current_date);
  foreach bad_count in array array[null,0,-1,101] loop
    begin
      perform private.apply_dining_party_size(b,bad_count,null,null,'{A}','{}');
      raise exception 'Accepted invalid size';
    exception when others then if sqlerrm <> 'INVALID_GUEST_COUNT' then raise; end if; end;
  end loop;
  direct := (private.apply_dining_party_size(b,6,null,null,'{A}','{}')->>'party_id')::bigint;
  grouped := (private.apply_dining_party_size(b,3,null,null,'{B,C}','{7}')->>'party_id')::bigint;
  if (select count(*) from public.dining_party_tables where party_id=direct and left_at is null) <> 1
    or exists(select 1 from public.dining_party_qrs where party_id=direct)
    or exists(select 1 from public.dining_qr_sessions where branch=b and table_code='A')
    or (select expected_guest_count from public.dining_parties where id=direct) <> 6
    or (select count(*) from public.dining_party_tables where party_id=grouped and left_at is null) <> 2
    or (select expected_guest_count from public.dining_parties where id=grouped) <> 3
    then raise exception 'Seating count, QR or grouping incorrect'; end if;
  perform private.apply_dining_party_size(b,1,direct,6,null,null);
  perform private.apply_dining_party_size(b,100,grouped,3,null,null);
  begin
    perform private.apply_dining_party_size(b,8,direct,6,null,null);
    raise exception 'Stale size overwritten';
  exception when others then if sqlerrm <> 'PARTY_CHANGED' then raise; end if; end;
  begin
    perform private.apply_dining_party_size(b||'_other',8,direct,1,null,null);
    raise exception 'Cross-branch edit';
  exception when others then if sqlerrm <> 'PARTY_CHANGED' then raise; end if; end;
  perform public.dining_impl_close_party(b,direct);
  begin
    perform private.apply_dining_party_size(b,4,direct,1,null,null);
    raise exception 'Closed table edited';
  exception when others then if sqlerrm <> 'PARTY_CHANGED' then raise; end if; end;
  if (select expected_guest_count from public.dining_parties where id=direct) <> 1
    or (select expected_guest_count from public.dining_parties where id=grouped) <> 100
    or (select count(*) from public.dining_party_qrs where party_id=grouped and qr_number=7 and released_at is null) <> 1
    or exists(select 1 from public.dining_requests where branch=b)
    then raise exception 'Edits affected a QR, request or another table'; end if;
end $$;
set constraints all immediate;
select 'Seating, count edits, stale updates, branch and staff permissions passed' as result;
rollback;
