-- Owner-only integration test. All requests use an isolated test location.
begin;
set local role authenticated;
do $$
begin
  perform public.call_dining_server('uptown', 1);
  raise exception 'Call without a session was accepted';
exception when insufficient_privilege then
  if sqlerrm <> 'Valid QR session required' then raise; end if;
end $$;
reset role;
do $$
declare
  b text := 'call_test_' || txid_current();
  no_qr bigint;
  with_qr bigint;
  day_id bigint;
  unknown_id bigint;
  answer jsonb;
begin
  insert into public.dining_business_days(branch,business_date) values (b,current_date) returning id into day_id;
  no_qr := (public.dining_impl_configure_party_qrs(b,'{A,B}','{}',null)->>'party_id')::bigint;
  if (select count(*) from public.dining_tables where branch=b and current_party_id=no_qr) <> 2
    or exists (select 1 from public.dining_party_qrs where branch=b)
    or exists (select 1 from public.dining_qr_sessions where branch=b)
    or (select business_day_id from public.dining_parties where id=no_qr) is distinct from day_id
    then raise exception 'Incorrect QR-free seating'; end if;
  begin
    perform public.dining_impl_configure_party_qrs(b,'{B}', '{}',null);
    raise exception 'Duplicate seating allowed';
  exception when others then if sqlerrm not like '%already belongs%' then raise; end if; end;
  begin
    perform public.dining_impl_configure_party_qrs(b,'{C}',null,null);
    raise exception 'Missing QR parameter treated as direct order';
  exception when others then if sqlerrm not like 'Select between 1 and 10%' then raise; end if; end;
  begin
    perform private.queue_dining_server_call(b,41);
    raise exception 'Invalid number was accepted';
  exception when others then if sqlerrm <> 'INVALID_QR' then raise; end if; end;

  answer := private.queue_dining_server_call(b,7);
  perform private.queue_dining_server_call(b,7);
  if answer is distinct from '{"accepted":true}'::jsonb then raise exception 'Unexpected response'; end if;
  select id into strict unknown_id from public.dining_requests where branch=b and source='qr-server-call'
    and kind='service' and request_type='server' and qr_number=7 and status='new' and total=0
    and party_id is null and table_id is null and qr_session_id is null and business_day_id=day_id;
  with_qr := (public.dining_impl_configure_party_qrs(b,'{C}','{7}',null)->>'party_id')::bigint;
  perform private.queue_dining_server_call(b,7);
  perform private.queue_dining_server_call(b,7);
  if (select count(*) from public.dining_requests where branch=b) <> 2
    or not exists (select 1 from public.dining_requests where branch=b and qr_number=7
      and party_id=with_qr and table_code='C' and status='new' and qr_session_id is not null and total=0)
    or exists (select 1 from public.dining_requests where id=unknown_id and party_id is not null)
    or exists (select 1 from public.dining_guests where branch=b)
    or (private.dining_party_balance_json(with_qr)->>'total')::numeric <> 0
    then raise exception 'Wrong call routing or duplicate'; end if;

  perform public.dining_impl_close_party(b,with_qr);
  perform public.dining_impl_close_party(b,no_qr);
  if (select status from public.dining_requests where id=unknown_id) is distinct from 'new'
    or (select status from public.dining_requests where party_id=with_qr) is distinct from 'completed'
    then raise exception 'Closing an assigned table touched the wrong call'; end if;
  update public.dining_requests set status='completed' where id=unknown_id;
  if exists (select 1 from public.dining_requests where branch=b and status='new')
    then raise exception 'Call still waiting after Done'; end if;
end $$;
set constraints all immediate;
select 'QR-free seating, service calls, duplicate suppression and close passed' as result;
rollback;
