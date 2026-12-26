-- Run as database owner. Fixtures are isolated by branch and rolled back.
begin;
set local role authenticated;
do $$
begin
  perform public.move_dining_party('uptown',-1,'{}','{A1}');
  raise exception 'Missing staff session was accepted';
exception when insufficient_privilege then
  if sqlerrm <> 'Dining staff access required' then raise; end if;
end $$;
reset role;
do $$
declare
  b text := 'move_test_' || txid_current();
  pid bigint;
  source_id bigint;
  seat_id bigint;
  gid uuid;
  rid bigint;
  iid bigint;
  pay_id bigint;
  day_id bigint;
  session_id bigint;
  links bigint[];
  opened timestamptz;
  original_balance jsonb;
begin
  insert into public.dining_business_days(branch,business_date) values(b,current_date) returning id into day_id;
  insert into public.dining_table_layouts(branch,zone,items)
    values(b,'first','[{"type":"table","tableCode":"A"},{"type":"table","tableCode":"B"},{"type":"table","tableCode":"C"},{"type":"table","tableCode":"D"}]');
  pid := (public.dining_impl_configure_party_qrs(b,'{A}','{1}',null)->>'party_id')::bigint;
  perform public.dining_impl_configure_party_qrs(b,'{D}','{2}',null);
  select created_at into opened from public.dining_parties where id=pid;
  select id into source_id from public.dining_tables where branch=b and table_code='A';
  select id into session_id from public.dining_qr_sessions where branch=b and qr_number=1;
  select array_agg(id) into links from public.dining_party_tables where party_id=pid and left_at is null;
  insert into public.dining_guests(branch,party_id,current_table_id,display_code)
    values(b,pid,source_id,'ZQ92') returning id into gid;
  insert into public.dining_requests(branch,kind,request_type,table_code,qr_number,qr_session_id,party_id,guest_id,table_id,subtotal,tax,total,items,item_count)
    values(b,'order','order','A',1,session_id,pid,gid,source_id,10,1.30,11.30,'[{"menuId":"menu-1","quantity":1,"unitPrice":10}]',1) returning id into rid;
  insert into public.dining_order_items(request_id,guest_id,party_id,table_id,menu_id,name_en,quantity,unit_price,line_total)
    values(rid,gid,pid,source_id,'menu-1','Test',1,10,10) returning id into iid;
  insert into public.dining_payments(branch,business_day_id,party_id,amount,idempotency_key,request_payload)
    values(b,day_id,pid,3,gen_random_uuid(),'{}') returning id into pay_id;
  insert into public.dining_payment_allocations(payment_id,order_item_id,amount) values(pay_id,iid,3);
  original_balance := private.dining_party_balance_json(pid);
  begin
    perform private.reseat_dining_party(b,pid,links,'{B,D}');
    raise exception 'Occupied destination accepted';
  exception when others then if sqlerrm <> 'TABLE_OCCUPIED' then raise; end if; end;
  begin
    perform private.reseat_dining_party(b,pid,links,'{X}');
    raise exception 'Unknown destination accepted';
  exception when others then if sqlerrm <> 'INVALID_DESTINATION' then raise; end if; end;
  perform private.reseat_dining_party(b,pid,links,'{B,C}');
  begin
    perform private.reseat_dining_party(b,pid,links,'{A}');
    raise exception 'Stale selection accepted';
  exception when others then if sqlerrm <> 'PARTY_CHANGED' then raise; end if; end;
  select array_agg(id) into links from public.dining_party_tables where party_id=pid and left_at is null;
  if cardinality(links) <> 2 then raise exception 'Group missing'; end if;
  perform private.reseat_dining_party(b,pid,links,'{C}');
  select id into seat_id from public.dining_tables where branch=b and table_code='C' and current_party_id=pid and qr_number=1;
  if seat_id is null
    or exists(select 1 from public.dining_tables where branch=b and table_code in ('A','B') and (current_party_id is not null or qr_number is not null))
    or not exists(select 1 from public.dining_qr_sessions where id=session_id and status='active' and table_code='C')
    or not exists(select 1 from public.dining_guests where id=gid and current_table_id=seat_id)
    or not exists(select 1 from public.dining_parties where id=pid and status='ACTIVE' and created_at=opened)
    or not exists(select 1 from public.dining_requests where id=rid and table_code='A')
    or (select count(*) from public.dining_party_tables where party_id=pid and left_at is not null) <> 2
    or private.dining_party_balance_json(pid) is distinct from original_balance
    then raise exception 'Move did not preserve party data'; end if;
  insert into public.dining_requests(branch,kind,request_type,table_code,qr_number,qr_session_id,party_id,guest_id,table_id)
    values(b,'service','water','C',1,session_id,pid,gid,seat_id);
end $$;
select 'move checks passed' result;
rollback;
