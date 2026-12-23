-- Run as database owner. Only synthetic branches are changed, then rolled back.
begin;
set local role authenticated;
do $$
begin
  begin
    perform public.review_dining_business_day('downtown');
    raise exception 'Unverified business day review';
  exception when insufficient_privilege then null; end;
  begin
    perform public.open_dining_business_day('uptown',current_date,'[]');
    raise exception 'Unverified open';
  exception when insufficient_privilege then null; end;
  if to_regprocedure('public.close_dining_business_day(text,bigint,date,bigint[])') is not null
    or to_regprocedure('public.open_dining_business_day(text,date)') is not null
    then raise exception 'Legacy controls still exposed'; end if;
end $$;
reset role;

do $$
declare
  b text := 'day_test_' || txid_current();
  other text := b || '_other';
  today date := private.downtown_business_date(clock_timestamp());
  yesterday date := today - 1;
  day_id bigint;
  direct bigint;
  grouped bigint;
  seat bigint;
  guest uuid;
  ticket bigint;
  item bigint;
  review jsonb;
  ids bigint[];
begin
  insert into public.dining_business_days(branch,business_date) values (b,yesterday) returning id into day_id;
  direct := (public.dining_impl_configure_party_qrs(b,'{A}','{}')->>'party_id')::bigint;
  grouped := (public.dining_impl_configure_party_qrs(b,'{B,C}','{7}')->>'party_id')::bigint;
  ids := array[direct,grouped];
  perform private.apply_queen_opening(other,today,'[]');
  perform public.dining_impl_configure_party_qrs(other,'{B}','{7}');
  select id into strict seat from public.dining_tables where branch=b and table_code='B';
  insert into public.dining_guests(branch,party_id,current_table_id,display_code)
    values (b,grouped,seat,'ZQ92') returning id into guest;
  insert into public.dining_requests(branch,kind,request_type,table_code,qr_number,party_id,guest_id,table_id,
                                    subtotal,tax,total,items,item_count,status)
    values (b,'order','order','B',7,grouped,guest,seat,10,1.30,11.30,
            '[{"menuId":"menu-1","quantity":1,"unitPrice":10}]',1,'completed') returning id into ticket;
  insert into public.dining_order_items(request_id,guest_id,party_id,table_id,menu_id,quantity,unit_price,line_total,status)
    values (ticket,guest,grouped,seat,'menu-1',1,10,10,'completed') returning id into item;
  perform private.dining_record_payment(b,grouped,null,'card',gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('orderItemId',item,'amount',5)));
  review := private.queen_opening_days(b);
  if review#>>'{0,business_date}' is distinct from yesterday::text
    or review#>'{0,parties,0,tables}' is distinct from '["A"]'::jsonb
    or review#>'{0,parties,1,tables}' is distinct from '["B","C"]'::jsonb
    or (review#>>'{0,parties,1,remaining}')::numeric is distinct from 6.30
    then raise exception 'Incorrect review %',review; end if;
  begin
    perform private.apply_queen_opening(b,today,'[]');
    raise exception 'Opened without reviewing the previous day';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_TABLES_CHANGED' then raise; end if; end;
  begin
    perform private.apply_queen_opening(b,yesterday,review);
    raise exception 'Opened the wrong date';
  exception when others then if sqlerrm <> 'BUSINESS_DATE_CHANGED' then raise; end if; end;
  begin
    perform private.apply_queen_opening(other,today,review);
    raise exception 'Closed another location already open today';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_ALREADY_OPEN' then raise; end if; end;
  begin
    perform private.apply_queen_opening(b,today,jsonb_set(review,'{0,parties,1,tables}','["D"]'));
    raise exception 'Accepted a table move after review';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_TABLES_CHANGED' then raise; end if; end;
  begin
    perform private.apply_queen_opening(b,today,review);
    raise exception 'Opened with unpaid items';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_BALANCE_REMAINING' then raise; end if; end;
  if (select count(*) from public.dining_tables where branch=b and current_party_id is not null) <> 3
    or not exists (select 1 from public.dining_qr_sessions where branch=b and status='active')
    then raise exception 'Failed close released tables'; end if;
  perform private.dining_record_payment(b,grouped,null,'cash',gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('orderItemId',item,'amount',6.30)));
  begin
    perform private.apply_queen_opening(b,today,review);
    raise exception 'Accepted stale balance';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_TABLES_CHANGED' then raise; end if; end;
  review := private.queen_opening_days(b);
  -- Simulate a failure in the final open after the previous day was released.
  begin
    insert into public.dining_business_days(branch,business_date,status,closed_at)
      values (b,today,'CLOSED',clock_timestamp());
    perform private.apply_queen_opening(b,today,review);
    raise exception 'Reopened a closed date';
  exception when others then if sqlerrm <> 'BUSINESS_DATE_CHANGED' then raise; end if; end;
  if private.queen_opening_days(b) is distinct from review
    or not exists (select 1 from public.dining_qr_sessions where branch=b and status='active')
    then raise exception 'Failed opening committed partial closure'; end if;
  perform private.apply_queen_opening(b,today,review);
  if exists (select 1 from public.dining_party_tables where party_id=any(ids) and left_at is null)
    or exists (select 1 from public.dining_tables where branch=b and (current_party_id is not null or qr_number is not null))
    or exists (select 1 from public.dining_qr_sessions where branch=b and status='active')
    or exists (select 1 from public.dining_party_qrs where branch=b and released_at is null)
    or (select status from public.dining_business_days where id=day_id) <> 'CLOSED'
    or (select status from public.dining_guests where id=guest) <> 'EXPIRED'
    or (select sum(amount) from public.dining_payments where business_day_id=day_id) <> 11.30
    or (select business_day_id from public.dining_requests where id=ticket) <> day_id
    or not exists (select 1 from public.dining_qr_sessions where branch=other and status='active')
    then raise exception 'Incorrect release, bill history or branch isolation'; end if;
  begin
    perform private.apply_queen_opening(b,today,review);
    raise exception 'Duplicate opening accepted';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_ALREADY_OPEN' then raise; end if; end;
  review := private.queen_business_day(b,false);
  if review->>'active_party_count' is distinct from '0' or review->>'can_seat' is distinct from 'true'
    or review->>'business_date' is distinct from today::text then raise exception 'Incorrect opening %',review; end if;
end $$;
set constraints all immediate;
select 'Reviewed opening, balance checks, atomic rollback and branch isolation passed' as result;
rollback;
