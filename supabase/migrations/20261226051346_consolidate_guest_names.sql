-- Store the guest title in name_en and the optional English translation in
-- translation_en. Keep the retired nullable column readable by cached King
-- pages until they reload. Existing order snapshots must not be rewritten.
set local lock_timeout = '5s';

-- Resolve titles from current values under the row lock, including recent
-- edits in King. The reviewed translations already cover the old labels.
update menu.menu_items
set name_en = coalesce(nullif(btrim(romanized_name), ''), name_en),
    romanized_name = null,
    flavor_group = case
      when nullif(btrim(flavor_group->>'romanizedName'), '') is not null
        then jsonb_set(flavor_group - 'romanizedName', '{nameEn}',
                       to_jsonb(btrim(flavor_group->>'romanizedName')))
      else flavor_group - 'romanizedName'
    end,
    updated_at = clock_timestamp()
where romanized_name is not null or flavor_group ? 'romanizedName';

-- In common mode King submits the original scope and revision of each row.
-- Keep shared IDs intact. If any copy is stale, roll back the entire batch.
create or replace function public.king_save_branch_menu(p_branch text, p_changes jsonb)
returns setof public.menu_items
language plpgsql security invoker
set search_path = ''
as $$
declare
  other_branch text;
  copy_id bigint;
  carry_sold_out boolean;
  change jsonb;
  original menu.menu_items%rowtype;
  edited menu.menu_items%rowtype;
begin
  if p_branch is null or p_branch not in ('downtown', 'uptown', 'both')
     or jsonb_typeof(p_changes) is distinct from 'array' then
    raise exception 'Invalid menu branch or changes';
  end if;
  other_branch := case p_branch when 'downtown' then 'uptown' else 'downtown' end;

  -- Use the same lock order as Queen's branch opening and sold-out changes.
  if p_branch <> 'both' then
    perform pg_advisory_xact_lock(hashtext('dining-business-day:' || p_branch));
  end if;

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

    -- An old King tab must not save a third label that no current screen can read.
    if nullif(btrim(change#>>'{fields,romanized_name}'), '') is not null
       or (change#>'{fields,flavor_group}') ? 'romanizedName' then
      raise exception '메뉴 이름 입력란이 변경되었습니다. King을 새로고침하고 다시 저장하세요.';
    end if;
    edited := jsonb_populate_record(original, change->'fields');
    if nullif(btrim(edited.name_ko), '') is null or nullif(btrim(edited.category), '') is null
       or edited.price < 0 then
      raise exception '메뉴 이름, 카테고리, 가격을 확인하세요.';
    end if;

    if original.id is not null and (original.branches = p_branch or p_branch = 'both') then
      update menu.menu_items set
        category = edited.category, label = edited.label,
        name_ko = edited.name_ko, name_en = edited.name_en,
        translation_en = edited.translation_en, description = edited.description, price = edited.price, image_url = edited.image_url,
        tags = edited.tags, ingredient = edited.ingredient, is_available = edited.is_available,
        sort_order = edited.sort_order, all_sort_order = edited.all_sort_order,
        flavor_group = edited.flavor_group, updated_at = clock_timestamp()
      where id = original.id;
      if not found then raise exception 'Cannot update this menu item'; end if;
    else
      carry_sold_out := original.branches = 'both' and exists (
        select 1 from menu.queen_sold_out where menu_id = original.id and branch = p_branch
      );
      if original.branches = 'both' then
        update menu.menu_items set branches = other_branch, updated_at = clock_timestamp()
          where id = original.id;
        if not found then raise exception 'Cannot split this menu item'; end if;
      end if;
      insert into menu.menu_items (
        branches, category, label, name_ko, name_en, translation_en, description,
        price, image_url, tags, ingredient, is_available, sort_order, all_sort_order, flavor_group
      ) values (
        p_branch, edited.category, edited.label, edited.name_ko, edited.name_en,
        edited.translation_en, edited.description, edited.price, edited.image_url, edited.tags, edited.ingredient,
        coalesce(edited.is_available, true), edited.sort_order, edited.all_sort_order, edited.flavor_group
      ) returning id into copy_id;
      if carry_sold_out then
        perform menu.rekey_split_sold_out(original.id, copy_id, p_branch);
      end if;
    end if;
  end loop;

  return query select * from public.menu_items order by sort_order nulls last, id;
end;
$$;

-- Both menu revisions reflect the two visible names. Preserve the branch and
-- authentication checks as well as existing function grants.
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
           translation_en, description, price, image_url, tags, ingredient, flavor_group, s.menu_id is not null as sold_out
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

create or replace function private.queen_staff_menu(p_branch text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare b text := lower(trim(p_branch));
begin
  perform private.assert_dining_admin(b);
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'category', m.category, 'label', m.label, 'name_ko', m.name_ko,
      'name_en', m.name_en, 'tags', m.tags,
      'translation_en', m.translation_en, 'flavor_group', m.flavor_group,
      'price', m.price, 'sold_out', s.menu_id is not null
    ) order by coalesce(m.all_sort_order, m.sort_order, 2147483647), m.id), '[]'::jsonb)
    from private.queen_menu_items(b) m
    left join menu.queen_sold_out s on s.menu_id = m.id and s.branch = b
  );
end;
$$;

notify pgrst, 'reload schema';
