-- Event-driven dining invalidation for Queen and Customer pages.
-- The source tables stay private. Realtime Broadcast only carries identifiers
-- needed to choose a scoped source-of-truth fetch; it never carries full rows.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create or replace function private.broadcast_dining_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  row_data jsonb;
  branch_value text;
  party_value text;
  guest_value text;
  table_value text;
  request_value text;
  qr_session_value text;
  change_payload jsonb;
begin
  row_data := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;

  -- PostgreSQL UPDATE OF triggers fire when a column appears in SET even when
  -- its value is unchanged. Guest resolution touches these columns, so only
  -- actual identity/payment/session changes should wake clients.
  if tg_table_name = 'dining_guests' and tg_op = 'UPDATE' then
    if old.party_id is not distinct from new.party_id
      and old.current_table_id is not distinct from new.current_table_id
      and old.status is not distinct from new.status
      and old.paid_at is not distinct from new.paid_at then
      return new;
    end if;
  end if;

  branch_value := nullif(lower(trim(row_data ->> 'branch')), '');
  party_value := nullif(row_data ->> 'party_id', '');
  guest_value := nullif(row_data ->> 'guest_id', '');
  table_value := nullif(row_data ->> 'table_id', '');
  request_value := nullif(row_data ->> 'request_id', '');
  qr_session_value := nullif(row_data ->> 'qr_session_id', '');

  if tg_table_name = 'dining_parties' then
    party_value := nullif(row_data ->> 'id', '');
  elsif tg_table_name = 'dining_guests' then
    guest_value := nullif(row_data ->> 'id', '');
    party_value := coalesce(
      party_value,
      case when tg_op = 'UPDATE' then nullif(to_jsonb(old) ->> 'party_id', '') end
    );
    table_value := coalesce(
      table_value,
      nullif(row_data ->> 'current_table_id', ''),
      case when tg_op = 'UPDATE' then nullif(to_jsonb(old) ->> 'current_table_id', '') end
    );
  elsif tg_table_name = 'dining_tables' then
    table_value := nullif(row_data ->> 'id', '');
    party_value := coalesce(
      party_value,
      nullif(row_data ->> 'current_party_id', ''),
      case when tg_op = 'UPDATE' then nullif(to_jsonb(old) ->> 'current_party_id', '') end
    );
  elsif tg_table_name = 'dining_requests' then
    request_value := nullif(row_data ->> 'id', '');
  elsif tg_table_name = 'dining_qr_sessions' then
    qr_session_value := nullif(row_data ->> 'id', '');
  end if;

  if branch_value is null and party_value is not null then
    select lower(trim(party.branch))
      into branch_value
      from public.dining_parties as party
     where party.id = party_value::bigint;
  end if;

  if branch_value is null and table_value is not null then
    select lower(trim(dining_table.branch))
      into branch_value
      from public.dining_tables as dining_table
     where dining_table.id = table_value::bigint;
  end if;

  if branch_value is null and guest_value is not null then
    select lower(trim(guest.branch))
      into branch_value
      from public.dining_guests as guest
     where guest.id = guest_value::uuid;
  end if;

  if branch_value is null and request_value is not null then
    select lower(trim(request.branch))
      into branch_value
      from public.dining_requests as request
     where request.id = request_value::bigint;
  end if;

  if branch_value is not null then
    change_payload := jsonb_strip_nulls(jsonb_build_object(
      'branch', branch_value,
      'entity', tg_table_name,
      'operation', tg_op,
      'id', case when tg_table_name = 'dining_guests' then null else nullif(row_data ->> 'id', '') end,
      'request_id', request_value,
      'party_id', party_value,
      'table_id', table_value,
      'qr_session_id', qr_session_value,
      'qr_number', nullif(row_data ->> 'qr_number', ''),
      'table_code', nullif(row_data ->> 'table_code', ''),
      'zone', nullif(row_data ->> 'zone', '')
    ));

    perform realtime.send(
      change_payload,
      'dining_changed',
      'dining:' || branch_value,
      false
    );

    -- Customer pages subscribe to their Party topic, so changes for one Party
    -- are not broadcast to every active customer in the branch.
    if party_value is not null then
      perform realtime.send(
        change_payload,
        'dining_changed',
        'dining:' || branch_value || ':party:' || party_value,
        false
      );
    end if;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function private.broadcast_dining_change() from public, anon, authenticated;
comment on function private.broadcast_dining_change() is
  'Broadcasts minimal non-sensitive dining identifiers so clients can perform scoped source-of-truth refreshes.';

create index if not exists dining_requests_branch_created_idx
on public.dining_requests (branch, created_at desc);

-- Remove the former branch-revision triggers, including noisy child/audit rows.
drop trigger if exists dining_requests_realtime_signal on public.dining_requests;
drop trigger if exists dining_qr_sessions_realtime_signal on public.dining_qr_sessions;
drop trigger if exists dining_table_layouts_realtime_signal on public.dining_table_layouts;
drop trigger if exists dining_parties_realtime_signal on public.dining_parties;
drop trigger if exists dining_tables_realtime_signal on public.dining_tables;
drop trigger if exists dining_party_qrs_realtime_signal on public.dining_party_qrs;
drop trigger if exists dining_party_tables_realtime_signal on public.dining_party_tables;
drop trigger if exists dining_guests_realtime_signal on public.dining_guests;
drop trigger if exists dining_order_items_realtime_signal on public.dining_order_items;
drop trigger if exists dining_order_events_realtime_signal on public.dining_order_events;
drop trigger if exists dining_guest_events_realtime_signal on public.dining_guest_events;

drop trigger if exists dining_requests_realtime_change on public.dining_requests;
create trigger dining_requests_realtime_change
after insert or update or delete on public.dining_requests
for each row execute function private.broadcast_dining_change();

drop trigger if exists dining_qr_sessions_realtime_change on public.dining_qr_sessions;
create trigger dining_qr_sessions_realtime_change
after insert or update or delete on public.dining_qr_sessions
for each row execute function private.broadcast_dining_change();

drop trigger if exists dining_table_layouts_realtime_change on public.dining_table_layouts;
create trigger dining_table_layouts_realtime_change
after insert or update or delete on public.dining_table_layouts
for each row execute function private.broadcast_dining_change();

drop trigger if exists dining_parties_realtime_change on public.dining_parties;
create trigger dining_parties_realtime_change
after insert or update or delete on public.dining_parties
for each row execute function private.broadcast_dining_change();

drop trigger if exists dining_tables_realtime_change on public.dining_tables;
create trigger dining_tables_realtime_change
after insert or update or delete on public.dining_tables
for each row execute function private.broadcast_dining_change();

drop trigger if exists dining_party_qrs_realtime_change on public.dining_party_qrs;
create trigger dining_party_qrs_realtime_change
after insert or update or delete on public.dining_party_qrs
for each row execute function private.broadcast_dining_change();

drop trigger if exists dining_party_tables_realtime_change on public.dining_party_tables;
create trigger dining_party_tables_realtime_change
after insert or update or delete on public.dining_party_tables
for each row execute function private.broadcast_dining_change();

drop trigger if exists dining_guests_realtime_change on public.dining_guests;
create trigger dining_guests_realtime_change
after insert or update of party_id, current_table_id, status, paid_at or delete
on public.dining_guests
for each row execute function private.broadcast_dining_change();

-- Read acknowledgements update notification rows. Only new notifications need
-- to wake Customer pages, so those acknowledgements do not create event loops.
drop trigger if exists dining_notifications_realtime_change on public.dining_notifications;
create trigger dining_notifications_realtime_change
after insert on public.dining_notifications
for each row execute function private.broadcast_dining_change();

drop function if exists private.bump_dining_realtime_signal();
drop table if exists public.dining_realtime_signals;

commit;
