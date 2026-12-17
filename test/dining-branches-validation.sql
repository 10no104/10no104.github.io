-- Run as one transaction after branch_dining_rollout. No test orders persist.
begin;
set local lock_timeout = '2s';
do $$
declare
  loc text;
  free_qr integer;
  party_id_new bigint;
  guest jsonb;
  request_row public.dining_requests;
  bill jsonb;
  item_id bigint;
  amount numeric;
  order_items jsonb;
begin
  select n into strict free_qr from generate_series(40, 1, -1) n where
    not exists (select 1 from public.dining_party_qrs where qr_number=n and released_at is null)
    and not exists (select 1 from public.dining_qr_sessions where qr_number=n and status='active')
    limit 1;

  -- Keep both branches on the same QR until both bills are verified.
  foreach loc in array array['downtown','uptown'] loop
    party_id_new := (public.dining_impl_configure_party_qrs(
      loc, array['QA-'||txid_current()], array[free_qr], null
    )->>'party_id')::bigint;
    guest := public.dining_impl_resolve_guest(loc,free_qr,null,'{}'::jsonb,'/'||loc||'/order/');
    if (guest->>'party_id')::bigint is distinct from party_id_new then
      raise exception 'Wrong party for %', loc;
    end if;
    select private.normalize_dining_order_items(loc, jsonb_build_array(
      jsonb_build_object('menuId','menu-'||id,'quantity',1)
    )) into strict order_items from public.menu_items
      where branches in ('both',loc) and is_available and price > 0 order by id limit 1;
    select * into strict request_row from public.dining_impl_submit_request(
      loc, free_qr, (guest->>'guest_id')::uuid, 'order', 'order', 'Rollback test', order_items
    );
    if request_row.business_day_id is distinct from
        (public.dining_impl_get_current_business_day(loc)->>'id')::bigint then
      raise exception 'Wrong business day for %',loc;
    end if;
    select id, payable_total into strict item_id, amount from public.dining_order_items
      where request_id=request_row.id and party_id=party_id_new;
    bill := public.dining_impl_lookup_guest_bill(loc,(guest->>'guest_id')::uuid,null);
    if (bill->>'remaining')::numeric is distinct from amount or amount <= 0 then
      raise exception 'Wrong guest bill for %',loc;
    end if;
    perform private.dining_record_payment(loc,party_id_new,(guest->>'guest_id')::uuid,'cash',
      gen_random_uuid(),jsonb_build_array(jsonb_build_object('orderItemId',item_id,'amount',amount)));
    if (private.dining_party_balance_json(party_id_new)->>'remaining')::numeric is distinct from 0 then
      raise exception 'Wrong paid balance for %',loc;
    end if;
  end loop;
  foreach loc in array array['downtown','uptown'] loop
    select party_id into strict party_id_new from public.dining_party_qrs
      where branch=loc and qr_number=free_qr and released_at is null;
    perform public.dining_impl_close_party(loc,party_id_new,'Rollback test');
  end loop;
end;
$$;
rollback;
