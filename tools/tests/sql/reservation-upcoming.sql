-- Run against a test database with the booking migrations applied.
begin;
do $$
declare
  sample jsonb := jsonb_build_object(
    'date', (now() at time zone 'America/Toronto')::date + 10,
    'time', '7:00 PM', 'people', '4 guests', 'name', 'Jamie Lee',
    'phone', '416-555-0137', 'upcoming_check', 'ask'
  );
  other jsonb := sample || jsonb_build_object(
    'date', (now() at time zone 'America/Toronto')::date + 20,
    'time', '12:30 AM', 'people', '2 guests', 'name', ' JAMIE   lee ', 'phone', '+1 (416) 555-0137'
  );
begin
  if booking.create_booking('downtown',sample,false) <> '{"saved":true}'::jsonb
    then raise exception 'first request'; end if;
  if booking.create_booking('uptown',other,false) <> '{"upcoming":true}'::jsonb
    then raise exception 'future request across branches'; end if;
  if booking.create_booking('downtown',sample || '{"people":"5 guests"}',false) <> '{"upcoming":true}'::jsonb
    then raise exception 'same time, different party size'; end if;
  if (select count(*) from booking.reservations where phone_key='4165550137') <> 1
    then raise exception 'warning must not save anything'; end if;
  if booking.create_booking('uptown',other || '{"upcoming_check":"continue"}',false) <> '{"saved":true}'::jsonb
    then raise exception 'explicit continuation'; end if;
  if booking.create_booking('downtown',sample,false) <> '{"duplicate":true}'::jsonb
    or booking.create_booking('downtown',sample || '{"upcoming_check":"continue"}',false) <> '{"duplicate":true}'::jsonb
    then raise exception 'exact duplicate'; end if;
  if booking.create_booking('downtown',sample || '{"phone":"416-555-0138"}',false) <> '{"saved":true}'::jsonb
    or booking.create_booking('downtown',sample || '{"name":"Alex Lee"}',false) <> '{"saved":true}'::jsonb
    then raise exception 'matching only one field'; end if;
  if booking.create_booking('downtown',sample || '{"time":"8:00 PM"}',false) <> '{"error":"booking_limit"}'::jsonb
    then raise exception 'rate limit retained'; end if;
  if booking.create_booking('uptown',sample || '{"time":"9:00 PM"}',true) <> '{"saved":true}'::jsonb
    then raise exception 'staff entry unaffected'; end if;

  update booking.reservations set status='removed' where phone_key='4165550138';
  insert into booking.reservations(branch, booking_date, slot, guests, guest_name, phone, status, alert_status)
    values ('uptown',current_date - 2,'19:00',2,'Jamie Lee','4165550138','active','confirmed');
  if booking.create_booking('downtown',sample || '{"phone":"416-555-0138"}',false) <> '{"saved":true}'::jsonb
    then raise exception 'canceled and past bookings'; end if;
end $$;
rollback;
