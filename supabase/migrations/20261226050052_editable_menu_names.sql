-- The ordering API continues to use the existing names, IDs and prices.
-- The optional guest title falls back to name_en. An empty translation stays empty.
set local lock_timeout = '5s';

alter table menu.menu_items add column translation_en text;

create or replace view public.menu_items with (security_invoker = true) as
select id, branches, sort_order, category, label, name_ko, romanized_name, name_en,
  description, price, image_url, tags, ingredient, is_available, created_at, updated_at,
  all_sort_order, flavor_group, translation_en
from menu.menu_items;

-- One-time import from the reviewed menu, including Downtown-only dishes.
-- Names are editable after this import. Do not infer future values from the Korean name.
with names(ko, title, meaning) as (
  values
    ('순살 치킨', 'Sunsal Chicken', 'Boneless Fried Chicken'),
    ('싸가지 닭', null, 'Four-Flavour Fried Chicken'),
    ('순살 후라이드 치킨', 'Sunsal Fried Chicken', 'Classic Boneless Fried Chicken'),
    ('순살 양념 치킨', 'Sunsal Yangnyeom Chicken', 'Sweet & Spicy Boneless Fried Chicken'),
    ('순살 간장 치킨', 'Sunsal Ganjang Chicken', 'Soy-Glazed Boneless Fried Chicken'),
    ('꿀간장 인절미 치킨', 'Kkulganjang Injeolmi Chicken', 'Honey Soy Fried Chicken with Rice Cakes'),
    ('치즈 뿌링클', 'Cheese Ppurinkle', 'Cheese-Dusted Fried Chicken'),
    ('닭강정', null, 'Crispy Fried Chicken in Sweet & Spicy Sauce'),
    ('깐풍기', null, 'Spicy Garlic Fried Chicken'),
    ('떡볶이', null, 'Korean Rice Cakes'),
    ('오리지날 떡볶이', null, 'Classic Spicy Korean Rice Cakes'),
    ('로제 떡볶이', null, 'Korean Rice Cakes in Creamy Rosé Sauce'),
    ('삼겹살 떡볶이', null, 'Korean Rice Cakes with Grilled Pork Belly'),
    ('불고기 떡볶이', null, 'Korean Rice Cakes with Marinated Beef'),
    ('해물 마라 로제 떡볶이', null, 'Seafood & Korean Rice Cakes in Mala Rosé Sauce'),
    ('한상', null, 'Korean Set Meals'),
    ('삼겹살 한상', 'Samgyeupsal Hansang', 'Grilled Pork Belly Set Meal'),
    ('불고기 한상', null, 'Marinated Beef Set Meal'),
    ('삼겹 두루치기', null, 'Stir-Fried Pork Belly & Kimchi'),
    ('지꾸바 치킨', null, 'Spicy Grilled Chicken with Udon'),
    ('치즈 불닭', null, 'Spicy Grilled Chicken with Mozzarella'),
    ('이화 정식', null, 'EHWA Signature Set Meal'),
    ('불고기', null, 'Korean Marinated Beef'),
    ('인절미 탕수육', null, 'Sweet & Sour Pork with Rice Cakes'),
    ('쫄뱅이', null, 'Spicy Sea Snails & Noodles'),
    ('닭똥집', 'Dakttongjip', 'Stir-Fried Chicken Gizzards'),
    ('돈까스', null, 'Breaded Pork Cutlets'),
    ('이화 돈까스', null, 'EHWA Pork Cutlet'),
    ('돈까스 플래터', null, 'Pork Cutlet Platter'),
    ('치즈 돈까스', null, 'Pork Cutlet with Mozzarella'),
    ('청양 크림 돈까스', 'Cheongyang Cream Tonkatsu', 'Pork Cutlet with Chilli Cream Sauce'),
    ('생선 까스', null, 'Breaded Fish Cutlet'),
    ('청양 함박 스테이크', 'Cheongyang Hamburg Steak', 'Hamburg Steak with Chilli Cream Sauce'),
    ('오뎅탕', 'Odeng Tang', 'Korean Fish Cake Soup'),
    ('유부 오뎅탕', null, 'Fish Cake Soup with Fried Tofu'),
    ('매운 꼬치 오뎅탕', null, 'Spicy Fish Cake Skewer Soup'),
    ('부대찌개', 'Budaejjigae', 'Korean Army Stew'),
    ('고기 해물 짬뽕', null, 'Spicy Noodle Soup with Meat & Seafood'),
    ('홍합탕', null, 'Mussel Soup'),
    ('떡도리탕', null, 'Spicy Braised Chicken with Rice Cakes'),
    ('봉골레 국물 술찜', null, 'Spaghetti with Clams in Garlic Butter Broth'),
    ('해물 계란탕', null, 'Seafood Egg Soup'),
    ('전', 'Jeon', 'Savoury Korean Pancakes'),
    ('반반파전 (김치&해물)', null, 'Half Kimchi, Half Seafood Pancake'),
    ('해물파전', null, 'Seafood & Green Onion Pancake'),
    ('김치전', null, 'Kimchi Pancake'),
    ('한판 육전', null, 'Korean Beef Pancake'),
    ('트러플 청양 크림 파스타', 'Truffle Cheongyang Cream Pasta', 'Pork Belly Pasta in Truffle Chilli Cream Sauce'),
    ('토마토 해장 파스타', 'Tomato Haejang Pasta', 'Seafood Spaghetti in Spicy Tomato Sauce'),
    ('이화 봉골레 파스타', null, 'Spaghetti with Clams & Garlic'),
    ('오므라이스', null, 'Omelette Rice'),
    ('오리지널 오므라이스', null, 'Classic Omelette Rice'),
    ('소시지 오므라이스', null, 'Omelette Rice with Sausage'),
    ('돈까스 오므라이스', null, 'Omelette Rice with Pork Cutlet'),
    ('함박 스테이크 오므라이스', null, 'Omelette Rice with Hamburg Steak'),
    ('육회 비빔밥', null, 'Korean Beef Tartare Rice Bowl'),
    ('불고기 덮밥', null, 'Grilled Marinated Beef over Rice'),
    ('공기밥', 'Gonggibap', 'Steamed White Rice'),
    ('스팸 계란밥', 'Spam Gyeranbap', 'Spam & Egg Rice Bowl'),
    ('반합 라면', null, 'Korean Ramen in a Mess Tin'),
    ('짜계치', null, 'Black Bean Noodles with Fried Egg & Cheese'),
    ('감자튀김', 'Gamja Twigim', 'French Fries'),
    ('트러플 감자튀김', 'Truffle Gamja Twigim', 'Truffle Fries'),
    ('마약 옥수수', null, 'Seasoned Grilled Corn'),
    ('과일 황도', null, 'Yellow Peaches & Mixed Fruit'),
    ('구절판 과일', null, 'Assorted Fruit Platter'),
    ('육회', null, 'Korean Beef Tartare'),
    ('한국식 육회', null, 'Beef Tartare with Gochujang'),
    ('김말이 튀김', 'Gimmari Twigim', 'Fried Seaweed Rolls'),
    ('만두 튀김', 'Mandu Twigim', 'Fried Dumplings'),
    ('타코야끼', null, 'Japanese Octopus Fritters'),
    ('감바스', null, 'Garlic Shrimp in Olive Oil'),
    ('먹태', null, 'Roasted Dried Pollock'),
    ('크롱지 아이스크림', null, 'Crispy Croissant with Ice Cream'),
    ('인절미 꿀피자', null, 'Honey Pizza with Korean Rice Cakes'),
    ('소주', null, 'Korean Distilled Spirit'),
    ('막걸리', null, 'Korean Rice Wine'),
    ('오리지널 막걸리', null, 'Classic Korean Rice Wine'),
    ('복숭아 막걸리', null, 'Peach Rice Wine'),
    ('청포도 막걸리', null, 'Green Grape Rice Wine'),
    ('생과일 막걸리', null, 'Korean Rice Wine with Fresh Fruit'),
    ('복숭아 생과일 막걸리', null, 'Rice Wine with Fresh Peach'),
    ('망고 생과일 막걸리', null, 'Rice Wine with Fresh Mango'),
    ('파인애플 생과일 막걸리', null, 'Rice Wine with Fresh Pineapple'),
    ('유자 하이볼', null, 'Yuzu Vodka Highball'),
    ('한라봉 하이볼', null, 'Mandarin Vodka Highball'),
    ('생맥주 파인트', 'Saengmaekju Pint', 'Draft Beer by the Pint'),
    ('생맥주 피처', 'Saengmaekju Pitcher', 'Draft Beer by the Pitcher'),
    ('병맥주', 'Byeongmaekju', 'Bottled Beer'),
    ('음료', 'Eumnyo', 'Soft Drinks'),
    ('치킨 떡볶이', null, 'Korean Rice Cakes with Grilled Chicken'),
    ('김치 치즈 전', null, 'Kimchi Pancake with Cheese'),
    ('불고기 전', null, 'Korean Pancake with Marinated Beef'),
    ('간장 계란밥', 'Ganjang Gyeranbap', 'Egg & Soy Sauce Rice Bowl'),
    ('라면', 'Ramyun', 'Korean Instant Noodles'),
    ('도시락', 'Dosirak', 'Korean Lunch Box'),
    ('닭갈비', null, 'Spicy Grilled Chicken with Curry'),
    ('치즈 계란말이', 'Cheese Gyeranmari', 'Rolled Omelette with Cheese'),
    ('가라아게', null, 'Japanese Fried Chicken'),
    ('매운 등갈비 떡찜', 'Maeun Deunggalbi Tteokjjim', 'Spicy Braised Pork Ribs with Rice Cakes'),
    ('타코와사비', null, 'Raw Octopus with Wasabi'),
    ('우삼겹', 'Usamgyeop', 'Beef Brisket'),
    ('순살치킨', 'Sunsal Chicken', 'Boneless Chicken')
), edits as (
  select m.id, coalesce(nullif(m.romanized_name, ''), dish.title) as title,
    dish.meaning, case when family.ko is null then m.flavor_group
      else jsonb_strip_nulls(jsonb_build_object(
        'romanizedName', family.title, 'translationEn', family.meaning
      )) || m.flavor_group end as family
  from menu.menu_items m
  left join names dish on dish.ko = btrim(m.name_ko)
  left join names family on family.ko = btrim(m.flavor_group->>'nameKo')
  where dish.ko is not null or family.ko is not null
)
update menu.menu_items m set romanized_name = e.title, translation_en = e.meaning,
  flavor_group = e.family, updated_at = clock_timestamp()
from edits e where m.id = e.id
  and (m.romanized_name, m.translation_en, m.flavor_group)
    is distinct from (e.title, e.meaning, e.family);

-- A King split is the only case that assigns a new menu ID to an existing
-- dish. Move that branch's flag atomically, retaining its original business
-- date. No general UPDATE access to Queen's table is granted to King.
create function menu.rekey_split_sold_out(p_original bigint, p_copy bigint, p_branch text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from admin.admin_users where user_id = auth.uid())
     or not exists (
       select 1 from menu.menu_items old_row, menu.menu_items new_row
       where old_row.id = p_original and new_row.id = p_copy
         and new_row.branches = p_branch and p_branch in ('uptown','downtown')
         and old_row.branches = case p_branch when 'uptown' then 'downtown' else 'uptown' end
         and old_row.xmin = pg_current_xact_id()::xid
         and new_row.xmin = pg_current_xact_id()::xid
     ) then
    raise exception 'Invalid menu split' using errcode = '42501';
  end if;
  update menu.queen_sold_out set menu_id = p_copy
    where menu_id = p_original and branch = p_branch;
end;
$$;
revoke all on function menu.rekey_split_sold_out(bigint,bigint,text) from public, anon, service_role;
grant execute on function menu.rekey_split_sold_out(bigint,bigint,text) to authenticated;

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

    edited := jsonb_populate_record(original, change->'fields');
    if nullif(btrim(edited.name_ko), '') is null or nullif(btrim(edited.category), '') is null
       or edited.price < 0 then
      raise exception '메뉴 이름, 카테고리, 가격을 확인하세요.';
    end if;

    if original.id is not null and (original.branches = p_branch or p_branch = 'both') then
      update menu.menu_items set
        category = edited.category, label = edited.label,
        name_ko = edited.name_ko, name_en = edited.name_en, romanized_name = edited.romanized_name,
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
        branches, category, label, name_ko, name_en, romanized_name, translation_en, description,
        price, image_url, tags, ingredient, is_available, sort_order, all_sort_order, flavor_group
      ) values (
        p_branch, edited.category, edited.label, edited.name_ko, edited.name_en, edited.romanized_name,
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

-- Include the new fields in both existing revision hashes. CREATE OR REPLACE
-- preserves the original grants and the Queen branch authorization check.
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
           romanized_name, translation_en, description, price, image_url, tags, ingredient, flavor_group, s.menu_id is not null as sold_out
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
      'romanized_name', m.romanized_name, 'name_en', m.name_en, 'tags', m.tags,
      'translation_en', m.translation_en, 'flavor_group', m.flavor_group,
      'price', m.price, 'sold_out', s.menu_id is not null
    ) order by coalesce(m.all_sort_order, m.sort_order, 2147483647), m.id), '[]'::jsonb)
    from private.queen_menu_items(b) m
    left join menu.queen_sold_out s on s.menu_id = m.id and s.branch = b
  );
end;
$$;

notify pgrst, 'reload schema';
