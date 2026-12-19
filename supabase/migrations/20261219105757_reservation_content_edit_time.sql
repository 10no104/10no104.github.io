-- updated_at also advances on acknowledgements, expiry and table/SMS actions.
-- Past edits cannot be dated reliably, so leave the new field null until a content change.
set local lock_timeout = '3s';
alter table booking.reservations add column details_edited_at timestamptz;

CREATE OR REPLACE FUNCTION booking.notify_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if tg_op='INSERT' and new.legacy_row is not null then return new; end if;
  if tg_op='UPDATE' then
    new.version := old.version+1;
    new.updated_at := clock_timestamp();
    if (new.booking_date,new.slot,new.guests,new.guest_name,new.phone,new.notes)
       is distinct from (old.booking_date,old.slot,old.guests,old.guest_name,old.phone,old.notes) then
      new.details_edited_at := new.updated_at;
    end if;
  end if;
  update booking.branches set revision=revision+1 where branch=new.branch;
  perform realtime.send('{}'::jsonb,'changed','reservations:'||new.branch,true);
  return new;
end
$function$;

CREATE OR REPLACE FUNCTION booking.dashboard(p_branch text, p_revision bigint, p_include_history boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
        'timestamp',x.created_at,'detailsEditedAt',x.details_edited_at,'reviewReason',x.review_reason) order by x.created_at)
        from booking.reservations x where x.branch=p_branch and x.review_reason is not null),'[]'::jsonb)
      else '[]'::jsonb end,
    'rows',coalesce((select jsonb_agg(booking.summary(r) || jsonb_build_object(
      'timestamp',r.created_at, 'detailsEditedAt',case when manager then r.details_edited_at end,
      'alertType',r.alert_type, 'alertStatus',r.alert_status,
      'tableAssignment',r.table_assignment, 'replied',r.replied,
      'phoneBooking',booking.is_phone_booking(r), 'messageSent',r.message_sent,
      'previous',case when manager then r.previous_details end)
      order by r.booking_date,r.slot,r.created_at,r.id)
      from booking.reservations r where r.branch=p_branch and r.review_reason is null and (
        r.status<>'removed' or (manager and (p_include_history or r.alert_status='pending'
          or r.updated_at >= now() - interval '24 hours'))
      )), '[]'::jsonb));
end
$function$;

update booking.branches set revision=revision+1;
