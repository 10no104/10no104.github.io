-- Keep active reservations, pending cancellations and recent staff changes on
-- the live board. Fetch the complete archive only for the Trash view.
create function booking.dashboard(p_branch text,p_revision bigint,p_include_history boolean) returns jsonb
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
      'previous',case when manager then r.previous_details end)
      order by r.booking_date,r.slot,r.created_at,r.id)
      from booking.reservations r where r.branch=p_branch and r.review_reason is null and (
        r.status<>'removed' or (manager and (p_include_history or r.alert_status='pending'
          or r.updated_at >= now() - interval '24 hours'))
      )), '[]'::jsonb));
end
$$;
revoke all on function booking.dashboard(text,bigint,boolean) from public,anon,authenticated;
grant execute on function booking.dashboard(text,bigint,boolean) to anon,authenticated;

-- The original two-argument RPC remains compatible with already-open pages.
create or replace function booking.dashboard(p_branch text,p_revision bigint) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select booking.dashboard(p_branch,p_revision,true)
$$;

create function public.reservation_dashboard(p_branch text,p_revision bigint,p_include_history boolean)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select booking.dashboard(p_branch,p_revision,p_include_history)
$$;
revoke all on function public.reservation_dashboard(text,bigint,boolean) from public,anon,authenticated;
grant execute on function public.reservation_dashboard(text,bigint,boolean) to anon,authenticated;
notify pgrst,'reload schema';
