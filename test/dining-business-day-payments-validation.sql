-- Run after dining_business_day_payments. All test data rolls back.
begin;

do $test$
declare
  test_branch text := 'codex-ledger-test';
  day_result jsonb;
  test_day_id bigint;
  duplicate_blocked boolean := false;
  party_result jsonb;
  test_party_id bigint;
  test_table_id bigint;
  test_guest_id uuid;
  request_row public.dining_requests;
  test_item_id bigint;
  balance jsonb;
  replay jsonb;
  close_blocked boolean := false;
  overpay_blocked boolean := false;
  negative_blocked boolean := false;
  conflict_blocked boolean := false;
begin
  day_result := public.dining_impl_open_business_day(test_branch, date '2026-08-11');
  test_day_id := (day_result->>'id')::bigint;

  begin
    perform public.dining_impl_open_business_day(test_branch, date '2026-08-12');
  exception when unique_violation then duplicate_blocked := true; end;
  if not duplicate_blocked then raise exception 'duplicate Business Day OPEN was allowed'; end if;

  update public.dining_business_days
     set opened_at = now() - interval '14 hours'
   where id = test_day_id;
  if (public.dining_impl_get_current_business_day(test_branch)->>'id')::bigint <> test_day_id then
    raise exception 'Business Day changed across simulated midnight';
  end if;

  party_result := public.dining_impl_configure_party_qrs(
    test_branch, array['CODEX-PAY'], array[10], null
  );
  test_party_id := (party_result->>'party_id')::bigint;
  if (select party.business_day_id from public.dining_parties as party where party.id=test_party_id) <> test_day_id then
    raise exception 'Party Business Day assignment failed';
  end if;

  select dining_table.id into test_table_id
  from public.dining_tables as dining_table
  where dining_table.branch=test_branch and dining_table.table_code='CODEX-PAY';

  insert into public.dining_guests(
    branch,display_code,party_id,current_table_id,device_info,current_page
  ) values (
    test_branch,'TX99',test_party_id,test_table_id,'{"test":true}'::jsonb,'/test'
  ) returning id into test_guest_id;

  select * into request_row
  from public.dining_impl_submit_request(
    test_branch,10,test_guest_id,'order','order','ledger-test',
    '[{"menuId":"ledger-test-item","nameKo":"테스트","nameEn":"Ledger Test","quantity":1,"unitPrice":10.00}]'::jsonb
  );

  select item.id into test_item_id
  from public.dining_order_items as item
  where item.request_id=request_row.id;

  if request_row.business_day_id <> test_day_id then raise exception 'Request Business Day assignment failed'; end if;
  if (select item.business_day_id from public.dining_order_items as item where item.id=test_item_id) <> test_day_id then
    raise exception 'Order Item Business Day assignment failed';
  end if;
  if (select item.payable_total from public.dining_order_items as item where item.id=test_item_id) <> 11.30 then
    raise exception 'Order Item tax-inclusive payable total is wrong';
  end if;

  perform private.dining_record_payment(
    test_branch,test_party_id,test_guest_id,'cash',
    '10000000-0000-4000-8000-000000000001'::uuid,
    jsonb_build_array(jsonb_build_object('orderItemId',test_item_id,'amount',3.00))
  );
  perform private.dining_record_payment(
    test_branch,test_party_id,null,'card',
    '10000000-0000-4000-8000-000000000002'::uuid,
    jsonb_build_array(jsonb_build_object('orderItemId',test_item_id,'amount',4.00))
  );
  balance := private.dining_party_balance_json(test_party_id);
  if (balance->>'total')::numeric <> 11.30
     or (balance->>'paid')::numeric <> 7.00
     or (balance->>'remaining')::numeric <> 4.30 then
    raise exception 'Partial/split balance is wrong: %',balance;
  end if;

  replay := private.dining_record_payment(
    test_branch,test_party_id,test_guest_id,'cash',
    '10000000-0000-4000-8000-000000000001'::uuid,
    jsonb_build_array(jsonb_build_object('orderItemId',test_item_id,'amount',3.00))
  );
  if coalesce((replay->>'idempotent_replay')::boolean,false) is not true
     or (select count(*) from public.dining_payments as payment where payment.party_id=test_party_id) <> 2 then
    raise exception 'Idempotent payment replay failed';
  end if;

  begin
    perform private.dining_record_payment(
      test_branch,test_party_id,test_guest_id,'cash',
      '10000000-0000-4000-8000-000000000001'::uuid,
      jsonb_build_array(jsonb_build_object('orderItemId',test_item_id,'amount',1.00))
    );
  exception when unique_violation then conflict_blocked := true; end;
  if not conflict_blocked then raise exception 'Idempotency conflict was allowed'; end if;

  begin
    perform private.dining_record_payment(
      test_branch,test_party_id,test_guest_id,'cash',
      '10000000-0000-4000-8000-000000000003'::uuid,
      jsonb_build_array(jsonb_build_object('orderItemId',test_item_id,'amount',-1.00))
    );
  exception when others then negative_blocked := true; end;
  if not negative_blocked then raise exception 'Negative allocation was allowed'; end if;

  begin
    perform private.dining_record_payment(
      test_branch,test_party_id,test_guest_id,'cash',
      '10000000-0000-4000-8000-000000000004'::uuid,
      jsonb_build_array(jsonb_build_object('orderItemId',test_item_id,'amount',4.31))
    );
  exception when check_violation then overpay_blocked := true; end;
  if not overpay_blocked then raise exception 'Over-allocation was allowed'; end if;

  begin
    perform public.dining_impl_close_party(test_branch,test_party_id,'test-close');
  exception when check_violation then close_blocked := true; end;
  if not close_blocked then raise exception 'Party with remaining balance closed'; end if;

  perform private.dining_record_payment(
    test_branch,test_party_id,null,'cashier',
    '10000000-0000-4000-8000-000000000005'::uuid,
    jsonb_build_array(jsonb_build_object('orderItemId',test_item_id,'amount',4.30))
  );
  balance := private.dining_party_balance_json(test_party_id);
  if (balance->>'remaining')::numeric <> 0 then raise exception 'Full payment did not clear balance'; end if;

  perform public.dining_impl_close_party(test_branch,test_party_id,'test-paid-close');
  if exists (
    select 1 from public.dining_party_qrs as party_qr
    where party_qr.party_id=test_party_id and party_qr.released_at is null
  ) then raise exception 'QR was not released'; end if;
  if exists (
    select 1 from public.dining_tables as dining_table
    where dining_table.id=test_table_id and dining_table.current_party_id is not null
  ) then raise exception 'Table was not released'; end if;
  if (select guest.status from public.dining_guests as guest where guest.id=test_guest_id) = 'PAID' then
    raise exception 'Party Close arbitrarily marked Guest PAID';
  end if;

  perform public.dining_impl_close_business_day(test_branch,test_day_id);
end;
$test$;

set constraints all immediate;

set local role authenticated;
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'role','authenticated',
    'sub','00000000-0000-4000-8000-000000000001',
    'is_anonymous',true
  )::text,
  true
);

do $security$
declare
  denied boolean;
begin
  denied := false;
  begin perform public.get_current_dining_business_day('codex-ledger-test');
  exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'Anonymous Guest reached Business Day RPC'; end if;

  denied := false;
  begin perform public.get_dining_party_balance('codex-ledger-test', -1);
  exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'Anonymous Guest reached Party balance RPC'; end if;

  denied := false;
  begin
    perform public.record_dining_payment(
      'codex-ledger-test',-1,null,'cashier',
      '20000000-0000-4000-8000-000000000001'::uuid,
      '[]'::jsonb
    );
  exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'Anonymous Guest reached Payment RPC'; end if;

  denied := false;
  begin perform 1 from public.dining_payments;
  exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'Authenticated role received direct Payment table access'; end if;
end;
$security$;

reset role;

select jsonb_build_object(
  'result','ROLLBACK_LEDGER_TEST_PASS',
  'business_day_open',true,
  'duplicate_open_blocked',true,
  'midnight_continuity',true,
  'party_business_day',true,
  'partial_payment',true,
  'split_payment',true,
  'negative_blocked',true,
  'overpay_blocked',true,
  'idempotency',true,
  'guest_payment_rpc_denied',true,
  'direct_table_access_denied',true,
  'remaining_close_blocked',true,
  'paid_close_released',true
) as result;

rollback;
