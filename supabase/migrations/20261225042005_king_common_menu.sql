-- In common mode King submits the original scope and revision of each row.
-- Keep shared IDs intact. If any copy is stale, roll back the entire batch.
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
  if p_branch is null or p_branch not in ('downtown', 'uptown', 'both')
     or jsonb_typeof(p_changes) is distinct from 'array' then
    raise exception 'Invalid menu branch or changes';
  end if;
  other_branch := case p_branch when 'downtown' then 'uptown' else 'downtown' end;

  -- Lock in ID order so two simultaneous reorder operations cannot deadlock.
  for change in select value from jsonb_array_elements(p_changes) order by (value->>'id')::bigint loop
    original := null;
    if change->>'id' is not null then
      select * into original from menu.menu_items
        where id = (change->>'id')::bigint
          and case when p_branch = 'both' then branches = (change->>'branches')
                   else branches in ('both', p_branch) end
          and updated_at = (change->>'updated_at')::timestamptz
        for update;
      if not found then
        raise exception '메뉴가 변경되었거나 편집 권한이 없습니다. 새로고침 후 다시 시도하세요.';
      end if;
    end if;

    if change->'remove' = 'true'::jsonb then
      if original.branches = 'both' and p_branch <> 'both' then
        update menu.menu_items set branches = other_branch, updated_at = clock_timestamp()
          where id = original.id;
      else
        delete from menu.menu_items where id = original.id and branches = original.branches;
      end if;
      if not found then raise exception 'Cannot remove this menu item'; end if;
      continue;
    end if;

    edited := jsonb_populate_record(original, change->'fields');
    if nullif(btrim(edited.name_ko), '') is null or nullif(btrim(edited.category), '') is null
       or edited.price < 0 then
      raise exception '메뉴 이름, 카테고리, 가격을 확인하세요.';
    end if;

    if original.id is not null and (original.branches = p_branch or p_branch = 'both') then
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
