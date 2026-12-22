-- Run as database owner. No existing party, staff session or payment is used.
begin;
set local role authenticated;
do $$
begin
  perform public.correct_dining_order('uptown',-1,-1,'delete',1,now(),'',gen_random_uuid());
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
  pay_id bigint;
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
  -- Collect two shares from one line, with a personal item on only one bill.
  -- Roll back this subtransaction before using the same fixtures for service corrections.
  begin
    perform private.dining_record_payment(b,pid,null,'cashier',gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('orderItemId',a,'amount',16.95),
                        jsonb_build_object('orderItemId',c,'amount',11.30)));
    if (private.dining_party_balance_json(pid)->>'remaining')::numeric <> 16.95 then raise exception 'Wrong balance after first payment'; end if;
    begin
      perform private.apply_dining_order_correction(b,rid,a,'void',1,stamp,'test',gen_random_uuid());
      raise exception 'Voided a partially paid item';
    exception when others then if sqlerrm <> 'PAID_ORDER_ITEM_LOCKED' then raise; end if; end;
    perform private.dining_record_payment(b,pid,null,'cashier',gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('orderItemId',a,'amount',16.95)));
    if (private.dining_party_balance_json(pid)->>'remaining')::numeric <> 0 then raise exception 'Wrong final split balance'; end if;
    raise exception 'Rollback split';
  exception when others then if sqlerrm <> 'Rollback split' then raise; end if; end;
  begin
    perform private.apply_dining_order_correction(b,rid,a,'delete',3,stamp,'',gen_random_uuid());
    raise exception 'Deleted served units';
  exception when others then if sqlerrm <> 'ORDER_PROGRESS_CHANGED' then raise; end if; end;
  begin
    perform private.apply_dining_order_correction(b,rid,a,'void',2,stamp,'test',gen_random_uuid());
    raise exception 'Voided pending units';
  exception when others then if sqlerrm <> 'ORDER_PROGRESS_CHANGED' then raise; end if; end;
  begin
    perform private.apply_dining_order_correction(b,rid,a,'void',1,stamp,'',gen_random_uuid());
    raise exception 'No reason';
  exception when others then if sqlerrm <> 'VOID_REASON_REQUIRED' then raise; end if; end;
  begin
    perform private.apply_dining_order_correction(b,rid,a,'undo',1,stamp - interval '1 second','',gen_random_uuid());
    raise exception 'Stale revision accepted';
  exception when others then if sqlerrm <> 'ORDER_PROGRESS_CHANGED' then raise; end if; end;

  perform private.apply_dining_order_correction(b,rid,a,'delete',1,stamp,'',token);
  perform private.apply_dining_order_correction(b,rid,a,'delete',1,stamp,'',token);
  snapshot := private.dining_request_current_summary(rid);
  if (snapshot->>'total')::numeric <> 33.90 or snapshot#>>'{items,0,servedQuantity}' <> '1' then raise exception 'Delete mismatch %',snapshot; end if;
  perform private.apply_dining_order_correction(b,rid,a,'void',1,stamp,'test',gen_random_uuid());
  snapshot := private.dining_request_current_summary(rid);
  if (snapshot->>'total')::numeric <> 22.60 or snapshot#>>'{items,0,servedQuantity}' <> '0' or snapshot#>>'{items,0,quantity}' <> '1'
    then raise exception 'Void mismatch %',snapshot; end if;
  perform private.apply_dining_order_correction(b,rid,c,'undo',1,stamp,'',gen_random_uuid());
  if private.dining_request_current_summary(rid)#>>'{items,1,servedQuantity}' <> '1' then raise exception 'Undo mismatch'; end if;
  -- Restore a fully served ticket and undo only one unit on one line.
  update public.dining_order_items set served_quantity = case when id=a then 1 else 2 end where request_id=rid;
  perform private.refresh_dining_service(rid);
  if private.dining_request_current_summary(rid)->>'status' <> 'completed' then raise exception 'Expected completed'; end if;
  perform private.apply_dining_order_correction(b,rid,c,'undo',1,stamp,'',gen_random_uuid());
  snapshot := private.dining_request_current_summary(rid);
  if snapshot->>'status' <> 'preparing' or snapshot#>>'{items,0,servedQuantity}' <> '1'
    or snapshot#>>'{items,1,servedQuantity}' <> '1' or (snapshot->>'total')::numeric <> 22.60
    then raise exception 'Wrong items undone %',snapshot; end if;
  perform private.apply_dining_order_correction(b,rid,c,'delete',1,stamp,'',gen_random_uuid());
  if private.dining_request_current_summary(rid)->>'status' <> 'completed' then raise exception 'Should complete after pending deletion'; end if;
  perform private.apply_dining_order_correction(b,rid,a,'void',1,stamp,'test',gen_random_uuid());
  perform private.apply_dining_order_correction(b,rid,null,'reopen',1,stamp,'',gen_random_uuid());
  snapshot := private.dining_request_current_summary(rid);
  if snapshot->>'status' <> 'new' or snapshot#>>'{items,0,quantity}' <> '0' or snapshot#>>'{items,1,servedQuantity}' <> '0'
    or (private.dining_party_balance_json(pid)->>'total')::numeric <> 5.65 then raise exception 'Reopen mismatch %',snapshot; end if;
  begin
    insert into public.dining_payments(branch,business_day_id,party_id,amount,idempotency_key,request_payload)
      values(b,day_id,pid,1,gen_random_uuid(),'{}') returning id into pay_id;
    insert into public.dining_payment_allocations(payment_id,order_item_id,amount) values(pay_id,c,1);
    perform private.apply_dining_order_correction(b,rid,c,'delete',1,stamp,'',gen_random_uuid());
    raise exception 'Removed partially paid item';
  exception when others then if sqlerrm <> 'PAID_ORDER_ITEM_LOCKED' then raise; end if; end;
  perform private.apply_dining_order_correction(b,rid,c,'delete',1,stamp,'',gen_random_uuid());
  if private.dining_request_current_summary(rid)->>'status' <> 'canceled'
    or (private.dining_party_balance_json(pid)->>'remaining')::numeric <> 0
    or (select count(*) from public.dining_order_item_adjustments where party_id=pid) <> 5
    or (select count(*) from public.dining_order_events where request_id=rid and next_value ? 'action') <> 8
    then raise exception 'Wrong final status, balance or audit'; end if;
end $$;
set constraints all immediate;
select 'order correction checks passed' as result;
rollback;
