-- Only new reservations have a known initial sending state. Existing replies
-- are authoritative, but an old unanswered record contains no sending history.
alter table booking.reservations add column message_sent boolean;
alter table booking.reservations alter column message_sent set default false;

-- Online submission tracking was introduced after the legacy import.
-- A missing source on an old record is not evidence of a staff booking.
create function booking.is_phone_booking(r booking.reservations) returns boolean
language sql stable set search_path = '' as $$
  select not r.submitted_online and r.legacy_row is null
    and r.created_at >= timestamptz '2026-12-18 07:13:58+00'
$$;
revoke all on function booking.is_phone_booking(booking.reservations) from public,anon,authenticated;

-- A guest's edit requires a new confirmation. Staff changes to the date,
-- time or party size also invalidate the old confirmation, unlike table assignments.
create function booking.reset_contact() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status <> 'removed' and (
    (new.booking_date,new.slot,new.guests,new.guest_name,new.phone)
      is distinct from (old.booking_date,old.slot,old.guests,old.guest_name,old.phone)
    or (new.alert_type='updated' and new.notes is distinct from old.notes)
  ) then
    new.message_sent := false;
    new.replied := false;
  end if;
  return new;
end
$$;
revoke all on function booking.reset_contact() from public,anon,authenticated;
create trigger reservation_reset_contact before update of booking_date,slot,guests,guest_name,phone,notes
  on booking.reservations for each row execute function booking.reset_contact();

create or replace function booking.staff(p_branch text,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r booking.reservations;
  tables text[];
begin
  if booking.can_manage(p_branch) is not true then raise insufficient_privilege; end if;
  if p_action='create' then return booking.create_booking(p_branch,p_data,true); end if;
  if p_action='expire' then
    -- Queen's one-hour grace period is measured in Toronto time on the server.
    update booking.reservations set status='removed',review_reason=null,alert_type='',alert_status='confirmed',previous_details=null
    where branch=p_branch and status<>'removed' and
      (booking_date+slot) at time zone 'America/Toronto' <= now() - interval '1 hour';
    return jsonb_build_object('changed',found);
  end if;
  select * into r from booking.reservations where id=(p_data->>'id')::uuid and branch=p_branch
    and version=(p_data->>'version')::int for update;
  if not found then return '{"error":"changed"}'; end if;
  if r.review_reason is not null then
    if p_action='release' then
      update booking.reservations set review_reason=null,alert_type='new',alert_status='pending',
        previous_details=null where id=r.id;
    elsif p_action='remove' then
      update booking.reservations set review_reason=null,status='removed',previous_details=null where id=r.id;
    else return '{"error":"changed"}'; end if;
  elsif p_action in ('message_unsent','message_sent','message_replied','reply') then
    if r.status='removed' or booking.is_phone_booking(r) then return '{"error":"changed"}'; end if;
    -- Keep the old toggle working for dashboards still open during deployment.
    update booking.reservations set
      message_sent=p_action<>'message_unsent',
      replied=case when p_action='reply' then not replied else p_action='message_replied' end
    where id=r.id;
  elsif p_action='tables' and r.status<>'removed' then
    tables := string_to_array(coalesce(p_data->>'tableAssignment',''),', ');
    if not (tables <@ (select table_options from booking.branches where branch=p_branch))
       or cardinality(tables)>50 then raise exception 'invalid_tables'; end if;
    update booking.reservations set table_assignment=coalesce(array_to_string(tables,', '),'') where id=r.id;
  else
    if p_action='edit' then
      r := booking.form_values(p_data,true,r);
      if r.status<>'removed' then r.status := 'active'; end if;
    elsif p_action='confirm' and r.alert_status='pending' then
      if r.status<>'removed' then r.status := 'active'; end if;
    elsif p_action='remove' and r.status<>'removed' then r.status := 'removed';
    elsif p_action='restore' and r.status='removed' and r.booking_date is not null then r.status := 'active';
    else return '{"error":"changed"}'; end if;
    update booking.reservations set booking_date=r.booking_date,slot=r.slot,guests=r.guests,notes=r.notes,
      status=r.status,alert_status='confirmed',alert_type='',previous_details=null where id=r.id;
  end if;
  return '{"saved":true}';
exception when unique_violation then return '{"error":"duplicate"}';
end
$$;

create or replace function booking.dashboard(p_branch text,p_revision bigint,p_include_history boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  manager boolean := booking.can_manage(p_branch);
  b booking.branches;
begin
  if not coalesce(manager,false) and not
      (admin.king_ref_request_has_permission('calendar') or admin.king_ref_request_has_permission('schedule'))
  then raise insufficient_privilege; end if;
  select * into strict b from booking.branches where branch=p_branch;
  if b.revision=p_revision then return null; end if;
  return jsonb_build_object('revision', b.revision, 'tables', b.table_options,
    -- Reuse the server clock and the same cutoff as booking.staff('expire').
    'expiryDelayMs',case when manager then (
      select ceil(1000 * extract(epoch from (min((r.booking_date+r.slot) at time zone 'America/Toronto')
        + interval '1 hour' - now())))
      from booking.reservations r where r.branch=p_branch and r.status<>'removed'
    ) end,
    'review',case when manager then coalesce((select jsonb_agg(booking.summary(x) || jsonb_build_object(
        'timestamp',x.created_at,'reviewReason',x.review_reason) order by x.created_at)
        from booking.reservations x where x.branch=p_branch and x.review_reason is not null),'[]'::jsonb)
      else '[]'::jsonb end,
    'rows',coalesce((select jsonb_agg(booking.summary(r) || jsonb_build_object(
      'timestamp',r.created_at, 'alertType',r.alert_type, 'alertStatus',r.alert_status,
      'tableAssignment',r.table_assignment, 'replied',r.replied,
      'phoneBooking',booking.is_phone_booking(r), 'messageSent',r.message_sent,
      'previous',case when manager then r.previous_details end)
      order by r.booking_date,r.slot,r.created_at,r.id)
      from booking.reservations r where r.branch=p_branch and r.review_reason is null and (
        r.status<>'removed' or (manager and (p_include_history or r.alert_status='pending'
          or r.updated_at >= now() - interval '24 hours'))
      )), '[]'::jsonb));
end
$$;

-- Invalidate snapshots held by dashboards that were already open.
update booking.branches set revision=revision+1;
