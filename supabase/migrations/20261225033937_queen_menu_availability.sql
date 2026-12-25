-- A staff note belongs to one location, including for King's shared menu items.
-- Only items still marked sold out need a row. Never change public visibility.
set local lock_timeout = '5s';

create table menu.queen_sold_out (
  branch text not null check (branch in ('uptown','downtown')),
  menu_id bigint not null references menu.menu_items(id) on delete cascade,
  business_date date not null,
  primary key (menu_id, branch)
);
alter table menu.queen_sold_out enable row level security;
revoke all on menu.queen_sold_out from public, anon, authenticated, service_role;

-- Public menu reads expose the flag for visible items only, never the date.
-- All writes still require the existing branch-specific staff PIN session.
grant select (branch, menu_id) on menu.queen_sold_out to anon, authenticated;
create policy "Read visible sold-out items" on menu.queen_sold_out
for select to anon, authenticated using (
  exists (select 1 from public.menu_items m where m.id = queen_sold_out.menu_id
    and m.is_available and m.branches in ('both', queen_sold_out.branch))
);

create or replace function public.get_public_menu_if_changed(
  p_branch text, p_known_revision text default null
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  b text := lower(btrim(p_branch));
  items jsonb;
  revision text;
begin
  if b is null or b not in ('downtown', 'uptown') then
    raise exception 'INVALID_BRANCH' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(m order by m.sort_order nulls last, m.id), '[]'::jsonb)
    into items
  from (
    select id, sort_order, all_sort_order, category, label, name_ko, name_en,
           description, price, image_url, tags, ingredient, flavor_group, s.menu_id is not null as sold_out
    from public.menu_items item
    left join menu.queen_sold_out s on s.menu_id = item.id and s.branch = b
    where item.is_available and item.branches in ('both', b)
  ) m;
  revision := encode(sha256(convert_to(b || items::text, 'UTF8')), 'hex');
  if p_known_revision = revision then
    return jsonb_build_object('branch', b, 'revision', revision, 'unchanged', true);
  end if;
  return jsonb_build_object('branch', b, 'revision', revision, 'unchanged', false, 'items', items);
end;
$$;

-- Use the same branch and visibility rules for display, edits and opening.
create function private.queen_menu_items(p_branch text)
returns setof menu.menu_items language sql stable security invoker set search_path = '' as $$
  select m.* from menu.menu_items m
  where m.is_available and (
    lower(trim(m.branches)) = 'both'
    or p_branch = any(regexp_split_to_array(lower(trim(m.branches)), '\s*[,|]\s*'))
  );
$$;

-- The existing staff revision will automatically include the new flag.
create function private.queen_staff_menu(p_branch text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  perform private.assert_dining_admin(b);
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'category', m.category, 'label', m.label, 'name_ko', m.name_ko,
      'romanized_name', m.romanized_name, 'name_en', m.name_en, 'tags', m.tags,
      'price', m.price, 'sold_out', s.menu_id is not null
    ) order by coalesce(m.all_sort_order, m.sort_order, 2147483647), m.id), '[]'::jsonb)
    from private.queen_menu_items(b) m
    left join menu.queen_sold_out s on s.menu_id = m.id and s.branch = b
  );
end;
$$;

create or replace function public.get_dining_staff_menu(p_branch text)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select private.queen_staff_menu(p_branch);
end;

create function private.set_queen_menu_sold_out(
  p_branch text, p_menu_id bigint, p_sold_out boolean, p_business_date date
) returns boolean language plpgsql security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  perform private.assert_dining_admin(b);
  if b is null or b not in ('downtown','uptown') or p_sold_out is null then
    raise exception 'INVALID_MENU_STATUS';
  end if;
  -- Serialize with opening. Staff may also flag today's shortages before opening.
  perform pg_advisory_xact_lock(hashtext('dining-business-day:' || b));
  if p_business_date is distinct from private.downtown_business_date(clock_timestamp()) then
    raise exception 'BUSINESS_DATE_CHANGED';
  end if;
  if not exists (select 1 from private.queen_menu_items(b) where id = p_menu_id) then
    raise exception 'MENU_ITEM_UNAVAILABLE';
  end if;
  if p_sold_out then
    insert into menu.queen_sold_out(branch, menu_id, business_date)
      values (b, p_menu_id, p_business_date)
      on conflict (menu_id, branch) do update set business_date = excluded.business_date;
  else
    delete from menu.queen_sold_out where branch = b and menu_id = p_menu_id;
  end if;
  return p_sold_out;
end;
$$;

create function public.set_queen_menu_sold_out(
  p_branch text, p_menu_id bigint, p_sold_out boolean, p_business_date date
) returns boolean language sql security invoker set search_path = ''
begin atomic
  select private.set_queen_menu_sold_out(p_branch, p_menu_id, p_sold_out, p_business_date);
end;

-- Include unresolved shortages across days off, but skip today's new notes.
create function private.queen_opening_menu(p_branch text, p_business_date date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id, 'name_ko', m.name_ko, 'name_en', m.name_en
  ) order by m.id), '[]'::jsonb)
  from menu.queen_sold_out s join private.queen_menu_items(p_branch) m on m.id = s.menu_id
  where s.branch = p_branch and s.business_date < p_business_date;
$$;

create or replace function private.read_queen_business_day(p_branch text, p_review boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  result jsonb;
  opening boolean;
begin
  perform private.assert_dining_admin(b, array['admin','manager','floor','cashier']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  result := private.queen_business_day(b,false);
  opening := (result->>'can_open')::boolean or (
    result->>'status' = 'OPEN'
    and (result->>'business_date')::date < (result->>'target_date')::date
  );
  if p_review and opening then
    result := result || jsonb_build_object(
      'previous_days', private.queen_opening_days(b),
      'sold_out', private.queen_opening_menu(b, (result->>'target_date')::date)
    );
  end if;
  return result || jsonb_build_object(
    'can_open', opening, 'can_manage', private.can_use_dining_staff_session(b,array['admin','manager'])
  );
end;
$$;

-- Keep the three-argument call working when there is nothing to review.
drop function public.open_dining_business_day(text,date,jsonb);
drop function private.open_queen_business_day(text,date,jsonb);
create function private.open_queen_business_day(
  p_branch text, p_business_date date, p_previous_days jsonb, p_menu_available jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b text := lower(trim(p_branch));
  result jsonb;
  reviewed jsonb;
begin
  perform private.assert_dining_admin(b,array['admin','manager']);
  if b is null or b not in ('downtown','uptown') then raise exception 'Invalid branch'; end if;
  -- This holds the branch locks until commit. A stale or incomplete menu
  -- review rolls back the whole opening, including table releases.
  result := private.apply_queen_opening(b,p_business_date,p_previous_days);
  select coalesce(jsonb_object_agg(item->>'id', p_menu_available->(item->>'id')), '{}'::jsonb)
    into reviewed from jsonb_array_elements(private.queen_opening_menu(b,p_business_date)) item;
  if reviewed is distinct from p_menu_available
     or exists (select 1 from jsonb_each(reviewed) where jsonb_typeof(value) <> 'boolean') then
    raise exception 'BUSINESS_DAY_MENU_CHANGED';
  end if;
  delete from menu.queen_sold_out
    where branch = b and reviewed->(menu_id::text) = 'true'::jsonb;
  update menu.queen_sold_out set business_date = p_business_date
    where branch = b and reviewed->(menu_id::text) = 'false'::jsonb;
  return result;
end;
$$;

create function public.open_dining_business_day(
  p_branch text, p_business_date date, p_previous_days jsonb, p_menu_available jsonb default '{}'
) returns jsonb language sql security invoker set search_path = ''
begin atomic
  select private.open_queen_business_day(p_branch,p_business_date,p_previous_days,p_menu_available);
end;

revoke all on function private.queen_menu_items(text), private.queen_opening_menu(text,date),
  private.queen_staff_menu(text), private.set_queen_menu_sold_out(text,bigint,boolean,date),
  public.set_queen_menu_sold_out(text,bigint,boolean,date),
  private.open_queen_business_day(text,date,jsonb,jsonb), public.open_dining_business_day(text,date,jsonb,jsonb)
from public, anon, authenticated, service_role;
grant execute on function private.queen_staff_menu(text),
  private.set_queen_menu_sold_out(text,bigint,boolean,date), public.set_queen_menu_sold_out(text,bigint,boolean,date),
  private.open_queen_business_day(text,date,jsonb,jsonb), public.open_dining_business_day(text,date,jsonb,jsonb)
to authenticated;
grant execute on function private.queen_staff_menu(text) to service_role;
notify pgrst, 'reload schema';
