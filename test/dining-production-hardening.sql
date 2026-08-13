-- EHWA dining production hardening.
-- Apply after dining-complete-setup.sql. This migration is intentionally
-- additive so the current ordering, payment, QR, and Realtime flows remain intact.

begin;

alter table public.dining_guests
  add column if not exists auth_user_id uuid references auth.users(id) on delete set null;

create index if not exists dining_guests_auth_user_branch_status_idx
  on public.dining_guests (auth_user_id, branch, status, created_at desc);

create or replace function private.is_dining_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from admin.admin_users as admin_user
    where admin_user.user_id = (select auth.uid())
  );
$$;

create or replace function private.assert_dining_admin()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_dining_admin() then
    raise exception using
      errcode = '42501',
      message = 'Dining administrator access is required';
  end if;
end;
$$;

create or replace function private.assert_dining_guest_owner(
  p_branch text,
  p_guest_id uuid
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception using errcode = '42501', message = 'Guest authentication is required';
  end if;

  if not exists (
    select 1
    from public.dining_guests as guest
    where guest.id = p_guest_id
      and guest.branch = lower(trim(p_branch))
      and guest.auth_user_id = (select auth.uid())
  ) then
    raise exception using errcode = '42501', message = 'Guest does not belong to this device';
  end if;
end;
$$;

create or replace function public.is_dining_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_dining_admin();
$$;

revoke all on function private.is_dining_admin() from public, anon, authenticated;
revoke all on function private.assert_dining_admin() from public, anon, authenticated;
revoke all on function private.assert_dining_guest_owner(text, uuid) from public, anon, authenticated;

-- Preserve the already-tested implementations behind authenticated wrappers.
do $$
begin
  if to_regprocedure('public.dining_impl_resolve_guest(text,integer,uuid,jsonb,text)') is null then
    alter function public.resolve_dining_guest(text, integer, uuid, jsonb, text)
      rename to dining_impl_resolve_guest;
  end if;
  if to_regprocedure('public.dining_impl_submit_request(text,integer,uuid,text,text,text,jsonb)') is null then
    alter function public.submit_dining_request_v2(text, integer, uuid, text, text, text, jsonb)
      rename to dining_impl_submit_request;
  end if;
  if to_regprocedure('public.dining_impl_guest_notifications(text,uuid)') is null then
    alter function public.get_dining_guest_notifications(text, uuid)
      rename to dining_impl_guest_notifications;
  end if;
  if to_regprocedure('public.dining_impl_read_guest_notifications(text,uuid,bigint[])') is null then
    alter function public.read_dining_guest_notifications(text, uuid, bigint[])
      rename to dining_impl_read_guest_notifications;
  end if;
  if to_regprocedure('public.dining_impl_lookup_guest_bill(text,uuid,text)') is null then
    alter function public.lookup_dining_guest_bill(text, uuid, text)
      rename to dining_impl_lookup_guest_bill;
  end if;
  if to_regprocedure('public.dining_impl_configure_party_qrs(text,text[],integer[],bigint)') is null then
    alter function public.configure_dining_party_qrs(text, text[], integer[], bigint)
      rename to dining_impl_configure_party_qrs;
  end if;
  if to_regprocedure('public.dining_impl_close_party(text,bigint,text)') is null then
    alter function public.close_dining_party(text, bigint, text)
      rename to dining_impl_close_party;
  end if;
  if to_regprocedure('public.dining_impl_active_party_qrs(text)') is null then
    alter function public.get_active_dining_party_qrs(text)
      rename to dining_impl_active_party_qrs;
  end if;
  if to_regprocedure('public.dining_impl_reset_qr_session(text,integer)') is null then
    alter function public.reset_dining_qr_session(text, integer)
      rename to dining_impl_reset_qr_session;
  end if;
  if to_regprocedure('public.dining_impl_mark_guest_paid(text,text)') is null then
    alter function public.mark_dining_guest_paid(text, text)
      rename to dining_impl_mark_guest_paid;
  end if;
  if to_regprocedure('public.dining_impl_send_notification(text,text,text,text,bigint,uuid,bigint)') is null then
    alter function public.send_dining_notification(text, text, text, text, bigint, uuid, bigint)
      rename to dining_impl_send_notification;
  end if;
  if to_regprocedure('public.dining_impl_save_table_layout(text,text,integer,integer,jsonb)') is null then
    alter function public.save_dining_table_layout(text, text, integer, integer, jsonb)
      rename to dining_impl_save_table_layout;
  end if;
  if to_regprocedure('public.dining_impl_admin_snapshot(text)') is null then
    alter function public.get_dining_admin_snapshot(text)
      rename to dining_impl_admin_snapshot;
  end if;
end;
$$;

create or replace function private.normalize_dining_order_items(
  p_branch text,
  p_items jsonb
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  normalized_branch text := lower(trim(p_branch));
  input_item jsonb;
  customization jsonb;
  normalized_items jsonb := '[]'::jsonb;
  base_menu record;
  effective_menu record;
  base_id bigint;
  effective_id bigint;
  variant_text text;
  quantity integer;
  addon_total numeric(10, 2);
  addon_key text;
  addon_price numeric(10, 2);
  claimed_delta numeric(10, 2);
  seen_addons text[];
  calculated_unit_price numeric(10, 2);
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'Invalid order items';
  end if;

  for input_item in select value from jsonb_array_elements(p_items)
  loop
    if jsonb_typeof(input_item) <> 'object'
      or coalesce(input_item->>'menuId', '') !~ '^menu-[0-9]+$'
      or coalesce(input_item->>'quantity', '') !~ '^[0-9]+$'
    then
      raise exception 'One or more menu items are invalid';
    end if;

    base_id := substring(input_item->>'menuId' from '^menu-([0-9]+)$')::bigint;
    quantity := (input_item->>'quantity')::integer;
    if quantity not between 1 and 50 then
      raise exception 'One or more menu quantities are invalid';
    end if;

    select item.id, item.branches, item.category, item.label, item.name_ko, item.name_en,
           item.price, item.is_available
      into base_menu
      from menu.menu_items as item
     where item.id = base_id
       and item.is_available = true
       and (
         lower(trim(item.branches)) = 'both'
         or normalized_branch = any(regexp_split_to_array(lower(item.branches), '\\s*[,|]\\s*'))
       );
    if not found then
      raise exception 'A selected menu item is unavailable';
    end if;

    variant_text := nullif(trim(input_item->>'variantMenuId'), '');
    if variant_text is null then
      effective_id := base_id;
    elsif variant_text ~ '^[0-9]+$' then
      effective_id := variant_text::bigint;
    else
      raise exception 'A selected menu variant is invalid';
    end if;

    select item.id, item.branches, item.category, item.label, item.name_ko, item.name_en,
           item.price, item.is_available
      into effective_menu
      from menu.menu_items as item
     where item.id = effective_id
       and item.is_available = true
       and (
         lower(trim(item.branches)) = 'both'
         or normalized_branch = any(regexp_split_to_array(lower(item.branches), '\\s*[,|]\\s*'))
       );
    if not found then
      raise exception 'A selected menu variant is unavailable';
    end if;

    if effective_id <> base_id and not (
      (
        lower(base_menu.category) = 'fried-chicken'
        and lower(effective_menu.category) = 'fried-chicken'
        and (coalesce(base_menu.name_ko, '') || ' ' || coalesce(base_menu.name_en, ''))
          ~* '순살[[:space:]]*(후라이드|양념|간장)[[:space:]]*치킨|crispy boneless (fried|sweet[[:space:]]*&?[[:space:]]*spicy|soy sauce) chicken'
        and (coalesce(effective_menu.name_ko, '') || ' ' || coalesce(effective_menu.name_en, ''))
          ~* '순살[[:space:]]*(후라이드|양념|간장)[[:space:]]*치킨|crispy boneless (fried|sweet[[:space:]]*&?[[:space:]]*spicy|soy sauce) chicken'
      )
      or (
        lower(base_menu.category) = 'drink'
        and lower(effective_menu.category) = 'drink'
        and lower(trim(coalesce(base_menu.label, ''))) = 'soju'
        and lower(trim(coalesce(effective_menu.label, ''))) = 'soju'
      )
    ) then
      raise exception 'A selected menu variant does not belong to this menu';
    end if;

    addon_total := 0;
    seen_addons := array[]::text[];
    if input_item ? 'customizations' then
      if jsonb_typeof(input_item->'customizations') <> 'array'
        or jsonb_array_length(input_item->'customizations') > 20
      then
        raise exception 'Invalid menu customizations';
      end if;

      for customization in select value from jsonb_array_elements(input_item->'customizations')
      loop
        if jsonb_typeof(customization) <> 'object' then
          raise exception 'Invalid menu customization';
        end if;

        if nullif(trim(customization->>'variantMenuId'), '') is not null then
          if coalesce(customization->>'variantMenuId', '') !~ '^[0-9]+$'
            or (customization->>'variantMenuId')::bigint <> effective_id
          then
            raise exception 'Menu variant mismatch';
          end if;
          continue;
        end if;

        if coalesce(customization->>'priceDelta', '0') !~ '^-?[0-9]+([.][0-9]{1,2})?$' then
          raise exception 'Invalid customization price';
        end if;
        claimed_delta := (coalesce(customization->>'priceDelta', '0'))::numeric;
        addon_key := lower(trim(coalesce(customization->>'optionId', '')));
        addon_price := case addon_key
          when 'cheese' then 2.00
          when 'boiled-egg' then 1.50
          when 'extra-fish-cake' then 2.00
          else 0.00
        end;

        if addon_price > 0 then
          if lower(base_menu.category) <> 'rice-cakes'
            or (coalesce(base_menu.name_ko, '') || ' ' || coalesce(base_menu.name_en, ''))
              !~* '떡볶이|tteokbokki'
            or addon_key = any(seen_addons)
          then
            raise exception 'Invalid paid customization';
          end if;
          seen_addons := array_append(seen_addons, addon_key);
          addon_total := addon_total + addon_price;
        elsif claimed_delta <> 0 then
          raise exception 'Unknown paid customization';
        end if;
      end loop;
    end if;

    calculated_unit_price := round(effective_menu.price + addon_total, 2);
    normalized_items := normalized_items || jsonb_build_array(
      input_item || jsonb_build_object(
        'menuId', 'menu-' || base_id,
        'variantMenuId', case when effective_id = base_id then null else effective_id end,
        'nameKo', coalesce(effective_menu.name_ko, ''),
        'nameEn', coalesce(effective_menu.name_en, ''),
        'category', coalesce(effective_menu.category, ''),
        'quantity', quantity,
        'unitPrice', calculated_unit_price,
        'lineTotal', round(calculated_unit_price * quantity, 2)
      )
    );
  end loop;

  return normalized_items;
end;
$$;

revoke all on function private.normalize_dining_order_items(text, jsonb) from public, anon, authenticated;

create or replace function public.resolve_dining_guest(
  p_branch text,
  p_qr_number integer,
  p_guest_id uuid default null,
  p_device_info jsonb default '{}'::jsonb,
  p_current_page text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  owned_guest_id uuid := p_guest_id;
  resolved jsonb;
  resolved_guest_id uuid;
begin
  if current_user_id is null then
    raise exception using errcode = '42501', message = 'Guest authentication is required';
  end if;

  -- Reuse only a Guest already bound to this Auth user. A stale, legacy, or
  -- foreign UUID is treated as no Guest so the implementation creates a new,
  -- isolated bill instead of allowing the caller to claim an existing bill.
  if owned_guest_id is not null and not exists (
    select 1
    from public.dining_guests as guest
    where guest.id = owned_guest_id
      and guest.branch = lower(trim(p_branch))
      and guest.auth_user_id = current_user_id
  ) then
    owned_guest_id := null;
  end if;

  resolved := public.dining_impl_resolve_guest(
    p_branch, p_qr_number, owned_guest_id, p_device_info, p_current_page
  );
  resolved_guest_id := (resolved->>'guest_id')::uuid;

  update public.dining_guests
     set auth_user_id = current_user_id
   where id = resolved_guest_id
     and auth_user_id is null;
  perform private.assert_dining_guest_owner(p_branch, resolved_guest_id);
  return resolved;
end;
$$;

create or replace function public.submit_dining_request_v2(
  p_branch text,
  p_qr_number integer,
  p_guest_id uuid,
  p_kind text,
  p_request_type text,
  p_note text default '',
  p_items jsonb default '[]'::jsonb
)
returns public.dining_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_items jsonb := p_items;
  submitted public.dining_requests;
begin
  perform private.assert_dining_guest_owner(p_branch, p_guest_id);

  if (
    select count(*)
    from public.dining_requests as request
    where request.guest_id = p_guest_id
      and request.created_at > now() - interval '1 minute'
  ) >= 12 then
    raise exception 'Too many requests. Please wait a moment and try again.';
  end if;

  if lower(trim(p_kind)) = 'order' then
    normalized_items := private.normalize_dining_order_items(p_branch, p_items);
  end if;

  select * into submitted
  from public.dining_impl_submit_request(
    p_branch, p_qr_number, p_guest_id, p_kind, p_request_type, p_note, normalized_items
  );
  return submitted;
end;
$$;

create or replace function public.get_dining_guest_notifications(
  p_branch text,
  p_guest_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.assert_dining_guest_owner(p_branch, p_guest_id);
  return public.dining_impl_guest_notifications(p_branch, p_guest_id);
end;
$$;

create or replace function public.read_dining_guest_notifications(
  p_branch text,
  p_guest_id uuid,
  p_notification_ids bigint[]
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.assert_dining_guest_owner(p_branch, p_guest_id);
  return public.dining_impl_read_guest_notifications(p_branch, p_guest_id, p_notification_ids);
end;
$$;

create or replace function public.lookup_dining_guest_bill(
  p_branch text,
  p_guest_id uuid default null,
  p_display_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved_guest_id uuid := p_guest_id;
begin
  if private.is_dining_admin() then
    return public.dining_impl_lookup_guest_bill(p_branch, p_guest_id, p_display_code);
  end if;

  if (select auth.uid()) is null then
    raise exception using errcode = '42501', message = 'Guest authentication is required';
  end if;
  if nullif(trim(p_display_code), '') is not null then
    raise exception using errcode = '42501', message = 'Guest-code lookup is staff-only';
  end if;

  if resolved_guest_id is null then
    select guest.id
      into resolved_guest_id
      from public.dining_guests as guest
     where guest.branch = lower(trim(p_branch))
       and guest.auth_user_id = (select auth.uid())
       and guest.status in ('ACTIVE', 'PAID')
     order by (guest.status = 'ACTIVE') desc, guest.created_at desc
     limit 1;
  end if;
  if resolved_guest_id is null then return null; end if;

  perform private.assert_dining_guest_owner(p_branch, resolved_guest_id);
  return public.dining_impl_lookup_guest_bill(p_branch, resolved_guest_id, null);
end;
$$;

create or replace function public.get_dining_guest_requests(
  p_branch text,
  p_guest_id uuid,
  p_party_id bigint default null,
  p_request_ids bigint[] default null,
  p_index_only boolean default false,
  p_limit integer default 100
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  owned_party_id bigint;
  safe_limit integer := greatest(1, least(coalesce(p_limit, 100), 200));
begin
  perform private.assert_dining_guest_owner(p_branch, p_guest_id);
  select guest.party_id into owned_party_id
  from public.dining_guests as guest
  where guest.id = p_guest_id;

  if p_party_id is not null and p_party_id <> owned_party_id then
    raise exception using errcode = '42501', message = 'Party does not belong to this Guest';
  end if;

  if p_index_only then
    return (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at desc), '[]'::jsonb)
      from (
        select request.id, request.updated_at, request.created_at
        from public.dining_requests as request
        where request.branch = lower(trim(p_branch))
          and request.party_id = owned_party_id
          and (p_request_ids is null or request.id = any(p_request_ids))
        order by request.created_at desc
        limit safe_limit
      ) as row_data
    );
  end if;

  return (
    select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at desc), '[]'::jsonb)
    from (
      select request.id, request.party_id, request.guest_id, request.table_id,
             request.table_code, request.kind, request.request_type, request.status,
             request.items, request.item_count, request.subtotal, request.tax,
             request.total, request.created_at, request.updated_at
      from public.dining_requests as request
      where request.branch = lower(trim(p_branch))
        and request.party_id = owned_party_id
        and (p_request_ids is null or request.id = any(p_request_ids))
      order by request.created_at desc
      limit safe_limit
    ) as row_data
  );
end;
$$;

-- Staff-only wrappers retain the existing business logic.
create or replace function public.configure_dining_party_qrs(
  p_branch text,
  p_table_codes text[],
  p_qr_numbers integer[],
  p_party_id bigint default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin();
  return public.dining_impl_configure_party_qrs(p_branch, p_table_codes, p_qr_numbers, p_party_id);
end;
$$;

create or replace function public.close_dining_party(
  p_branch text,
  p_party_id bigint,
  p_reason text default 'table-checkout'
)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin();
  return public.dining_impl_close_party(p_branch, p_party_id, p_reason);
end;
$$;

create or replace function public.get_active_dining_party_qrs(p_branch text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin();
  return public.dining_impl_active_party_qrs(p_branch);
end;
$$;

create or replace function public.reset_dining_qr_session(p_branch text, p_qr_number integer)
returns bigint language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin();
  return public.dining_impl_reset_qr_session(p_branch, p_qr_number);
end;
$$;

create or replace function public.mark_dining_guest_paid(p_branch text, p_display_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin();
  return public.dining_impl_mark_guest_paid(p_branch, p_display_code);
end;
$$;

create or replace function public.send_dining_notification(
  p_branch text,
  p_notification_type text,
  p_title text,
  p_message text default '',
  p_party_id bigint default null,
  p_guest_id uuid default null,
  p_table_id bigint default null
)
returns bigint language plpgsql security definer set search_path = '' as $$
begin
  perform private.assert_dining_admin();
  return public.dining_impl_send_notification(
    p_branch, p_notification_type, p_title, p_message, p_party_id, p_guest_id, p_table_id
  );
end;
$$;

create or replace function public.save_dining_table_layout(
  p_branch text,
  p_zone text,
  p_canvas_width integer,
  p_canvas_height integer,
  p_items jsonb
)
returns public.dining_table_layouts
language plpgsql security definer set search_path = '' as $$
declare saved public.dining_table_layouts;
begin
  perform private.assert_dining_admin();
  select * into saved from public.dining_impl_save_table_layout(
    p_branch, p_zone, p_canvas_width, p_canvas_height, p_items
  );
  return saved;
end;
$$;

create or replace function public.get_dining_admin_snapshot(p_branch text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.assert_dining_admin();
  return jsonb_build_object(
    'parties', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at desc), '[]'::jsonb)
      from (
        select party.id, party.branch, party.status, party.created_at,
               party.closed_at, party.closed_reason, party.updated_at
        from public.dining_parties as party
        where party.branch = lower(trim(p_branch)) and party.status = 'ACTIVE'
        order by party.created_at desc limit 200
      ) as row_data
    ),
    'tables', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.table_code), '[]'::jsonb)
      from (
        select dining_table.id, dining_table.branch, dining_table.table_code,
               dining_table.qr_number, dining_table.current_party_id,
               dining_table.created_at, dining_table.updated_at
        from public.dining_tables as dining_table
        where dining_table.branch = lower(trim(p_branch))
      ) as row_data
    ),
    'party_tables', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.joined_at), '[]'::jsonb)
      from (
        select party_table.id, party_table.party_id, party_table.table_id,
               dining_table.table_code, dining_table.qr_number,
               party_table.joined_at, party_table.left_at
        from public.dining_party_tables as party_table
        join public.dining_tables as dining_table on dining_table.id = party_table.table_id
        join public.dining_parties as party on party.id = party_table.party_id
        where party.branch = lower(trim(p_branch)) and party.status = 'ACTIVE'
      ) as row_data
    ),
    'guests', (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at), '[]'::jsonb)
      from (
        select guest.id, guest.branch, guest.display_code, guest.party_id,
               guest.current_table_id, guest.status, guest.paid_at,
               guest.created_at, guest.expires_at, guest.last_seen_at
        from public.dining_guests as guest
        join public.dining_parties as party on party.id = guest.party_id
        where guest.branch = lower(trim(p_branch)) and party.status = 'ACTIVE'
      ) as row_data
    )
  );
end;
$$;

create or replace function public.get_dining_admin_requests(
  p_branch text,
  p_request_ids bigint[] default null,
  p_index_only boolean default false,
  p_limit integer default 1000
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare safe_limit integer := greatest(1, least(coalesce(p_limit, 1000), 3000));
begin
  perform private.assert_dining_admin();
  if p_index_only then
    return (
      select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at desc), '[]'::jsonb)
      from (
        select request.id, request.updated_at, request.created_at
        from public.dining_requests as request
        where request.branch = lower(trim(p_branch))
          and (p_request_ids is null or request.id = any(p_request_ids))
        order by request.created_at desc limit safe_limit
      ) as row_data
    );
  end if;
  return (
    select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.created_at desc), '[]'::jsonb)
    from (
      select request.id, request.branch, request.table_code, request.qr_number,
             request.qr_session_id, request.party_id, request.guest_id, request.table_id,
             request.added_by, request.guest_count, request.kind, request.request_type,
             request.status, request.source, request.note, request.items,
             request.item_count, request.subtotal, request.tax, request.total,
             request.created_at, request.updated_at
      from public.dining_requests as request
      where request.branch = lower(trim(p_branch))
        and (p_request_ids is null or request.id = any(p_request_ids))
      order by request.created_at desc limit safe_limit
    ) as row_data
  );
end;
$$;

create or replace function public.get_dining_admin_qr_sessions(
  p_branch text,
  p_session_ids bigint[] default null,
  p_limit integer default 200
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare safe_limit integer := greatest(1, least(coalesce(p_limit, 200), 1000));
begin
  perform private.assert_dining_admin();
  return (
    select coalesce(jsonb_agg(to_jsonb(row_data) order by row_data.started_at desc), '[]'::jsonb)
    from (
      select session.id, session.branch, session.qr_number, session.table_code,
             session.status, session.started_at, session.ended_at,
             session.ended_reason, session.created_at, session.updated_at
      from public.dining_qr_sessions as session
      where session.branch = lower(trim(p_branch))
        and (p_session_ids is null or session.id = any(p_session_ids))
      order by session.started_at desc limit safe_limit
    ) as row_data
  );
end;
$$;

create or replace function public.update_dining_request_status(
  p_branch text,
  p_request_id bigint,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare updated_request public.dining_requests;
begin
  perform private.assert_dining_admin();
  if lower(trim(p_status)) not in ('new', 'acknowledged', 'preparing', 'ready', 'completed', 'canceled') then
    raise exception 'Invalid request status';
  end if;
  update public.dining_requests as request
     set status = lower(trim(p_status))
   where request.id = p_request_id
     and request.branch = lower(trim(p_branch))
  returning request.* into updated_request;
  if not found then raise exception 'Dining request not found'; end if;
  return jsonb_build_object(
    'id', updated_request.id,
    'status', updated_request.status,
    'updated_at', updated_request.updated_at
  );
end;
$$;

-- Direct table access is no longer part of the application API.
revoke all on table public.dining_requests from anon, authenticated;
revoke all on sequence public.dining_requests_id_seq from anon, authenticated;
revoke all on table public.dining_qr_sessions from anon, authenticated;
revoke all on sequence public.dining_qr_sessions_id_seq from anon, authenticated;

drop policy if exists dining_requests_public_insert on public.dining_requests;
drop policy if exists dining_requests_dashboard_select on public.dining_requests;
drop policy if exists dining_requests_dashboard_status_update on public.dining_requests;
drop policy if exists dining_qr_sessions_public_select on public.dining_qr_sessions;

-- Remove implicit PUBLIC/anon execution from every dining routine, including
-- trigger helpers and obsolete compatibility RPCs, then grant only the API.
do $$
declare routine record;
begin
  for routine in
    select function.oid::regprocedure as identity
    from pg_proc as function
    join pg_namespace as namespace on namespace.oid = function.pronamespace
    where namespace.nspname = 'public'
      and function.proname like '%dining%'
  loop
    execute format(
      'revoke all on function %s from public, anon, authenticated',
      routine.identity
    );
  end loop;
end;
$$;

grant execute on function public.is_dining_admin() to authenticated;
grant execute on function public.resolve_dining_guest(text, integer, uuid, jsonb, text) to authenticated;
grant execute on function public.submit_dining_request_v2(text, integer, uuid, text, text, text, jsonb) to authenticated;
grant execute on function public.get_dining_guest_notifications(text, uuid) to authenticated;
grant execute on function public.read_dining_guest_notifications(text, uuid, bigint[]) to authenticated;
grant execute on function public.lookup_dining_guest_bill(text, uuid, text) to authenticated;
grant execute on function public.get_dining_guest_requests(text, uuid, bigint, bigint[], boolean, integer) to authenticated;

grant execute on function public.configure_dining_party_qrs(text, text[], integer[], bigint) to authenticated;
grant execute on function public.close_dining_party(text, bigint, text) to authenticated;
grant execute on function public.get_active_dining_party_qrs(text) to authenticated;
grant execute on function public.reset_dining_qr_session(text, integer) to authenticated;
grant execute on function public.mark_dining_guest_paid(text, text) to authenticated;
grant execute on function public.send_dining_notification(text, text, text, text, bigint, uuid, bigint) to authenticated;
grant execute on function public.save_dining_table_layout(text, text, integer, integer, jsonb) to authenticated;
grant execute on function public.get_dining_admin_snapshot(text) to authenticated;
grant execute on function public.get_dining_admin_requests(text, bigint[], boolean, integer) to authenticated;
grant execute on function public.get_dining_admin_qr_sessions(text, bigint[], integer) to authenticated;
grant execute on function public.update_dining_request_status(text, bigint, text) to authenticated;

create or replace function private.can_receive_dining_topic(topic_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  topic_parts text[] := string_to_array(topic_name, ':');
  topic_branch text;
  topic_party_id bigint;
begin
  if (select auth.uid()) is null or array_length(topic_parts, 1) not in (2, 4) then
    return false;
  end if;
  if topic_parts[1] <> 'dining' then return false; end if;
  topic_branch := lower(trim(topic_parts[2]));
  if topic_branch !~ '^[a-z0-9_-]{1,40}$' then return false; end if;

  if array_length(topic_parts, 1) = 2 then
    return private.is_dining_admin();
  end if;
  if topic_parts[3] <> 'party' or topic_parts[4] !~ '^[0-9]+$' then return false; end if;
  topic_party_id := topic_parts[4]::bigint;
  return private.is_dining_admin() or exists (
    select 1
    from public.dining_guests as guest
    join public.dining_parties as party on party.id = guest.party_id
    where guest.auth_user_id = (select auth.uid())
      and guest.branch = topic_branch
      and guest.party_id = topic_party_id
      and guest.status = 'ACTIVE'
      and guest.expires_at > now()
      and party.status = 'ACTIVE'
  );
end;
$$;

revoke all on function private.can_receive_dining_topic(text) from public, anon, authenticated;
grant execute on function private.can_receive_dining_topic(text) to authenticated;

-- Supabase owns realtime.messages and keeps RLS enabled. Re-running ALTER TABLE
-- as the project postgres role fails with "must be owner of table messages".
drop policy if exists dining_broadcasts_are_scoped on realtime.messages;
create policy dining_broadcasts_are_scoped
on realtime.messages
for select
to authenticated
using (
  extension = 'broadcast'
  and private.can_receive_dining_topic((select realtime.topic()))
);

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
    party_value := coalesce(party_value, case when tg_op = 'UPDATE' then nullif(to_jsonb(old) ->> 'party_id', '') end);
    table_value := coalesce(table_value, nullif(row_data ->> 'current_table_id', ''), case when tg_op = 'UPDATE' then nullif(to_jsonb(old) ->> 'current_table_id', '') end);
  elsif tg_table_name = 'dining_tables' then
    table_value := nullif(row_data ->> 'id', '');
    party_value := coalesce(party_value, nullif(row_data ->> 'current_party_id', ''), case when tg_op = 'UPDATE' then nullif(to_jsonb(old) ->> 'current_party_id', '') end);
  elsif tg_table_name = 'dining_requests' then
    request_value := nullif(row_data ->> 'id', '');
  elsif tg_table_name = 'dining_qr_sessions' then
    qr_session_value := nullif(row_data ->> 'id', '');
  end if;

  if branch_value is null and party_value is not null then
    select lower(trim(party.branch)) into branch_value
    from public.dining_parties as party where party.id = party_value::bigint;
  end if;
  if branch_value is null and table_value is not null then
    select lower(trim(dining_table.branch)) into branch_value
    from public.dining_tables as dining_table where dining_table.id = table_value::bigint;
  end if;
  if branch_value is null and guest_value is not null then
    select lower(trim(guest.branch)) into branch_value
    from public.dining_guests as guest where guest.id = guest_value::uuid;
  end if;
  if branch_value is null and request_value is not null then
    select lower(trim(request.branch)) into branch_value
    from public.dining_requests as request where request.id = request_value::bigint;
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
    perform realtime.send(change_payload, 'dining_changed', 'dining:' || branch_value, true);
    if party_value is not null then
      perform realtime.send(
        change_payload,
        'dining_changed',
        'dining:' || branch_value || ':party:' || party_value,
        true
      );
    end if;
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

commit;
