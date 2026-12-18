-- Run inside a rollback transaction. No notifications or test bookings remain.
begin;
insert into auth.users(id,email,is_anonymous) values
  ('a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7a','reservation-qa@example.invalid',false);
insert into admin.admin_users(user_id,email) values
  ('a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7a','reservation-qa@example.invalid') on conflict do nothing;
insert into auth.sessions(id,user_id) values
  ('a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7b','a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7a');
set local role anon;
do $$
declare
  p jsonb := jsonb_build_object('branch','downtown','name','Reservation QA','date',current_date+10,
    'time','12:30 AM','people','4 guests','status','active','tableAssignment','A1','notes','testing');
  item jsonb;
begin
  begin
    perform public.reservation_dashboard('downtown',null);
    raise exception 'anonymous dashboard access';
  exception when insufficient_privilege then null; end;
  begin
    perform public.reservation_staff('downtown','create',p);
    raise exception 'anonymous staff write';
  exception when insufficient_privilege then null; end;
  if public.reservation_guest('create','4165550198',p)<>'{"saved":true}'::jsonb then raise exception 'create'; end if;
  if public.reservation_guest('create','+1 (416) 555-0198',p)<>'{"duplicate":true}'::jsonb then raise exception 'dedup'; end if;
  item := public.reservation_guest('lookup','4165550198','{}')->0;
  if item->>'time' is distinct from '12:30 AM' or item->>'status'<>'pending' or item?'tableAssignment' then raise exception 'lookup'; end if;
  if public.reservation_guest('cancel','4165550199',item)->>'error' is distinct from 'changed' then raise exception 'wrong phone'; end if;
  if public.reservation_guest('edit','4165550198',item||'{"time":"8:30 PM","notes":"new"}')->>'version' is distinct from '2' then raise exception 'edit'; end if;
  if public.reservation_guest('cancel','4165550198',item)->>'error' is distinct from 'changed' then raise exception 'stale'; end if;
end $$;
set local role authenticated;
set local request.jwt.claims='{"sub":"a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7a","session_id":"a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7b","amr":[{"method":"otp"}]}';
do $$ begin
  if booking.can_manage('uptown') or booking.can_manage('downtown') then raise exception 'unregistered PIN session'; end if;
end $$;
reset role;
insert into private.dining_staff_pin_credentials(id,auth_user_id,label,pin_hash,branches,role_name,active)
  overriding system value values (-7719,'a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7a','Reservation QA','$2-test-only',array['downtown'],'floor',true);
insert into admin.dining_staff_sessions(auth_user_id,auth_session_id,credential_id,branches,role_name,expires_at)
  values ('a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7a','a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7b',-7719,array['downtown'],'floor',now()+interval '1 hour');
set local role authenticated;
do $$ begin
  if booking.can_manage('uptown') or not booking.can_manage('downtown') then raise exception 'PIN branch permissions'; end if;
  begin
    perform public.reservation_dashboard('uptown',null);
    raise exception 'cross-branch PIN dashboard';
  exception when insufficient_privilege then null; end;
  if public.reservation_staff('downtown','create',jsonb_build_object(
    'date',current_date+1,'name','Staff QA','phone','4165550186','people','2 guests','time','7:30 PM'
  ))->>'saved' is distinct from 'true' then raise exception 'PIN quick add'; end if;
end $$;
reset role;
update admin.dining_staff_sessions set revoked_at=now() where credential_id=-7719;
set local role authenticated;
do $$ begin
  if booking.can_manage('downtown') then raise exception 'revoked session'; end if;
end $$;
set local request.jwt.claims='{"sub":"a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7a","session_id":"a7af2c0f-f6c9-4d3e-a9f1-2614cf944f7b","amr":[{"method":"password"}]}';
do $$
declare
  item jsonb;
  op text;
  rev bigint;
begin
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null,false)->'rows') x
    where x->>'name'='Staff QA';
  if item->>'phoneBooking' is distinct from 'true' then raise exception 'staff booking source'; end if;
  if public.reservation_staff('downtown','message_sent',item)->>'error' is distinct from 'changed'
    then raise exception 'phone status must stay fixed'; end if;
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x where x->>'name'='Reservation QA';
  if item->>'messageSent' is distinct from 'false' or item->>'phoneBooking' is distinct from 'false'
    then raise exception 'new online booking'; end if;
  if public.reservation_staff('downtown','message_sent',item)->>'saved' is distinct from 'true'
    then raise exception 'mark sent'; end if;
  if public.reservation_staff('downtown','message_replied',item)->>'error' is distinct from 'changed'
    then raise exception 'stale contact update'; end if;
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null,false)->'rows') x where x->>'name'='Reservation QA';
  if item->>'messageSent' is distinct from 'true' or item->>'replied' is distinct from 'false' then raise exception 'waiting'; end if;
  perform public.reservation_staff('downtown','message_replied',item);
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x where x->>'name'='Reservation QA';
  if item->>'replied' is distinct from 'true' then raise exception 'reply received'; end if;
  perform public.reservation_staff('downtown','message_unsent',item);
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x where x->>'name'='Reservation QA';
  if item->>'replied' is distinct from 'false' or item->>'messageSent' is distinct from 'false'
    then raise exception 'undo sent'; end if;
  if item->'previous'->>'notes' is distinct from 'testing' or item->>'alertType'<>'updated' or item->>'tableAssignment'<>'' then raise exception 'alert'; end if;
  if public.reservation_staff('uptown','remove',item)->>'error' is distinct from 'changed' then raise exception 'wrong branch'; end if;
  foreach op in array array['confirm','reply','tables','edit','remove','restore'] loop
    if public.reservation_staff('downtown',op,item||'{"tableAssignment":"A1, A2"}')->>'saved' is distinct from 'true' then raise exception 'failed %',op; end if;
    item := jsonb_set(item,'{version}',to_jsonb((item->>'version')::integer+1));
  end loop;
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x where x->>'name'='Reservation QA';
  if item->>'replied'<>'true' or item->>'tableAssignment'<>'A1, A2' then raise exception 'independent fields'; end if;
  perform public.reservation_staff('downtown','edit',item||'{"time":"9:00 PM"}');
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x where x->>'name'='Reservation QA';
  if item->>'replied' is distinct from 'false' or item->>'messageSent' is distinct from 'false'
    then raise exception 'time change requires fresh confirmation'; end if;
  if public.reservation_guest('cancel','4165550198',item)->>'status' is distinct from 'removed' then raise exception 'cancel'; end if;
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x where x->>'name'='Reservation QA';
  if item->>'alertType'<>'canceled' or item->>'replied'<>'false' then raise exception 'cancel alert'; end if;
  perform public.reservation_staff('downtown','confirm',item);
  if public.reservation_guest('lookup','4165550198','{}')->0->>'status'<>'removed' then raise exception 'reactivated'; end if;
  rev := (public.reservation_dashboard('downtown',null)->>'revision')::bigint;
  if public.reservation_dashboard('downtown',rev) is not null then raise exception 'revision'; end if;
end $$;
reset role;
select 'passed' as reservation_checks;
rollback;
