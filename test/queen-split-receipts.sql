-- Run as database owner. No existing party, staff session or payment is used.
begin;
set local role authenticated;
do $$
begin
  perform public.record_dining_split('uptown',-1,'{}',1,gen_random_uuid());
  raise exception 'Missing staff session was accepted';
exception when insufficient_privilege then
  if sqlerrm <> 'Dining staff access required' then raise; end if;
end $$;
reset role;
do $$
declare
  b text := 'order_test_' || txid_current();
  pid bigint;
  tid bigint;
  gid uuid;
  rid bigint;
  a bigint;
  c bigint;
  day_id bigint;
  plan jsonb;
  stamp timestamptz;
  token uuid := gen_random_uuid();
  snapshot jsonb;
begin
  insert into public.dining_business_days(branch,business_date) values (b,current_date) returning id into day_id;
  pid := (public.dining_impl_configure_party_qrs(b,'{A}','{1}',null)->>'party_id')::bigint;
  select id into tid from public.dining_tables where current_party_id = pid and branch = b;
  insert into public.dining_guests(branch,party_id,current_table_id,display_code)
    values (b,pid,tid,'ZQ92') returning id into gid;
  insert into public.dining_requests(branch,kind,request_type,table_code,qr_number,party_id,guest_id,table_id,
    subtotal,tax,total,items,item_count,status)
    values(b,'order','order','A',1,pid,gid,tid,40,5.20,45.20,
      '[{"menuId":"menu-1","quantity":3,"unitPrice":10},{"menuId":"menu-2","quantity":2,"unitPrice":5}]',5,'preparing')
    returning id,updated_at into rid,stamp;
  insert into public.dining_order_items(request_id,guest_id,party_id,table_id,menu_id,name_en,quantity,unit_price,line_total,status,served_quantity)
    values(rid,gid,pid,tid,'menu-1','First',3,10,30,'preparing',1),(rid,gid,pid,tid,'menu-2','Second',2,5,10,'completed',2);
  select min(id),max(id) into a,c from public.dining_order_items where request_id = rid;
  begin
    perform private.apply_dining_order_correction(b,rid,a,'delete',1,stamp,'',gen_random_uuid());
    perform private.apply_dining_order_correction(b,rid,a,'void',1,stamp,'test',gen_random_uuid());
    perform private.apply_dining_order_correction(b,rid,c,'void',2,stamp,'test',gen_random_uuid());
    snapshot := private.queen_split_balance(pid);
    if snapshot#>>'{items,0,quantity}' is distinct from '1' or snapshot#>>'{items,0,voided_quantity}' is distinct from '1'
      or snapshot#>>'{items,1,quantity}' is distinct from '0' or snapshot#>>'{items,1,voided_quantity}' is distinct from '2'
      or (snapshot->>'remaining')::numeric <> 11.30 then raise exception 'Wrong void amounts %',snapshot; end if;
    raise exception 'Rollback void';
  exception when others then if sqlerrm <> 'Rollback void' then raise; end if; end;

  -- Whole bill, round $45.20 / 3 only once per person.
  begin
    plan := format('{"count":3,"active":2,"groups":[{"id":0,"index":0,"cents":4520,"owners":[1,2,3],
      "lines":[{"id":%s,"cents":3390},{"id":%s,"cents":1130}]}]}',a,c)::jsonb;
    snapshot := private.apply_dining_split(b,pid,plan,1507,gen_random_uuid())->'balance';
    if (snapshot->>'remaining')::numeric is distinct from 30.14
      or (snapshot#>>'{payments,0,received}')::numeric is distinct from 15.07
      or snapshot#>>'{payments,0,payment_method}' is distinct from 'cashier'
      or snapshot#>>'{payments,0,rounding_cents}' is distinct from '1'
      then raise exception 'Wrong even split %',snapshot; end if;
    raise exception 'Rollback even';
  exception when others then if sqlerrm <> 'Rollback even' then raise; end if; end;

  -- Three $11.30 units split three ways, with both other items on bill 1.
  plan := format('{"count":3,"active":2,"groups":[
    {"id":%s,"index":0,"cents":1130,"owners":[1,2,3]},
    {"id":%s,"index":1,"cents":1130,"owners":[1,2,3]},
    {"id":%s,"index":2,"cents":1130,"owners":[1,2,3]},
    {"id":%s,"index":0,"cents":565,"owners":[1]},
    {"id":%s,"index":1,"cents":565,"owners":[1]}]}',a,a,a,c,c)::jsonb;
  begin
    perform private.apply_dining_split(b,pid,plan,1128,gen_random_uuid());
    raise exception 'Wrong receipt accepted';
  exception when others then if sqlerrm <> 'SPLIT_RECEIPT_MISMATCH' then raise; end if; end;
  begin
    perform private.apply_dining_split(b,pid,plan || '{"paymentMethod":"bad"}',1131,token);
    raise exception 'Invalid method accepted';
  exception when others then if sqlerrm <> 'INVALID_PAYMENT_METHOD' then raise; end if; end;
  plan := plan || '{"paymentMethod":"cash"}';
  snapshot := private.apply_dining_split(b,pid,plan,1131,token)->'balance';
  if snapshot#>>'{payments,0,payment_method}' is distinct from 'cash' then raise exception 'Missing cash'; end if;
  begin
    perform private.apply_dining_split(b,pid,plan || '{"paymentMethod":"card"}',1131,token);
    raise exception 'Replay changed payment method';
  exception when others then if sqlerrm <> 'PAYMENT_IDEMPOTENCY_CONFLICT' then raise; end if; end;
  if (snapshot->>'remaining')::numeric is distinct from 33.92
    or (snapshot#>>'{payments,0,received}')::numeric is distinct from 11.31
    or snapshot#>>'{payments,0,rounding_cents}' is distinct from '3'
    or snapshot->'split_plan' is distinct from plan then raise exception 'Wrong receipt %',snapshot; end if;
  if private.apply_dining_split(b,pid,plan,1131,token)->>'idempotent_replay' is distinct from 'true'
    then raise exception 'Duplicate not recognized'; end if;
  begin
    perform private.apply_dining_split(b,pid,plan,1131,gen_random_uuid());
    raise exception 'Stale split accepted';
  exception when others then if sqlerrm <> 'SPLIT_BALANCE_CHANGED' then raise; end if; end;
  plan := replace(plan::text,'[1, 2, 3]','[1, 2, -3]')::jsonb || '{"active":1,"paymentMethod":"card"}';
  perform private.apply_dining_split(b,pid,plan,1131,gen_random_uuid());
  plan := replace(plan::text,'[1, 2, -3]','[1, -2, -3]')::jsonb || '{"active":0}';
  snapshot := private.apply_dining_split(b,pid,plan,2261,gen_random_uuid())->'balance';
  if (select count(*) from public.dining_payments where party_id=pid and payment_method='card') <> 2
    then raise exception 'Missing card payments'; end if;
  if (snapshot->>'remaining')::numeric is distinct from 0 or (snapshot->>'paid')::numeric is distinct from 45.20
    or (select sum((p->>'received')::numeric) from jsonb_array_elements(snapshot->'payments') p) is distinct from 45.23
    then raise exception 'Wrong total %',snapshot; end if;
end $$;
set constraints all immediate;
select 'split and void checks passed' as result;
rollback;
