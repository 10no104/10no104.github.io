-- Queen Table Details reads the existing append-only dining ledgers through one
-- staff-only contract. No order, adjustment, payment, or allocation row is
-- rewritten by this migration.

create or replace function public.get_dining_staff_menu(p_branch text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare normalized_branch text := lower(trim(p_branch));
begin
  perform private.assert_dining_admin(normalized_branch);
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', item.id,
      'category', item.category,
      'label', item.label,
      'name_ko', item.name_ko,
      'romanized_name', item.romanized_name,
      'name_en', item.name_en,
      'tags', item.tags,
      'price', item.price
    ) order by coalesce(item.all_sort_order, item.sort_order, 2147483647), item.id), '[]'::jsonb)
    from menu.menu_items as item
    where item.is_available = true
      and (
        lower(trim(item.branches)) = 'both'
        or normalized_branch = any(regexp_split_to_array(lower(item.branches), '\\s*[,|]\\s*'))
      )
  );
end;
$$;

create or replace function public.get_dining_party_audit(
  p_branch text,
  p_party_id bigint
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  normalized_branch text := lower(trim(p_branch));
  target_party public.dining_parties;
  balance jsonb;
begin
  perform private.assert_dining_admin(
    normalized_branch,
    array['admin', 'manager', 'floor', 'cashier']::text[]
  );

  select party.* into target_party
  from public.dining_parties as party
  where party.id = p_party_id
    and party.branch = normalized_branch;
  if not found then raise exception 'Dining Party not found'; end if;

  balance := private.dining_party_balance_json(target_party.id);

  return jsonb_build_object(
    'party', jsonb_build_object(
      'id', target_party.id,
      'branch', target_party.branch,
      'business_day_id', target_party.business_day_id,
      'status', target_party.status,
      'expected_guest_count', target_party.expected_guest_count,
      'created_at', target_party.created_at,
      'updated_at', target_party.updated_at,
      'closed_at', target_party.closed_at,
      'closed_reason', target_party.closed_reason
    ),
    'business_day', coalesce((
      select jsonb_build_object(
        'id', day.id,
        'branch', day.branch,
        'business_date', day.business_date,
        'status', day.status,
        'opened_at', day.opened_at,
        'closed_at', day.closed_at,
        'opened_by_auth_user_id', day.opened_by_auth_user_id,
        'closed_by_auth_user_id', day.closed_by_auth_user_id
      )
      from public.dining_business_days as day
      where day.id = target_party.business_day_id
    ), 'null'::jsonb),
    'tables', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'party_table_id', link.id,
        'table_id', link.table_id,
        'table_code', dining_table.table_code,
        'joined_at', link.joined_at,
        'left_at', link.left_at
      ) order by link.joined_at, link.id), '[]'::jsonb)
      from public.dining_party_tables as link
      join public.dining_tables as dining_table on dining_table.id = link.table_id
      where link.party_id = target_party.id
    ),
    'qrs', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'party_qr_id', link.id,
        'table_id', link.table_id,
        'qr_number', link.qr_number,
        'assigned_at', link.assigned_at,
        'released_at', link.released_at
      ) order by link.assigned_at, link.id), '[]'::jsonb)
      from public.dining_party_qrs as link
      where link.party_id = target_party.id
    ),
    'qr_sessions', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', session.id,
        'qr_number', session.qr_number,
        'table_code', session.table_code,
        'status', session.status,
        'started_at', session.started_at,
        'ended_at', session.ended_at,
        'ended_reason', session.ended_reason
      ) order by session.started_at, session.id), '[]'::jsonb)
      from public.dining_qr_sessions as session
      where session.id in (
        select request.qr_session_id
        from public.dining_requests as request
        where request.party_id = target_party.id
          and request.qr_session_id is not null
      )
      or exists (
        select 1
        from public.dining_party_qrs as party_qr
        where party_qr.party_id = target_party.id
          and party_qr.qr_number = session.qr_number
          and session.started_at >= party_qr.assigned_at
          and session.started_at <= coalesce(party_qr.released_at, now())
      )
    ),
    'guests', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', guest.id,
        'auth_user_id', guest.auth_user_id,
        'display_code', guest.display_code,
        'current_table_id', guest.current_table_id,
        'status', guest.status,
        'created_at', guest.created_at,
        'updated_at', guest.updated_at,
        'last_seen_at', guest.last_seen_at,
        'paid_at', guest.paid_at,
        'expires_at', guest.expires_at,
        'current_page', guest.current_page,
        'device_info', guest.device_info
      ) order by guest.created_at, guest.id), '[]'::jsonb)
      from public.dining_guests as guest
      where guest.party_id = target_party.id
    ),
    'guest_events', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', event.id,
        'guest_id', event.guest_id,
        'event_type', event.event_type,
        'detail', event.detail,
        'created_at', event.created_at
      ) order by event.created_at, event.id), '[]'::jsonb)
      from public.dining_guest_events as event
      join public.dining_guests as guest on guest.id = event.guest_id
      where guest.party_id = target_party.id
    ),
    'requests', (
      select coalesce(jsonb_agg(
        jsonb_build_object(
          'id', request.id,
          'table_code', request.table_code,
          'table_id', request.table_id,
          'qr_number', request.qr_number,
          'qr_session_id', request.qr_session_id,
          'guest_id', request.guest_id,
          'business_day_id', request.business_day_id,
          'kind', request.kind,
          'request_type', request.request_type,
          'status', request.status,
          'source', request.source,
          'added_by', request.added_by,
          'note', request.note,
          'created_by_staff_auth_user_id', request.created_by_staff_auth_user_id,
          'created_by_staff_auth_session_id', request.created_by_staff_auth_session_id,
          'created_by_staff_credential_id', request.created_by_staff_credential_id,
          'created_at', request.created_at,
          'updated_at', request.updated_at
        ) || private.dining_request_current_summary(request.id)
        order by request.created_at, request.id
      ), '[]'::jsonb)
      from public.dining_requests as request
      where request.party_id = target_party.id
    ),
    'order_items', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', item.id,
        'request_id', item.request_id,
        'guest_id', item.guest_id,
        'table_id', item.table_id,
        'menu_id', item.menu_id,
        'name_ko', item.name_ko,
        'name_en', item.name_en,
        'note', item.note,
        'status', case when current_state.current_quantity = 0 then 'canceled' else item.status end,
        'original_status', item.status,
        'original_quantity', item.quantity,
        'adjustment_quantity', current_state.quantity_delta,
        'current_quantity', current_state.current_quantity,
        'unit_price', item.unit_price,
        'original_total', item.payable_total,
        'adjustment_total', current_state.payable_delta,
        'current_total', current_state.current_total,
        'paid', current_state.paid,
        'remaining', greatest(current_state.current_total - current_state.paid, 0),
        'payment_locked', current_state.paid > 0,
        'created_at', item.created_at,
        'updated_at', item.updated_at
      ) order by item.created_at, item.id), '[]'::jsonb)
      from public.dining_order_items as item
      left join lateral (
        select
          coalesce(sum(adjustment.quantity_delta), 0)::integer as quantity_delta,
          coalesce(sum(adjustment.payable_delta), 0)::numeric(12, 2) as payable_delta
        from public.dining_order_item_adjustments as adjustment
        where adjustment.order_item_id = item.id
      ) as adjustment_sum on true
      left join lateral (
        select coalesce(sum(allocation.amount), 0)::numeric(12, 2) as paid
        from public.dining_payment_allocations as allocation
        where allocation.order_item_id = item.id
      ) as payment_sum on true
      cross join lateral (
        select
          adjustment_sum.quantity_delta,
          adjustment_sum.payable_delta,
          payment_sum.paid,
          case when item.status = 'canceled' then 0
            else greatest(item.quantity + adjustment_sum.quantity_delta, 0) end as current_quantity,
          case when item.status = 'canceled' then 0::numeric
            else round(greatest(coalesce(item.payable_total, 0) + adjustment_sum.payable_delta, 0), 2) end as current_total
      ) as current_state
      where item.party_id = target_party.id
    ),
    'adjustments', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', adjustment.id,
        'request_id', adjustment.request_id,
        'order_item_id', adjustment.order_item_id,
        'quantity_before', adjustment.quantity_before,
        'quantity_delta', adjustment.quantity_delta,
        'quantity_after', adjustment.quantity_after,
        'payable_before', adjustment.payable_before,
        'payable_delta', adjustment.payable_delta,
        'payable_after', adjustment.payable_after,
        'reason', adjustment.reason,
        'adjusted_by_auth_user_id', adjustment.adjusted_by_auth_user_id,
        'adjusted_by_auth_session_id', adjustment.adjusted_by_auth_session_id,
        'adjusted_by_credential_id', adjustment.adjusted_by_credential_id,
        'created_at', adjustment.created_at
      ) order by adjustment.created_at, adjustment.id), '[]'::jsonb)
      from public.dining_order_item_adjustments as adjustment
      where adjustment.party_id = target_party.id
    ),
    'order_events', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', event.id,
        'request_id', event.request_id,
        'order_item_id', event.order_item_id,
        'event_type', event.event_type,
        'previous_value', event.previous_value,
        'next_value', event.next_value,
        'note', event.note,
        'actor', event.actor,
        'created_at', event.created_at
      ) order by event.created_at, event.id), '[]'::jsonb)
      from public.dining_order_events as event
      join public.dining_requests as request on request.id = event.request_id
      where request.party_id = target_party.id
    ),
    'payments', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', payment.id,
        'business_day_id', payment.business_day_id,
        'payer_guest_id', payment.payer_guest_id,
        'amount', payment.amount,
        'payment_method', payment.payment_method,
        'recorded_by_auth_user_id', payment.recorded_by_auth_user_id,
        'recorded_by_auth_session_id', payment.recorded_by_auth_session_id,
        'recorded_by_credential_id', payment.recorded_by_credential_id,
        'created_at', payment.created_at
      ) order by payment.created_at, payment.id), '[]'::jsonb)
      from public.dining_payments as payment
      where payment.party_id = target_party.id
    ),
    'allocations', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', allocation.id,
        'payment_id', allocation.payment_id,
        'order_item_id', allocation.order_item_id,
        'amount', allocation.amount,
        'created_at', allocation.created_at
      ) order by allocation.created_at, allocation.id), '[]'::jsonb)
      from public.dining_payment_allocations as allocation
      join public.dining_payments as payment on payment.id = allocation.payment_id
      where payment.party_id = target_party.id
    ),
    'actors', (
      with actor_keys as (
        select request.created_by_staff_auth_user_id as auth_user_id,
               request.created_by_staff_credential_id as credential_id
        from public.dining_requests as request
        where request.party_id = target_party.id
        union
        select adjustment.adjusted_by_auth_user_id,
               adjustment.adjusted_by_credential_id
        from public.dining_order_item_adjustments as adjustment
        where adjustment.party_id = target_party.id
        union
        select payment.recorded_by_auth_user_id,
               payment.recorded_by_credential_id
        from public.dining_payments as payment
        where payment.party_id = target_party.id
      )
      select coalesce(jsonb_agg(jsonb_build_object(
        'auth_user_id', actor.auth_user_id,
        'credential_id', actor.credential_id,
        'label', credential.label,
        'role_name', credential.role_name,
        'branches', credential.branches,
        'credential_active', credential.active
      ) order by actor.credential_id nulls last, actor.auth_user_id), '[]'::jsonb)
      from actor_keys as actor
      left join private.dining_staff_pin_credentials as credential
        on credential.id = actor.credential_id
      where actor.auth_user_id is not null or actor.credential_id is not null
    ),
    'balance', balance
  );
end;
$$;

comment on function public.get_dining_party_audit(text, bigint) is
  'Staff-only, read-only reconstruction of a Dining Party from existing append-only order, event, adjustment, payment, and allocation ledgers.';

revoke all on function public.get_dining_staff_menu(text) from public, anon;
grant execute on function public.get_dining_staff_menu(text) to authenticated, service_role;

revoke all on function public.get_dining_party_audit(text, bigint) from public, anon;
grant execute on function public.get_dining_party_audit(text, bigint) to authenticated, service_role;
