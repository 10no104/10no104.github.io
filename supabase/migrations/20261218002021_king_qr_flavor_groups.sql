-- Each swipeable choice remains a real orderable menu item. The group travels
-- with the record when King splits a shared item for a single branch.
alter table menu.menu_items add column flavor_group jsonb
  constraint menu_flavor_group_valid check (
    flavor_group is null or (
      jsonb_typeof(flavor_group) = 'object'
      and coalesce(flavor_group->>'id', '') <> ''
      and coalesce(btrim(flavor_group->>'nameKo'), '') <> ''
      and coalesce(flavor_group->>'position', '') ~ '^[0-9]+$'
    )
  );

-- Preserve the two existing QR galleries and their original swipe order.
with legacy as (
  select id, coalesce(all_sort_order,sort_order,0) as menu_order,
    case
      when lower(category) = 'drink' and lower(label) = 'soju' then 'soju'
      when lower(category) = 'fried-chicken' and (name_ko || ' ' || coalesce(name_en,''))
        ~* '순살[[:space:]]*(후라이드|양념|간장)[[:space:]]*치킨|crispy boneless (fried|sweet[[:space:]]*&?[[:space:]]*spicy|soy sauce) chicken'
        then 'chicken'
    end as family
  from menu.menu_items
), ranked as (
  select id, family, row_number() over(partition by family order by menu_order,id) as pos
  from legacy where family is not null
)
update menu.menu_items m set flavor_group = jsonb_build_object(
  'id', r.family,
  'nameKo', case r.family when 'soju' then '소주' else '순살 치킨' end,
  'nameEn', case r.family when 'soju' then 'Soju Selection' else 'Crispy Boneless Chicken' end,
  'description', 'Swipe through each ' || r.family || ' menu to compare its photo, details, and price.',
  'position', r.pos
), updated_at = clock_timestamp()
from ranked r where m.id = r.id;

create or replace view public.menu_items with (security_invoker = true) as
select id, branches, sort_order, category, label, name_ko, romanized_name, name_en,
  description, price, image_url, tags, ingredient, is_available, created_at, updated_at,
  all_sort_order, flavor_group
from menu.menu_items;

-- Keep shared items intact until their first branch-specific change.
-- Uses the same admin RLS policies as the updatable public.menu_items view.
create or replace function public.king_save_branch_menu(p_branch text, p_changes jsonb)
returns setof public.menu_items
language plpgsql security invoker
set search_path = ''
as $$
declare
  other_branch text;
  change jsonb;
  original menu.menu_items%rowtype;
  edited menu.menu_items%rowtype;
begin
  if p_branch is null or p_branch not in ('downtown', 'uptown')
     or jsonb_typeof(p_changes) is distinct from 'array' then
    raise exception 'Invalid menu branch or changes';
  end if;
  other_branch := case p_branch when 'downtown' then 'uptown' else 'downtown' end;

  -- Lock in ID order so two simultaneous reorder operations cannot deadlock.
  for change in select value from jsonb_array_elements(p_changes) order by (value->>'id')::bigint loop
    original := null;
    if change->>'id' is not null then
      select * into original from menu.menu_items
        where id = (change->>'id')::bigint and branches in ('both', p_branch)
          and updated_at = (change->>'updated_at')::timestamptz
        for update;
      if not found then
        raise exception '메뉴가 변경되었거나 편집 권한이 없습니다. 새로고침 후 다시 시도하세요.';
      end if;
    end if;

    if change->'remove' = 'true'::jsonb then
      if original.branches = 'both' then
        update menu.menu_items set branches = other_branch, updated_at = clock_timestamp()
          where id = original.id;
      else
        delete from menu.menu_items where id = original.id and branches = p_branch;
      end if;
      if not found then raise exception 'Cannot remove this menu item'; end if;
      continue;
    end if;

    edited := jsonb_populate_record(original, change->'fields');
    if nullif(btrim(edited.name_ko), '') is null or nullif(btrim(edited.category), '') is null
       or edited.price < 0 then
      raise exception '메뉴 이름, 카테고리, 가격을 확인하세요.';
    end if;

    if original.branches = p_branch then
      update menu.menu_items set
        category = edited.category, label = edited.label,
        name_ko = edited.name_ko, name_en = edited.name_en, romanized_name = edited.romanized_name,
        description = edited.description, price = edited.price, image_url = edited.image_url,
        tags = edited.tags, ingredient = edited.ingredient, is_available = edited.is_available,
        sort_order = edited.sort_order, all_sort_order = edited.all_sort_order,
        flavor_group = edited.flavor_group, updated_at = clock_timestamp()
      where id = original.id;
      if not found then raise exception 'Cannot update this menu item'; end if;
    else
      if original.branches = 'both' then
        update menu.menu_items set branches = other_branch, updated_at = clock_timestamp()
          where id = original.id;
        if not found then raise exception 'Cannot split this menu item'; end if;
      end if;
      insert into menu.menu_items (
        branches, category, label, name_ko, name_en, romanized_name, description,
        price, image_url, tags, ingredient, is_available, sort_order, all_sort_order, flavor_group
      ) values (
        p_branch, edited.category, edited.label, edited.name_ko, edited.name_en, edited.romanized_name,
        edited.description, edited.price, edited.image_url, edited.tags, edited.ingredient,
        coalesce(edited.is_available, true), edited.sort_order, edited.all_sort_order, edited.flavor_group
      );
    end if;
  end loop;

  return query select * from public.menu_items order by sort_order nulls last, id;
end;
$$;

revoke all on function public.king_save_branch_menu(text, jsonb) from public, anon;
grant execute on function public.king_save_branch_menu(text, jsonb) to authenticated;
