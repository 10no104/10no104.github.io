-- Both dashboard variants must retain the latest actual edit through operational updates.
begin;
do $test$
declare
  account uuid := gen_random_uuid();
  session_key uuid := gen_random_uuid();
  email_addr text := account::text || '@example.invalid';
  item jsonb;
  initial timestamptz;
  last_edit timestamptz;
  action text;
begin
  insert into auth.users(id,email,is_anonymous) values (account,email_addr,false);
  insert into admin.admin_users(user_id,email) values (account,email_addr);
  insert into auth.sessions(id,user_id) values (session_key,account);
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub',account,'session_id',session_key,'amr',jsonb_build_array(jsonb_build_object('method','password')))::text,true);

  if exists(select 1 from booking.reservations where phone_key='4165550163') then
    raise exception 'Test phone already used';
  end if;
  if booking.create_booking('downtown',jsonb_build_object('date',current_date+10,
     'name','Test Guest','phone','4165550163','people','4 guests','time','7:30 PM'),false)
     is distinct from '{"saved":true}'::jsonb then raise exception 'test booking failed'; end if;
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null,false)->'rows') x
    where x->>'phone'='4165550163';
  initial := (item->>'timestamp')::timestamptz;
  if initial is null or item->>'detailsEditedAt' is not null then raise exception 'unexpected creation stamps'; end if;
  if public.reservation_guest('edit','4165550163',item||'{"notes":"Window please"}')->>'version' is distinct from '2'
    then raise exception 'guest edit failed'; end if;
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x
    where x->>'phone'='4165550163';
  last_edit := (item->>'detailsEditedAt')::timestamptz;
  if last_edit is null or last_edit<=initial then raise exception 'guest edit missing'; end if;
  foreach action in array array['confirm','message_sent','message_replied','tables','edit','remove','restore'] loop
    if public.reservation_staff('downtown',action,item||'{"tableAssignment":"A1"}')->>'saved' is distinct from 'true'
      then raise exception 'failed action %',action; end if;
    select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null)->'rows') x
      where x->>'phone'='4165550163';
    if (item->>'detailsEditedAt')::timestamptz is distinct from last_edit
      then raise exception 'non-content change altered timestamp on %',action; end if;
  end loop;
  perform public.reservation_staff('downtown','edit',item||'{"time":"8:30 PM"}');
  select x into strict item from jsonb_array_elements(public.reservation_dashboard('downtown',null,false)->'rows') x
    where x->>'phone'='4165550163';
  if (item->>'timestamp')::timestamptz is distinct from initial
     or (item->>'detailsEditedAt')::timestamptz is null or (item->>'detailsEditedAt')::timestamptz <= last_edit
    then raise exception 'staff edit timestamps'; end if;
  if (public.reservation_guest('lookup','4165550163','{}')->0) ? 'detailsEditedAt'
    then raise exception 'staff-only data leaked to guest'; end if;
end $test$;
select 'passed' as reservation_edit_times;
rollback;
