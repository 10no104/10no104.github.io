-- Owner-run, rollback only. Never use a real party, bill or staff session.
begin;
set local role authenticated;
do $$
begin
  if has_function_privilege('authenticated','private.apply_dining_serve_items(text,jsonb)','execute')
     or has_function_privilege('anon','public.serve_dining_order_items(text,jsonb)','execute') then
    raise exception 'Incorrect batch serve permissions';
  end if;
  begin
    perform public.serve_dining_order_items('uptown','[]');
    raise exception 'Served without staff access';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

do $$
declare
  b text := 'serve_test_' || txid_current();
  pid bigint;
  tid bigint;
  gid uuid;
  r1 bigint;
  r2 bigint;
  shot bigint;
  extra bigint;
  variant bigint;
  stamp timestamptz;
  targets jsonb;
  invalid jsonb;
  total numeric;
begin
  insert into public.dining_business_days(branch,business_date) values (b,current_date);
  pid := (public.dining_impl_configure_party_qrs(b,'{A}','{1}',null)->>'party_id')::bigint;
  select id into strict tid from public.dining_tables where branch = b and current_party_id = pid;
  insert into public.dining_guests(branch,party_id,current_table_id,display_code)
    values (b,pid,tid,'ZQ92') returning id into gid;
  insert into public.dining_requests(branch,kind,request_type,table_code,qr_number,party_id,guest_id,table_id,
                                    subtotal,tax,total,items,item_count,status)
    values (b,'order','order','A',1,pid,gid,tid,100,13,113,
            '[{"menuId":"menu-1","quantity":10,"unitPrice":10}]',10,'preparing') returning id into r1;
  insert into public.dining_order_items(request_id,guest_id,party_id,table_id,menu_id,quantity,unit_price,line_total,status,served_quantity)
    values (r1,gid,pid,tid,'menu-1',10,10,100,'preparing',2) returning id into shot;
  insert into public.dining_requests(branch,kind,request_type,table_code,qr_number,party_id,guest_id,table_id,
                                    subtotal,tax,total,items,item_count,status)
    values (b,'order','order','A',1,pid,gid,tid,40,5.20,45.20,
            '[{"menuId":"menu-1","quantity":3,"unitPrice":10},
              {"menuId":"menu-1","quantity":1,"unitPrice":10,"customizations":["ice"]}]',4,'preparing')
    returning id,updated_at into r2,stamp;
  insert into public.dining_order_items(request_id,guest_id,party_id,table_id,menu_id,quantity,unit_price,line_total,status)
    values (r2,gid,pid,tid,'menu-1',3,10,30,'preparing'),(r2,gid,pid,tid,'menu-1',1,10,10,'preparing');
  select min(id),max(id) into extra,variant from public.dining_order_items where request_id = r2;
  perform private.apply_dining_order_correction(b,r2,extra,'delete',1,stamp,'',gen_random_uuid());
  total := (private.dining_party_balance_json(pid)->>'remaining')::numeric;

  targets := jsonb_build_array(
    jsonb_build_object('request_id',r1,'order_item_id',shot,'expected_served',2,'expected_quantity',10),
    jsonb_build_object('request_id',r2,'order_item_id',extra,'expected_served',0,'expected_quantity',2));
  -- An edit to the last source, a repeated target or a different option
  -- must roll back even the first ticket and its audit.
  foreach invalid in array array[
    jsonb_set(targets,'{1,expected_quantity}','3'),
    jsonb_set(targets,'{1,expected_served}','1'),
    jsonb_build_array(targets->0,targets->0),
    jsonb_set(jsonb_set(targets,'{1,order_item_id}',to_jsonb(variant)),'{1,expected_quantity}','1')
  ] loop
    begin
      perform private.apply_dining_serve_items(b,invalid);
      raise exception 'Accepted invalid batch';
    exception when others then if sqlerrm <> 'ORDER_PROGRESS_CHANGED' then raise; end if; end;
  end loop;
  if (select served_quantity from public.dining_order_items where id=shot) <> 2
     or exists(select 1 from public.dining_order_events where request_id=r1 and next_value->>'action'='serve_all')
    then raise exception 'Partial batch committed'; end if;

  if private.apply_dining_serve_items(b,targets) is distinct from array[r1,r2] then raise exception 'Wrong tickets'; end if;
  if private.dining_request_current_summary(r1)->>'status' <> 'completed'
     or private.dining_request_current_summary(r2)->>'status' <> 'preparing'
     or (select served_quantity from public.dining_order_items where id=shot) <> 10
     or (select served_quantity from public.dining_order_items where id=extra) <> 2
     or (select served_quantity from public.dining_order_items where id=variant) <> 0
     or (select sum((next_value->>'units')::integer) from public.dining_order_events
         where request_id in (r1,r2) and next_value->>'action'='serve_all') is distinct from 10::bigint
     or (private.dining_party_balance_json(pid)->>'remaining')::numeric is distinct from total
    then raise exception 'Wrong service progress, audit or balance'; end if;
  begin
    perform private.apply_dining_serve_items(b,targets);
    raise exception 'Batch replayed';
  exception when others then if sqlerrm <> 'ORDER_PROGRESS_CHANGED' then raise; end if; end;
  select updated_at into stamp from public.dining_requests where id=r1;
  perform private.apply_dining_order_correction(b,r1,shot,'undo',1,stamp,'',gen_random_uuid());
  if private.dining_request_current_summary(r1)#>>'{items,0,servedQuantity}' <> '9'
     or private.dining_request_current_summary(r1)->>'status' <> 'preparing'
    then raise exception 'Undo Serve should undo one unit'; end if;
end $$;
set constraints all immediate;
select 'Batch serve, stale rollback, quantity adjustments, undo and audit passed' as result;
rollback;
