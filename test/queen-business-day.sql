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
    perform public.open_dining_business_day('uptown',current_date);
    raise exception 'Unverified open';
  exception when insufficient_privilege then null; end;
  begin
    perform public.close_dining_business_day('downtown',-1,current_date,'{}');
    raise exception 'Unverified close';
  exception when insufficient_privilege then null; end;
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
  perform private.apply_queen_business_day(other,'open',today,null,null);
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
  review := private.queen_business_day(b,true);
  if review->>'business_date' <> yesterday::text or (review->>'can_seat')::boolean
    or review->'party_ids' is distinct from to_jsonb(ids)
    or review->>'table_count' is distinct from '3'
    or review->'unpaid' is distinct from '[{"tables":["B","C"],"remaining":6.30}]'::jsonb
    then raise exception 'Incorrect review %',review; end if;
  begin
    perform private.apply_queen_business_day(b,'open',today,null,null);
    raise exception 'Opened before closing yesterday';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_ALREADY_OPEN' then raise; end if; end;
  begin
    perform private.apply_queen_business_day(b,'close',today,day_id,ids);
    raise exception 'Closed the wrong date';
  exception when others then if sqlerrm <> 'BUSINESS_DATE_CHANGED' then raise; end if; end;
  begin
    perform private.apply_queen_business_day(other,'close',yesterday,day_id,ids);
    raise exception 'Closed another location';
  exception when others then if sqlerrm <> 'BUSINESS_DATE_CHANGED' then raise; end if; end;
  begin
    perform private.apply_queen_business_day(b,'close',yesterday,day_id,array[direct]);
    raise exception 'Accepted stale table list';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_TABLES_CHANGED' then raise; end if; end;
  begin
    perform private.apply_queen_business_day(b,'close',yesterday,day_id,ids);
    raise exception 'Closed with unpaid items';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_BALANCE_REMAINING' then raise; end if; end;
  if (select count(*) from public.dining_tables where branch=b and current_party_id is not null) <> 3
    or not exists (select 1 from public.dining_qr_sessions where branch=b and status='active')
    then raise exception 'Failed close released tables'; end if;
  perform private.dining_record_payment(b,grouped,null,'cash',gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('orderItemId',item,'amount',6.30)));
  perform private.apply_queen_business_day(b,'close',yesterday,day_id,ids);
  if exists (select 1 from public.dining_party_tables where party_id=any(ids) and left_at is null)
    or exists (select 1 from public.dining_tables where branch=b and (current_party_id is not null or qr_number is not null))
    or exists (select 1 from public.dining_qr_sessions where branch=b and status='active')
    or exists (select 1 from public.dining_party_qrs where branch=b and released_at is null)
    or (select status from public.dining_guests where id=guest) <> 'EXPIRED'
    or (select sum(amount) from public.dining_payments where business_day_id=day_id) <> 11.30
    or (select business_day_id from public.dining_requests where id=ticket) <> day_id
    or not exists (select 1 from public.dining_qr_sessions where branch=other and status='active')
    then raise exception 'Incorrect release, bill history or branch isolation'; end if;
  begin
    perform public.dining_impl_configure_party_qrs(b,'{A}','{}');
    raise exception 'Seated before opening';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_NOT_OPEN' then raise; end if; end;
  begin
    perform private.apply_queen_business_day(b,'open',yesterday,null,null);
    raise exception 'Opened wrong business date';
  exception when others then if sqlerrm <> 'BUSINESS_DATE_CHANGED' then raise; end if; end;
  begin
    insert into public.dining_qr_sessions(branch,qr_number,table_code) values (b,8,'A');
    perform private.apply_queen_business_day(b,'open',today,null,null);
    raise exception 'Opened with active QR session';
  exception when others then if sqlerrm <> 'BUSINESS_DAY_TABLES_ACTIVE' then raise; end if; end;
  day_id := (private.apply_queen_business_day(b,'open',today,null,null)->>'id')::bigint;
  review := private.queen_business_day(b,true);
  if review->>'table_count' is distinct from '0' or review->>'can_seat' is distinct from 'true'
    or review->>'business_date' is distinct from today::text then raise exception 'Incorrect opening %',review; end if;
  perform private.apply_queen_business_day(b,'close',today,day_id,'{}');
  begin
    perform private.apply_queen_business_day(b,'open',today,null,null);
    raise exception 'Reopened a closed business date';
  exception when others then if sqlerrm <> 'BUSINESS_DATE_CHANGED' then raise; end if; end;
end $$;
set constraints all immediate;
select 'Business date, unpaid bills, stale reviews, branch isolation, close and open passed' as result;
rollback;
